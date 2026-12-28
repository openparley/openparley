import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { openInstance, signAssertion, type Instance, type User } from '@openparley/sync';
import { AccountStore, type Account } from './accounts';
import { Billing } from './billing';
import { controlPlane } from './control-plane';
import { ControlStore, type NewTenant, type Tenant } from './control';
import { urlFor, type CloudConfig } from './config';
import { logMailer, resendMailer, type Mailer } from './mailer';
import { BrokerStore, mcpResource } from './mcp-broker';
import { isPlanId, planLimits, PLANS } from './plans';
import { PolarClient } from './polar';

interface Open {
  instance: Instance;
  /** The settings the instance was opened with; a change in control.db reopens it. */
  settingsKey: string;
  lastUsed: number;
}

export interface CloudStats {
  workspaces: number;
  open: number;
}

export interface CloudDeps {
  mailer?: Mailer;
  /** Used for calls to Polar; tests replace it. */
  fetch?: typeof fetch;
}

/** Bun's server, passed along so Sync can read the client IP for rate limiting. */
type Server = { requestIP(request: Request): { address: string; family: string; port: number } | null };

/** Who owns a new workspace: a Cloud account, or an email an operator vouches for. */
export type Owner = Pick<Account, 'email'> & Partial<Pick<Account, 'name' | 'githubId' | 'githubLogin'>>;

/**
 * OpenParley Cloud: one process serving many workspaces. Each workspace is an unmodified
 * OpenParley Sync instance with its own SQLite file, picked by hostname. Nothing here touches
 * threads, users or projects; that all stays inside Sync.
 */
export class Cloud {
  readonly control: ControlStore;
  readonly accounts: AccountStore;
  readonly broker: BrokerStore;
  readonly billing: Billing;
  private readonly live = new Map<string, Open>();
  /** Shared with every workspace, so their invite emails go out the same way as Cloud's own. */
  private readonly mailer: Mailer;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly controlApp: ReturnType<typeof controlPlane>;
  private readonly mcpApp: ReturnType<typeof mcpResource>;

  constructor(
    private readonly config: CloudConfig,
    deps: CloudDeps = {},
  ) {
    this.control = new ControlStore(config.dataDir);
    this.accounts = new AccountStore(this.control.db);
    this.broker = new BrokerStore(this.control.db);
    this.mailer = deps.mailer ?? (config.mail ? resendMailer(config.mail) : logMailer);
    this.billing = new Billing(this, config, this.mailer, config.polar ? new PolarClient(config.polar, deps.fetch) : null);
    this.controlApp = controlPlane({ cloud: this, config });
    this.mcpApp = mcpResource(this);
    this.sweeper = setInterval(() => this.closeIdle(), Math.min(60_000, config.idleMs));
  }

  fetch = (request: Request, server?: Server): Response | Promise<Response> => {
    const host = hostOf(request);
    if (host === `cloud.${this.config.domain}` || host === this.config.domain) return this.controlApp.fetch(request, server);
    if (host === `mcp.${this.config.domain}`) return this.mcpApp.fetch(request, server);
    const suffix = `.${this.config.domain}`;
    const slug = host.endsWith(suffix) ? host.slice(0, -suffix.length) : null;
    // Every request re-reads the tenant row (an indexed lookup), so suspending or changing
    // limits from the CLI or a billing webhook takes effect immediately.
    let tenant = slug ? this.control.find(slug) : null;
    // An old address after a rename: script tags, share links, API and sign-in keep working there.
    const renamed = !tenant && slug ? this.control.aliasOf(slug) : null;
    tenant ??= renamed;
    if (!tenant) return page(404, 'No workspace here', `There is no OpenParley workspace at ${host}.`);
    if (tenant.status === 'suspended') {
      this.evict(tenant.id);
      // Only an operator pauses a workspace (billing drops it to Free instead). People get the control
      // plane's page; the overlay's script and API calls on customers' sites get a plain 402.
      if (isNavigation(request)) return Response.redirect(`${this.controlUrl()}/workspaces/${tenant.id}`, 302);
      return page(402, 'Workspace paused', `The ${tenant.name} workspace is paused. Its data is kept.`);
    }
    if (renamed) {
      const url = new URL(request.url);
      const current = this.workspaceUrl(tenant.slug);
      // People opening the admin pages land on the new address; everything else is served right here.
      if (isNavigation(request) && (url.pathname === '/' || url.pathname.startsWith('/admin'))) return Response.redirect(`${current}${url.pathname}${url.search}`, 302);
      request = asWorkspace(request, `${urlFor(this.config, host)}`, current);
    }
    return this.instanceFor(tenant).app.fetch(request, server);
  };

