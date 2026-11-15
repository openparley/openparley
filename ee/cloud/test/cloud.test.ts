import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Thread } from '@openparley/protocol';
import { Cloud } from '../src/cloud';
import { loadCloudConfig, type CloudConfig } from '../src/config';
import { ControlStore } from '../src/control';

const DOMAIN = 'parley.test';
const SITE = 'https://shop.example';
const anchor = { v: 1, selector: '#buy', path: 'body > button:nth-of-type(1)', tag: 'button', text: 'Buy', attrs: {}, point: [0.5, 0.5] };
const clouds: Cloud[] = [];

function makeCloud(overrides: Partial<CloudConfig> = {}) {
  const config: CloudConfig = {
    ...loadCloudConfig({ CLOUD_DOMAIN: DOMAIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'openparley-cloud-')) }),
    overlayDir: '/nonexistent',
    ...overrides,
  };
  const cloud = new Cloud(config);
  clouds.push(cloud);
  return { cloud, config };
}

afterEach(() => {
  for (const cloud of clouds.splice(0)) cloud.close();
});

/** A browser on one workspace host: keeps its cookie, sends same-origin form posts. */
function browser(cloud: Cloud, slug: string) {
  const origin = `https://${slug}.${DOMAIN}`;
  let cookie = '';
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', origin);
    const res = await cloud.fetch(new Request(`${origin}${path}`, { ...init, headers, redirect: 'manual' }));
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return res;
  };
  const post = (path: string, fields: Record<string, string>) =>
    request(path, { method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return { origin, request, post };
}

/** Signs in on the site the way the overlay does: `/connect` comes back with a code, the site trades it for a token. */
async function siteToken(cloud: Cloud, b: ReturnType<typeof browser>, slug: string, project: string) {
  const page = await (await b.request(`/connect?${new URLSearchParams({ project, origin: SITE, return: `${SITE}/` })}`)).text();
  const code = /openparley-code=([\w-]+)/.exec(page)![1]!;
  const res = await cloud.fetch(
    new Request(`https://${slug}.${DOMAIN}/api/auth/exchange`, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: JSON.stringify({ code }) }),
  );
  return ((await res.json()) as { token: string }).token;
}

/** Provisions a workspace, creates its owner through the setup link, a project, and an API token. */
async function workspace(cloud: Cloud, slug: string, limits: { maxMembers?: number; maxProjects?: number; maxThreads?: number } = {}) {
  const tenant = cloud.provision({ slug, name: slug.toUpperCase(), ...limits }, { email: 'owner@example.com', name: `${slug} owner` });
  const b = browser(cloud, slug);
  const handoff = new URL(cloud.handoffUrl(tenant, cloud.accounts.fromEmail('owner@example.com')));
  expect(handoff.host).toBe(`${slug}.${DOMAIN}`);
  expect((await b.request(handoff.pathname + handoff.search)).status).toBe(302);
  // The owner starts with a project; it becomes the shop.
  const project = /openparley\.js\?project=([\w-]+)/.exec(await (await b.request('/admin')).text())![1]!;
  await b.post(`/admin/projects/${project}`, { name: 'Shop', origins: SITE });
  const token = await siteToken(cloud, b, slug, project);
  const api = (method: string, path: string, body?: unknown, host = slug) =>
    cloud.fetch(
      new Request(`https://${host}.${DOMAIN}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, origin: SITE, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  return { b, project, token, api };
}

describe('routing', () => {
  test('control plane, workspaces and unknown hosts', async () => {
    const { cloud } = makeCloud();
    cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    const health = await cloud.fetch(new Request(`https://cloud.${DOMAIN}/health`));
    expect(await health.json()).toEqual({ ok: true, workspaces: 1, open: 1 });
    expect((await cloud.fetch(new Request(`https://acme.${DOMAIN}/health`))).status).toBe(200);
    for (const url of [`https://nope.${DOMAIN}/`, `https://acme.other.test/`, `https://a.b.${DOMAIN}/`, 'https://evil.test/']) {
      const res = await cloud.fetch(new Request(url));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('<script');
    }
  });

  test('uses the Host header and ignores port and case', async () => {
    const { cloud } = makeCloud();
    cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    const res = await cloud.fetch(new Request('http://127.0.0.1:4000/health', { headers: { host: `ACME.${DOMAIN}:4000` } }));
    expect(res.status).toBe(200);
  });

  test('workspace names are validated', () => {
    const { cloud } = makeCloud();
    for (const slug of ['', '-acme', 'acme-', 'Acme', 'a.b', 'cloud', 'www', 'x'.repeat(33)]) {
      expect(() => cloud.provision({ slug, name: 'X' }, { email: 'owner@example.com' })).toThrow();
    }
    cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    expect(() => cloud.provision({ slug: 'acme', name: 'Again' }, { email: 'owner@example.com' })).toThrow('already exists');
  });
});

