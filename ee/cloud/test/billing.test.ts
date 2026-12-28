import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCOUNT_COOKIE } from '../src/account-routes';
import { Cloud } from '../src/cloud';
import { loadCloudConfig } from '../src/config';
import type { Mail } from '../src/mailer';
import { signWebhook, verifyWebhook, type PolarSubscription } from '../src/polar';

const DOMAIN = 'parley.test';
const CONTROL = `https://cloud.${DOMAIN}`;
const SECRET = `whsec_${Buffer.from('a test secret of thirty-two bytes').toString('base64')}`;
const PRODUCTS = { team: '11111111-1111-4111-8111-111111111111' };
const POLAR_ENV = {
  POLAR_ACCESS_TOKEN: 'polar_test_token',
  POLAR_WEBHOOK_SECRET: SECRET,
  POLAR_PRODUCT_TEAM: PRODUCTS.team,
  POLAR_SERVER: 'sandbox',
};

const clouds: Cloud[] = [];
afterEach(() => {
  for (const cloud of clouds.splice(0)) cloud.close();
});

function setup(options: { env?: Record<string, string>; polarDown?: boolean; mailDown?: boolean; dataDir?: string } = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'openparley-billing-'));
  const config = { ...loadCloudConfig({ CLOUD_DOMAIN: DOMAIN, DATA_DIR: dataDir, ...POLAR_ENV, ...options.env }), overlayDir: '/nonexistent' };
  const mails: Mail[] = [];
  const checkouts: Array<{ url: string; auth: string | null; body: any }> = [];
  const sessions: string[] = [];
  const customers = new Map<string, { id: string; email: string; name: string; metadata: Record<string, string> }>();
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (options.polarDown) return new Response('down', { status: 503 });
    if (url.includes('/v1/customers/') && init?.method === 'GET') {
      const email = new URL(url).searchParams.get('email');
      return Response.json({ items: [...customers.values()].filter((c) => c.email === email) });
    }
    const body = JSON.parse(String(init?.body));
    if (url.endsWith('/v1/customers/')) {
      if (customers.has(body.email)) return Response.json({ detail: 'exists' }, { status: 422 });
      const customer = { id: `cust-${customers.size + 1}`, ...body };
      customers.set(body.email, customer);
      return Response.json(customer, { status: 201 });
    }
    if (url.endsWith('/v1/customer-sessions/')) {
      sessions.push(body.customer_id);
      return Response.json({ customer_portal_url: `https://sandbox.polar.sh/openparley/portal?session=${sessions.length}` });
    }
    checkouts.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
    return Response.json({ id: `checkout-${checkouts.length}`, url: `https://sandbox.polar.sh/checkout/${checkouts.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  }) as typeof fetch;
  const send = async (mail: Mail) => {
    if (options.mailDown) throw new Error('mail is down');
    mails.push(mail);
  };
  const cloud = new Cloud(config, { mailer: { send }, fetch: fakeFetch });
  clouds.push(cloud);
  return { cloud, config, mails, checkouts, sessions, customers, dataDir };
}

/** A browser on cloud.<domain>, signed in to the Cloud account `as` (null: nobody). Keeps its cookies, sends same-origin form posts. */
function browser(cloud: Cloud, as: string | null = 'olivia@acme.test') {
  const jar = new Map<string, string>();
  if (as) jar.set(ACCOUNT_COOKIE, cloud.accounts.createSession(cloud.accounts.fromEmail(as).id));
  const request = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const control = new URL(url).host === `cloud.${DOMAIN}`;
    if (control && jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', new URL(url).origin);
    const res = await cloud.fetch(new Request(url, { ...init, headers, redirect: 'manual' }));
    for (const set of control ? res.headers.getSetCookie() : []) {
      const [name, value = ''] = set.split(';')[0]!.split('=');
      if (set.includes('Max-Age=0') || !value) jar.delete(name!);
      else jar.set(name!, value);
    }
    return res;
  };
  const post = (url: string, fields: Record<string, string>) =>
    request(url, { method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return { request, post };
}

let deliveries = 0;
async function webhook(cloud: Cloud, type: string, data: unknown, options: { id?: string; secret?: string; at?: number; body?: string } = {}) {
  const id = options.id ?? `msg_${++deliveries}`;
  const timestamp = Math.floor((options.at ?? Date.now()) / 1000);
  const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
  return cloud.fetch(
    new Request(`${CONTROL}/webhooks/polar`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signWebhook(options.secret ?? SECRET, id, timestamp, body),
      },
      body: options.body ?? body,
    }),
  );
}

const T0 = Date.parse('2026-11-01T10:00:00Z');
function subscription(workspace: string, overrides: Partial<PolarSubscription> & { at?: number } = {}): PolarSubscription {
  const { at = T0, ...rest } = overrides;
  return {
    id: 'sub-1',
    status: 'active',
    created_at: new Date(T0).toISOString(),
    modified_at: new Date(at).toISOString(),
    customer_id: 'cust-1',
    product_id: PRODUCTS.team,
    metadata: { workspace },
    customer: { email: 'olivia@acme.test' },
    ...rest,
  };
}

/** A free workspace at acme.<domain>, owned by olivia@acme.test, and her browser on Cloud. */
function freeWorkspace(ctx = setup({ env: { SUPPORT_EMAIL: 'help@parley.test' } })) {
  const { id } = ctx.cloud.provision({ slug: 'acme', name: 'Acme', plan: 'free', maxMembers: 2, billingEmail: 'olivia@acme.test' }, { email: 'olivia@acme.test' });
  const acme = () => ctx.cloud.control.findById(id)!;
  return { ...ctx, id, acme, plan: () => acme().plan, page: `${CONTROL}/workspaces/${id}`, b: browser(ctx.cloud) };
}

describe('webhook signatures', () => {
  test('accepts Polar-signed events and rejects everything else', async () => {
    const { cloud } = setup();
    expect((await webhook(cloud, 'order.paid', { id: 'o1' })).status).toBe(202);
    expect((await webhook(cloud, 'order.paid', { id: 'o1' }, { secret: 'whsec_c29tZXRoaW5nIGVsc2U=' })).status).toBe(403);
    expect((await webhook(cloud, 'order.paid', { id: 'o1' }, { body: JSON.stringify({ type: 'order.paid', data: { id: 'forged' } }) })).status).toBe(403);
    expect((await webhook(cloud, 'order.paid', { id: 'o1' }, { at: Date.now() - 10 * 60_000 })).status).toBe(403);
    const unsigned = await cloud.fetch(new Request(`${CONTROL}/webhooks/polar`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }));
    expect(unsigned.status).toBe(403);
  });

  test('also accepts secrets created before Standard Webhooks (keyed with the raw string)', () => {
    const body = JSON.stringify({ type: 'order.paid', timestamp: '', data: {} });
    const now = Date.now();
    const ts = Math.floor(now / 1000);
    const { createHmac } = require('node:crypto') as typeof import('node:crypto');
    const legacy = `v1,${createHmac('sha256', Buffer.from(SECRET, 'utf8')).update(`m1.${ts}.${body}`).digest('base64')}`;
    const headers = new Headers({ 'webhook-id': 'm1', 'webhook-timestamp': String(ts), 'webhook-signature': `v1,bogus ${legacy}` });
    expect(verifyWebhook(body, headers, SECRET, now).type).toBe('order.paid');
  });

  test('without Polar configured there is no webhook endpoint, and workspaces are free', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'openparley-billing-'));
    const cloud = new Cloud({ ...loadCloudConfig({ CLOUD_DOMAIN: DOMAIN, DATA_DIR: dataDir }), overlayDir: '/nonexistent' });
    clouds.push(cloud);
    expect((await cloud.fetch(new Request(`${CONTROL}/webhooks/polar`, { method: 'POST', body: '{}' }))).status).toBe(404);
    const b = browser(cloud);
    await b.request(`${CONTROL}/`);
    const tenant = cloud.control.find('olivia')!;
    expect(tenant.plan).toBe('free');
    const page = await (await b.request(`${CONTROL}/workspaces/${tenant.id}`)).text();
    expect(page).toContain('olivia is on Free');
    expect(page).not.toContain('Upgrade to Team');
    expect((await b.post(`${CONTROL}/workspaces/${tenant.id}/upgrade`, {})).headers.get('location')).toBe(`${CONTROL}/workspaces/${tenant.id}`);
  });
});

describe('starting a workspace', () => {
  test('the first sign-in makes a free workspace named after you, and opens it', async () => {
    const { cloud, customers, checkouts, mails } = setup();
    const b = browser(cloud);
    const res = await b.request(`${CONTROL}/`);
    expect(new URL(res.headers.get('location')!).host).toBe(`olivia.${DOMAIN}`);
    const tenant = cloud.control.find('olivia')!;
    expect(tenant).toMatchObject({ name: 'olivia', plan: 'free', maxMembers: 2, maxThreads: null, maxProjects: null, billingEmail: 'olivia@acme.test', polarSubscriptionId: null });
    const landed = await cloud.fetch(new Request(res.headers.get('location')!, { redirect: 'manual' }));
    expect(landed.headers.get('location')).toBe('/admin');
    // Polar hears about it in the background.
    await Bun.sleep(1);
    expect(customers.get('olivia@acme.test')).toMatchObject({ name: 'olivia', metadata: { workspace: tenant.id } });
    expect(cloud.control.find('olivia')!.polarCustomerId).toBe('cust-1');
    expect(checkouts).toHaveLength(0);
    expect(mails).toHaveLength(0);
    // The next visit opens the same one.
    expect((await b.request(`${CONTROL}/`)).headers.get('location')).toBe(`/open/${tenant.id}`);
    expect(cloud.stats().workspaces).toBe(1);
  });

  test('taken, old and reserved addresses get a suffix', async () => {
    const { cloud } = setup();
    cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    cloud.control.rename(cloud.control.find('acme')!.id, 'acme-inc');
    expect(cloud.control.freeSlug('Acme')).toBe('acme-2');
    expect(cloud.control.freeSlug('MCP')).toBe('mcp-2');
    expect(cloud.control.freeSlug('')).toBe('workspace');
  });

  test("Polar being down doesn't get in the way", async () => {
    const { cloud } = setup({ polarDown: true });
    await browser(cloud).request(`${CONTROL}/`);
    await Bun.sleep(1);
    expect(cloud.control.find('olivia')).toMatchObject({ plan: 'free', polarCustomerId: null });
  });

  test('another one is a click on the workspaces page, and then you choose', async () => {
    const { cloud, customers } = setup();
    const b = browser(cloud);
    await b.request(`${CONTROL}/`);
    expect((await b.post(`${CONTROL}/workspaces`, {})).headers.get('location')).toStartWith(`https://olivia-2.${DOMAIN}/`);
    expect((await b.request(`${CONTROL}/`)).headers.get('location')).toBe('/workspaces');
    const list = await (await b.request(`${CONTROL}/workspaces`)).text();
    expect(list).toContain(`olivia.${DOMAIN} · owner`);
    expect(list).toContain(`olivia-2.${DOMAIN} · owner`);
    // Same person: Polar has one customer per email.
    await Bun.sleep(1);
    expect(customers.size).toBe(1);
    expect(cloud.control.find('olivia-2')!.polarCustomerId).toBe('cust-1');
  });

  test('the terms, DPA and privacy policy are linked before signing in, and in every workspace', async () => {
    const { cloud } = setup({ env: { SITE_URL: 'https://openparley.test/' } });
    const page = await (await browser(cloud, null).request(`${CONTROL}/login`)).text();
    expect(page).toContain('By continuing');
    for (const path of ['/terms', '/dpa', '/privacy', '/imprint']) expect(page).toContain(`href="https://openparley.test${path}"`);

    const acme = cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    const host = `https://acme.${DOMAIN}`;
    const handoff = await cloud.fetch(new Request(cloud.handoffUrl(acme, cloud.accounts.fromEmail('owner@example.com')), { redirect: 'manual' }));
    const cookie = handoff.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ');
    const made = await cloud.fetch(new Request(`${host}/admin/invites`, { method: 'POST', body: new URLSearchParams({ role: 'member' }), headers: { cookie, origin: host } }));
    const invite = /\/invite\/[\w-]+/.exec(await made.text())![0];
    expect(await (await cloud.fetch(new Request(host + invite))).text()).toContain('href="https://openparley.test/privacy"');
  });

  test('without SITE_URL (development) there are no legal links', async () => {
    const { cloud } = setup();
    expect(await (await browser(cloud, null).request(`${CONTROL}/login`)).text()).not.toContain('By continuing');
  });
});

