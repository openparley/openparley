/** @jsxImportSource hono/jsx */
import { SIGN_IN_CODE_PARAM } from '@openparley/protocol';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { adminRoutes } from './admin';
import { confirmedEmails, verifyAssertion, type Identity } from './assertion';
import { githubAuthorizeUrl, githubIdentity } from './github';
import type { Config } from './config';
import { hashPassword, randomToken, verifyPassword } from './crypto';
import type { Mailer } from './mail';
import type { Notifier } from './notify';
import { RateLimiter } from './rate-limit';
import { allows, connectUrl, isLoopback, isOrigin, openableSites } from './origins';
import { SESSION_TTL, type Project, type Repo, type User } from './repo';
import { emailSchema, nameSchema, passwordSchema } from './validation';
import { ErrorBox, Message, Page } from './views';

const COOKIE = 'openparley_session';
// Verifying against a real hash for unknown emails keeps login timing uniform.
const DUMMY_HASH = await hashPassword(randomToken());

type Env = { Variables: { user: User | null; nonce: string } };
export type WebEnv = Env;

export interface WebOptions {
  repo: Repo;
  config: Config;
  /** Required to create the first account; printed to the server log on first boot. */
  setupToken: string | null;
  clientIp: (c: Context) => string;
  /** OAuth consent for agents; mounted here so it runs with the session, CSRF check and CSP. */
  authorize?: Hono<Env>;
  /** Null: invite links are only shown to the admin. */
  mailer?: Mailer | null;
  /** For the notification settings; without it the page says notifications are off. */
  notifier?: Notifier;
}

/** The "Continue with GitHub" button: this server's own GitHub app, or the trusted front door's sign-in. */
export function externalSignIn(config: Config): { label: string; url: (next: string) => string } | null {
  if (config.github) return { label: 'Continue with GitHub', url: (next) => `/auth/github?${new URLSearchParams({ next })}` };
  const start = config.trustedSignIn?.startUrl;
  if (start) return { label: config.trustedSignIn!.label, url: (next) => withNext(start, next) };
  return null;
}

/** The front door's own sign-in (an emailed link), for people without a password or GitHub here. */
export function accountSignIn(config: Config): ((next: string) => string) | null {
  const url = config.trustedSignIn?.accountUrl;
  return url ? (next) => withNext(url, next) : null;
}

const withNext = (url: string, next: string) => `${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams({ next })}`;

/** Where `/connect` sends the browser back: a URL on `origin`, else that origin's front page. Null if it's on another origin. */
function returnUrl(value: string | undefined, origin: string): string | null {
  try {
    const url = new URL(value || `${origin}/`);
    return url.origin === origin ? url.href : null;
  } catch {
    return null;
  }
}

