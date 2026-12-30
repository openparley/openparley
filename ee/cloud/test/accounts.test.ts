import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mail } from '@openparley/sync';
import { startFakeGithub } from '../../../apps/sync/dev/fake-github';
import { Cloud } from '../src/cloud';
import { loadCloudConfig } from '../src/config';

const DOMAIN = 'parley.test';
const CONTROL = `https://cloud.${DOMAIN}`;
const github = startFakeGithub();
afterAll(() => github.stop(true));
const clouds: Cloud[] = [];
afterEach(() => {
  for (const cloud of clouds.splice(0)) cloud.close();
});

function makeCloud(options: { github?: boolean; env?: Record<string, string> } = {}) {
  const mails: Mail[] = [];
  const config = {
    ...loadCloudConfig({ CLOUD_DOMAIN: DOMAIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'openparley-accounts-')), ...options.env }),
    overlayDir: '/nonexistent',
    github: options.github === false ? null : { clientId: 'cloud', clientSecret: 'secret', webUrl: github.url.origin, apiUrl: github.url.origin },
  };
  const cloud = new Cloud(config, { mailer: { send: async (mail) => void mails.push(mail) } });
  clouds.push(cloud);
  return { cloud, mails };
}

/**
 * A browser across Cloud's hosts (cookies per host) that follows redirects, also through the fake
 * GitHub, which approves as `githubLogin`.
 */
