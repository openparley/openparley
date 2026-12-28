import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { CLOUD_PORT } from './playwright.config';

const control = `http://cloud.localhost:${CLOUD_PORT}`;
const mcpUrl = `http://mcp.localhost:${CLOUD_PORT}/mcp`;
const AGENT_CALLBACK = 'http://127.0.0.1:33418/callback';
const VERIFIER = 'e2e-agent-verifier-'.padEnd(64, 'x');

test('connecting an agent is the whole start: sign in, approve, and it has a workspace to set up', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: control });
  // An agent registers with the shared URL's sign-in server and sends the browser to sign in.
  const registered = await (await request.post(`${control}/oauth/register`, { data: { client_name: 'Claude Code', redirect_uris: [AGENT_CALLBACK] } })).json();
  const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
  await page.goto(
    `${control}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: registered.client_id, redirect_uri: AGENT_CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: mcpUrl })}`,
  );
  await expect(page.getByRole('heading', { name: 'Sign in to connect Claude Code' })).toBeVisible();
  await page.getByRole('link', { name: 'Continue with GitHub' }).click();
  await page.getByRole('link', { name: 'new-dev' }).click();
  await expect(page.getByRole('heading', { name: 'Connect Claude Code?' })).toBeVisible();
  // The next step, on the last page that is ours. Copying runs a script the page's CSP has to allow.
  await page.getByRole('button', { name: 'Copy' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Set up OpenParley here');
  // Cloud sends the browser on to the agent's own callback (nothing listens there in this test).
  const handedBack = page.waitForRequest((r) => r.url().startsWith(AGENT_CALLBACK));
  await page.getByRole('button', { name: 'Approve' }).click();
  const callback = new URL((await handedBack).url());
  expect(callback.origin + callback.pathname).toBe(AGENT_CALLBACK);
  expect(callback.searchParams.get('state')).toBe('s1');

  const tokens = await (
    await request.post(`${control}/oauth/token`, {
      form: { grant_type: 'authorization_code', code: callback.searchParams.get('code')!, code_verifier: VERIFIER, client_id: registered.client_id, redirect_uri: AGENT_CALLBACK },
    })
  ).json();
  const res = await request.post(mcpUrl, {
    headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_setup', arguments: {} } },
  });
  expect(res.status()).toBe(200);
  const { scriptTag } = (await res.json()).result.structuredContent;
  const workspace = /src="(http:\/\/new-dev(?:-\d+)?\.localhost:\d+)\/openparley\.js\?project=/.exec(scriptTag)![1]!;

  // The agent is listed in the workspace like any other.
  // (A new tab: the first one is still failing to reach the agent's callback.)
  const admin = await page.context().newPage();
  await admin.goto(`${control}/`);
  await expect(admin).toHaveURL(`${workspace}/admin`);
  await admin.goto(`${workspace}/admin?show=all`);
  await expect(admin.getByRole('row', { name: 'Claude Code' })).toBeVisible();
});