/** Adds the sign-in code to the URL's hash, next to whatever was there (`#parley=t.<id>`, `#openparley`). */
function withSignInCode(back: string, code: string): string {
  const url = new URL(back);
  const rest = url.hash.replace(/^#/, '');
  url.hash = `${rest ? `${rest}&` : ''}${SIGN_IN_CODE_PARAM}=${code}`;
  return url.href;
}

export function webRoutes({ repo, config, setupToken, clientIp, authorize, mailer = null, notifier }: WebOptions): Hono<Env> {
  const web = new Hono<Env>();
  const limiter = new RateLimiter(10, 15 * 60 * 1000);
  const secure = config.publicUrl.startsWith('https://');
  const external = externalSignIn(config);
  const account = accountSignIn(config);
  const confirmMail = new RateLimiter(3, 60 * 60 * 1000);
  /** A password, or a confirmed email the front door's emailed link can match. */
  const canSignInWithoutGithub = (user: User) => !!user.passwordHash || (!!account && user.emailVerified);
  /** The site a new teammate should land on, if there is one they can open. */
  const landingSite = () => {
    for (const project of repo.listProjects()) {
      const [origin] = openableSites(project, config.publicUrl);
      if (origin) return { project, origin };
    }
    return null;
  };
  /** Just joined: straight onto the site, signed in, with OpenParley open. Without one, the admin page says hello. */
  const welcomeUrl = () => {
    const site = landingSite();
    return site ? connectUrl(site.project.id, site.origin, `${site.origin}/#openparley`) : '/admin?welcome=1';
  };

  const membersFull = () => config.limits.members !== null && repo.listActiveUsers().length >= config.limits.members;
  const admin = adminRoutes({ repo, config, mailer, notifier, external, canSignInWithoutGithub, inviteSite: () => landingSite()?.origin ?? null });
  const { requireUser, renderSettings } = admin;

  web.use('*', csrf({ origin: new URL(config.publicUrl).origin }));
  web.use('*', async (c, next) => {
    const token = getCookie(c, COOKIE);
    c.set('user', token ? repo.userForSession(token, 'web') : null);
    c.set('nonce', randomToken(16));
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; script-src 'nonce-${c.get('nonce')}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    );
  });

  const signIn = (c: Context, user: User) => {
    setCookie(c, COOKIE, repo.createSession(user.id, 'web'), {
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      path: '/',
      maxAge: SESSION_TTL / 1000,
    });
  };

  web.get('/', (c) => c.redirect(repo.hasUsers() ? '/admin' : '/setup'));

  // --- first-run setup ---------------------------------------------------

  const passwords = config.passwords !== false;

  web.get('/setup', (c) => {
    if (repo.hasUsers()) return c.redirect('/login');
    if (!passwords) return c.html(<Message title="Not set up yet">This workspace gets its owner from where it was created.</Message>, 404);
    const token = c.req.query('token') ?? '';
    if (!setupToken || token !== setupToken) {
      return c.html(
        <Page title="Set up OpenParley">
          <h1>Set up OpenParley</h1>
          <p>Open the setup link that was printed in the server log when it started. It contains a one-time token.</p>
        </Page>,
        403,
      );
    }
    return c.html(<SetupPage privacyUrl={config.privacyUrl} token={token} />);
  });

  web.post('/setup', async (c) => {
    if (repo.hasUsers()) return c.redirect('/login');
    if (!passwords) return c.notFound();
    const form = await c.req.parseBody();
    if (!setupToken || form.token !== setupToken) return c.text('Invalid setup token.', 403);
    const values = { name: String(form.name ?? ''), email: String(form.email ?? '') };
    const account = await parseAccount(form);
    if ('error' in account) return c.html(<SetupPage privacyUrl={config.privacyUrl} token={setupToken} error={account.error} values={values} />, 400);
    const user = repo.createUser({ ...account, role: 'owner' });
    repo.createFirstProject('Website');
    signIn(c, user);
    return c.redirect('/admin');
  });

  // --- sign in / out -----------------------------------------------------

  web.get('/login', (c) => {
    if (!repo.hasUsers()) return c.redirect('/setup');
    const next = safeNext(c.req.query('next'));
    if (c.get('user')) return c.redirect(next);
    if (!passwords && account) return c.redirect(account(next));
    return c.html(<LoginPage privacyUrl={config.privacyUrl} next={next} external={external} account={account} />);
  });

  web.post('/login', async (c) => {
    if (!passwords) return c.notFound();
    const form = await c.req.parseBody();
    const email = String(form.email ?? '').trim().toLowerCase();
    const next = safeNext(String(form.next ?? ''));
    const key = `${clientIp(c)}|${email}`;
    if (limiter.blocked(key)) {
      return c.html(<LoginPage privacyUrl={config.privacyUrl} next={next} email={email} external={external} account={account} error="Too many attempts. Wait a few minutes and try again." />, 429);
    }
    const user = repo.findActiveUserByEmail(email);
    // Accounts without a password (GitHub only) never match one.
    const valid = await verifyPassword(String(form.password ?? ''), user?.passwordHash || DUMMY_HASH);
    if (!user || !user.passwordHash || !valid) {
      limiter.fail(key);
      return c.html(<LoginPage privacyUrl={config.privacyUrl} next={next} email={email} external={external} account={account} error="That email and password don't match." />, 401);
    }
    limiter.reset(key);
    signIn(c, user);
    return c.redirect(next);
  });

  // --- signing in from elsewhere (GitHub, a trusted front door) ------------

  /**
   * Signs in whoever `identity` is: the account with that GitHub id, else the one with that email when
   * both sides confirmed it. Signed in already: links the GitHub account to you. No account, but `next` is
   * an invite: joins with it (the invite is the permission; the invited address stays the account's email).
   */
  const completeExternalSignIn = async (c: Context<Env>, identity: Identity, next: string) => {
    const confirmed = confirmedEmails(identity);
    const current = c.get('user');
    if (current) {
      if (identity.githubId && !repo.linkGithub(current.id, identity.githubId, identity.githubLogin ?? null)) {
        return renderSettings(c, { error: 'That GitHub account belongs to another account here.' }, 400);
      }
      if (confirmed.includes(current.email.toLowerCase())) repo.markEmailVerified(current.id);
      return c.redirect(safeNext(next));
    }
    let user = identity.githubId ? repo.findActiveUserByGithub(identity.githubId) : null;
    for (const email of confirmed) {
      if (user) break;
      const byEmail = repo.findActiveUserByEmail(email);
      if (byEmail?.emailVerified) user = byEmail;
    }
    if (user) {
      if (identity.githubId && !user.githubId) {
        repo.linkGithub(user.id, identity.githubId, identity.githubLogin ?? null);
        // Added by email alone, so nobody chose this name: take the one from GitHub.
        const name = nameSchema.safeParse(identity.name);
        if (name.success && !user.passwordHash && user.name === user.email.split('@')[0]) repo.setName(user.id, name.data);
      }
      if (confirmed.includes(user.email.toLowerCase())) repo.markEmailVerified(user.id);
      signIn(c, user);
      return c.redirect(safeNext(next));
    }
    const inviteToken = /^\/invite\/([A-Za-z0-9_-]+)$/.exec(next)?.[1];
    const invite = inviteToken ? repo.findUsableInvite(inviteToken) : null;
    if (invite && (identity.email || invite.email)) {
      if (membersFull()) return c.html(<Message title="No seats left">This OpenParley server is full. Ask an admin to make room, then use this link again.</Message>, 403);
      // The account's email has to be one it can sign in with again: without GitHub, that's a confirmed one.
      const invited = invite.email?.toLowerCase();
      const email = invited && (identity.githubId || confirmed.includes(invited)) ? invite.email! : (confirmed[0] ?? invite.email ?? identity.email!);
      if (repo.emailTaken(email)) return c.html(<Message title="Account exists">An account with {email} already exists here. Sign in to it instead.</Message>, 409);
      const joined = repo.acceptInvite(inviteToken!, {
        email,
        name: identity.name || identity.githubLogin || email.split('@')[0]!,
        passwordHash: '',
        emailVerified: confirmed.includes(email.toLowerCase()),
        githubId: identity.githubId ?? null,
        githubLogin: identity.githubLogin ?? null,
      });
      if (joined) {
        signIn(c, joined);
        return c.redirect(welcomeUrl());
      }
    }
    const who = identity.githubLogin ? `GitHub account ${identity.githubLogin}` : (identity.email ?? 'that account');
    return c.html(
      <Message title="No account here">
        There's no account for {who} here{identity.githubLogin ? ' yet' : ''}. Ask an admin for an invite link
        {passwords ? ', or sign in with your email and password and connect GitHub on the admin page' : ''}.
      </Message>,
      403,
    );
  };

  web.get('/auth/handoff', async (c) => {
    const door = config.trustedSignIn;
    if (!door) return c.notFound();
    const verified = verifyAssertion(door.key, config.publicUrl, c.req.query('token') ?? '');
    if (!verified || !repo.useAssertion(verified.nonce, verified.exp)) {
      return c.html(<Message title="Sign-in link expired">This sign-in link has expired or was used already. Go back and try again.</Message>, 400);
    }
    return completeExternalSignIn(c, verified.identity, c.req.query('next') ?? '/admin');
  });

  // This server's own GitHub app (self-hosting). The state cookie ties the callback to this browser.
  const GITHUB_STATE = 'openparley_github';
  web.get('/auth/github', (c) => {
    if (!config.github) return c.notFound();
    const state = randomToken(16);
    setCookie(c, GITHUB_STATE, `${state}|${safeNext(c.req.query('next'))}`, { httpOnly: true, secure, sameSite: 'Lax', path: '/auth/github', maxAge: 600 });
    return c.redirect(githubAuthorizeUrl(config.github, `${config.publicUrl}/auth/github/callback`, state));
  });

  web.get('/auth/github/callback', async (c) => {
    if (!config.github) return c.notFound();
    const [state, next = '/admin'] = (getCookie(c, GITHUB_STATE) ?? '').split('|');
    deleteCookie(c, GITHUB_STATE, { path: '/auth/github' });
    const code = c.req.query('code');
    if (!state || !code || c.req.query('state') !== state) {
      return c.html(<Message title="Sign-in expired">That GitHub sign-in didn't come from this browser, or took too long. Try again.</Message>, 400);
    }
    let identity: Identity;
    try {
      identity = await githubIdentity(config.github, code, `${config.publicUrl}/auth/github/callback`);
    } catch (error) {
      console.error('GitHub sign-in failed:', error);
      return c.html(<Message title="GitHub sign-in failed">GitHub didn't confirm who you are. Try again in a moment.</Message>, 502);
    }
    return completeExternalSignIn(c, identity, next);
  });

  // --- confirming an email address -----------------------------------------

  web.post('/admin/email-confirmation', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const user = c.get('user')!;
    if (user.emailVerified) return c.redirect('/admin/settings');
    if (!mailer || confirmMail.blocked(user.id)) return renderSettings(c, { error: "We couldn't send the confirmation email. Try again later." }, 400);
    confirmMail.fail(user.id);
    const link = `${config.publicUrl}/confirm-email/${repo.createEmailConfirmation(user.id, user.email)}`;
    try {
      await mailer.send({
        to: user.email,
        subject: 'Confirm your email for OpenParley',
        text: ['To confirm this is your address on OpenParley, open:', link, '', "The link works for 24 hours. If you didn't ask for this, ignore this email."].join('\n'),
      });
    } catch (error) {
      console.error('Sending an email confirmation failed:', error);
      return renderSettings(c, { error: "We couldn't send the confirmation email. Try again later." }, 400);
    }
    return renderSettings(c, { confirmation: user.email });
  });

  // Opening the link changes nothing (mail scanners prefetch links); the button confirms.
  web.get('/confirm-email/:token', (c) =>
    c.html(
      <Page title="Confirm your email">
        <h1>Confirm your email</h1>
        <form method="post">
          <button type="submit">Confirm my email</button>
        </form>
      </Page>,
    ),
  );

  web.post('/confirm-email/:token', (c) => {
    const user = repo.confirmEmail(c.req.param('token'));
    if (!user) return c.html(<Message title="Link expired">This confirmation link has expired or was used already. Ask for a new one under Settings.</Message>, 404);
    return c.html(<Message title="Email confirmed">{user.email} is confirmed. You can close this page.</Message>);
  });

  web.post('/logout', (c) => {
    const token = getCookie(c, COOKIE);
    if (token) repo.deleteSession(token);
    deleteCookie(c, COOKIE, { path: '/' });
    if (passwords) return c.redirect('/login');
    // The front door may still know this browser, so /login could sign it straight back in.
    return c.html(
      <Message title="You're signed out">
        <a href="/login">Sign in again</a>
      </Message>,
    );
  });

  // --- signing in on a site --------------------------------------------------
  // The overlay sends the browser here; it goes back to the page with a single-use code for that origin.

  const siteRequests = new RateLimiter(10, 60 * 60 * 1000);

  web.get('/connect', (c) => {
    const projectId = c.req.query('project') ?? '';
    const origin = c.req.query('origin') ?? '';
    const project = repo.findProject(projectId);
    if (!project) {
      return c.html(<Message title="Unknown project">This site is configured with a project key that doesn't exist on this server.</Message>, 404);
    }
    const back = isOrigin(origin) ? returnUrl(c.req.query('return'), origin) : null;
    if (!back) return c.html(<Message title="Unknown site">This sign-in link doesn't say which site it's for.</Message>, 400);
    const user = c.get('user');
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(connectUrl(project.id, origin, back))}`);
    // Anyone's own machine works without being listed, but always with a click: any local app could carry this project's key.
    if (isLoopback(origin)) return c.html(<LocalSitePage project={project} origin={origin} back={back} userName={user.name} />);
    if (!allows(project.origins, origin)) {
      // Only an admin can widen the list, and only deliberately: never for members, never by default.
      if (user.role === 'member') return c.html(<SiteNotAllowedPage project={project} origin={origin} back={back} />, 403);
      return c.html(<AllowOriginPage project={project} origin={origin} back={back} />, 403);
    }
    return continueToSite(c, withSignInCode(back, repo.createSignInCode(user.id, origin)), origin);
  });

  web.post('/connect/local', async (c) => {
    const form = await c.req.parseBody();
    const project = repo.findProject(String(form.project ?? ''));
    const origin = String(form.origin ?? '');
    const user = c.get('user');
    const back = isOrigin(origin) && isLoopback(origin) ? returnUrl(String(form.return ?? ''), origin) : null;
    if (!project || !back) return c.html(<Message title="Unknown site">This request doesn't name a project and an app on this computer.</Message>, 400);
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(connectUrl(project.id, origin, back))}`);
    return continueToSite(c, withSignInCode(back, repo.createSignInCode(user.id, origin)), origin);
  });

  web.post('/connect/allow', async (c) => {
    const form = await c.req.parseBody();
    const project = repo.findProject(String(form.project ?? ''));
    const origin = String(form.origin ?? '');
    const user = c.get('user');
    const back = isOrigin(origin) ? returnUrl(String(form.return ?? ''), origin) : null;
    if (!project || !back) return c.html(<Message title="Unknown site">This request doesn't name a project and a site.</Message>, 400);
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(connectUrl(project.id, origin, back))}`);
    if (user.role === 'member') return c.html(<Message title="Admins only">Ask an admin of this workspace to add the site.</Message>, 403);
    if (!allows(project.origins, origin)) repo.updateProject(project.id, project.name, [...project.origins, origin]);
    repo.takeSiteRequest(project.id, origin);
    return c.redirect(connectUrl(project.id, origin, back), 303);
  });

  // A member on a site that isn't listed asks the admins, instead of having to pass the address on themselves.
  web.post('/connect/request', async (c) => {
    const form = await c.req.parseBody();
    const project = repo.findProject(String(form.project ?? ''));
    const origin = String(form.origin ?? '');
    const user = c.get('user');
    if (!project || !isOrigin(origin)) return c.html(<Message title="Unknown site">This request doesn't name a project and a site.</Message>, 400);
    if (!user) return c.redirect('/login');
    if (allows(project.origins, origin)) return c.redirect(connectUrl(project.id, origin, returnUrl(String(form.return ?? ''), origin) ?? `${origin}/`), 303);
    if (siteRequests.blocked(user.id)) return c.html(<Message title="Too many requests">Try again in an hour, or ask an admin directly.</Message>, 429);
    siteRequests.fail(user.id);
    if (repo.requestSite(project.id, origin, user.id) && mailer) {
      const admins = repo.listActiveUsers().filter((u) => u.role !== 'member' && u.id !== user.id);
      const sent = await Promise.allSettled(
        admins.map((admin) =>
          mailer.send({
            to: admin.email,
            replyTo: user.email,
            subject: `${user.name} asked to use OpenParley on ${new URL(origin).host}`,
            text: [
              `${user.name} wants to comment on ${origin} with OpenParley, as a site of ${project.name}.`,
              '',
              `Add it (or dismiss the request) on the admin page: ${config.publicUrl}/admin#site-requests`,
              '',
              'Only add sites you run: every site on the list can sign in anyone in your workspace who opens it.',
            ].join('\n'),
          }),
        ),
      );
      for (const result of sent) if (result.status === 'rejected') console.error('Sending a site request failed:', result.reason);
    }
    return c.html(
      <Message title="Asked">
        We've asked the admins of this workspace to add <code>{origin}</code>. You'll get an email when they do{mailer ? '' : ' (if this server sends email)'}; then sign in on the site again.
      </Message>,
    );
  });

  // --- invites -----------------------------------------------------------

  web.get('/invite/:token', (c) => {
    const invite = repo.findUsableInvite(c.req.param('token'));
    if (!invite) return c.html(<Message title="Invite expired">This invite link is invalid, already used, or expired. Ask for a new one.</Message>, 404);
    return c.html(
      <InvitePage
        privacyUrl={config.privacyUrl}
        token={c.req.param('token')}
        values={invite.email ? { name: '', email: invite.email } : undefined}
        external={external}
        account={account}
        passwords={passwords}
      />,
    );
  });

  web.post('/invite/:token', async (c) => {
    if (!passwords) return c.notFound();
    const token = c.req.param('token');
    const key = `${clientIp(c)}|invite`;
    if (limiter.blocked(key)) return c.text('Too many attempts. Try again later.', 429);
    if (!repo.findUsableInvite(token)) {
      limiter.fail(key);
      return c.html(<Message title="Invite expired">This invite link is invalid, already used, or expired. Ask for a new one.</Message>, 404);
    }
    const form = await c.req.parseBody();
    const values = { name: String(form.name ?? ''), email: String(form.email ?? '') };
    const account = await parseAccount(form);
    if ('error' in account) return c.html(<InvitePage privacyUrl={config.privacyUrl} token={token} error={account.error} values={values} external={external} account={accountSignIn(config)} />, 400);
    if (membersFull()) {
      return c.html(<Message title="No seats left">This OpenParley server is full. Ask an admin to make room, then use this link again.</Message>, 403);
    }
    const user = repo.acceptInvite(token, account);
    if (!user) return c.html(<Message title="Invite expired">This invite link is invalid, already used, or expired. Ask for a new one.</Message>, 404);
    signIn(c, user);
    return c.redirect(welcomeUrl());
  });

  async function parseAccount(form: Record<string, unknown>) {
    const name = nameSchema.safeParse(form.name);
    const email = emailSchema.safeParse(form.email);
    const password = passwordSchema.safeParse(form.password);
    for (const result of [name, email, password]) {
      if (!result.success) return { error: result.error.issues[0]!.message };
    }
    if (repo.emailTaken(email.data!)) return { error: 'An account with that email already exists.' };
    return { name: name.data!, email: email.data!, passwordHash: await hashPassword(password.data!) };
  }

  web.route('/admin', admin.routes);
  if (authorize) web.route('/oauth/authorize', authorize);

  return web;
}

