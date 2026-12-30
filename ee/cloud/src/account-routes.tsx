/** @jsxImportSource hono/jsx */
import { timingSafeEqual } from 'node:crypto';
import { emailSchema, githubAuthorizeUrl, githubIdentity, hashToken, randomToken, RateLimiter } from '@openparley/sync';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { ACCOUNT_SESSION_TTL, type Account } from './accounts';
import type { Cloud } from './cloud';
import type { CloudConfig } from './config';
import { ErrorBox, Message, Page } from './views';

export const ACCOUNT_COOKIE = 'openparley_account';
const GITHUB_STATE = 'openparley_github';

export type AccountEnv = { Variables: { account: Account | null } };

/** A path on a workspace (it checks again before redirecting). */
const workspacePath = (next: string | undefined | null) => (next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/admin');

/** Only paths on the control plane, so `next` can't send people elsewhere. */
export function safeNext(next: string | undefined | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
}

/**
 * Cloud accounts on cloud.<domain>: one page to sign in or sign up, with GitHub or an emailed link; then
 * into your workspace (a signed hand-off: the workspace decides who you are there). Workspaces also start GitHub
 * sign-in here (`/auth/github?workspace=<id>`), because GitHub can't call back to every subdomain.
 */
export function accountRoutes(app: Hono<AccountEnv>, { cloud, config, base, clientIp }: { cloud: Cloud; config: CloudConfig; base: string; clientIp: (c: Context) => string }) {
  const secure = config.scheme === 'https';
  const linkPerIp = new RateLimiter(10, 60 * 60 * 1000);
  const linkPerEmail = new RateLimiter(3, 60 * 60 * 1000);
  const reviewPerIp = new RateLimiter(10, 60 * 60 * 1000);
  const workspacesPerIp = new RateLimiter(20, 60 * 60 * 1000);

  const loginPage = (next: string, error?: string) => (
    <LoginPage
      agent={agentWaiting(next)}
      githubUrl={config.github ? `/auth/github?${new URLSearchParams({ next })}` : null}
      next={next}
      siteUrl={config.siteUrl}
      error={error}
    />
  );
  /** The app whose sign-in is waiting for this one. */
  const agentWaiting = (next: string): string | null => {
    const url = new URL(next, base);
    return url.pathname === '/oauth/authorize' ? (cloud.broker.findClient(url.searchParams.get('client_id') ?? '')?.name ?? null) : null;
  };

  app.use('*', async (c, next) => {
    const token = getCookie(c, ACCOUNT_COOKIE);
    c.set('account', token ? cloud.accounts.accountForSession(token) : null);
    await next();
  });

  const signIn = (c: Context, account: Account) => {
    setCookie(c, ACCOUNT_COOKIE, cloud.accounts.createSession(account.id), { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: ACCOUNT_SESSION_TTL / 1000 });
  };

  /** After signing in: into a workspace (hand-off) or on to a page here. */
  const proceed = (c: Context, account: Account, next: string, workspaceId: string | null) => {
    const tenant = workspaceId ? cloud.control.findById(workspaceId) : null;
    if (tenant && tenant.status === 'active') return c.redirect(cloud.handoffUrl(tenant, account, workspacePath(next)), 302);
    return c.redirect(safeNext(next), 302);
  };

  // `workspace`: a workspace sent you here to sign in (its `next` is a path on that workspace).
  app.get('/login', (c) => {
    const workspace = c.req.query('workspace');
    const next = workspace ? `/open/${encodeURIComponent(workspace)}?${new URLSearchParams({ next: workspacePath(c.req.query('next')) })}` : safeNext(c.req.query('next'));
    if (c.get('account')) return c.redirect(next);
    return c.html(loginPage(next));
  });

  // --- GitHub ------------------------------------------------------------------

  app.get('/auth/github', (c) => {
    const workspace = c.req.query('workspace') ?? '';
    // A workspace passes its own path as `next`; anything else stays on the control plane.
    const next = workspace ? workspacePath(c.req.query('next')) : safeNext(c.req.query('next'));
    const account = c.get('account');
    // Already signed in with GitHub here: nothing to ask GitHub again.
    if (account?.githubId && workspace) return proceed(c, account, next, workspace);
    if (!config.github) return c.html(<Message title="GitHub sign-in is off">This server has no GitHub sign-in. Use your email instead.</Message>, 404);
    const state = randomToken(16);
    setCookie(c, GITHUB_STATE, JSON.stringify({ state, next, workspace }), { httpOnly: true, secure, sameSite: 'Lax', path: '/auth/github', maxAge: 600 });
    return c.redirect(githubAuthorizeUrl(config.github, `${base}/auth/github/callback`, state));
  });

  app.get('/auth/github/callback', async (c) => {
    if (!config.github) return c.notFound();
    let saved: { state?: string; next?: string; workspace?: string } = {};
    try {
      saved = JSON.parse(getCookie(c, GITHUB_STATE) ?? '{}');
    } catch {}
    deleteCookie(c, GITHUB_STATE, { path: '/auth/github' });
    const code = c.req.query('code');
    if (!saved.state || !code || c.req.query('state') !== saved.state) {
      return c.html(<Message title="Sign-in expired">That GitHub sign-in didn't start in this browser, or took too long. Try again.</Message>, 400);
    }
    let identity;
    try {
      identity = await githubIdentity(config.github, code, `${base}/auth/github/callback`);
    } catch (error) {
      console.error('GitHub sign-in failed:', error);
      return c.html(<Message title="GitHub sign-in failed">GitHub didn't confirm who you are. Try again in a moment.</Message>, 502);
    }
    if (!identity.emailVerified) {
      return c.html(<Message title="Verify an email on GitHub first">Your GitHub account has no verified email address. Verify one in GitHub's settings, then try again.</Message>, 400);
    }
    const account = cloud.accounts.fromGithub(identity);
    if (!account) {
      return c.html(
        <Message title="Email already in use">{identity.email} belongs to an OpenParley account with another GitHub account. Sign in with that one, or with an emailed link.</Message>,
        409,
      );
    }
    signIn(c, account);
    return proceed(c, account, saved.next ?? '/', saved.workspace || null);
  });

  // --- emailed sign-in links ---------------------------------------------------

  app.post('/login/email', async (c) => {
    const form = await c.req.parseBody();
    const next = safeNext(String(form.next ?? ''));
    const email = emailSchema.safeParse(String(form.email ?? '').trim());
    const page = (error: string, status: 400 | 429 | 502) => c.html(loginPage(next, error), status);
    if (!email.success) return page(email.error.issues[0]!.message, 400);
    const ip = clientIp(c);
    const address = email.data.toLowerCase();
    if (address === config.review?.email) return c.redirect(`/login/review?${new URLSearchParams({ next })}`, 303);
    if (linkPerIp.blocked(ip) || linkPerEmail.blocked(address)) {
      return page('Too many sign-in links. Try again in an hour.', 429);
    }
    linkPerIp.fail(ip);
    linkPerEmail.fail(address);
    const link = `${base}/login/link?token=${cloud.accounts.createSignInLink(address, next)}`;
    try {
      await cloud.mail({
        to: address,
        subject: 'Sign in to OpenParley',
        text: ['To sign in to OpenParley, open:', link, '', "The link works once, for 30 minutes. If you didn't ask for it, ignore this email."].join('\n'),
      });
    } catch (error) {
      console.error('Sending a sign-in link failed:', error);
      return page("We couldn't send the email. Try again in a minute.", 502);
    }
    // The same answer whether or not an account exists: the link creates one when it's used.
    return c.html(<Message title="Check your email">We've sent a sign-in link to {address}. It works once, for 30 minutes.</Message>);
  });

  // Opening the link changes nothing (mail scanners prefetch links); the button signs in.
  app.get('/login/link', (c) =>
    c.html(
      <Page title="Sign in">
        <h1>Sign in to OpenParley</h1>
        <form method="post" action="/login/link" class="box">
          <input type="hidden" name="token" value={c.req.query('token') ?? ''} />
          <p style="margin:0">One click and you're in.</p>
          <button type="submit">Sign in</button>
        </form>
      </Page>,
    ),
  );

  app.post('/login/link', async (c) => {
    const form = await c.req.parseBody();
    const used = cloud.accounts.useSignInLink(String(form.token ?? ''));
    if (!used) return c.html(<Message title="Link expired">This sign-in link has expired or was used already. Ask for a new one.</Message>, 404);
    const account = cloud.accounts.fromEmail(used.email);
    signIn(c, account);
    return c.redirect(safeNext(used.next), 303);
  });

  // --- the review account ------------------------------------------------------

  const { review } = config;
  if (review) {
    const page = (next: string, error?: string) => <ReviewLoginPage email={review.email} next={next} error={error} />;

    app.get('/login/review', (c) => c.html(page(safeNext(c.req.query('next')))));

    app.post('/login/review', async (c) => {
      const form = await c.req.parseBody();
      const next = safeNext(String(form.next ?? ''));
      const ip = clientIp(c);
      if (reviewPerIp.blocked(ip)) return c.html(page(next, 'Too many attempts. Try again in an hour.'), 429);
      const matches = timingSafeEqual(Buffer.from(hashToken(String(form.password ?? ''))), Buffer.from(hashToken(review.password)));
      if (!matches) {
        reviewPerIp.fail(ip);
        return c.html(page(next, "That password isn't right."), 401);
      }
      signIn(c, cloud.accounts.fromEmail(review.email));
      return c.redirect(next, 303);
    });
  }

  app.post('/logout', (c) => {
    const token = getCookie(c, ACCOUNT_COOKIE);
    if (token) cloud.accounts.deleteSession(token);
    deleteCookie(c, ACCOUNT_COOKIE, { path: '/' });
    return c.redirect('/', 303);
  });

  // --- your workspaces -----------------------------------------------------------

  const start = (c: Context, account: Account) => {
    const ip = clientIp(c);
    if (workspacesPerIp.blocked(ip)) return c.html(<Message title="Too many new workspaces">Too many were started from your network. Try again in an hour.</Message>, 429);
    workspacesPerIp.fail(ip);
    return c.redirect(cloud.handoffUrl(cloud.startWorkspace(account), account), 303);
  };

  // Straight into your workspace; your first one is made on the spot.
  app.get('/', (c) => {
    const account = c.get('account');
    if (!account) return c.redirect('/login');
    const mine = cloud.accounts.memberships(account);
    if (mine.length === 0) return start(c, account);
    return c.redirect(mine.length === 1 ? `/open/${mine[0]!.tenantId}` : '/workspaces');
  });

  app.get('/workspaces', (c) => {
    const account = c.get('account');
    if (!account) return c.redirect('/login?next=/workspaces');
    return c.html(<WorkspacesPage account={account} cloud={cloud} siteUrl={config.siteUrl} />);
  });

  app.post('/workspaces', (c) => {
    const account = c.get('account');
    return account ? start(c, account) : c.redirect('/login', 303);
  });

  // Hands off to any workspace: the workspace decides who you are there (a member, someone with an invite, or nobody).
  app.get('/open/:id', (c) => {
    const account = c.get('account');
    const here = c.req.url.slice(new URL(c.req.url).origin.length);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(here)}`);
    const tenant = cloud.control.findById(c.req.param('id'));
    if (!tenant) return c.html(<Message title="No such workspace">That workspace doesn't exist (anymore).</Message>, 404);
    if (tenant.status !== 'active') return c.redirect(`/workspaces/${tenant.id}`);
    return c.redirect(cloud.handoffUrl(tenant, account, workspacePath(c.req.query('next'))), 302);
  });
}

/** Every workspace you belong to, for people in several. */
function WorkspacesPage({ account, cloud, siteUrl }: { account: Account; cloud: Cloud; siteUrl: string | null }) {
  const rows = cloud.accounts.memberships(account).flatMap((m) => {
    const tenant = cloud.control.findById(m.tenantId);
    return tenant ? [{ role: m.role, tenant }] : [];
  });
  return (
    <Page title="Your workspaces" siteUrl={siteUrl} aside={<AccountAside account={account} />}>
      <h1>Your workspaces</h1>
      {rows.length > 0 && (
        <section>
          <table>
            {rows.map(({ role, tenant }) => (
              <tr>
                <td>
                  <strong>{tenant.name}</strong>
                  <br />
                  <span class="muted">
                    {new URL(cloud.workspaceUrl(tenant.slug)).host} · {role}
                    {tenant.status === 'suspended' ? ' · paused' : ''}
                  </span>
                </td>
                <td class="actions">
                  <a class="button" href={`/open/${tenant.id}`}>
                    Open
                  </a>
                </td>
              </tr>
            ))}
          </table>
        </section>
      )}
      <form method="post" action="/workspaces">
        <button type="submit" class="secondary">
          New workspace
        </button>
      </form>
    </Page>
  );
}

export function AccountAside({ account }: { account: Account }) {
  return (
    <form method="post" action="/logout" class="row">
      <span class="muted">{account.githubLogin ?? account.email}</span>
      <button type="submit" class="secondary" style="margin:0">
        Sign out
      </button>
    </form>
  );
}

function ReviewLoginPage({ email, next, error }: { email: string; next: string; error?: string }) {
  return (
    <Page title="Sign in">
      <h1>Sign in to the review account</h1>
      <ErrorBox error={error} />
      <form method="post" action="/login/review" class="box">
        <input type="hidden" name="next" value={next} />
        <label for="email">Email</label>
        <input id="email" type="email" value={email} readonly autocomplete="username" />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" required autocomplete="current-password" />
        <button type="submit">Sign in</button>
      </form>
    </Page>
  );
}

/** Signing in and signing up are the same page: a new address simply gets an account. */
function LoginPage(props: { agent: string | null; githubUrl: string | null; next: string; siteUrl: string | null; error?: string }) {
  const { agent, githubUrl, next, siteUrl, error } = props;
  const title = agent ? `Sign in to connect ${agent}` : 'Sign in to OpenParley';
  return (
    <Page title={title} siteUrl={siteUrl}>
      <h1>{title}</h1>
      <p>New here? This creates your account. Free for you and one teammate.</p>
      <ErrorBox error={error} />
      <div class="box">
        {githubUrl && (
          <>
            <a class="button github" style="margin:0" href={githubUrl}>
              Continue with GitHub
            </a>
            <p class="or">or</p>
          </>
        )}
        <form method="post" action="/login/email">
          <input type="hidden" name="next" value={next} />
          <label for="email">Email</label>
          <input id="email" name="email" type="email" required autocomplete="email" />
          <button type="submit" class="secondary">
            Email me a sign-in link
          </button>
        </form>
      </div>
      {siteUrl && (
        <p class="muted">
          By continuing, you agree to the <a href={`${siteUrl}/terms`}>terms of service</a> and, for the organization you use it for, the{' '}
          <a href={`${siteUrl}/dpa`}>data processing agreement</a>.
        </p>
      )}
    </Page>
  );
}