describe('subscription lifecycle', () => {
  async function subscribed() {
    const ctx = freeWorkspace();
    await webhook(ctx.cloud, 'subscription.active', subscription(ctx.id));
    return ctx;
  }
  const health = async (cloud: Cloud) => (await cloud.fetch(new Request(`https://acme.${DOMAIN}/health`))).status;

  test('a redelivered event is processed once', async () => {
    const { cloud, mails, id } = freeWorkspace();
    const data = subscription(id);
    for (let i = 0; i < 3; i++) expect((await webhook(cloud, 'subscription.active', data, { id: 'msg_same' })).status).toBe(202);
    // Different deliveries describing the same active subscription don't email twice either.
    await webhook(cloud, 'subscription.updated', data);
    expect(mails).toHaveLength(1);
    expect(cloud.control.eventCount()).toBe(2);
  });

  test('cancel at period end keeps Team; when the subscription ends the workspace drops to Free and keeps working', async () => {
    const { cloud, id, plan, mails } = await subscribed();
    await webhook(cloud, 'subscription.canceled', subscription(id, { cancel_at_period_end: true, at: T0 + 1000 } as any));
    expect(plan()).toBe('team');
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 2000 }));
    expect(cloud.control.find('acme')).toMatchObject({ status: 'active', plan: 'free', maxMembers: 2, maxThreads: null, suspendedAt: null, polarSubscriptionId: 'sub-1' });
    expect(await health(cloud)).toBe(200);
    const mail = mails.at(-1)!;
    expect(mail).toMatchObject({ to: 'olivia@acme.test', replyTo: 'help@parley.test', subject: 'Your OpenParley workspace Acme is now on the free plan' });
    expect(mail.text).toContain('Nothing is deleted');
    expect(mail.text).toContain(`${CONTROL}/workspaces/${id}`);
    // Another event about the ended subscription doesn't email again.
    await webhook(cloud, 'subscription.updated', subscription(id, { status: 'canceled', at: T0 + 3000 }));
    expect(mails.filter((m) => m.subject.includes('free plan'))).toHaveLength(1);
  });

  test('past due stays on Team (Polar retries payment); unpaid drops to Free; paying again restores Team', async () => {
    const { cloud, id, plan, mails } = await subscribed();
    await webhook(cloud, 'subscription.past_due', subscription(id, { status: 'past_due', at: T0 + 1000 }));
    expect(plan()).toBe('team');
    await webhook(cloud, 'subscription.updated', subscription(id, { status: 'unpaid', at: T0 + 2000 }));
    expect(plan()).toBe('free');
    await webhook(cloud, 'subscription.updated', subscription(id, { status: 'active', at: T0 + 3000 }));
    expect(cloud.control.find('acme')).toMatchObject({ plan: 'team', maxThreads: null });
    expect(mails.at(-1)!.subject).toBe('Acme is now on OpenParley Team');
  });

  test('a subscription event applies the plan\'s limits', async () => {
    const { cloud, id } = await subscribed();
    // A paid plan lifts every limit it doesn't set, e.g. one an operator set by hand.
    cloud.control.update('acme', { maxThreads: 100, maxMembers: 3 });
    await webhook(cloud, 'subscription.updated', subscription(id, { at: T0 + 500 }));
    expect(cloud.control.find('acme')).toMatchObject({ plan: 'team', maxMembers: null, maxThreads: null });
    // An unknown product (e.g. a retired price) keeps the current limits.
    cloud.control.update('acme', { maxMembers: 3 });
    await webhook(cloud, 'subscription.updated', subscription(id, { product_id: 'something-else', at: T0 + 2000 }));
    expect(cloud.control.find('acme')).toMatchObject({ plan: 'team', maxMembers: 3 });
  });

  test('events arriving out of order never undo a newer state', async () => {
    const { cloud, id, plan } = await subscribed();
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 5000 }));
    await webhook(cloud, 'subscription.updated', subscription(id, { status: 'active', at: T0 + 4000 }));
    expect(plan()).toBe('free');
  });

  test('billing never lifts an operator\'s pause', async () => {
    const { cloud, id } = await subscribed();
    cloud.control.update('acme', { status: 'suspended' });
    await webhook(cloud, 'subscription.updated', subscription(id, { at: T0 + 1000 }));
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 2000 }));
    expect(cloud.control.find('acme')).toMatchObject({ status: 'suspended', plan: 'free' });
    expect(await health(cloud)).toBe(402);
  });

  test('a subscription that ended before its activation arrived never upgrades the workspace', async () => {
    const { cloud, id, plan } = freeWorkspace();
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 5000 }));
    await webhook(cloud, 'subscription.active', subscription(id, { at: T0 + 1000 }));
    expect(plan()).toBe('free');
  });

  test('a subscription that names no workspace is left for an operator', async () => {
    const { cloud, mails, plan } = freeWorkspace();
    expect((await webhook(cloud, 'subscription.active', subscription('unknown'))).status).toBe(202);
    expect(plan()).toBe('free');
    expect(mails).toHaveLength(0);
  });
});