/**
 * `/unsubscribe/:token`, the link in every notification email. Opening it changes nothing (mail
 * scanners prefetch links); the button, or a mail client's one-click POST (RFC 8058), switches
 * email notifications off. The token is the credential, so there's no session or CSRF check.
 */
export function unsubscribeRoutes(repo: Repo): Hono {
  const routes = new Hono();
  routes.use('*', async (c, next) => {
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  });
  const gone = (c: Context) =>
    c.html(<Message title="Link expired">This unsubscribe link doesn't work anymore. Sign in to change your notification settings.</Message>, 404);
  routes.get('/:token', (c) => {
    const user = repo.userForUnsubscribeToken(c.req.param('token'));
    if (!user) return gone(c);
    return c.html(
      <Page title="Unsubscribe">
        <h1>Stop notification emails?</h1>
        <p>{user.email} won't get emails about threads and mentions anymore.</p>
        <form method="post">
          <button type="submit">Unsubscribe</button>
        </form>
      </Page>,
    );
  });
  routes.post('/:token', (c) => {
    const user = repo.userForUnsubscribeToken(c.req.param('token'));
    if (!user) return gone(c);
    repo.setNotificationChannel(user.id, 'email', false);
    return c.html(
      <Page title="Unsubscribed">
        <h1>You're unsubscribed</h1>
        <p>
          {user.email} won't get notification emails anymore. Changed your mind? Switch them back on in your{' '}
          <a href="/admin/settings#notifications">notification settings</a>.
        </p>
      </Page>,
    );
  });
  return routes;
}

/** Only same-site relative redirects, so `next` can't send people to another site. */
function safeNext(next: string | undefined): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/admin';
}

