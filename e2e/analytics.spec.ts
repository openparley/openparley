import { expect, test, type Page } from '@playwright/test';
import { SITE_URL } from './playwright.config';

// Visit counting runs on openparley.dev only, so these tests serve the local site under that name.

async function liveSite(page: Page) {
  const sent: string[] = [];
  const external: string[] = [];
  await page.route('https://**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'openparley.dev') return route.fulfill({ response: await route.fetch({ url: SITE_URL + url.pathname }) });
    if (url.href === 'https://metrics.openparley.dev/api/send') sent.push(route.request().postData() ?? '');
    else external.push(url.href);
    return route.fulfill({ status: 200, body: '{}' });
  });
  return { sent, external, payload: (i: number) => JSON.parse(sent[i]!).payload };
}

test('counts a page view without the query or a share link’s conversation, and without cookies', async ({ page, context }) => {
  const { sent, external, payload } = await liveSite(page);
  await page.goto('https://openparley.dev/docs?private=query#op=private-conversation');
  await expect.poll(() => sent.length).toBe(1);
  expect(payload(0)).toMatchObject({ hostname: 'openparley.dev', url: '/docs' });
  expect(payload(0).name).toBeUndefined();
  expect(sent[0]).not.toContain('private');
  expect(external).toEqual([]);
  expect(await context.cookies()).toEqual([]);
});

test('counts copied commands and clicks to Cloud', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { sent, payload } = await liveSite(page);
  await page.goto('https://openparley.dev/');
  await page.locator('pre.connect .copy').first().click();
  await expect.poll(() => sent.length).toBe(2);
  expect(payload(1)).toMatchObject({ name: 'Copy code', data: { code: expect.stringContaining('claude mcp add') } });
  await page.locator('.nav-start').click();
  await expect.poll(() => sent.length).toBe(3);
  expect(payload(2)).toMatchObject({ name: 'Open Cloud', url: '/', data: { label: 'Start free' } });
});

test('does not count browsers that ask not to be tracked, or our own', async ({ page }) => {
  const { sent } = await liveSite(page);
  await page.goto('https://openparley.dev/docs?dogfood=true');
  await page.goto('https://openparley.dev/docs?dogfood=false');
  await expect.poll(() => sent.length).toBe(1);
  await page.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }));
  await page.goto('https://openparley.dev/docs');
  await page.waitForLoadState('networkidle');
  expect(sent).toHaveLength(1);
});

test('nothing is counted on other hosts', async ({ page }) => {
  const external: string[] = [];
  page.on('request', (request) => request.url().includes('metrics.') && external.push(request.url()));
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  expect(external).toEqual([]);
});