  /** Creates the workspace, its database and its owner, who signs in with a Cloud account (GitHub or that email). */
  provision(input: NewTenant, owner: Owner): Tenant {
    const tenant = this.control.create(input);
    this.createOwner(tenant, owner);
    return tenant;
  }

  /** A free workspace for someone who just signed in, named after them until they rename it. */
  startWorkspace(account: Account): Tenant {
    const name = newWorkspaceName(account);
    const tenant = this.provision({ slug: this.control.freeSlug(name), name, plan: 'free', ...planLimits(PLANS.free), billingEmail: account.email }, account);
    void this.billing.linkCustomer(tenant);
    return tenant;
  }

  /** The active workspaces an account belongs to, with who it is there. */
  workspacesOf(account: Account): Array<{ tenant: Tenant; userId: string; role: string }> {
    return this.accounts.memberships(account).flatMap((m) => {
      const tenant = this.control.findById(m.tenantId);
      return tenant?.status === 'active' ? [{ tenant, userId: m.userId, role: m.role }] : [];
    });
  }

  /** Active members of the workspace: what a member limit counts. */
  membersUsed(slug: string): number {
    const tenant = this.control.find(slug);
    return tenant ? this.instanceFor(tenant).repo.listActiveUsers().length : 0;
  }

  workspaceUrl(slug: string): string {
    return urlFor(this.config, `${slug}.${this.config.domain}`);
  }

  controlUrl(): string {
    return urlFor(this.config, `cloud.${this.config.domain}`);
  }

  /** The shared MCP URL's host: `https://mcp.<domain>` (its endpoint is `/mcp`). */
  mcpUrl(): string {
    return urlFor(this.config, `mcp.${this.config.domain}`);
  }

  /** The workspace's own data (opening it if needed): for registering Cloud as an OAuth client there. */
  workspaceRepo(tenant: Tenant): Instance['repo'] {
    return this.instanceFor(tenant).repo;
  }

  /** Sends an email the way workspaces send theirs (Resend, or the log in development). */
  mail(mail: Parameters<Mailer['send']>[0]): Promise<void> {
    return this.mailer.send(mail);
  }

  /**
   * A link that signs `account` in to the workspace at `next`: a single-use assertion valid for a minute,
   * signed with a key only this workspace accepts. The workspace decides which of its users that is.
   */
  handoffUrl(tenant: Tenant, account: Account, next = '/admin'): string {
    const token = signAssertion(this.handoffKey(tenant), this.workspaceUrl(tenant.slug), {
      githubId: account.githubId ?? undefined,
      githubLogin: account.githubLogin ?? undefined,
      email: account.email,
      emailVerified: true,
      name: account.name ?? undefined,
    });
    return `${this.workspaceUrl(tenant.slug)}/auth/handoff?${new URLSearchParams({ token, next })}`;
  }

  private handoffKey(tenant: Tenant): string {
    return createHmac('sha256', this.control.secret('handoff')).update(`handoff:${tenant.id}`).digest('base64url');
  }

  /**
   * Makes `owner` the owner of a workspace that has none yet. False if it has one. The email counts as
   * confirmed (a Cloud account's, or one an operator vouches for), so a Cloud account with it signs in.
   */
  createOwner(tenant: Tenant, owner: Owner): boolean {
    const { repo } = this.instanceFor(tenant);
    if (repo.hasUsers()) return false;
    repo.createUser({
      email: owner.email,
      name: owner.name ?? owner.githubLogin ?? owner.email.split('@')[0]!,
      passwordHash: '',
      role: 'owner',
      emailVerified: true,
      githubId: owner.githubId ?? null,
      githubLogin: owner.githubLogin ?? null,
    });
    repo.createFirstProject(tenant.name);
    return true;
  }

  /** Operator only: makes `email` an owner, also next to an existing one. Returns their role before, null if they weren't a member. */
  makeOwner(tenant: Tenant, email: string): User['role'] | null {
    if (this.createOwner(tenant, { email })) return null;
    return this.instanceFor(tenant).repo.makeOwner(email);
  }

  stats(): CloudStats {
    return { workspaces: this.control.list().length, open: this.live.size };
  }