function browser(cloud: Cloud, githubLogin = 'olivia-dev') {
  const jars = new Map<string, Map<string, string>>();
  const send = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(url);
    if (target.origin === github.url.origin) {
      if (target.pathname === '/login/oauth/authorize') target.searchParams.set('login', githubLogin);
      return fetch(target, { redirect: 'manual' });
    }
    const jar = jars.get(target.host) ?? new Map<string, string>();
    jars.set(target.host, jar);
    const headers = new Headers(init.headers);
    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', target.origin);
    const res = await cloud.fetch(new Request(target, { ...init, headers, redirect: 'manual' }));
    for (const set of res.headers.getSetCookie()) {
      const [name, value = ''] = set.split(';')[0]!.split('=');
      if (set.includes('Max-Age=0') || !value) jar.delete(name!);
      else jar.set(name!, value);
    }
    return res;
  };
  /** Follows redirects; returns the last response and its URL. */
  const go = async (url: string, init: RequestInit = {}) => {
    let res = await send(url, init);
    let at = url;
    for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 10; hops++) {
      at = new URL(res.headers.get('location')!, at).href;
      res = await send(at);
    }
    return { res, url: at, html: await res.text() };
  };
  const post = (url: string, fields: Record<string, string>) =>
    go(url, { method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return { go, post };
}

/** A workspace owned by `email`; returns the owner's browser on it, signed in through a hand-off. */
async function workspace(cloud: Cloud, slug: string, email = 'olivia@acme.test') {
  const tenant = cloud.provision({ slug, name: slug[0]!.toUpperCase() + slug.slice(1) }, { email, name: 'Olivia' });
  const owner = browser(cloud);
  await owner.go(cloud.handoffUrl(tenant, cloud.accounts.fromEmail(email)));
  return { tenant, owner, url: cloud.workspaceUrl(slug) };
}


describe('Cloud accounts', () => {
  test('GitHub sign-in goes straight into the workspace where your email is confirmed', async () => {
    const { cloud } = makeCloud();
    const { url } = await workspace(cloud, 'acme');
    const me = browser(cloud);

    // The owner's email comes from a Cloud account (or an operator), so it counts as confirmed from the start.
    const opened = await me.go(`${CONTROL}/auth/github`);
    expect(opened.url).toBe(`${url}/admin`);
    expect(opened.html).toContain('Olivia · owner');
    // Matched by email, so GitHub is linked in the workspace too.
    expect(cloud.accounts.memberships(cloud.accounts.findByEmail('olivia@acme.test')!)).toHaveLength(1);
  });

  test('an operator makes someone owner before they ever signed in, next to the existing owner', async () => {
    const { cloud } = makeCloud();
    const { tenant, url } = await workspace(cloud, 'acme', 'someone@else.test');
    expect(cloud.makeOwner(tenant, 'olivia@acme.test')).toBeNull();
    const me = browser(cloud);
    expect((await me.go(`${CONTROL}/auth/github`)).url).toBe(`${url}/admin`);
    expect((await me.go(`${CONTROL}/workspaces`)).html).toContain('acme.parley.test · owner');
    expect(cloud.workspaceRepo(tenant).findActiveUserByEmail('someone@else.test')!.role).toBe('owner');
  });

  test('making someone owner confirms an unconfirmed email, and keeps or restores their account', async () => {
    const { cloud } = makeCloud();
    const { tenant } = await workspace(cloud, 'acme', 'someone@else.test');
    const repo = cloud.workspaceRepo(tenant);
    const olivia = repo.createUser({ email: 'olivia@acme.test', name: 'Olivia', passwordHash: '', role: 'member' });
    const me = browser(cloud);
    await me.go(`${CONTROL}/auth/github`);
    expect((await me.go(`${CONTROL}/open/${tenant.id}`)).res.status).toBe(403);

    expect(cloud.makeOwner(tenant, 'Olivia@acme.test')).toBe('member');
    expect((await me.go(`${CONTROL}/open/${tenant.id}`)).res.status).toBe(200);
    expect(cloud.makeOwner(tenant, 'olivia@acme.test')).toBe('owner');
    expect(repo.findActiveUserByEmail('olivia@acme.test')).toMatchObject({ id: olivia.id, role: 'owner', emailVerified: true });

    const mia = repo.createUser({ email: 'mia@acme.test', name: 'Mia', passwordHash: '', role: 'member' });
    repo.removeUser(mia.id);
    expect(cloud.makeOwner(tenant, 'mia@acme.test')).toBeNull();
    expect(repo.findActiveUserByEmail('mia@acme.test')).toMatchObject({ id: mia.id, role: 'owner' });
  });

  test('opening a workspace you are not in: the workspace says so', async () => {
    const { cloud } = makeCloud();
    const { tenant } = await workspace(cloud, 'acme', 'someone@else.test');
    const me = browser(cloud);
    await me.go(`${CONTROL}/auth/github`);
    expect((await me.go(`${CONTROL}/workspaces`)).html).not.toContain('Acme');
    const res = await me.go(`${CONTROL}/open/${tenant.id}`);
    expect(res.res.status).toBe(403);
    expect(res.html).toContain('No account here');
  });

  test('a teammate joins with GitHub from the invite page; the invited address stays', async () => {
    const { cloud } = makeCloud();
    const { url, owner } = await workspace(cloud, 'acme');
    const invited = await owner.post(`${url}/admin/invites`, { role: 'member', email: 'mia@acme.test' });
    const inviteUrl = /(https:\/\/acme\.parley\.test\/invite\/[\w-]+)/.exec(invited.html)![1]!;

    const mia = browser(cloud, 'mia-dev');
    const page = await mia.go(inviteUrl);
    const join = /href="(https:\/\/cloud\.parley\.test\/auth\/github\?[^"]+)"/.exec(page.html)![1]!.replaceAll('&amp;', '&');
    const joined = await mia.go(join);
    expect(joined.url).toBe(`${url}/admin?welcome=1`);
    expect(joined.html).toContain('Welcome, Mia.');
    // Mia's GitHub account is linked there, so Cloud lists the workspace for her.
    expect((await mia.go(`${CONTROL}/workspaces`)).html).toContain('acme.parley.test · member');
  });

  test('signing in on a workspace without a matching account says so', async () => {
    const { cloud } = makeCloud();
    const { url } = await workspace(cloud, 'acme', 'someone@else.test');
    const stranger = browser(cloud);
    const login = await stranger.go(`${url}/login`);
    expect(login.url).toStartWith(`${CONTROL}/login?workspace=`);
    expect(login.html).toContain('<meta name="robots" content="noindex"');
    const start = /href="([^"]*\/auth\/github\?[^"]+)"/.exec(login.html)![1]!.replaceAll('&amp;', '&');
    const res = await stranger.go(new URL(start, CONTROL).href);
    expect(res.res.status).toBe(403);
    expect(res.html).toContain('no account for GitHub account olivia-dev');
  });

  test('an emailed link signs in; opening it alone does nothing', async () => {
    const { cloud, mails } = makeCloud({ github: false });
    const { url, owner } = await workspace(cloud, 'acme');
    const me = browser(cloud);
    expect((await me.go(`${CONTROL}/login`)).html).not.toContain('Continue with GitHub');
    expect((await me.post(`${CONTROL}/login/email`, { email: 'Olivia@acme.test', next: '/' })).html).toContain('sent a sign-in link to olivia@acme.test');
    const link = /(https:\/\/cloud\.parley\.test\/login\/link\?token=\S+)/.exec(mails.at(-1)!.text)![1]!;
    expect((await me.go(link)).html).toContain('One click and you&#39;re in');
    expect((await me.go(`${CONTROL}/`)).url).toBe(`${CONTROL}/login`);
    const token = new URL(link).searchParams.get('token')!;
    expect((await me.post(`${CONTROL}/login/link`, { token })).url).toBe(`${url}/admin`);
    expect((await me.post(`${CONTROL}/login/link`, { token })).res.status).toBe(404);
  });

  test('removing a member removes the workspace from their list', async () => {
    const { cloud } = makeCloud();
    const { url, owner, tenant } = await workspace(cloud, 'acme');
    const invited = await owner.post(`${url}/admin/invites`, { role: 'member' });
    const inviteUrl = /(https:\/\/acme\.parley\.test\/invite\/[\w-]+)/.exec(invited.html)![1]!;
    const mia = browser(cloud, 'mia-dev');
    await mia.go(`${CONTROL}/auth/github?${new URLSearchParams({ workspace: tenant.id, next: new URL(inviteUrl).pathname })}`);
    const account = cloud.accounts.findByEmail('mia@acme.test')!;
    expect(cloud.accounts.memberships(account)).toHaveLength(1);
    const miaUser = cloud.accounts.memberships(account)[0]!.userId;
    await owner.post(`${url}/admin/members/${miaUser}`, { action: 'remove', confirm: 'yes' });
    expect(cloud.accounts.memberships(account)).toHaveLength(0);
  });
});