describe('agents', () => {
  test('a pasted agent token is shown with the one MCP URL, prefixed with the workspace, and works there', async () => {
    const { cloud } = makeCloud();
    const { b } = await workspace(cloud, 'acme');
    const html = await (await b.post('/admin/agents', { name: 'Pi' })).text();
    const id = cloud.control.find('acme')!.id;
    const token = new RegExp(`claude mcp add --transport http openparley https://mcp\\.${DOMAIN.replace('.', '\\.')}/mcp --header &quot;Authorization: Bearer (${id}\\.opa_[\\w-]+)&quot;`).exec(html)?.[1];
    expect(token).toBeDefined();
    const res = await cloud.fetch(
      new Request(`https://mcp.${DOMAIN}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('list_threads');
  });
});

describe('isolation', () => {
  test('each workspace has its own database file, users, projects and threads', async () => {
    const { cloud, config } = makeCloud();
    const acme = await workspace(cloud, 'acme');
    const globex = await workspace(cloud, 'globex');
    // Named by the workspace's id, which a rename doesn't change.
    for (const slug of ['acme', 'globex']) {
      const tenant = cloud.control.find(slug)!;
      expect(tenant.dbFile).toBe(`${tenant.id}.db`);
      expect(existsSync(join(config.dataDir, 'tenants', tenant.dbFile))).toBe(true);
    }

    const created = await acme.api('POST', '/threads', { project: acme.project, page: '/', anchor, body: 'Acme only' });
    expect(created.status).toBe(201);
    const { thread } = (await created.json()) as { thread: Thread };

    // Globex can't see Acme's project or thread, even when it knows the ids.
    expect((await globex.api('GET', `/threads?project=${acme.project}&page=/`)).status).toBe(404);
    expect((await globex.api('GET', `/threads/${thread.id}`)).status).toBe(404);
    // An Acme token means nothing on Globex's host, and vice versa.
    expect((await acme.api('GET', '/me', undefined, 'globex')).status).toBe(401);
    expect((await globex.api('GET', '/me', undefined, 'acme')).status).toBe(401);
    // Acme's session cookie isn't valid on Globex.
    const res = await cloud.fetch(new Request(`https://globex.${DOMAIN}/admin`, { headers: { cookie: 'openparley_session=x' } }));
    expect(res.status).toBe(302);
  });

  test('a hand-off only signs in on its own workspace', async () => {
    const { cloud } = makeCloud();
    const acme = cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    cloud.provision({ slug: 'globex', name: 'Globex' }, { email: 'owner@example.com' });
    const handoff = new URL(cloud.handoffUrl(acme, cloud.accounts.fromEmail('owner@example.com')));
    const res = await browser(cloud, 'globex').request(handoff.pathname + handoff.search);
    expect(res.status).toBe(400);
  });

  test('workspaces have no passwords: people sign in with a Cloud account', async () => {
    const { cloud } = makeCloud();
    const acme = await workspace(cloud, 'acme');
    const anonymous = browser(cloud, 'acme');
    const login = await (await anonymous.request('/login')).text();
    expect(login).not.toContain('type="password"');
    expect(login).toContain(`href="https://cloud.${DOMAIN}/login?workspace=`);
    expect(login).toContain('Email me a sign-in link');
    expect((await anonymous.post('/login', { email: 'owner@example.com', password: 'x' })).status).toBe(404);
    expect((await anonymous.request('/setup')).status).toBe(302);

    const invite = /\/invite\/([\w-]+)/.exec(await (await acme.b.post('/admin/invites', { role: 'member' })).text())![1]!;
    const page = await (await anonymous.request(`/invite/${invite}`)).text();
    expect(page).not.toContain('type="password"');
    expect(page).toContain('Join with an emailed link');
    expect((await anonymous.post(`/invite/${invite}`, { name: 'M', email: 'm@example.com', password: 'correct horse battery' })).status).toBe(404);
  });
});

describe('joining a workspace', () => {
  test('someone joins with an emailed link from another address than the invite named, and can sign in again with it', async () => {
    const { cloud } = makeCloud();
    const acme = await workspace(cloud, 'acme');
    const tenant = cloud.control.find('acme')!;
    const invite = /\/invite\/([\w-]+)/.exec(await (await acme.b.post('/admin/invites', { role: 'member', email: 'mia@work.test' })).text())![1]!;
    const mia = cloud.accounts.fromEmail('mia@home.test');
    const join = new URL(cloud.handoffUrl(tenant, mia, `/invite/${invite}`));
    expect((await browser(cloud, 'acme').request(join.pathname + join.search)).headers.get('location')).toStartWith('/connect?');
    expect(cloud.workspaceRepo(tenant).findActiveUserByEmail('mia@home.test')).toMatchObject({ role: 'member', emailVerified: true });

    const again = new URL(cloud.handoffUrl(tenant, mia));
    expect((await browser(cloud, 'acme').request(again.pathname + again.search)).headers.get('location')).toBe('/admin');
  });
});

describe('lifecycle', () => {
  test('suspending blocks the workspace immediately and keeps its data', async () => {
    const { cloud, config } = makeCloud();
    const acme = await workspace(cloud, 'acme');
    await acme.api('POST', '/threads', { project: acme.project, page: '/', anchor, body: 'Kept' });

    // Changed by another process (the CLI) through its own handle on control.db.
    const operator = new ControlStore(config.dataDir);
    operator.update('acme', { status: 'suspended' });
    const blocked = await acme.api('GET', `/threads?project=${acme.project}&page=/`);
    expect(blocked.status).toBe(402);
    expect(cloud.stats().open).toBe(0);

    operator.update('acme', { status: 'active' });
    operator.close();
    const back = (await (await acme.api('GET', `/threads?project=${acme.project}&page=/`)).json()) as { threads: Thread[] };
    expect(back.threads.map((t) => t.comments[0]!.body)).toEqual(['Kept']);
  });

  test('idle workspaces are closed and reopen transparently', async () => {
    const { cloud } = makeCloud({ idleMs: 60_000 });
    const acme = await workspace(cloud, 'acme');
    expect(cloud.stats().open).toBe(1);
    cloud.closeIdle(Date.now() + 61_000);
    expect(cloud.stats().open).toBe(0);
    expect((await acme.api('GET', '/me')).status).toBe(200);
    expect(cloud.stats().open).toBe(1);
  });

  test('an idle workspace with notifications still waiting stays open until they are sent', async () => {
    const { cloud } = makeCloud({ idleMs: 60_000 });
    const acme = await workspace(cloud, 'acme');
    const invite = /\/invite\/([\w-]+)/.exec(await (await acme.b.post('/admin/invites', { role: 'member' })).text())![1]!;
    const mia = browser(cloud, 'acme');
    // Joining is signing in with a Cloud account, with the invite as where to go.
    const join = new URL(cloud.handoffUrl(cloud.control.find('acme')!, cloud.accounts.fromEmail('mia@example.com'), `/invite/${invite}`));
    expect((await mia.request(join.pathname + join.search)).headers.get('location')).toStartWith('/connect?');
    const token = await siteToken(cloud, mia, 'acme', acme.project);
    const { thread } = (await (await acme.api('POST', '/threads', { project: acme.project, page: '/', anchor, body: 'Hi' })).json()) as { thread: Thread };
    await cloud.fetch(
      new Request(`https://acme.${DOMAIN}/api/threads/${thread.id}/comments`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ body: '@acme owner hello' }),
      }),
    );
    cloud.closeIdle(Date.now() + 61_000);
    expect(cloud.stats().open).toBe(1);
  });

  test('never keeps more than maxOpen workspaces open (least recently used goes first)', async () => {
    const { cloud } = makeCloud({ maxOpen: 2 });
    for (const slug of ['a1', 'a2', 'a3']) cloud.provision({ slug, name: slug }, { email: 'owner@example.com' });
    expect(cloud.stats().open).toBe(2);
    await cloud.fetch(new Request(`https://a1.${DOMAIN}/health`));
    expect(cloud.stats().open).toBe(2);
  });

  test('sign-ups that never became a workspace are deleted 30 days after they expire', () => {
    const { config } = makeCloud();
    const control = new ControlStore(config.dataDir);
    const day = 24 * 60 * 60 * 1000;
    const signup = (slug: string, expiresAt: number) =>
      control.createSignup({ slug, name: slug, email: `${slug}@example.com`, plan: 'free', browserHash: 'x', expiresAt });
    const old = signup('old', Date.now() - 31 * day);
    const recent = signup('recent', Date.now() - 29 * day);
    signup('next', Date.now() + day);
    expect(control.findSignup(old.id)).toBeNull();
    expect(control.findSignup(recent.id)).not.toBeNull();
    control.close();
  });

  test('limits come from the control plane and apply live', async () => {
    const { cloud } = makeCloud();
    const acme = await workspace(cloud, 'acme', { maxProjects: 1 });
    const second = await acme.b.post('/admin/projects', { name: 'Second', origins: SITE });
    expect(second.status).toBe(400);
    cloud.control.update('acme', { maxProjects: 2 });
    expect((await acme.b.post('/admin/projects', { name: 'Second', origins: SITE })).status).toBe(302);
  });

  test('the thread limit applies live and lifting it takes effect immediately', async () => {
    const { cloud } = makeCloud();
    const acme = await workspace(cloud, 'acme', { maxThreads: 1 });
    const create = () => acme.api('POST', '/threads', { project: acme.project, page: '/', anchor, body: 'x' });
    expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(403);
    cloud.control.update('acme', { maxThreads: null });
    expect((await create()).status).toBe(201);
  });
});
