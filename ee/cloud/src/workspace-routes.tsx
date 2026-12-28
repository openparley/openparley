/** @jsxImportSource hono/jsx */
import type { Context, Hono } from 'hono';
import { AccountAside, type AccountEnv } from './account-routes';
import type { Account } from './accounts';
import type { Cloud } from './cloud';
import type { CloudConfig } from './config';
import type { Tenant } from './control';
import { PLANS, TRIAL_DAYS } from './plans';
import { ErrorBox, Message, Page } from './views';

const SLUG_PATTERN = '[a-z0-9](?:[a-z0-9\\-]{0,30}[a-z0-9])?';

/** What an owner manages on cloud.<domain> rather than in the workspace: its plan, its name and its address. */
export function workspaceRoutes(app: Hono<AccountEnv>, { cloud, config }: { cloud: Cloud; config: CloudConfig }) {
  const { polar } = cloud.billing;

  /** The workspace if this account owns it, otherwise the page that says why not. */
  const owned = async (c: Context<AccountEnv>): Promise<{ tenant: Tenant; account: Account } | Response> => {
    const id = c.req.param('id') ?? '';
    const account = c.get('account');
    if (!account) {
      const next = c.req.method === 'GET' ? c.req.url.slice(new URL(c.req.url).origin.length) : `/workspaces/${id}`;
      return c.redirect(`/login?${new URLSearchParams({ next })}`, 303);
    }
    const tenant = cloud.control.findById(id);
    if (!tenant || !cloud.accounts.memberships(account).some((m) => m.tenantId === id && m.role === 'owner')) {
      return c.html(<Message title="Owners only">Only an owner of the workspace can change its plan, name or address.</Message>, 403);
    }
    return { tenant, account };
  };

  app.get('/workspaces/:id', async (c) => {
    const paused = cloud.control.findById(c.req.param('id'));
    // Everyone who opens a paused workspace lands here, signed in or not.
    if (paused?.status === 'suspended') return c.html(<PausedPage tenant={paused} supportEmail={config.supportEmail} />);
    const found = await owned(c);
    if (found instanceof Response) return found;
    const { tenant, account } = found;
    // Back from the checkout: Polar's webhook upgrades the workspace, usually within seconds.
    if (tenant.plan === 'free' && c.req.query('upgrading') === '1') {
      return c.html(
        <Page title="Upgrading" head={<meta http-equiv="refresh" content="2" />}>
          <h1>Upgrading {tenant.name}…</h1>
          <p>Thanks. This page refreshes on its own when the upgrade is through, usually within seconds.</p>
        </Page>,
      );
    }
    return c.html(planPage(tenant, account));
  });

  const planPage = (tenant: Tenant, account: Account, error?: string) => (
    <PlanPage
      tenant={tenant}
      account={account}
      cloud={cloud}
      canPay={!!polar}
      canManage={managesBilling(tenant, account)}
      paymentPaused={resumesInPortal(tenant)}
      supportEmail={config.supportEmail}
      error={error}
    />
  );

  app.post('/workspaces/:id/upgrade', async (c) => {
    const found = await owned(c);
    if (found instanceof Response) return found;
    const { tenant, account } = found;
    const here = cloud.billing.planUrl(tenant);
    // Only free workspaces are sold an upgrade; a paused one was paused by an operator, and paying doesn't undo that.
    if (!polar || !config.polar || tenant.status !== 'active' || tenant.plan !== 'free' || resumesInPortal(tenant)) return c.redirect(here, 303);
    try {
      const checkout = await polar.createCheckout({
        productId: config.polar.products.team,
        email: account.email,
        // The payer's own Polar customer: never another owner's, with their invoices and payment method.
        customerId: isBillingContact(tenant, account) ? tenant.polarCustomerId : null,
        successUrl: `${here}?upgrading=1`,
        returnUrl: here,
        metadata: { workspace: tenant.id },
        // One trial per workspace: a team that cancelled and comes back pays from day one.
        allowTrial: !tenant.polarSubscriptionId,
      });
      return c.redirect(checkout.url, 303);
    } catch (error) {
      console.error(error);
      return c.html(planPage(tenant, account, "We couldn't reach our payment provider. Please try again in a minute."), 502);
    }
  });

  app.post('/workspaces/:id/billing', async (c) => {
    const found = await owned(c);
    if (found instanceof Response) return found;
    const { tenant, account } = found;
    const here = cloud.billing.planUrl(tenant);
    if (!polar || !managesBilling(tenant, account)) return c.redirect(here, 303);
    try {
      return c.redirect(await polar.portalUrl(tenant.polarCustomerId!, here), 303);
    } catch (error) {
      console.error(error);
      return c.html(planPage(tenant, account, "We couldn't reach our payment provider. Please try again in a minute."), 502);
    }
  });

  const isBillingContact = (tenant: Tenant, account: Account) => tenant.billingEmail?.toLowerCase() === account.email.toLowerCase();

  /** Polar's portal shows everything its customer pays for, also other workspaces: only the billing contact gets in. */
  const managesBilling = (tenant: Tenant, account: Account) => !!polar && !!tenant.polarCustomerId && !!tenant.polarSubscriptionId && isBillingContact(tenant, account);

  /** A paused (not ended) Polar subscription is resumed in Polar's portal; an ended one needs a new checkout. */
  const resumesInPortal = (tenant: Tenant): boolean => {
    const status = tenant.polarSubscriptionId ? cloud.control.findSubscription(tenant.polarSubscriptionId)?.status : null;
    return !!tenant.polarCustomerId && (status === 'paused' || status === 'unpaid');
  };

  app.get('/workspaces/:id/address', async (c) => {
    const found = await owned(c);
    if (found instanceof Response) return found;
    const { tenant, account } = found;
    return c.html(<AddressPage tenant={tenant} domain={config.domain} account={account} name={tenant.name} slug={tenant.slug} />);
  });

  app.post('/workspaces/:id/address', async (c) => {
    const found = await owned(c);
    if (found instanceof Response) return found;
    const { tenant, account } = found;
    const form = await c.req.parseBody();
    const name = String(form.name ?? '').trim().slice(0, 80);
    const slug = String(form.slug ?? '').trim().toLowerCase();
    try {
      if (!name) throw new Error('Give your workspace a name.');
      const renamed = cloud.control.rename(tenant.id, slug, name);
      return c.redirect(cloud.handoffUrl(renamed, account, '/admin/settings'), 303);
    } catch (error) {
      return c.html(<AddressPage tenant={tenant} domain={config.domain} account={account} name={name} slug={slug} error={(error as Error).message} />, 400);
    }
  });
}