// --- views -----------------------------------------------------------------

function LocalSitePage({ project, origin, back, userName }: { project: Project; origin: string; back: string; userName: string }) {
  const host = new URL(origin).host;
  return (
    <Page title={`Use OpenParley on ${host}?`}>
      <h1>Use OpenParley on {host}?</h1>
      <p>You'll be signed in there as {userName}. Only continue if this is an app you're running yourself.</p>
      <form method="post" action="/connect/local" class="row">
        <input type="hidden" name="project" value={project.id} />
        <input type="hidden" name="origin" value={origin} />
        <input type="hidden" name="return" value={back} />
        <button type="submit">Continue</button>
        <a class="button secondary" href={back}>
          Cancel
        </a>
      </form>
    </Page>
  );
}

function AllowOriginPage({ project, origin, back }: { project: Project; origin: string; back: string }) {
  return (
    <Page title="Add this site?">
      <h1>Add this site?</h1>
      <p>
        <code>{origin}</code> isn't one of the sites of <strong>{project.name}</strong> yet. Add it and you're signed in there.
      </p>
      <p class="muted">
        Only add sites you run. Every site on the list can sign in anyone in this workspace who opens it, and read and post threads as them.
      </p>
      <form method="post" action="/connect/allow">
        <input type="hidden" name="project" value={project.id} />
        <input type="hidden" name="origin" value={origin} />
        <input type="hidden" name="return" value={back} />
        <button type="submit">Add {origin}</button>
      </form>
      <p class="muted">
        Not your site? <a href={back}>Go back</a>. You can always edit the list on the <a href="/admin">admin page</a>.
      </p>
    </Page>
  );
}

