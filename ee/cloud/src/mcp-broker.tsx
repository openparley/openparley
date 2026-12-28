/** @jsxImportSource hono/jsx */
import type { Database } from 'bun:sqlite';
import { LIMITS } from '@openparley/protocol';
import { continueTo, COPY_SCRIPT, destination, hashToken, randomToken, RateLimiter, redirectMatches, redirectUriProblem, SETUP_REQUEST } from '@openparley/sync';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { AccountAside, type AccountEnv } from './account-routes';
import type { Account } from './accounts';
import { newWorkspaceName, type Cloud } from './cloud';
import type { Tenant } from './control';
import { Message, Page } from './views';

// One MCP URL for every Cloud workspace: https://mcp.<domain>/mcp. Its authorization server is the control
// plane, where the Cloud account session lives: you pick a workspace (or get your first one) and approve
// the agent on one page. The code and tokens are the workspace's own, issued to a client Cloud registers
// there, prefixed with the workspace id (`<id>.opa_…`). Cloud keeps no codes or tokens: it strips the
// prefix and forwards to that workspace, which checks them itself (PKCE included).

const SCOPE = 'threads';
const UNUSED_CLIENT_TTL = 7 * 24 * 60 * 60 * 1000;

interface McpClient {
  id: string;
  name: string;
  redirectUris: string[];
  secretHash: string | null;
}

interface AuthorizeRequest {
  client: McpClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
}

interface IssuedTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/** The broker's tables in control.db. */
export class BrokerStore {
  constructor(private readonly db: Database) {}

  registerClient(name: string, redirectUris: string[], confidential: boolean): { client: McpClient; secret: string | null } {
    const now = Date.now();
    // Registrations that never led to a sign-in.
    this.db
      .query('DELETE FROM mcp_clients WHERE created_at <= $before AND id NOT IN (SELECT mcp_client_id FROM mcp_workspace_clients)')
      .run({ before: now - UNUSED_CLIENT_TTL });
    const secret = confidential ? randomToken() : null;
    const client: McpClient = { id: randomToken(12), name, redirectUris, secretHash: secret && hashToken(secret) };
    this.db
      .query('INSERT INTO mcp_clients (id, name, redirect_uris, secret_hash, created_at) VALUES ($id, $name, $uris, $secretHash, $now)')
      .run({ id: client.id, name, uris: JSON.stringify(redirectUris), secretHash: client.secretHash, now });
    return { client, secret };
  }

  findClient(id: string): McpClient | null {
    const row = this.db
      .query<{ id: string; name: string; redirect_uris: string; secret_hash: string | null }, { id: string }>('SELECT * FROM mcp_clients WHERE id = $id')
      .get({ id });
    return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris), secretHash: row.secret_hash };
  }

  workspaceClient(clientId: string, tenantId: string): string | null {
    return (
      this.db
        .query<{ workspace_client_id: string }, { clientId: string; tenantId: string }>(
          'SELECT workspace_client_id FROM mcp_workspace_clients WHERE mcp_client_id = $clientId AND tenant_id = $tenantId',
        )
        .get({ clientId, tenantId })?.workspace_client_id ?? null
    );
  }

  setWorkspaceClient(clientId: string, tenantId: string, workspaceClientId: string): void {
    this.db
      .query(
        `INSERT INTO mcp_workspace_clients (mcp_client_id, tenant_id, workspace_client_id) VALUES ($clientId, $tenantId, $workspaceClientId)
         ON CONFLICT (mcp_client_id, tenant_id) DO UPDATE SET workspace_client_id = excluded.workspace_client_id`,
      )
      .run({ clientId, tenantId, workspaceClientId });
  }
}

const oauthError = (c: Context, error: string, description: string, status: 400 | 401 | 429 = 400) =>
  c.json({ error, error_description: description }, status, { 'cache-control': 'no-store' });

