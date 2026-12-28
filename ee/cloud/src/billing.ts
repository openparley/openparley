import type { Cloud } from './cloud';
import type { CloudConfig } from './config';
import type { Tenant } from './control';
import type { Mailer } from './mailer';
import { isPlanId, planLimits, PLANS, type Plan } from './plans';
import type { PolarClient, PolarEvent, PolarSubscription } from './polar';

export type EventOutcome = 'processed' | 'duplicate';

/**
 * Turns Polar subscription events into workspace plans. Every `subscription.*` event carries the
 * whole subscription, so the event type barely matters: the subscription's status decides. That
 * keeps the handling correct when Polar delivers events late, twice, or out of order.
 *
 * Billing never pauses a workspace: when a subscription ends, the workspace drops to the Free plan
 * and keeps everything; only starting threads beyond the free limit stops. Pausing (`suspended`)
 * is an operator's decision, and paying doesn't undo it.
 */
export class Billing {
  constructor(
    private readonly cloud: Cloud,
    private readonly config: CloudConfig,
    private readonly mailer: Mailer,
    /** Null when Polar isn't configured: every workspace stays free. */
    readonly polar: PolarClient | null,
  ) {}

  /** Applies a verified event. Throws (so Polar retries) only if nothing was committed. */
  async handle(deliveryId: string, event: PolarEvent, raw: string): Promise<EventOutcome> {
    const { control } = this.cloud;
    let followUp: (() => Promise<void>) | null = null;
    const fresh = control.transaction(() => {
      if (!control.recordEvent(deliveryId, event.type, raw)) return false;
      if (event.type.startsWith('subscription.') && isSubscription(event.data)) followUp = this.apply(event.data);
      return true;
    });
    if (!fresh) return 'duplicate';
    // Outside the transaction: the event is already recorded, so a failing email must not make Polar retry.
    try {
      await (followUp as (() => Promise<void>) | null)?.();
    } catch (error) {
      console.error(`Billing follow-up for ${event.type} failed:`, error);
    }
    return 'processed';
  }

  planForProduct(productId: string): Plan | null {
    const entry = Object.entries(this.config.polar?.products ?? {}).find(([, id]) => id === productId);
    return entry && isPlanId(entry[0]) ? PLANS[entry[0]] : null;
  }

  private apply(sub: PolarSubscription): (() => Promise<void>) | null {
    const { control } = this.cloud;
    const modifiedAt = Date.parse(sub.modified_at ?? sub.created_at);
    if (!control.recordSubscription({ id: sub.id, status: sub.status, productId: sub.product_id, modifiedAt })) return null;

    const standing = subscriptionStanding(sub.status);
    const tenant = control.findBySubscription(sub.id);
    if (!tenant) {
      if (standing !== 'paid') return null;
      return this.subscribe(sub);
    }
    if (!standing) return null;

    if (standing === 'ended') {
      if (tenant.plan === 'free') return null;
      control.update(tenant.slug, { plan: 'free', ...planLimits(PLANS.free) });
      return () => this.mailEnded(tenant);
    }
    // Paid: a plan change, or a subscription that came back (e.g. resumed in Polar's portal).
    const resumed = tenant.plan === 'free';
    const plan = this.planForProduct(sub.product_id) ?? (resumed ? PLANS.team : null);
    if (!plan) console.warn(`Subscription ${sub.id} has unknown product ${sub.product_id}; keeping ${tenant.slug}'s limits.`);
    control.update(tenant.slug, { polarCustomerId: sub.customer_id, ...(plan && { plan: plan.id, ...planLimits(plan) }) });
    return resumed ? () => this.mailUpgraded(control.find(tenant.slug)!) : null;
  }