function SiteNotAllowedPage({ project, origin, back }: { project: Project; origin: string; back: string }) {
  return (
    <Page title="Site not allowed">
      <h1>This site isn't on the list yet</h1>
      <p>
        <code>{origin}</code> isn't one of the sites of <strong>{project.name}</strong>, so OpenParley can't sign you in there. An admin can add it.
      </p>
      <form method="post" action="/connect/request">
        <input type="hidden" name="project" value={project.id} />
        <input type="hidden" name="origin" value={origin} />
        <input type="hidden" name="return" value={back} />
        <button type="submit">Ask an admin to add it</button>
      </form>
      <p class="muted">
        <a href={back}>Go back</a>
      </p>
    </Page>
  );
}

/**
 * Back to the site with a page instead of a 302: browsers apply this page's `form-action 'self'` CSP to
 * redirects after a form post (sign-in, Add this site), which would block a 302 to another origin.
 */
function continueToSite(c: Context<Env>, url: string, origin: string) {
  return c.html(
    <Page title="Signing in" head={<meta http-equiv="refresh" content={`0;url=${url}`} />}>
      <h1>Signing in…</h1>
      <p>
        Back to <a href={url}>{new URL(origin).host}</a>.
      </p>
    </Page>,
  );
}

function AccountFields({ values }: { values?: { name: string; email: string } }) {
  return (
    <>
      <label for="name">Name</label>
      <input id="name" name="name" required maxlength={80} autocomplete="name" value={values?.name} />
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" value={values?.email} />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength={10} autocomplete="new-password" />
    </>
  );
}