describe('after a subscription ends', () => {
  async function ended(polarStatus: PolarSubscription['status'] = 'canceled') {
    const ctx = freeWorkspace();
    await webhook(ctx.cloud, 'subscription.active', subscription(ctx.id));
    await webhook(ctx.cloud, 'subscription.updated', subscription(ctx.id, { status: polarStatus, at: T0 + 1000 }));
    expect(ctx.plan()).toBe('free');
    return ctx;
  }

  test('the owner upgrades again as the same Polar customer; the old subscription no longer matters', async () => {
    const { cloud, b, mails, checkouts, id, page, acme, plan } = await ended();
    const html = await (await b.request(page)).text();
    expect(html).toContain('Acme is on Free');
    expect(html).toContain('Team subscription has ended');
    // It had a subscription already, so no second free trial.
    expect(html).toContain('Team</strong>, $19 a month');

    expect((await b.post(`${page}/upgrade`, {})).status).toBe(303);
    expect(checkouts[0]!.body).toEqual({
      products: [PRODUCTS.team],
      customer_id: 'cust-1',
      success_url: `${page}?upgrading=1`,
      return_url: page,
      metadata: { workspace: id },
      allow_trial: false,
    });

    await webhook(cloud, 'subscription.active', subscription(id, { id: 'sub-2', at: T0 + 5000 }));
    expect(acme()).toMatchObject({ status: 'active', plan: 'team', maxThreads: null, polarSubscriptionId: 'sub-2' });
    expect(mails.at(-1)!.subject).toBe('Acme is now on OpenParley Team');

    // Late news about the old subscription no longer affects the workspace.
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 9000 }));
    expect(plan()).toBe('team');
    // A paid workspace has nothing to upgrade.
    expect((await b.post(`${page}/upgrade`, {})).headers.get('location')).toBe(page);
    expect(checkouts).toHaveLength(1);
  });

  test('a paused (not ended) Polar subscription is resumed in the customer portal', async () => {
    const { b, sessions, checkouts, page } = await ended('paused');
    const html = await (await b.request(page)).text();
    expect(html).toContain('Resume in the billing portal');
    expect(html).not.toContain('Upgrade to Team');
    await b.post(`${page}/upgrade`, {});
    expect(checkouts).toHaveLength(0);
    expect((await b.post(`${page}/billing`, {})).headers.get('location')).toBe('https://sandbox.polar.sh/openparley/portal?session=1');
    expect(sessions).toEqual(['cust-1']);
  });

  test('paying twice for one upgrade never moves the workspace off a live subscription', async () => {
    const { cloud, id, acme } = await ended();
    await webhook(cloud, 'subscription.active', subscription(id, { id: 'sub-2', at: T0 + 5000 }));
    await webhook(cloud, 'subscription.active', subscription(id, { id: 'sub-3', at: T0 + 6000 }));
    expect(acme().polarSubscriptionId).toBe('sub-2');
  });
});

