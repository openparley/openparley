import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomToken } from '@openparley/sync';

export type TenantStatus = 'active' | 'suspended';

export interface Tenant {
  /** Never changes. Everything that must survive a rename (database file, agent tokens, memberships) uses it. */
  id: string;
  /** The address, `<slug>.<domain>`. */
  slug: string;
  name: string;
  status: TenantStatus;
  maxMembers: number | null;
  maxProjects: number | null;
  maxThreads: number | null;
  createdAt: number;
  /** Null for workspaces created by an operator (CLI). */
  plan: string | null;
  billingEmail: string | null;
  polarCustomerId: string | null;
  polarSubscriptionId: string | null;
  suspendedAt: number | null;
}

/** The newest state we've seen of a Polar subscription, so late-arriving older events are ignored. */
export interface SubscriptionState {
  id: string;
  status: string;
  productId: string;
  modifiedAt: number;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// Hostnames Cloud uses or may use itself. Adding a name is safe only while no workspace has it (check `cloud list`).
const RESERVED = new Set([
  'cloud', 'www', 'api', 'app', 'admin', 'mail', 'status', 'docs', 'help', 'support', 'billing',
  'mcp', 'auth', 'login', 'signup', 'oauth', 'github', 'account', 'accounts', 'id', 'static', 'assets', 'cdn', 'metrics', 'openparley',
]);

/** An address from a name: `Café Acme, Inc.` → `cafe-acme-inc`. Never empty. */
export function slugFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return slug || 'workspace';
}

export function slugProblem(slug: string): string | null {
  if (!SLUG.test(slug)) return 'Use 1-32 lowercase letters, digits or dashes, not starting or ending with a dash.';
  if (RESERVED.has(slug)) return `"${slug}" is reserved.`;
  return null;
}

// Append-only: never edit a migration that has shipped. `PRAGMA user_version` tracks progress.
const MIGRATIONS = [
  `
  CREATE TABLE tenants (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
    max_members INTEGER,
    max_projects INTEGER,
    max_threads INTEGER,
    created_at INTEGER NOT NULL,
    plan TEXT,
    billing_email TEXT,
    polar_customer_id TEXT,
    polar_subscription_id TEXT UNIQUE,
    suspended_at INTEGER
  );
  CREATE TABLE tenant_aliases (
    slug TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    created_at INTEGER NOT NULL
  );
  CREATE TABLE subscriptions (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    product_id TEXT NOT NULL,
    modified_at INTEGER NOT NULL
  );
  CREATE TABLE billing_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    github_id TEXT UNIQUE,
    github_login TEXT,
    name TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE account_sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX account_sessions_account ON account_sessions(account_id);
  CREATE TABLE sign_in_links (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    next TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE memberships (
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    user_id TEXT NOT NULL,
    email TEXT COLLATE NOCASE,
    github_id TEXT,
    role TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
  );
  CREATE INDEX memberships_email ON memberships(email);
  CREATE INDEX memberships_github ON memberships(github_id);
  CREATE TABLE secrets (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE mcp_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    secret_hash TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE mcp_workspace_clients (
    mcp_client_id TEXT NOT NULL REFERENCES mcp_clients(id),
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    workspace_client_id TEXT NOT NULL,
    PRIMARY KEY (mcp_client_id, tenant_id)
  );
  `,
];

interface Row {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  max_members: number | null;
  max_projects: number | null;
  max_threads: number | null;
  created_at: number;
  plan: string | null;
  billing_email: string | null;
  polar_customer_id: string | null;
  polar_subscription_id: string | null;
  suspended_at: number | null;
}

const toTenant = (row: Row): Tenant => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  status: row.status,
  maxMembers: row.max_members,
  maxProjects: row.max_projects,
  maxThreads: row.max_threads,
  createdAt: row.created_at,
  plan: row.plan,
  billingEmail: row.billing_email,
  polarCustomerId: row.polar_customer_id,
  polarSubscriptionId: row.polar_subscription_id,
  suspendedAt: row.suspended_at,
});

