/** @jsxImportSource hono/jsx */
import { BRAND_FILES } from '@openparley/brand';
import { COPY_SCRIPT } from '@openparley/sync';
import { Hono, type Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import { csrf } from 'hono/csrf';
import type { Cloud } from './cloud';
import { urlFor, type CloudConfig } from './config';
import { accountRoutes, type AccountEnv } from './account-routes';
import { brokerRoutes } from './mcp-broker';
import { verifyWebhook, WebhookVerificationError } from './polar';
import { Message } from './views';
import { workspaceRoutes } from './workspace-routes';

/** The only script on these pages. */
const COPY_SCRIPT_HASH = `'sha256-${new Bun.CryptoHasher('sha256').update(COPY_SCRIPT).digest('base64')}'`;

/** cloud.<domain>: accounts, agents' sign-in, a workspace's plan and address, and Polar's webhook. */
export function controlPlane({ cloud, config }: { cloud: Cloud; config: CloudConfig }) {
  const app = new Hono<AccountEnv>();
  const base = urlFor(config, `cloud.${config.domain}`);
  // Chrome applies form-action to the redirect after a form post, i.e. to Polar's checkout page.
  // A plain-http Polar only exists in development (the fake Polar server).
  const polarHttp = config.polar?.apiUrl.startsWith('http:') ? ` ${new URL(config.polar.apiUrl).origin}` : '';
  // Signing in and starting a workspace redirect into it.
  const workspaces = urlFor(config, `*.${config.domain}`);

  app.get('/health', (c) => c.json({ ok: true, ...cloud.stats() }));

  app.get('/brand/:file', async (c) => {
    const path = BRAND_FILES[c.req.param('file')];
    if (!path) return c.notFound();
    const file = Bun.file(path);
    return c.body(await file.arrayBuffer(), 200, { 'content-type': file.type, 'cache-control': 'public, max-age=86400' });
  });
  app.get('/favicon.ico', (c) => c.redirect('/brand/favicon.svg', 301));

  // Server-to-server: authenticated by its signature, not by cookies, so outside the CSRF check.
  app.post('/webhooks/polar', async (c) => {
    if (!config.polar) return c.notFound();
    const body = await c.req.text();
    let event;
    try {
      event = verifyWebhook(body, c.req.raw.headers, config.polar.webhookSecret);
    } catch (error) {
      if (error instanceof WebhookVerificationError) return c.text(error.message, 403);
      return c.text('Malformed payload.', 400);
    }
    const outcome = await cloud.billing.handle(c.req.header('webhook-id')!, event, body);
    return c.json({ ok: true, outcome }, 202);
  });

  // Agents call the shared MCP URL's token endpoints without cookies or a browser Origin.
  const broker = brokerRoutes(cloud);
  broker.api(app, (c) => clientIp(c, config.trustProxy));

  app.use('*', csrf({ origin: [base, urlFor(config, config.domain)] }));
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; script-src ${COPY_SCRIPT_HASH}; form-action 'self' ${workspaces} https:${polarHttp}; frame-ancestors 'none'; base-uri 'none'`,
    );
  });

  accountRoutes(app, { cloud, config, base, clientIp: (c) => clientIp(c, config.trustProxy) });
  broker.browser(app, config.siteUrl);

  workspaceRoutes(app, { cloud, config });

  app.notFound((c) => c.html(<Message title="Not found">There is nothing here.</Message>, 404));

  return app;
}

function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}