function PrivacyLine({ privacyUrl }: { privacyUrl: string | null }) {
  return privacyUrl ? (
    <p class="muted">
      How your account details are handled: <a href={privacyUrl}>privacy policy</a>.
    </p>
  ) : null;
}

type AccountPageProps = {
  privacyUrl: string | null;
  token: string;
  error?: string;
  values?: { name: string; email: string };
  external?: External;
  account?: ((next: string) => string) | null;
};

function SetupPage({ privacyUrl, token, error, values }: AccountPageProps) {
  return (
    <Page title="Set up OpenParley">
      <h1>Set up OpenParley</h1>
      <p class="muted">Create the owner account for this server. You can invite your team afterwards.</p>
      <ErrorBox error={error} />
      <form method="post" class="box">
        <input type="hidden" name="token" value={token} />
        <AccountFields values={values} />
        <button type="submit">Create owner account</button>
      </form>
      <PrivacyLine privacyUrl={privacyUrl} />
    </Page>
  );
}

export type External = { label: string; url: (next: string) => string } | null;

function ExternalButton({ external, next, label }: { external: External; next: string; label?: string }) {
  return external ? (
    <p>
      <a class="button github" href={external.url(next)}>
        {label ?? external.label}
      </a>
    </p>
  ) : null;
}