/** mcp.<domain>: the shared MCP endpoint and its protected-resource metadata. */
export function mcpResource(cloud: Cloud): Hono {
  const app = new Hono();
  const resource = `${cloud.mcpUrl()}/mcp`;
  const metadataUrl = `${cloud.mcpUrl()}/.well-known/oauth-protected-resource/mcp`;
  const challenge = `Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"`;
  app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'], allowHeaders: ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id'], exposeHeaders: ['www-authenticate'] }));

  const metadata = (c: Context) =>
    c.json({
      resource,
      authorization_servers: [cloud.controlUrl()],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'OpenParley',
      resource_documentation: 'https://openparley.dev/docs#agents',
    });
  app.get('/.well-known/oauth-protected-resource', metadata);
  app.get('/.well-known/oauth-protected-resource/mcp', metadata);
  app.get('/health', (c) => c.json({ ok: true }));

  app.all('/mcp', async (c) => {
    const bearer = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
    const dot = bearer.indexOf('.');
    const tenant = dot > 0 ? cloud.control.findById(bearer.slice(0, dot)) : null;
    if (!tenant) return c.json({ error: 'invalid_token', error_description: 'Sign in again.' }, 401, { 'www-authenticate': `${challenge}, error="invalid_token"` });
    const headers = new Headers(c.req.raw.headers);
    headers.delete('host');
    headers.set('authorization', `Bearer ${bearer.slice(dot + 1)}`);
    const method = c.req.method;
    const forwarded = await cloud.fetch(
      new Request(`${cloud.workspaceUrl(tenant.slug)}/mcp`, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : await c.req.arrayBuffer() }),
    );
    // The workspace points agents at its own URL to sign in; on this URL, sign-in runs through Cloud.
    if (forwarded.status !== 401) return forwarded;
    const out = new Headers(forwarded.headers);
    out.set('www-authenticate', `${challenge}, error="invalid_token"`);
    return new Response(forwarded.body, { status: 401, headers: out });
  });
  return app;
}

/**
 * The control plane as the shared URL's authorization server. `api` routes are called by agents
 * (no cookies, outside the CSRF check); `browser` routes are where people pick a workspace and approve.
 */
