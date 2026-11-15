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

  // The owner signs in on the workspace with a Cloud account for that email: no password, no setup link.
  const context = await browser.newContext();
  const admin = await context.newPage();
  await admin.goto(`${workspace}/admin`);
  await expect(admin.getByLabel('Password')).toHaveCount(0);
  await continueWithGithub(admin, 'olivia-dev');
  await expect(admin).toHaveURL(`${workspace}/admin`);
  // The owner starts with a project; listing the site is all it takes.
  await admin.getByLabel('Other sites').first().fill(SITE_URL);
  await admin.getByRole('button', { name: 'Save' }).first().click();
  const project = /openparley\.js\?project=([\w-]+)/.exec((await admin.locator('pre').first().textContent())!)![1]!;

  // On their website, the overlay talks to the cloud workspace.
  const site = await context.newPage();
  await site.goto(`${SITE_URL}/team.html?project=${project}&server=${encodeURIComponent(workspace)}`);
  await site.getByRole('button', { name: /^Show threads/ }).click();
  // Signed in to the workspace already, so Sign in comes straight back.
  await site.getByRole('button', { name: 'Sign in' }).click();
  await expect(site.getByRole('toolbar', { name: 'OpenParley' }).getByRole('button', { name: 'Comment' })).toBeVisible();
  await site.keyboard.press('c');
  await site.locator('#cta').click();
  await site.getByRole('dialog', { name: 'New thread' }).getByRole('textbox').fill('Hosted on Cloud');
  await site.getByRole('dialog', { name: 'New thread' }).getByRole('button', { name: 'Post' }).click();
  await expect(site.getByRole('dialog', { name: 'Thread' }).getByText('olivia', { exact: true })).toBeVisible();

  // Pausing the workspace takes effect on the next request: people land on its page on the control plane.
  cli('suspend', slug);
  await admin.goto(`${workspace}/admin`);
  await expect(admin).toHaveURL(`http://cloud.localhost:${CLOUD_PORT}/workspaces/${slug}`);
  await expect(admin.getByRole('heading', { name: 'Acme Inc is paused' })).toBeVisible();
  // Without a billing contact there is nothing to renew; the overlay's API calls get a plain 402.
  await expect(admin.getByRole('button', { name: /renewal link/ })).toHaveCount(0);
  expect((await admin.request.get(`${workspace}/api/me`)).status()).toBe(402);
  cli('resume', slug);
  await admin.goto(`${workspace}/admin`);
  await expect(admin.getByLabel('Name', { exact: true }).first()).toHaveValue('Acme Inc');
  await context.close();
});

test('self-serve sign-up: sign in, checkout, open; a revoked subscription drops it to Free; the billing contact upgrades again', async ({ page, request }) => {
  const control = `http://cloud.localhost:${CLOUD_PORT}`;
  const email = 'mia@acme.test';
  await page.goto(control);
  await page.getByRole('link', { name: 'Start with Team', exact: true }).click();
  // A workspace belongs to a Cloud account, so sign-up starts by signing in.
  await continueWithGithub(page, 'mia-dev');

  // The address follows the name until someone chooses one.
  await page.getByLabel('Company or project name').fill('Globex Corp');
  await expect(page.locator('#address')).toHaveText('globex-corp');
  const slug = `globex${Date.now().toString(36)}`;
  await page.getByText('Change').click();
  await page.getByLabel('Address').fill(slug);
  await expect(page.locator('#address')).toHaveText(slug);
  await expect(page.getByRole('radio', { name: /^Team/ })).toBeChecked();
  await page.getByRole('button', { name: 'Create workspace' }).click();

  await expect(page).toHaveURL(new RegExp(`^${FAKE_POLAR_URL}/checkout/`));
  await page.getByRole('button', { name: 'Pay' }).click();

  // Back on Cloud; the page refreshes itself until the webhook has provisioned the workspace.
  await expect(page).toHaveURL(new RegExp(`^${control}/signup/done`));
  await expect(page.getByRole('heading', { name: 'Your workspace is ready' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('link', { name: 'Open Globex Corp' }).click();

  const workspace = `http://${slug}.localhost:${CLOUD_PORT}`;
  await expect(page).toHaveURL(`${workspace}/admin`);
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();

  // The subscription ends (Polar revokes it): the workspace keeps working on the Free plan.
  const [subscription] = await (await request.get(`${FAKE_POLAR_URL}/test/subscriptions?email=${encodeURIComponent(email)}`)).json();
  await request.post(`${FAKE_POLAR_URL}/test/subscriptions/${subscription.id}`, { data: { status: 'canceled' } });
  await expect(async () => {
    await page.goto(`${control}/workspaces/${slug}`);
    await expect(page.getByRole('heading', { name: 'Globex Corp is on the free plan' })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByText('Team subscription has ended')).toBeVisible();
  await page.getByRole('button', { name: /^Email an upgrade link to m•••@acme\.test$/ }).click();
  await expect(page.getByRole('status')).toContainText('emailed a link');

  // The link from that email (here from the operator CLI, since mail goes to the server log).
  const link = /(http:\/\/cloud\.localhost\S+\/renew\?token=\S+)/.exec(cli('upgrade-link', slug))![1]!;
  await page.goto(link);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(new RegExp(`^${FAKE_POLAR_URL}/checkout/`));
  await page.getByRole('button', { name: 'Pay' }).click();

  await expect(page.getByRole('heading', { name: 'Globex Corp is active' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('link', { name: workspace }).click();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
});

test('free plan: you and one teammate; a third means upgrading to Team, with a trial', async ({ browser }) => {
  const control = `http://cloud.localhost:${CLOUD_PORT}`;
  const slug = `initech${Date.now().toString(36)}`;
  const workspace = `http://${slug}.localhost:${CLOUD_PORT}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(control);
  await page.getByRole('link', { name: 'Start for free' }).click();
  await continueWithGithub(page, 'olivia-dev');
  await page.getByLabel('Company or project name').fill('Initech');
  await page.getByText('Change').click();
  await page.getByLabel('Address').fill(slug);
  await page.getByRole('button', { name: 'Create workspace' }).click();

  // Free exists right away; we're its owner, and its first project is waiting.
  await expect(page).toHaveURL(`${workspace}/admin`);
  await expect(page.getByLabel('Name', { exact: true }).first()).toHaveValue('Initech');
  // Free has room for one teammate; after that, the invite form gives way to the upgrade.
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByText('Invite link created.')).toBeVisible();
  await expect(page.getByText('All 2 seats are in use, counting pending invites.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Invite', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Add more seats' }).click();
  await expect(page.getByRole('heading', { name: 'Initech is on the free plan' })).toBeVisible();
  await expect(page.getByText('free for 31 days, then $19/month')).toBeVisible();
  await page.getByRole('button', { name: /^Email an upgrade link/ }).click();
  await expect(page.getByRole('status')).toContainText('emailed a link');
  await page.goto(/(http:\/\/cloud\.localhost\S+\/renew\?token=\S+)/.exec(cli('upgrade-link', slug))![1]!);
  await expect(page.getByRole('heading', { name: 'Upgrade Initech' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(new RegExp(`^${FAKE_POLAR_URL}/checkout/`));
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('heading', { name: 'Initech is active' })).toBeVisible({ timeout: 15_000 });

  // On Team the same invite works.
  await page.goto(`${workspace}/admin`);
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByText('Invite link created.')).toBeVisible();
  await context.close();
});