function EmailLinkButton({ account, next, label = 'Email me a sign-in link' }: { account?: ((next: string) => string) | null; next: string; label?: string }) {
  return account ? (
    <p>
      <a class="button secondary" href={account(next)}>
        {label}
      </a>
    </p>
  ) : null;
}

function AccountLink({ account, next, text }: { account?: ((next: string) => string) | null; next: string; text: string }) {
  return account ? (
    <p class="muted">
      {text} <a href={account(next)}>Use an emailed link</a>.
    </p>
  ) : null;
}

function LoginPage(props: {
  privacyUrl: string | null;
  next: string;
  email?: string;
  error?: string;
  external: External;
  account: ((next: string) => string) | null;
}) {
  const { privacyUrl, next, email, error, external, account } = props;
  return (
    <Page title="Sign in">
      <h1>Sign in to OpenParley</h1>
      <ErrorBox error={error} />
      <ExternalButton external={external} next={next} />
      <form method="post" action="/login" class="box">
        <input type="hidden" name="next" value={next} />
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required autocomplete="email" value={email} autofocus />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" required autocomplete="current-password" />
        <button type="submit">Sign in</button>
      </form>
      <AccountLink account={account} next={next} text="No password?" />
      <p class="muted">No account? Ask an admin of this server for an invite link.</p>
      <PrivacyLine privacyUrl={privacyUrl} />
    </Page>
  );
}

function InvitePage({ privacyUrl, token, error, values, external = null, account = null, passwords = true }: AccountPageProps & { passwords?: boolean }) {
  const next = `/invite/${token}`;
  return (
    <Page title="Join OpenParley">
      <h1>Join your team on OpenParley</h1>
      <ErrorBox error={error} />
      <ExternalButton external={external} next={next} label={external?.label.replace(/^Continue/, 'Join')} />
      {passwords ? (
        <>
          {external && <p class="muted">Or create a password:</p>}
          <form method="post" action={`/invite/${encodeURIComponent(token)}`} class="box">
            <AccountFields values={values} />
            <button type="submit">Create account</button>
          </form>
          <AccountLink account={account} next={next} text="Rather not have a password?" />
        </>
      ) : (
        <EmailLinkButton account={account} next={next} label="Join with an emailed link" />
      )}
      <PrivacyLine privacyUrl={privacyUrl} />
    </Page>
  );
}