describe('paused workspaces (operator only)', () => {
  const navigate = (cloud: Cloud, url: string, headers: Record<string, string> = { 'sec-fetch-mode': 'navigate' }) => cloud.fetch(new Request(url, { headers }));

  test('people go to its page on the control plane; scripts and API calls get 402; no payment is offered', async () => {
    const { cloud, mails, checkouts, b, page: url } = freeWorkspace();
    cloud.control.update('acme', { status: 'suspended' });
    for (const headers of [{ 'sec-fetch-mode': 'navigate' }, { accept: 'text/html,application/xhtml+xml' }] as Record<string, string>[]) {
      const res = await navigate(cloud, `https://acme.${DOMAIN}/admin`, headers);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(url);
    }
    expect((await navigate(cloud, `https://acme.${DOMAIN}/openparley.js`, { 'sec-fetch-mode': 'no-cors', accept: '*/*' })).status).toBe(402);
    expect((await navigate(cloud, `https://acme.${DOMAIN}/api/me`, { 'sec-fetch-mode': 'cors', accept: 'text/html' })).status).toBe(402);
    expect((await cloud.fetch(new Request(`https://acme.${DOMAIN}/login`, { method: 'POST', headers: { 'sec-fetch-mode': 'navigate' } }))).status).toBe(402);

    const page = await (await browser(cloud, null).request(url)).text();
    expect(page).toContain('Acme is paused');
    expect(page).toContain('help@parley.test');
    expect((await b.post(`${url}/upgrade`, {})).headers.get('location')).toBe(url);
    expect(checkouts).toHaveLength(0);
    expect(mails).toHaveLength(0);
  });
});