describe('renaming a workspace', () => {
  test('the old address keeps serving script, API and sign-in; admin visits move to the new one', async () => {
    const { cloud, mails } = makeCloud();
    const { url, owner, tenant } = await workspace(cloud, 'acme');
    const me = browser(cloud);
    await me.go(`${CONTROL}/auth/github`);
    const address = `${CONTROL}/workspaces/${tenant.id}/address`;
    expect((await me.go(address)).html).toContain('acme.parley.test keeps working');
    const saved = await me.post(address, { name: 'Acme Inc.', slug: 'acme-inc' });
    expect(saved.url).toBe('https://acme-inc.parley.test/admin/settings');
    expect(saved.html).toContain('Acme Inc. · acme-inc.parley.test');
    expect(cloud.control.findById(tenant.id)!.slug).toBe('acme-inc');

    // Old address: health and API answer, the admin page redirects, sign-in works there (the popup needs that).
    expect((await cloud.fetch(new Request('https://acme.parley.test/health'))).status).toBe(200);
    const admin = await cloud.fetch(new Request('https://acme.parley.test/admin', { headers: { 'sec-fetch-mode': 'navigate' } }));
    expect(admin.headers.get('location')).toBe('https://acme-inc.parley.test/admin');
    const visitor = browser(cloud);
    const handoff = new URL(cloud.handoffUrl(cloud.control.findById(tenant.id)!, cloud.accounts.fromEmail('olivia@acme.test'), '/connect?x=1'));
    const login = await visitor.go(`https://acme.parley.test${handoff.pathname}${handoff.search}`);
    expect(login.url).toStartWith('https://acme.parley.test/connect');
    // A form posted from the old address passes the CSRF check; one from another site still fails it.
    const form = { method: 'POST', body: 'action=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } };
    const fromAlias = await cloud.fetch(new Request('https://acme.parley.test/logout', { ...form, headers: { ...form.headers, origin: 'https://acme.parley.test' } }));
    expect(fromAlias.status).toBe(200);
    const forged = await cloud.fetch(new Request('https://acme.parley.test/logout', { ...form, headers: { ...form.headers, origin: 'https://evil.test' } }));
    expect(forged.status).toBe(403);

    // Nobody else can take the old address; the owner can take it back.
    expect(() => cloud.provision({ slug: 'acme', name: 'Squatter' }, { email: 'owner@example.com' })).toThrow('already exists');
    expect(cloud.control.freeSlug('acme')).toBe('acme-2');
    expect((await me.post(address, { name: 'Acme', slug: 'acme' })).res.status).toBe(200);
    expect(cloud.control.findById(tenant.id)!.slug).toBe('acme');
    expect(cloud.control.aliasOf('acme-inc')!.id).toBe(tenant.id);
  });

  test('only the owner changes the address, and only to a free one', async () => {
    const { cloud, mails } = makeCloud();
    const { url, owner, tenant } = await workspace(cloud, 'acme');
    await workspace(cloud, 'globex', 'someone@else.test');
    const me = browser(cloud);
    await me.go(`${CONTROL}/auth/github`);
    const taken = await me.post(`${CONTROL}/workspaces/${tenant.id}/address`, { name: 'Acme', slug: 'globex' });
    expect(taken.res.status).toBe(400);
    expect(taken.html).toContain('globex is already taken');
    expect((await me.post(`${CONTROL}/workspaces/${tenant.id}/address`, { name: 'Acme', slug: 'mcp' })).html).toContain('reserved');

    const invited = await owner.post(`${url}/admin/invites`, { role: 'admin' });
    const inviteUrl = /(https:\/\/acme\.parley\.test\/invite\/[\w-]+)/.exec(invited.html)![1]!;
    const mia = browser(cloud, 'mia-dev');
    await mia.go(`${CONTROL}/auth/github?${new URLSearchParams({ workspace: tenant.id, next: new URL(inviteUrl).pathname })}`);
    expect((await mia.go(`${CONTROL}/workspaces/${tenant.id}/address`)).res.status).toBe(403);
  });
});

describe('review account', () => {
  const env = { REVIEW_EMAIL: 'review@parley.test', REVIEW_PASSWORD: 'correct-horse-battery-staple' };

  test('signs in with its password, reached by typing its address on the normal page, and keeps where it was going', async () => {
    const { cloud, mails } = makeCloud({ env });
    const reviewer = browser(cloud);
    const asked = await reviewer.post(`${CONTROL}/login/email`, { email: 'Review@parley.test', next: '/workspaces' });
    expect(asked.url).toBe(`${CONTROL}/login/review?next=%2Fworkspaces`);
    expect(mails).toHaveLength(0);

    const wrong = await reviewer.post(`${CONTROL}/login/review`, { password: 'nope', next: '/workspaces' });
    expect(wrong.res.status).toBe(401);
    expect((await reviewer.go(`${CONTROL}/workspaces`)).url).toContain('/login');

    const right = await reviewer.post(`${CONTROL}/login/review`, { password: env.REVIEW_PASSWORD, next: '/workspaces' });
    expect(right.url).toBe(`${CONTROL}/workspaces`);
    expect(right.html).toContain('review@parley.test');
  });

  test('blocks guessing, and never sends people elsewhere', async () => {
    const { cloud } = makeCloud({ env });
    const visitor = browser(cloud);
    const away = await visitor.go(`${CONTROL}/login/review?next=//evil.example`);
    expect(away.html).not.toContain('evil.example');
    for (let i = 0; i < 10; i++) await visitor.post(`${CONTROL}/login/review`, { password: `guess-${i}` });
    expect((await visitor.post(`${CONTROL}/login/review`, { password: env.REVIEW_PASSWORD })).res.status).toBe(429);
  });

  test('is off unless both variables are set, with a long password', async () => {
    const { cloud } = makeCloud();
    expect((await browser(cloud).go(`${CONTROL}/login/review`)).res.status).toBe(404);
    expect((await browser(cloud).post(`${CONTROL}/login/review`, { password: 'x' })).res.status).toBe(404);
    expect(() => loadCloudConfig({ REVIEW_EMAIL: 'review@parley.test' })).toThrow('both');
    expect(() => loadCloudConfig({ ...env, REVIEW_PASSWORD: 'short' })).toThrow('20');
  });
});