export interface NewTenant {
  slug: string;
  name: string;
  maxMembers?: number | null;
  maxProjects?: number | null;
  maxThreads?: number | null;
  plan?: string | null;
  billingEmail?: string | null;
  polarCustomerId?: string | null;
  polarSubscriptionId?: string | null;
}

export interface TenantPatch {
  status?: TenantStatus;
  maxMembers?: number | null;
  maxProjects?: number | null;
  maxThreads?: number | null;
  plan?: string | null;
  billingEmail?: string | null;
  polarCustomerId?: string | null;
  polarSubscriptionId?: string | null;
}

/** The control plane's own database: workspaces with their status, limits and billing links. */
export class ControlStore {
  /** Shared with `AccountStore`, which keeps its tables in the same file. */
  readonly db: Database;

  constructor(dataDir: string) {
    mkdirSync(join(dataDir, 'tenants'), { recursive: true });
    this.db = new Database(join(dataDir, 'control.db'), { strict: true, create: true });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    migrate(this.db);
  }

  /** Runs `fn` in one write transaction; nested calls join the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.db.inTransaction) return fn();
    return this.db.transaction(fn).immediate();
  }

  create(input: NewTenant): Tenant {
    const problem = slugProblem(input.slug);
    if (problem) throw new Error(problem);
    if (this.find(input.slug) || this.aliasOf(input.slug)) throw new Error(`Workspace "${input.slug}" already exists.`);
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('hex');
    const row: Row = {
      id,
      slug: input.slug,
      name: input.name,
      status: 'active',
      max_members: input.maxMembers ?? null,
      max_projects: input.maxProjects ?? null,
      max_threads: input.maxThreads ?? null,
      created_at: Date.now(),
      plan: input.plan ?? null,
      billing_email: input.billingEmail ?? null,
      polar_customer_id: input.polarCustomerId ?? null,
      polar_subscription_id: input.polarSubscriptionId ?? null,
      suspended_at: null,
    };
    this.db
      .query(
        `INSERT INTO tenants (id, slug, name, status, max_members, max_projects, max_threads, created_at,
           plan, billing_email, polar_customer_id, polar_subscription_id, suspended_at)
         VALUES ($id, $slug, $name, $status, $max_members, $max_projects, $max_threads, $created_at,
           $plan, $billing_email, $polar_customer_id, $polar_subscription_id, $suspended_at)`,
      )
      .run({ ...row });
    return toTenant(row);
  }

  find(slug: string): Tenant | null {
    const row = this.db.query<Row, { slug: string }>('SELECT * FROM tenants WHERE slug = $slug').get({ slug });
    return row ? toTenant(row) : null;
  }

  /** The workspace an old address (from before a rename) belongs to. */
  aliasOf(slug: string): Tenant | null {
    const row = this.db.query<Row, { slug: string }>('SELECT t.* FROM tenant_aliases a JOIN tenants t ON t.id = a.tenant_id WHERE a.slug = $slug').get({ slug });
    return row ? toTenant(row) : null;
  }

