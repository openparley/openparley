import { describe, expect, test } from 'bun:test';
import type { Mail } from '../src/mail';
import { PUBLIC_URL, SETUP_TOKEN, SITE, codeIn, harness } from './harness';

describe('first-run setup', () => {
  test('requires the setup token and only works once', async () => {
    const { browser, repo } = harness();
    const b = browser();
    expect((await b.request('/setup')).status).toBe(403);
    expect((await b.request(`/setup?token=${SETUP_TOKEN}`)).status).toBe(200);
    expect((await b.post('/setup', { token: 'wrong', name: 'X', email: 'x@example.com', password: 'long enough pw' })).status).toBe(403);

    const res = await b.post('/setup', { token: SETUP_TOKEN, name: 'Olivia', email: 'Olivia@Example.com', password: 'long enough pw' });
    expect(res.status).toBe(302);
    expect(repo.listActiveUsers().map((u) => [u.email, u.role])).toEqual([['olivia@example.com', 'owner']]);

    const again = await browser().post('/setup', { token: SETUP_TOKEN, name: 'Mallory', email: 'm@example.com', password: 'long enough pw' });
    expect(again.headers.get('location')).toBe('/login');
    expect(repo.listActiveUsers()).toHaveLength(1);
  });

  test('rejects weak passwords with a readable message', async () => {
    const { browser } = harness();
    const res = await browser().post('/setup', { token: SETUP_TOKEN, name: 'O', email: 'o@example.com', password: 'short' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('at least 10 characters');
  });
});

describe('sign in', () => {
  test('PRIVACY_URL is linked where people sign in or create an account', async () => {
    const { browser, owner } = harness({ env: { PRIVACY_URL: 'https://host.test/privacy' } });
    expect(await (await browser().request(`/setup?token=${SETUP_TOKEN}`)).text()).toContain('href="https://host.test/privacy"');
    await owner();
    expect(await (await browser().request('/login')).text()).toContain('href="https://host.test/privacy"');

    const plain = harness();
    await plain.owner();
    expect(await (await plain.browser().request('/login')).text()).not.toContain('privacy');
  });

  test('wrong passwords fail and attempts are rate limited', async () => {
    const { owner, browser } = harness();
    await owner();
    const b = browser();
    expect((await b.post('/login', { email: 'olivia@example.com', password: 'nope nope nope' })).status).toBe(401);
    for (let i = 0; i < 9; i++) await b.post('/login', { email: 'olivia@example.com', password: 'nope nope nope' });
    expect((await b.post('/login', { email: 'olivia@example.com', password: 'correct horse battery' })).status).toBe(429);
  });

  test('redirects only to local paths after login', async () => {
    const { owner, browser } = harness();
    await owner();
    const res = await browser().post('/login', { email: 'olivia@example.com', password: 'correct horse battery', next: '//evil.test/' });
    expect(res.headers.get('location')).toBe('/admin');
  });

  test('cross-site form posts are rejected', async () => {
    const { owner, browser } = harness();
    await owner();
    const res = await browser().post('/login', { email: 'olivia@example.com', password: 'correct horse battery' }, { origin: 'https://evil.test' });
    expect(res.status).toBe(403);
  });
});

describe('signing in on a site', () => {
  const connect = (project: string, origin: string, back = `${origin}/`) => `/connect?${new URLSearchParams({ project, origin, return: back })}`;
  const exchange = (app: ReturnType<typeof harness>['app'], code: string, origin: string) =>
    app.request(`${PUBLIC_URL}/api/auth/exchange`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });

  test('only signs in on origins registered on the project, and only back to that origin', async () => {
    const { owner } = harness();
    const { b, project } = await owner();
    expect((await b.request(connect('nope', SITE))).status).toBe(404);
    const denied = await b.request(connect(project.id, 'https://evil.test'));
    expect(denied.status).toBe(403);
    expect(codeIn(await denied.text())).toBeUndefined();
    for (const bad of ['', 'null', 'https://*.evil.test', 'https://evil.test/path']) {
      expect((await b.request(`/connect?project=${project.id}&origin=${encodeURIComponent(bad)}`)).status).toBe(400);
    }
    // The way back must be on the site that asked.
    expect((await b.request(connect(project.id, SITE, 'https://evil.test/'))).status).toBe(400);
  });

  test('goes back to the exact page, thread link included, with a code only that site can use, once', async () => {
    const { owner, app } = harness();
    const { b, project } = await owner();
    const res = await b.request(connect(project.id, SITE, `${SITE}/pricing?tab=2#parley=t.abc`));
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain(`content="0;url=${SITE}/pricing?tab=2#parley=t.abc&amp;openparley-code=`);
    const code = codeIn(html)!;

    expect((await exchange(app, code, 'https://evil.test')).status).toBe(400);
    // Tried from the wrong origin, the code is spent: a stolen code is only good for one guess.
    expect((await exchange(app, code, SITE)).status).toBe(400);
    const fresh = codeIn(await (await b.request(connect(project.id, SITE))).text())!;
    const ok = await exchange(app, fresh, SITE);
    expect(ok.status).toBe(200);
    const { token } = (await ok.json()) as { token: string };
    expect((await app.request(`${PUBLIC_URL}/api/me`, { headers: { authorization: `Bearer ${token}`, origin: SITE } })).status).toBe(200);
    expect((await exchange(app, fresh, SITE)).status).toBe(400);
  });

  test('codes expire after a minute', async () => {
    const { owner, app } = harness();
    const { b, project } = await owner();
    const code = codeIn(await (await b.request(connect(project.id, SITE))).text())!;
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      expect((await exchange(app, code, SITE)).status).toBe(400);
    } finally {
      Date.now = realNow;
    }
  });

  test('an admin adds a new site in one click and is signed in there', async () => {
    const { owner, repo } = harness();
    const { b, project } = await owner();
    const preview = 'http://localhost:5173';
    const ask = await b.request(connect(project.id, preview));
    const html = await ask.text();
    expect(html).toContain('Add this site?');
    expect(html).toContain('Only add sites you run');
    expect(codeIn(html)).toBeUndefined();
    expect(repo.findProject(project.id)!.origins).toEqual([SITE]);

    const add = await b.post('/connect/allow', { project: project.id, origin: preview, return: `${preview}/#openparley` });
    expect(add.status).toBe(303);
    expect(repo.findProject(project.id)!.origins).toEqual([SITE, preview]);
    const signedIn = await (await b.request(add.headers.get('location')!)).text();
    expect(signedIn).toContain(`url=${preview}/#openparley&amp;openparley-code=`);

    // Adding again is a no-op; a wildcard or garbage can't be smuggled in.
    await b.post('/connect/allow', { project: project.id, origin: preview });
    expect((await b.post('/connect/allow', { project: project.id, origin: 'https://*.evil.test' })).status).toBe(400);
    expect(repo.findProject(project.id)!.origins).toEqual([SITE, preview]);
  });

  test('a member asks for a site; admins get an email, add it from the admin page, and the member hears back', async () => {
    const sent: Mail[] = [];
    const { owner, invited, repo } = harness({ mailer: { send: async (mail) => void sent.push(mail) } });
    const { b, project } = await owner();
    const member = await invited(b, 'member', 'max@example.com');
    const page = await member.b.request(connect(project.id, 'https://new.test'));
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain('Ask an admin to add it');
    expect(html).not.toContain('/connect/allow');
    expect((await member.b.post('/connect/allow', { project: project.id, origin: 'https://new.test' })).status).toBe(403);
    expect((await b.post('/connect/allow', { project: project.id, origin: 'https://new.test' }, { origin: 'https://evil.test' })).status).toBe(403);

    const asked = await member.b.post('/connect/request', { project: project.id, origin: 'https://new.test', return: 'https://new.test/' });
    expect(await asked.text()).toContain('asked the admins');
    expect(sent.at(-1)).toMatchObject({ to: 'olivia@example.com', replyTo: 'max@example.com', subject: 'max asked to use OpenParley on new.test' });
    // Asking again doesn't email again.
    await member.b.post('/connect/request', { project: project.id, origin: 'https://new.test' });
    expect(sent.filter((mail) => mail.subject.includes('asked to use'))).toHaveLength(1);

    const admin = await (await b.request('/admin')).text();
    expect(admin).toContain('Sites teammates asked for');
    expect(admin).toContain('<code>https://new.test</code> for Shop');
    expect(await (await member.b.request('/admin')).text()).not.toContain('Sites teammates asked for');

    await b.post('/admin/site-requests', { project: project.id, origin: 'https://new.test', action: 'add' });
    expect(repo.findProject(project.id)!.origins).toEqual([SITE, 'https://new.test']);
    expect(sent.at(-1)).toMatchObject({ to: 'max@example.com', subject: 'You can use OpenParley on new.test now' });
    expect(sent.at(-1)!.text).toContain(`${PUBLIC_URL}/connect?project=${project.id}&origin=https%3A%2F%2Fnew.test`);
    expect(await (await b.request('/admin')).text()).not.toContain('Sites teammates asked for');

    // Dismissed requests just go away.
    await member.b.post('/connect/request', { project: project.id, origin: 'https://other.test' });
    await b.post('/admin/site-requests', { project: project.id, origin: 'https://other.test', action: 'dismiss' });
    expect(repo.listSiteRequests()).toEqual([]);
    expect(repo.findProject(project.id)!.origins).not.toContain('https://other.test');
  });

  test('production sites are a separate list, always allowed to sign in, and the one-click add never makes one', async () => {
    const { owner, repo } = harness();
    const { b, project } = await owner();
    const preview = 'https://*.preview.shop.test';
    await b.post(`/admin/projects/${project.id}`, { name: 'Shop', production: SITE, origins: `${SITE}\nhttp://localhost:5173\n${preview}` });
    expect(repo.findProject(project.id)).toMatchObject({ production: [SITE], origins: [SITE, 'http://localhost:5173', preview] });
    const html = await (await b.request('/admin')).text();
    expect(html).toContain(`<textarea id="production-${project.id}" name="production" placeholder="https://www.example.com">${SITE}</textarea>`);
    expect(html).toContain(`>http://localhost:5173\n${preview}</textarea>`);

    await b.post('/connect/allow', { project: project.id, origin: 'https://staging.shop.test' });
    expect(repo.findProject(project.id)).toMatchObject({ production: [SITE], origins: [SITE, 'http://localhost:5173', preview, 'https://staging.shop.test'] });

    await b.post('/admin/projects', { name: 'Blog', production: 'https://blog.test' });
    expect(repo.listProjects().at(-1)).toMatchObject({ production: ['https://blog.test'], origins: ['https://blog.test'] });
    expect((await b.post('/admin/projects', { name: 'Bad', production: 'https://blog.test/path' })).status).toBe(400);
  });

  test('a wildcard site signs in its subdomains', async () => {
    const { owner, repo } = harness();
    const { b, project } = await owner();
    await b.post(`/admin/projects/${project.id}`, { name: 'Shop', origins: `${SITE}\nhttps://*.preview.shop.test` });
    expect(repo.findProject(project.id)!.origins).toEqual([SITE, 'https://*.preview.shop.test']);
    const res = await b.request(connect(project.id, 'https://pr-7.preview.shop.test'));
    expect(await res.text()).toContain('url=https://pr-7.preview.shop.test/#openparley-code=');
    expect((await b.request(connect(project.id, 'https://preview.shop.test'))).status).toBe(403);
  });

  test('sends signed-out users to the login page and back', async () => {
    const { owner, browser } = harness();
    const { project } = await owner();
    const res = await browser().request(connect(project.id, SITE));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/login?next=${encodeURIComponent(connect(project.id, SITE))}`);
  });
});


describe('admin', () => {
  test('validates project origins', async () => {
    const { owner, repo } = harness();
    const { b } = await owner();
    const res = await b.post('/admin/projects', { name: 'Bad', origins: 'https://example.com/path' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('without a path');
    expect(await (await b.post('/admin/projects', { name: 'Broad', origins: 'https://*.com' })).text()).toContain('too broad');
    await b.post('/admin/projects', { name: 'Two', origins: 'https://a.test\nhttp://localhost:5173 https://a.test' });
    expect(repo.listProjects().at(-1)!.origins).toEqual(['https://a.test', 'http://localhost:5173']);
  });

  test('each project offers a setup prompt for coding agents with its own values filled in', async () => {
    const { owner } = harness();
    const { b, project } = await owner();
    const res = await b.request('/admin');
    const html = await res.text();
    const tag = `&lt;script src=&quot;${PUBLIC_URL}/openparley.js?project=${project.id}&quot; defer&gt;&lt;/script&gt;`;
    expect(html).toContain(`id="prompt-${project.id}"`);
    expect(html).toContain(`id="snippet-${project.id}">${tag}</pre>`);
    expect(html).toContain(tag);
    expect(html).toContain(`claude mcp add --scope project --transport http openparley ${PUBLIC_URL}/mcp`);
    expect(html).toContain('Production sites');
    expect(html).not.toContain('YOUR_PROJECT_KEY');
    expect(html).not.toContain('data-launcher=&quot;');
    // The copy button's script must carry this response's CSP nonce, or the browser blocks it.
    const nonce = res.headers.get('content-security-policy')!.match(/'nonce-([^']+)'/)![1];
    expect(html).toContain(`<script nonce="${nonce}">document.addEventListener(`);
  });

  test('members cannot manage projects', async () => {
    const { owner, invited } = harness();
    const { b } = await owner();
    const member = await invited(b, 'member', 'mo@example.com');
    expect((await member.b.post('/admin/projects', { name: 'X', origins: SITE })).status).toBe(403);
  });

  test('invite links work exactly once', async () => {
    const { owner, invited, browser, repo } = harness();
    const { b } = await owner();
    const { link } = await invited(b, 'admin', 'ada@example.com');
    expect(repo.findActiveUserByEmail('ada@example.com')?.role).toBe('admin');
    const reuse = await browser().post(`/invite/${link}`, { name: 'Eve', email: 'eve@example.com', password: 'another long password' });
    expect(reuse.status).toBe(404);
    expect(repo.findActiveUserByEmail('eve@example.com')).toBeNull();
  });

  test('a whole office behind one IP can accept invites; only failures are rate limited', async () => {
    const { owner, invited, browser, repo } = harness();
    const { b } = await owner();
    for (let i = 0; i < 12; i++) await invited(b, 'member', `person${i}@example.com`);
    expect(repo.listActiveUsers()).toHaveLength(13);

    const guesser = browser();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await guesser.post(`/invite/guess${i}`, { name: 'X', email: `x${i}@example.com`, password: 'another long password' })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  test('invite tokens are never put in a redirect URL', async () => {
    const { owner } = harness();
    const { b } = await owner();
    const res = await b.post('/admin/invites', { role: 'member' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`${PUBLIC_URL}/invite/`);
  });

  test('removed members lose access immediately', async () => {
    const { owner, invited, api, repo } = harness();
    const { b, project } = await owner();
    const member = await invited(b, 'member', 'mo@example.com');
    const call = api(await member.b.connect(project.id));
    expect((await call('GET', '/me')).status).toBe(200);
    const id = repo.findActiveUserByEmail('mo@example.com')!.id;
    await b.post(`/admin/members/${id}`, { action: 'remove', confirm: 'yes' });
    expect((await call('GET', '/me')).status).toBe(401);
    expect((await member.b.post('/login', { email: 'mo@example.com', password: 'another long password' })).status).toBe(401);
  });
});

describe('invites by email', () => {
  test('an admin invites by email: the mail has the link, replies go to the inviter, and the invite shows who it is for', async () => {
    const mails: Mail[] = [];
    const { owner, browser, repo } = harness({ mailer: { send: async (mail) => void mails.push(mail) } });
    const { b } = await owner();
    const page = await (await b.post('/admin/invites', { email: 'Pat@Example.com', role: 'member' })).text();
    expect(page).toContain('Invite sent to pat@example.com');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'pat@example.com', replyTo: 'olivia@example.com', subject: 'Olivia Owner invited you to OpenParley' });
    expect(mails[0]!.text).toContain('review Shop with OpenParley');
    expect(mails[0]!.text).toContain(`Then you're on ${SITE} with OpenParley open`);
    const link = /(http:\/\/parley\.test\/invite\/[\w-]+)/.exec(mails[0]!.text)![1]!;
    expect(page).toContain(link);
    expect(await (await b.request('/admin')).text()).toContain('pat@example.com (member)');
    expect(repo.listPendingInvites()[0]!.email).toBe('pat@example.com');

    // The invite page has the address filled in; joining goes straight to the site, signed in, OpenParley open.
    const pat = browser();
    const path = new URL(link).pathname;
    expect(await (await pat.request(path)).text()).toContain('value="pat@example.com"');
    const accepted = await pat.post(path, { name: 'Pat', email: 'pat@example.com', password: 'another long password' });
    const landing = accepted.headers.get('location')!;
    expect(landing).toBe(`/connect?${new URLSearchParams({ project: repo.listProjects()[0]!.id, origin: SITE, return: `${SITE}/#openparley` })}`);
    expect(await (await pat.request(landing)).text()).toContain(`url=${SITE}/#openparley&amp;openparley-code=`);
  });

  test('without mail, or when it fails, the admin gets the link to send themselves', async () => {
    const off = harness();
    const a = await off.owner();
    const page = await (await a.b.post('/admin/invites', { email: 'pat@example.com', role: 'member' })).text();
    expect(page).toContain('send email, so send it to them yourself');
    expect(page).toMatch(/\/invite\/[\w-]+/);

    const broken = harness({ mailer: { send: async () => Promise.reject(new Error('down')) } });
    const b = await broken.owner();
    expect(await (await b.b.post('/admin/invites', { email: 'pat@example.com', role: 'member' })).text()).toContain('email pat@example.com, so send it');
    expect((await b.b.post('/admin/invites', { email: 'not an email', role: 'member' })).status).toBe(400);
  });

  test('the sites list signs you in on the way; wildcards are skipped, someone\'s own computer comes last', async () => {
    const { owner, repo } = harness();
    const { b, project } = await owner();
    repo.updateProject(project.id, 'Shop', ['http://localhost:5173', SITE, 'https://*.preview.shop.test']);
    const page = await (await b.request('/admin')).text();
    const open = (origin: string) => `href="/connect?project=${project.id}&amp;origin=${encodeURIComponent(origin)}&amp;return=${encodeURIComponent(`${origin}/#openparley`)}"`;
    expect(page).toContain(open(SITE));
    expect(page.indexOf(open(SITE))).toBeLessThan(page.indexOf(open('http://localhost:5173')));
    expect(page).toContain('http://localhost:5173 · only on the computer running it');
    expect(page).not.toContain('https%3A%2F%2F*.preview');
  });

  test('without a site teammates can open (only loopback here), joining lands on the admin page with a welcome', async () => {
    const { owner, browser, repo } = harness();
    const { b, project } = await owner();
    repo.updateProject(project.id, 'Shop', ['http://localhost:5173']);
    const link = /\/invite\/([\w-]+)/.exec(await (await b.post('/admin/invites', { role: 'member' })).text())![0]!;
    const accepted = await browser().post(link, { name: 'Pat', email: 'pat@example.com', password: 'another long password' });
    expect(accepted.headers.get('location')).toBe('/admin?welcome=1');
  });
});

describe('agents section', () => {
  test('self-hosted: this server’s /mcp, with one-click installs for Cursor and VS Code', async () => {
    const { owner } = harness();
    const { b } = await owner();
    const html = await (await b.request('/admin')).text();
    expect(html).toContain(`claude mcp add --transport http openparley ${PUBLIC_URL}/mcp`);
    const cursor = /href="(cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?[^"]+)"/.exec(html)![1]!.replaceAll('&amp;', '&');
    const config = JSON.parse(Buffer.from(new URL(cursor).searchParams.get('config')!, 'base64').toString());
    expect(config).toEqual({ url: `${PUBLIC_URL}/mcp` });
    const vscode = /href="(vscode:mcp\/install\?[^"]+)"/.exec(html)![1]!;
    expect(JSON.parse(decodeURIComponent(vscode.slice('vscode:mcp/install?'.length)))).toEqual({ name: 'openparley', type: 'http', url: `${PUBLIC_URL}/mcp` });
    expect(html).not.toContain('When it asks for a workspace');
  });

  test('a host with a shared MCP URL: that URL everywhere agents connect, in the setup prompt too', async () => {
    const { owner } = harness({ config: { mcpUrl: 'https://mcp.example.test/mcp' } });
    const { b } = await owner();
    const html = await (await b.request('/admin')).text();
    expect(html).toContain('claude mcp add --transport http openparley https://mcp.example.test/mcp');
    expect(html).toContain('claude mcp add --scope project --transport http openparley https://mcp.example.test/mcp');
    expect(html).toContain('When it asks for a workspace, pick <strong>parley</strong>');
  });
});