export function brokerRoutes(cloud: Cloud) {
  const store = cloud.broker;
  const issuer = cloud.controlUrl();
  const resource = `${cloud.mcpUrl()}/mcp`;
  const registrations = new RateLimiter(30, 60 * 60 * 1000);

  const api = (app: Hono<AccountEnv>, clientIp: (c: Context) => string) => {
    const open = cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['authorization', 'content-type', 'mcp-protocol-version'] });
    for (const path of ['/.well-known/oauth-authorization-server', '/oauth/register', '/oauth/token', '/oauth/revoke']) {
      app.use(path, open, bodyLimit({ maxSize: 64 * 1024, onError: (c) => oauthError(c, 'invalid_request', 'Request too large.') }));
    }

    app.get('/.well-known/oauth-authorization-server', (c) =>
      c.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        scopes_supported: [SCOPE],
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        authorization_response_iss_parameter_supported: true,
        service_documentation: 'https://openparley.dev/docs#agents',
      }),
    );

    app.post('/oauth/register', async (c) => {
      const ip = clientIp(c);
      if (registrations.blocked(ip)) return oauthError(c, 'invalid_request', 'Too many registrations from this address. Try again later.', 429);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return oauthError(c, 'invalid_client_metadata', 'Send the client metadata as a JSON object.');
      const uris = body.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string')) {
        return oauthError(c, 'invalid_redirect_uri', 'Give 1 to 10 redirect_uris.');
      }
      for (const uri of uris as string[]) {
        const problem = redirectUriProblem(uri);
        if (problem) return oauthError(c, 'invalid_redirect_uri', `${uri.slice(0, 100)}: ${problem}`);
      }
      const method = body.token_endpoint_auth_method ?? 'none';
      if (method !== 'none' && method !== 'client_secret_post' && method !== 'client_secret_basic') {
        return oauthError(c, 'invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.');
      }
      registrations.fail(ip);
      const name = typeof body.client_name === 'string' ? body.client_name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) || 'MCP client' : 'MCP client';
      const { client, secret } = store.registerClient(name, uris as string[], method !== 'none');
      return c.json(
        {
          client_id: client.id,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: method,
          scope: SCOPE,
        },
        201,
        { 'cache-control': 'no-store' },
      );
    });

    app.post('/oauth/token', async (c) => {
      const form = await fields(c);
      const client = authenticate(c, form);
      if (!client) return oauthError(c, 'invalid_client', 'Unknown client or wrong client credentials. Register again.', 401);
      const forward = async (credential: string | undefined, description: string, body: (inner: string) => Record<string, string>) => {
        const [tenantId, inner] = split(credential);
        const tenant = tenantId ? cloud.control.findById(tenantId) : null;
        const workspaceClient = tenant ? store.workspaceClient(client.id, tenant.id) : null;
        if (!tenant || !inner || !workspaceClient) return oauthError(c, 'invalid_grant', description);
        const res = await workspacePost(tenant, '/oauth/token', { ...body(inner), client_id: workspaceClient });
        if (res.ok) return tokenResponse(c, tenant.id, (await res.json()) as IssuedTokens);
        // A paused workspace answers with a page.
        if (!res.headers.get('content-type')?.includes('json')) return oauthError(c, 'invalid_grant', 'This workspace is paused.');
        return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      };
      if (form.grant_type === 'authorization_code') {
        return forward(form.code, 'The code is invalid, expired or already used. Sign in again.', (code) => ({
          grant_type: 'authorization_code',
          code,
          ...(form.code_verifier && { code_verifier: form.code_verifier }),
          ...(form.redirect_uri && { redirect_uri: form.redirect_uri }),
        }));
      }
      if (form.grant_type === 'refresh_token') {
        return forward(form.refresh_token, 'This sign-in was revoked or has expired. Sign in again.', (refresh_token) => ({ grant_type: 'refresh_token', refresh_token }));
      }
      return oauthError(c, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
    });

    app.post('/oauth/revoke', async (c) => {
      const form = await fields(c);
      const client = authenticate(c, form);
      if (!client) return oauthError(c, 'invalid_client', 'Unknown client or wrong client credentials.', 401);
      const [tenantId, inner] = split(form.token);
      const tenant = tenantId ? cloud.control.findById(tenantId) : null;
      const workspaceClient = tenant ? store.workspaceClient(client.id, tenant.id) : null;
      if (tenant && inner && workspaceClient) await workspacePost(tenant, '/oauth/revoke', { token: inner, client_id: workspaceClient });
      return c.body(null, 200);
    });
  };

  const browser = (app: Hono<AccountEnv>, siteUrl: string | null) => {
    app.get('/oauth/authorize', (c) => {
      const params = new URLSearchParams(c.req.query());
      const request = parseAuthorize(params);
      if ('page' in request) return c.html(<Message title="Can't connect this agent">{request.page}</Message>, 400);
      if ('error' in request) return c.redirect(request.error, 302);
      const account = c.get('account');
      if (!account) return c.redirect(`/login?${new URLSearchParams({ next: `/oauth/authorize?${params}` })}`, 302);
      return c.html(<ApprovePage request={request} workspaces={cloud.workspacesOf(account).map((w) => w.tenant)} cloud={cloud} siteUrl={siteUrl} account={account} />);
    });

    app.post('/oauth/authorize', async (c) => {
      const form = await fields(c);
      const params = new URLSearchParams(Object.entries(form).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const request = parseAuthorize(params);
      if ('page' in request) return c.html(<Message title="Can't connect this agent">{request.page}</Message>, 400);
      if ('error' in request) return continueTo(c, request.error);
      const account = c.get('account');
      // Signed out in the meantime: sign in and see the page again.
      if (!account) return c.redirect(`/login?${new URLSearchParams({ next: approvalPath(request) })}`, 303);
      if (form.decision !== 'approve') return continueTo(c, back(request, { error: 'access_denied', error_description: 'The user declined.' }));
      let mine = cloud.workspacesOf(account);
      if (mine.length === 0) {
        cloud.startWorkspace(account);
        mine = cloud.workspacesOf(account);
      }
      // One workspace needs no choice, also when it was just created by an earlier click on this page.
      const chosen = mine.find((w) => w.tenant.id === form.workspace) ?? (mine.length === 1 && !form.workspace ? mine[0] : undefined);
      if (!chosen) return c.html(<Message title="Can't connect this agent">You're not in that workspace (anymore). Start connecting again from your agent.</Message>, 400);
      const code = cloud.workspaceRepo(chosen.tenant).createOAuthCode({
        clientId: clientIn(chosen.tenant, request.client),
        userId: chosen.userId,
        agentName: request.client.name.slice(0, LIMITS.agentName).trim(),
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
      });
      return continueTo(c, back(request, { code: `${chosen.tenant.id}.${code}` }));
    });
  };

  const back = (request: Pick<AuthorizeRequest, 'redirectUri' | 'state'>, params: Record<string, string>): string => {
    const url = new URL(request.redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (request.state !== null) url.searchParams.set('state', request.state);
    url.searchParams.set('iss', issuer);
    return url.href;
  };

  /** The client this app is in that workspace; registered on its first sign-in there. */
  function clientIn(tenant: Tenant, client: McpClient): string {
    const repo = cloud.workspaceRepo(tenant);
    const known = store.workspaceClient(client.id, tenant.id);
    // Workspaces drop registrations that never signed in after a while; register again then.
    if (known && repo.findOAuthClient(known)) return known;
    const { id } = repo.registerOAuthClient({ name: client.name, redirectUris: client.redirectUris, confidential: false }).client;
    store.setWorkspaceClient(client.id, tenant.id, id);
    return id;
  }

  function parseAuthorize(params: URLSearchParams): AuthorizeRequest | { page: string } | { error: string } {
    const client = store.findClient(params.get('client_id') ?? '');
    if (!client) return { page: "This sign-in link is for an app OpenParley doesn't know (anymore). Start connecting again from your agent." };
    const asked = params.get('redirect_uri');
    const redirectUri = asked ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : null);
    if (!redirectUri || !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))) {
      return { page: "This sign-in link sends you somewhere its app didn't register. Start connecting again from your agent." };
    }
    const state = params.get('state');
    const fail = (error: string, description: string) => ({ error: back({ redirectUri, state }, { error, error_description: description }) });
    if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
    const challenge = params.get('code_challenge') ?? '';
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    const asking = params.get('resource')?.replace(/\/+$/, '');
    if (asking && asking !== resource && asking !== cloud.mcpUrl()) return fail('invalid_target', `This server only issues tokens for ${resource}.`);
    return { client, redirectUri, state, codeChallenge: challenge };
  }

  function authenticate(c: Context, form: Record<string, string | undefined>): McpClient | null {
    let id = form.client_id;
    let secret = form.client_secret;
    const header = c.req.header('authorization');
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString();
      const colon = decoded.indexOf(':');
      if (colon < 0) return null;
      id = decodeURIComponent(decoded.slice(0, colon));
      secret = decodeURIComponent(decoded.slice(colon + 1));
    }
    const client = id ? store.findClient(id) : null;
    if (!client) return null;
    if (client.secretHash === null) return client;
    return secret && hashToken(secret) === client.secretHash ? client : null;
  }

  /** Calls one of the workspace's OAuth endpoints, through the router (so a paused workspace stays paused). */
  function workspacePost(tenant: Tenant, path: string, body: Record<string, string>) {
    return cloud.fetch(
      new Request(`${cloud.workspaceUrl(tenant.slug)}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }),
    );
  }

  return { api, browser };
}

function tokenResponse(c: Context, tenantId: string, tokens: IssuedTokens) {
  return c.json(
    {
      access_token: `${tenantId}.${tokens.access_token}`,
      token_type: 'Bearer',
      ...(tokens.expires_in !== undefined && { expires_in: tokens.expires_in }),
      ...(tokens.refresh_token && { refresh_token: `${tenantId}.${tokens.refresh_token}` }),
      scope: SCOPE,
    },
    200,
    { 'cache-control': 'no-store', pragma: 'no-cache' },
  );
}

/** `<workspace id>.<the workspace's own token>` */
function split(token: string | undefined): [string | null, string | null] {
  const dot = token?.indexOf('.') ?? -1;
  return dot > 0 ? [token!.slice(0, dot), token!.slice(dot + 1)] : [null, null];
}

async function fields(c: Context): Promise<Record<string, string | undefined>> {
  const out: Record<string, string | undefined> = {};
  try {
    for (const [key, value] of Object.entries(await c.req.parseBody())) if (typeof value === 'string') out[key] = value;
  } catch {}
  return out;
}

/** What the approval page needs to come back to the agent, as query or form fields. */
const requestFields = (request: AuthorizeRequest): Record<string, string> => ({
  response_type: 'code',
  client_id: request.client.id,
  redirect_uri: request.redirectUri,
  code_challenge: request.codeChallenge,
  code_challenge_method: 'S256',
  ...(request.state !== null && { state: request.state }),
});

const approvalPath = (request: AuthorizeRequest) => `/oauth/authorize?${new URLSearchParams(requestFields(request))}`;

function ApprovePage({ request, workspaces, cloud, siteUrl, account }: { request: AuthorizeRequest; workspaces: Tenant[]; cloud: Cloud; siteUrl: string | null; account: Account }) {
  const { client } = request;
  const title = `Connect ${client.name}?`;
  const host = (slug: string) => new URL(cloud.workspaceUrl(slug)).host;
  // Someone whose workspace is in use knows the way; the agent's own page after this one can't tell anyone else.
  const fresh = workspaces.length === 0 || (workspaces.length === 1 && cloud.workspaceRepo(workspaces[0]!).threadsCreated() === 0);
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(request.redirectUri);
  return (
    <Page title={title} siteUrl={siteUrl} aside={<AccountAside account={account} />}>
      <h1>{title}</h1>
      <p>
        {client.name} can read, reply to and resolve threads for you. It can't start or delete threads, or change your workspace.
      </p>
      <form method="post" action="/oauth/authorize">
        {Object.entries(requestFields(request)).map(([name, value]) => (
          <input type="hidden" name={name} value={value} />
        ))}
        {workspaces.length > 1 ? (
          <fieldset class="box">
            <legend>Which workspace?</legend>
            {workspaces.map((tenant, i) => (
              <label class="choice">
                <input type="radio" name="workspace" value={tenant.id} checked={i === 0} required />
                <span>
                  <strong>{tenant.name}</strong>
                  <br />
                  <span class="muted">{host(tenant.slug)}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <div class="box">
            {workspaces.length === 1 ? (
              <>
                <input type="hidden" name="workspace" value={workspaces[0]!.id} />
                <span class="muted">Workspace</span>
                <br />
                <strong>{workspaces[0]!.name}</strong>
                <br />
                <span class="muted">{host(workspaces[0]!.slug)}</span>
              </>
            ) : (
              <>
                <span class="muted">Your new workspace</span>
                <br />
                <strong>{host(cloud.control.freeSlug(newWorkspaceName(account)))}</strong>
                <br />
                <span class="muted">Free. You can rename it or change the address later.</span>
              </>
            )}
          </div>
        )}
        <p class="muted">
          You go back to {local ? `${client.name} on this computer` : <strong>{destination(request.redirectUri)}</strong>}. Only approve if you just started this yourself.
        </p>
        <div class="row">
          <button type="submit" name="decision" value="approve">
            Approve
          </button>
          <button type="submit" name="decision" value="deny" class="secondary" formnovalidate>
            Cancel
          </button>
        </div>
      </form>
      {fresh && (
        <div style="margin-top:32px">
          <p style="margin:0 0 8px">Next, in your app's repository, tell {client.name}:</p>
          <div class="copy">
            <pre id="setup-request">{SETUP_REQUEST}</pre>
            <button type="button" class="secondary" data-copy="setup-request">
              Copy
            </button>
          </div>
          <script dangerouslySetInnerHTML={{ __html: COPY_SCRIPT }} />
        </div>
      )}
    </Page>
  );
}