  /** A new subscription for a workspace on Free: it takes over from the one that ended, if any. */
  private subscribe(sub: PolarSubscription): (() => Promise<void>) | null {
    const { control } = this.cloud;
    const id = sub.metadata.workspace;
    const tenant = typeof id === 'string' ? control.findById(id) : null;
    if (!tenant) {
      console.error(`Subscription ${sub.id} is paid but names no workspace (metadata.workspace = ${String(id)}). Refund it, or link it by hand.`);
      return null;
    }
    const current = tenant.polarSubscriptionId ? control.findSubscription(tenant.polarSubscriptionId) : null;
    if (current && subscriptionStanding(current.status as PolarSubscription['status']) === 'paid') {
      // E.g. two checkouts paid from two tabs. Never silently bill twice for one workspace.
      console.error(`Subscription ${sub.id} is for "${tenant.slug}", which is already paid by ${current.id}. Refund one of them.`);
      return null;
    }
    // Someone paid; never leave them on the free plan's limits because a product id was unexpected.
    const plan = this.planForProduct(sub.product_id) ?? PLANS.team;
    control.update(tenant.slug, {
      polarSubscriptionId: sub.id,
      polarCustomerId: sub.customer_id,
      billingEmail: sub.customer?.email ?? tenant.billingEmail,
      plan: plan.id,
      ...planLimits(plan),
    });
    const upgraded = control.findById(tenant.id)!;
    return () => this.mailUpgraded(upgraded);
  }

  private async mailUpgraded(tenant: Tenant) {
    if (!tenant.billingEmail) return;
    const planName = PLANS[isPlanId(tenant.plan) ? tenant.plan : 'team'].name;
    await this.mailer.send({
      to: tenant.billingEmail,
      replyTo: this.config.supportEmail ?? undefined,
      subject: `${tenant.name} is now on OpenParley ${planName}`,
      text: `"${tenant.name}" (${this.cloud.workspaceUrl(tenant.slug)}) is now on the ${planName} plan: invite your whole team from its admin page. Thanks!\n\nInvoices, payment method and cancellation: ${this.planUrl(tenant)}`,
    });
  }

  /**
   * Best effort: free workspaces appear in Polar, and a later upgrade checks out as this customer.
   */
  async linkCustomer(tenant: Tenant): Promise<void> {
    if (!this.polar || !tenant.billingEmail) return;
    try {
      const polarCustomerId = await this.polar.ensureCustomer({ email: tenant.billingEmail, name: tenant.name, metadata: { workspace: tenant.id } });
      // Its address may have changed meanwhile, and a checkout may have linked the customer who paid.
      const now = this.cloud.control.findById(tenant.id);
      if (now && !now.polarCustomerId) this.cloud.control.update(now.slug, { polarCustomerId });
    } catch (error) {
      console.error(`Couldn't create a Polar customer for ${tenant.slug}:`, error);
    }
  }

  planUrl(tenant: Tenant): string {
    return `${this.cloud.controlUrl()}/workspaces/${tenant.id}`;
  }

  private async mailEnded(tenant: Tenant) {
    if (!tenant.billingEmail) return;
    const members = this.cloud.membersUsed(tenant.slug);
    const free = PLANS.free.maxMembers!;
    await this.mailer.send({
      to: tenant.billingEmail,
      replyTo: this.config.supportEmail ?? undefined,
      subject: `Your OpenParley workspace ${tenant.name} is now on the free plan`,
      text: [
        `The subscription for "${tenant.name}" (${this.cloud.workspaceUrl(tenant.slug)}) has ended, so the workspace is on the Free plan now.`,
        'Nothing is deleted: all threads, projects and members stay, and everyone can keep replying and resolving.',
        members > free
          ? `Free is for ${free} people and this workspace has ${members} members, so nobody can start new threads until it upgrades or members are removed.`
          : `Free is for ${free} people; inviting more needs Team again.`,
        '',
        'Its owner can upgrade again here:',
        this.planUrl(tenant),
      ].join('\n'),
    });
  }
}

/** Null: no change (a checkout that hasn't completed yet). */
function subscriptionStanding(status: PolarSubscription['status']): 'paid' | 'ended' | null {
  switch (status) {
    case 'active':
    case 'trialing':
    // Polar retries failed renewals for up to 21 days and then revokes; that is the grace period.
    case 'past_due':
      return 'paid';
    case 'canceled':
    case 'unpaid':
    case 'paused':
    case 'incomplete_expired':
      return 'ended';
    default:
      return null;
  }
}

function isSubscription(data: unknown): data is PolarSubscription {
  const sub = data as Partial<PolarSubscription>;
  return (
    typeof sub.id === 'string' &&
    typeof sub.status === 'string' &&
    typeof sub.product_id === 'string' &&
    typeof sub.customer_id === 'string' &&
    typeof sub.created_at === 'string' &&
    typeof sub.metadata === 'object' &&
    sub.metadata !== null
  );
}