  /** The first free address for a name: `acme`, `acme-2`, … Skips reserved names and old addresses. */
  freeSlug(name: string): string {
    const wanted = slugFrom(name);
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : `-${n}`;
      const slug = `${wanted.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`;
      if (!slugProblem(slug) && !this.find(slug) && !this.aliasOf(slug)) return slug;
    }
  }

  /**
   * Gives a workspace a new name and address. The old address stays an alias (forever: it's in script
   * tags and share links), so nobody else can take it. Renaming back to an old address takes it back.
   */
  rename(id: string, slug: string, name?: string): Tenant {
    const problem = slugProblem(slug);
    if (problem) throw new Error(problem);
    return this.transaction(() => {
      const tenant = this.findById(id);
      if (!tenant) throw new Error('No such workspace.');
      if (tenant.slug !== slug) {
        const alias = this.aliasOf(slug);
        if (this.find(slug) || (alias && alias.id !== id)) throw new Error(`${slug} is already taken.`);
        this.db.query('DELETE FROM tenant_aliases WHERE slug = $slug').run({ slug });
        this.db.query('INSERT INTO tenant_aliases (slug, tenant_id, created_at) VALUES ($old, $id, $now)').run({ old: tenant.slug, id, now: Date.now() });
      }
      this.db.query('UPDATE tenants SET slug = $slug, name = $name WHERE id = $id').run({ slug, name: name ?? tenant.name, id });
      return this.findById(id)!;
    });
  }

  findById(id: string): Tenant | null {
    const row = this.db.query<Row, { id: string }>('SELECT * FROM tenants WHERE id = $id').get({ id });
    return row ? toTenant(row) : null;
  }

  findBySubscription(subscriptionId: string): Tenant | null {
    const row = this.db.query<Row, { id: string }>('SELECT * FROM tenants WHERE polar_subscription_id = $id').get({ id: subscriptionId });
    return row ? toTenant(row) : null;
  }

  list(): Tenant[] {
    return this.db.query<Row, []>('SELECT * FROM tenants ORDER BY created_at').all().map(toTenant);
  }

  update(slug: string, patch: TenantPatch): void {
    const tenant = this.find(slug);
    if (!tenant) throw new Error(`No workspace "${slug}".`);
    const status = patch.status ?? tenant.status;
    const pick = <K extends keyof TenantPatch & keyof Tenant>(key: K) => (patch[key] === undefined ? tenant[key] : patch[key]);
    this.db
      .query(
        `UPDATE tenants SET status = $status, max_members = $maxMembers, max_projects = $maxProjects, max_threads = $maxThreads, plan = $plan,
           billing_email = $billingEmail, polar_customer_id = $customer, polar_subscription_id = $subscription,
           suspended_at = $suspendedAt WHERE slug = $slug`,
      )
      .run({
        slug,
        status,
        maxMembers: pick('maxMembers'),
        maxProjects: pick('maxProjects'),
        maxThreads: pick('maxThreads'),
        plan: pick('plan'),
        billingEmail: pick('billingEmail'),
        customer: pick('polarCustomerId'),
        subscription: pick('polarSubscriptionId'),
        suspendedAt: status === 'active' ? null : status === tenant.status ? tenant.suspendedAt : Date.now(),
      });
  }

  // --- billing -------------------------------------------------------------

  /** Records a webhook delivery. False if it was already processed (Polar retries deliveries). */
  recordEvent(id: string, type: string, payload: string): boolean {
    const result = this.db
      .query('INSERT INTO billing_events (id, type, received_at, payload) VALUES ($id, $type, $receivedAt, $payload) ON CONFLICT (id) DO NOTHING')
      .run({ id, type, receivedAt: Date.now(), payload });
    return result.changes === 1;
  }

  eventCount(): number {
    return this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM billing_events').get()!.n;
  }

  /** Stores the subscription state unless we've already seen a newer one. Returns whether it was applied. */
  recordSubscription(state: SubscriptionState): boolean {
    const result = this.db
      .query(
        `INSERT INTO subscriptions (id, status, product_id, modified_at) VALUES ($id, $status, $productId, $modifiedAt)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, product_id = excluded.product_id, modified_at = excluded.modified_at
         WHERE excluded.modified_at >= subscriptions.modified_at`,
      )
      .run({ ...state });
    return result.changes === 1;
  }

  findSubscription(id: string): SubscriptionState | null {
    return (
      this.db
        .query<SubscriptionState, { id: string }>('SELECT id, status, product_id AS productId, modified_at AS modifiedAt FROM subscriptions WHERE id = $id')
        .get({ id }) ?? null
    );
  }

  /** A secret generated on first use and kept in control.db (e.g. the key behind sign-in hand-offs). */
  secret(name: string): string {
    this.db.query('INSERT INTO secrets (name, value) VALUES ($name, $value) ON CONFLICT DO NOTHING').run({ name, value: randomToken(32) });
    return this.db.query<{ value: string }, { name: string }>('SELECT value FROM secrets WHERE name = $name').get({ name })!.value;
  }

  close(): void {
    this.db.close();
  }
}

function migrate(db: Database): void {
  const { user_version: current } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!;
  if (current > MIGRATIONS.length) {
    throw new Error(`control.db schema v${current} is newer than this server (v${MIGRATIONS.length}). Upgrade the server.`);
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
}