describe('the plan page', () => {
  test('offers Team with a trial; the owner pays and the member limit is lifted', async () => {
    const { cloud, b, mails, checkouts, id, page, acme } = freeWorkspace();
    const html = await (await b.request(page)).text();
    expect(html).toContain('Free is for you and one teammate');
    expect(html).toContain('free for 31 days, then $19 a month');

    const res = await b.post(`${page}/upgrade`, {});
    expect(res.headers.get('location')).toBe('https://sandbox.polar.sh/checkout/1');
    expect(checkouts[0]).toMatchObject({ url: 'https://sandbox-api.polar.sh/v1/checkouts/', auth: 'Bearer polar_test_token' });
    // A first upgrade keeps the product's trial (no allow_trial override).
    expect(checkouts[0]!.body).toEqual({ products: [PRODUCTS.team], customer_email: 'olivia@acme.test', success_url: `${page}?upgrading=1`, return_url: page, metadata: { workspace: id } });

    // Back from Polar before the webhook has arrived: the page waits, and an unpaid checkout changes nothing.
    await webhook(cloud, 'subscription.created', subscription(id, { status: 'incomplete' }));
    expect(await (await b.request(`${page}?upgrading=1`)).text()).toContain('http-equiv="refresh"');

    // Polar reports a subscription in its trial as `trialing`: that's paid as far as the workspace goes.
    await webhook(cloud, 'subscription.updated', subscription(id, { status: 'trialing', at: T0 + 1 }));
    expect(acme()).toMatchObject({ status: 'active', plan: 'team', maxMembers: null, polarSubscriptionId: 'sub-1' });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'olivia@acme.test', subject: 'Acme is now on OpenParley Team' });
    expect(mails[0]!.text).toContain(page);
    expect(await (await b.request(`${page}?upgrading=1`)).text()).toContain('Acme is on Team');
    expect((await b.post(`${page}/billing`, {})).headers.get('location')).toContain('/portal?session=1');
  });

  test('a failed checkout says so', async () => {
    const { b, page } = freeWorkspace(setup({ polarDown: true }));
    const res = await b.post(`${page}/upgrade`, {});
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('reach our payment provider');
  });

  test('only owners see it; another owner never gets into the payer\'s Polar account', async () => {
    const { cloud, page, id, checkouts, sessions, acme } = freeWorkspace();
    await webhook(cloud, 'subscription.active', subscription(id));
    const nobody = await browser(cloud, null).request(page);
    expect(nobody.headers.get('location')).toBe(`/login?${new URLSearchParams({ next: `/workspaces/${id}` })}`);
    const stranger = browser(cloud, 'x@x.test');
    expect((await stranger.request(page)).status).toBe(403);
    for (const path of ['upgrade', 'billing', 'address']) expect((await stranger.post(`${page}/${path}`, { name: 'X', slug: 'x' })).status).toBe(403);

    cloud.makeOwner(acme(), 'mia@acme.test');
    const mia = browser(cloud, 'mia@acme.test');
    expect(await (await mia.request(page)).text()).toContain('olivia@acme.test handles billing');
    expect((await mia.post(`${page}/billing`, {})).headers.get('location')).toBe(page);
    expect(sessions).toHaveLength(0);
    await webhook(cloud, 'subscription.revoked', subscription(id, { status: 'canceled', at: T0 + 1000 }));
    await mia.post(`${page}/upgrade`, {});
    expect(checkouts[0]!.body).toMatchObject({ customer_email: 'mia@acme.test' });
    expect(checkouts[0]!.body.customer_id).toBeUndefined();
  });

  test('the workspace\'s own admin page links to its plan page', async () => {
    const { cloud, b, id, page } = freeWorkspace();
    const open = await b.request(`${CONTROL}/open/${id}`);
    const landed = await cloud.fetch(new Request(open.headers.get('location')!, { redirect: 'manual' }));
    const cookie = landed.headers.get('set-cookie')!.split(';')[0]!;
    const workspace = (path: string, init: RequestInit = {}) =>
      cloud.fetch(new Request(`https://acme.${DOMAIN}${path}`, { ...init, headers: { cookie, origin: `https://acme.${DOMAIN}`, ...init.headers } }));
    // Free has room for one teammate: the invite form is there.
    expect(await (await workspace('/admin?show=all')).text()).toContain('action="/admin/invites"');
    await workspace('/admin/invites', { method: 'POST', body: new URLSearchParams({ role: 'member' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const full = await (await workspace('/admin?show=all')).text();
    expect(full).toContain('All 2 seats are in use, counting pending invites.');
    expect(full).toContain(`<a href="${page}">Add more seats</a>`);
    const settings = await (await workspace('/admin/settings')).text();
    expect(settings).toContain('Acme · acme.parley.test');
    expect(settings).toContain('See Team, $19 a month');
    expect(settings).toContain(`${page}/address`);
  });
});

describe('client IP', () => {
  test('workspaces see the real client IP, so one visitor can’t lock out everyone', async () => {
    const { cloud } = setup();
    cloud.provision({ slug: 'acme', name: 'Acme' }, { email: 'owner@example.com' });
    const from = (address: string) => ({ requestIP: () => ({ address, family: 'IPv4', port: 1 }) });
    // Agent registrations are limited per IP; behind Cloud's router that has to be the visitor's IP.
    const register = (address: string) =>
      cloud.fetch(
        new Request(`https://acme.${DOMAIN}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: 'Agent', redirect_uris: ['http://127.0.0.1:9999/callback'] }),
        }),
        from(address),
      );
    for (let i = 0; i < 30; i++) expect((await register('203.0.113.1')).status).toBe(201);
    expect((await register('203.0.113.1')).status).toBe(429);
    expect((await register('198.51.100.7')).status).toBe(201);
  });
});