function PausedPage({ tenant, supportEmail }: { tenant: Tenant; supportEmail: string | null }) {
  return (
    <Page title={`${tenant.name} is paused`}>
      <h1>{tenant.name} is paused</h1>
      <p>Its threads, projects and members are kept.</p>
      <Support email={supportEmail} action="reactivate it" />
    </Page>
  );
}

function PlanPage(props: {
  tenant: Tenant;
  account: Account;
  cloud: Cloud;
  canPay: boolean;
  /** This account can open Polar's portal for it. */
  canManage: boolean;
  /** Its subscription is paused in Polar, not ended. */
  paymentPaused: boolean;
  supportEmail: string | null;
  error?: string;
}) {
  const { tenant, account, cloud, canPay, canManage, paymentPaused, supportEmail, error } = props;
  const members = cloud.membersUsed(tenant.slug);
  const free = tenant.plan === 'free';
  const title = free ? `${tenant.name} is on Free` : `${tenant.name} is on ${tenant.plan === 'team' ? PLANS.team.name : 'a custom plan'}`;
  const portal = canManage && (
    <form method="post" action={`/workspaces/${tenant.id}/billing`}>
      <button type="submit" class={free && !paymentPaused ? 'secondary' : undefined}>
        {paymentPaused ? 'Resume in the billing portal' : 'Invoices and payment'}
      </button>
    </form>
  );
  return (
    <Page title={title} aside={<AccountAside account={account} />}>
      <h1>{title}</h1>
      <ErrorBox error={error} />
      {free ? (
        <>
          {tenant.polarSubscriptionId && <p>Its {PLANS.team.name} subscription {paymentPaused ? 'is paused' : 'has ended'}. Nothing was deleted.</p>}
          <p>
            Free is for you and one teammate, plus your coding agents, with unlimited threads.
            {members > (tenant.maxMembers ?? Infinity) &&
              ` It has ${members} members now, so nobody can start a new thread until it upgrades; replies and everything else still work.`}
          </p>
          {canPay && !paymentPaused && (
            <form method="post" action={`/workspaces/${tenant.id}/upgrade`} class="box">
              <p style="margin:0">
                <strong>{PLANS.team.name}</strong>, {tenant.polarSubscriptionId ? PLANS.team.price : `free for ${TRIAL_DAYS} days, then ${PLANS.team.price}`}. Unlimited members, threads and projects.
              </p>
              <button type="submit">Upgrade to {PLANS.team.name}</button>
              <p class="muted" style="margin:8px 0 0">
                You pay through Polar, our merchant of record.
              </p>
            </form>
          )}
        </>
      ) : (
        <p>{tenant.plan === 'team' ? `${PLANS.team.price}, with unlimited members, threads and projects.` : 'OpenParley manages this plan for you.'}</p>
      )}
      {portal}
      {tenant.polarSubscriptionId && !canManage && tenant.billingEmail && (
        <p class="muted">{tenant.billingEmail} handles billing: sign in with that address for invoices and payment.</p>
      )}
      <Support email={supportEmail} action="change something else" />
      <p>
        <a href={`/open/${tenant.id}`}>Back to {tenant.name}</a>
      </p>
    </Page>
  );
}

function Support({ email, action }: { email: string | null; action: string }) {
  if (!email) return null;
  return (
    <p class="muted">
      To {action}, write to <a href={`mailto:${email}`}>{email}</a>.
    </p>
  );
}

function AddressPage({ tenant, domain, account, name, slug, error }: { tenant: Tenant; domain: string; account: Account; name: string; slug: string; error?: string }) {
  const title = 'Name and address';
  return (
    <Page title={title} aside={<AccountAside account={account} />}>
      <h1>{title}</h1>
      <ErrorBox error={error} />
      <form method="post" class="box">
        <label for="name">Name</label>
        <input id="name" name="name" required maxlength={80} value={name} />
        <label for="slug">Address</label>
        <div class="address">
          <input id="slug" name="slug" required maxlength={32} pattern={SLUG_PATTERN} value={slug} />
          <span class="muted">.{domain}</span>
        </div>
        <p class="muted" style="margin:12px 0 0">
          If you change the address, {tenant.slug}.{domain} keeps working: script tags, share links and connected agents.
        </p>
        <button type="submit">Save</button>
      </form>
      <p>
        <a href={`/open/${tenant.id}?next=/admin/settings`}>Back to {tenant.name}</a>
      </p>
    </Page>
  );
}