  /** Workspaces with notifications still waiting stay open until they've gone out (their timer lives in the instance). */
  closeIdle(now = Date.now()): void {
    for (const [id, entry] of this.live) {
      if (now - entry.lastUsed >= this.config.idleMs && !entry.instance.hasPendingNotifications()) this.evict(id);
    }
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const id of [...this.live.keys()]) this.evict(id);
    this.control.close();
  }

  private instanceFor(tenant: Tenant): Instance {
    const settingsKey = JSON.stringify([tenant.slug, tenant.name, tenant.plan, tenant.maxMembers, tenant.maxProjects, tenant.maxThreads]);
    const cached = this.live.get(tenant.id);
    if (cached && cached.settingsKey === settingsKey) {
      cached.lastUsed = Date.now();
      // Map order doubles as recency order for eviction.
      this.live.delete(tenant.id);
      this.live.set(tenant.id, cached);
      return cached.instance;
    }
    if (cached) this.evict(tenant.id);
    if (this.live.size >= this.config.maxOpen) this.evict(this.live.keys().next().value!);

    const github = this.config.github ?? null;
    const instance: Instance = openInstance({
      mailer: this.mailer,
      onMembersChanged: () => this.accounts.syncMembers(tenant.id, instance.repo.listActiveUsers()),
      config: {
        name: tenant.name,
        hostSettings: this.hostSettings(tenant),
        port: this.config.port,
        databasePath: join(this.config.dataDir, 'tenants', `${tenant.id}.db`),
        publicUrl: this.workspaceUrl(tenant.slug),
        overlayDir: this.config.overlayDir,
        trustProxy: this.config.trustProxy,
        limits: { members: tenant.maxMembers, projects: tenant.maxProjects, threads: tenant.maxThreads },
        limitsUrl: this.billing.planUrl(tenant),
        privacyUrl: this.config.siteUrl ? `${this.config.siteUrl}/privacy` : null,
        mail: this.config.mail,
        notifyQuietMs: this.config.notifyQuietMs,
        mcpUrl: `${this.mcpUrl()}/mcp`,
        mcpTokenPrefix: `${tenant.id}.`,
        // Everyone signs in with a Cloud account, so one sign-in covers every workspace and agent.
        passwords: false,
        // GitHub can't call back to every workspace, so its sign-in runs on the control plane, which hands off.
        trustedSignIn: {
          key: this.handoffKey(tenant),
          startUrl: github ? `${this.controlUrl()}/auth/github?workspace=${tenant.id}` : null,
          label: 'Continue with GitHub',
          accountUrl: `${this.controlUrl()}/login?workspace=${tenant.id}`,
        },
      },
    });
    this.accounts.syncMembers(tenant.id, instance.repo.listActiveUsers());
    this.live.set(tenant.id, { instance, settingsKey, lastUsed: Date.now() });
    return instance;
  }

  /** What Cloud manages for a workspace, as rows on its settings page. */
  private hostSettings(tenant: Tenant) {
    const url = this.billing.planUrl(tenant);
    return [
      { label: 'Name and address', detail: `${tenant.name} · ${tenant.slug}.${this.config.domain}`, action: 'Change', url: `${url}/address` },
      ...(isPlanId(tenant.plan)
        ? [{ label: 'Plan', detail: `${PLANS[tenant.plan].name}: ${PLANS[tenant.plan].seats}`, action: tenant.plan === 'free' ? `See Team, ${PLANS.team.price}` : 'Manage', url }]
        : []),
    ];
  }

  /** Keyed by workspace id, so a rename never leaves a second instance open on the same file. */
  private evict(id: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    this.live.delete(id);
    entry.instance.close();
  }
}

/** GitHub login or the part of the email before the @. */
export const newWorkspaceName = (account: Account): string => account.githubLogin ?? account.email.split('@')[0]!;

/**
 * A request to an old address, as the workspace sees it: forms posted from the old address pass its
 * CSRF check, which compares the Origin with its (new) URL. Other origins stay as they are.
 */
function asWorkspace(request: Request, aliasOrigin: string, currentOrigin: string): Request {
  const headers = new Headers(request.headers);
  if (headers.get('origin') === aliasOrigin) headers.set('origin', currentOrigin);
  return new Request(request, { headers });
}

function isNavigation(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const mode = request.headers.get('sec-fetch-mode');
  return mode ? mode === 'navigate' : (request.headers.get('accept') ?? '').includes('text/html');
}

function hostOf(request: Request): string {
  const host = request.headers.get('host') ?? new URL(request.url).host;
  return host.replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase();
}

function page(status: number, title: string, message: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · OpenParley</title><style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#14181f;background:#fbf7ee}main{max-width:560px;margin:15vh auto;padding:0 24px}h1{font-size:24px}</style></head>
<body><main><h1>${escape(title)}</h1><p>${escape(message)}</p></main></body></html>`;
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" },
  });
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
