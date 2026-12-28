import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { CLOUD_DATA, CLOUD_PORT, FAKE_POLAR_URL, SITE_URL } from './playwright.config';

const cli = (...args: string[]) =>
  execFileSync('bun', [fileURLToPath(new URL('../ee/cloud/src/cli.ts', import.meta.url)), ...args], {
    env: { ...process.env, CLOUD_DOMAIN: 'localhost', DATA_DIR: CLOUD_DATA, PORT: String(CLOUD_PORT) },
    encoding: 'utf8',
  });

/** Signs in with a Cloud account through the fake GitHub, which lets us pick who we are. */
async function continueWithGithub(page: Page, who: 'olivia-dev' | 'mia-dev') {
  await page.getByRole('link', { name: 'Continue with GitHub' }).click();
  await page.getByRole('link', { name: who }).click();
}

test('a provisioned cloud workspace works end to end, and can be paused', async ({ browser }) => {
  const slug = `acme${Date.now().toString(36)}`;
  const workspace = `http://${slug}.localhost:${CLOUD_PORT}`;
  expect(cli('create', slug, 'Acme Inc', '--owner', 'olivia@acme.test', '--members', '5')).toContain('/open/');

  // The owner signs in on the workspace with a Cloud account for that email: no password.
  const context = await browser.newContext();
  const admin = await context.newPage();
  await admin.goto(`${workspace}/admin`);
  await expect(admin.getByLabel('Password')).toHaveCount(0);
  await continueWithGithub(admin, 'olivia-dev');
  await expect(admin).toHaveURL(`${workspace}/admin`);
  const project = /openparley\.js\?project=([\w-]+)/.exec(await admin.content())![1]!;

  // On their website, the overlay talks to the cloud workspace.
  const site = await context.newPage();
  await site.goto(`${SITE_URL}/team.html?project=${project}&server=${encodeURIComponent(workspace)}`);
  await site.getByRole('button', { name: /^Show threads/ }).click();
  // Signed in to the workspace already; localhost needs no setup, only one click.
  await site.getByRole('button', { name: 'Sign in' }).click();
  await site.getByRole('button', { name: 'Continue' }).click();
  await expect(site.getByRole('toolbar', { name: 'OpenParley' }).getByRole('button', { name: 'Comment' })).toBeVisible();
  await site.keyboard.press('c');
  await site.locator('#cta').click();
  await site.getByRole('dialog', { name: 'New thread' }).getByRole('textbox').fill('Hosted on Cloud');
  await site.getByRole('dialog', { name: 'New thread' }).getByRole('button', { name: 'Post' }).click();
  await expect(site.getByRole('dialog', { name: 'Thread' }).getByText('olivia', { exact: true })).toBeVisible();

  // Pausing the workspace takes effect on the next request: people land on its page on the control plane.
  cli('suspend', slug);
  await admin.goto(`${workspace}/admin`);
  await expect(admin).toHaveURL(new RegExp(`^http://cloud\\.localhost:${CLOUD_PORT}/workspaces/[\\w-]+$`));
  await expect(admin.getByRole('heading', { name: 'Acme Inc is paused' })).toBeVisible();
  // The overlay's API calls get a plain 402.
  expect((await admin.request.get(`${workspace}/api/me`)).status()).toBe(402);
  cli('resume', slug);
  await admin.goto(`${workspace}/admin`);
  await expect(admin.getByRole('heading', { name: 'Acme Inc' })).toBeVisible();
  await context.close();
});

test('free is for two; Team lifts that, and an ended subscription drops the workspace back to Free', async ({ page, request }) => {
  const control = `http://cloud.localhost:${CLOUD_PORT}`;
  // Signing in is all it takes: the workspace is made and opened.
  await page.goto(control);
  await continueWithGithub(page, 'mia-dev');
  await expect(page).toHaveURL(/^http:\/\/mia-dev(-\d+)?\.localhost:\d+\/admin$/);
  const workspace = new URL(page.url()).origin;
  await expect(page.getByRole('heading', { name: 'Set up OpenParley' })).toBeVisible();

  // One teammate fits on Free, a third person doesn't.
  await page.goto(`${workspace}/admin?show=all`);
  await page.getByText('Invite a teammate').click();
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  const invite = (await page.locator('#invite-link').textContent())!;
  expect(invite).toContain(`${workspace}/invite/`);
  await page.goto(`${workspace}/admin?show=all`);
  await expect(page.getByText('Invite a teammate')).toHaveCount(0);
  await page.getByRole('link', { name: 'Upgrade to invite more teammates' }).click();

  // The plan page, Polar's checkout, and back; the page refreshes itself until the webhook has arrived.
  await expect(page.getByRole('heading', { name: 'mia-dev is on Free' })).toBeVisible();
  const plan = page.url();
  await page.getByRole('button', { name: 'Upgrade to Team' }).click();
  await expect(page).toHaveURL(new RegExp(`^${FAKE_POLAR_URL}/checkout/`));
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('heading', { name: 'mia-dev is on Team' })).toBeVisible({ timeout: 15_000 });
  await page.goto(`${workspace}/admin?show=all`);
  await expect(page.getByText('Invite a teammate')).toBeVisible();

  // The subscription ends (Polar revokes it): the workspace keeps working on Free, and can upgrade again.
  const [subscription] = await (await request.get(`${FAKE_POLAR_URL}/test/subscriptions?email=${encodeURIComponent('mia@acme.test')}`)).json();
  await request.post(`${FAKE_POLAR_URL}/test/subscriptions/${subscription.id}`, { data: { status: 'canceled' } });
  await expect(async () => {
    await page.goto(plan);
    await expect(page.getByText('Team subscription has ended')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Upgrade to Team' }).click();
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('heading', { name: 'mia-dev is on Team' })).toBeVisible({ timeout: 15_000 });
});
