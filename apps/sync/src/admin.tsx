/** @jsxImportSource hono/jsx */
import { LIMITS } from '@openparley/protocol';
import { Hono, type Context } from 'hono';
import type { Child } from 'hono/jsx';
import type { Config } from './config';
import type { Mailer } from './mail';
import type { Notifier } from './notify';
import { allows, connectUrl, isLoopback, isOrigin, isWildcard, parseOriginEntry } from './origins';
import { RateLimiter } from './rate-limit';
import { NOTIFY_LEVELS, type AgentToken, type Invite, type NotificationSettings, type NotifyLevel, type Project, type Repo, type SiteRequest, type User } from './repo';
import { AGENTS, connectCommand, SETUP_REQUEST, scriptTag } from './setup-prompt';
import { agentNameSchema, emailSchema, handleSchema, nameSchema } from './validation';
import { COPY_SCRIPT, ErrorBox, Message, Page } from './views';
import type { External, WebEnv as Env } from './web';

export interface AdminOptions {
  repo: Repo;
  config: Config;
  mailer: Mailer | null;
  notifier?: Notifier;
  external: External;
  canSignInWithoutGithub: (user: User) => boolean;
  /** The site a new teammate lands on, named in the invite email. */
  inviteSite: () => string | null;
}

/**
 * `/admin`, in three views: how to start (until the first thread), the workspace (sites, agents, team),
 * and `/admin/settings` for everything you rarely touch.
 */
export function adminRoutes({ repo, config, mailer, notifier, external, canSignInWithoutGithub, inviteSite }: AdminOptions) {
  const routes = new Hono<Env>();
  const { limits } = config;
  // Invite emails go to other people's inboxes and count against the mail quota.
  const inviteMail = new RateLimiter(30, 60 * 60 * 1000);
  const mcpUrl = config.mcpUrl ?? `${config.publicUrl}/mcp`;
  const workspace = config.name ?? new URL(config.publicUrl).host;

  const requireUser = (c: Context<Env>) => {
    if (!c.get('user')) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    return null;
  };
  const requireAdmin = (c: Context<Env>) => {
    const redirect = requireUser(c);
    if (redirect) return redirect;
    if (c.get('user')!.role === 'member') return c.html(<Message title="Admins only">Ask an admin of this workspace to do this.</Message>, 403);
    return null;
  };

  const renderWorkspace = (c: Context<Env>, flash?: Flash, status: 200 | 400 = 200) => {
    const user = c.get('user')!;
    const admin = user.role !== 'member';
    return c.html(
      <WorkspacePage
        workspace={workspace}
        user={user}
        config={config}
        mcpUrl={mcpUrl}
        projects={repo.listProjects()}
        members={admin ? repo.listActiveUsers() : []}
        invites={admin ? repo.listPendingInvites() : []}
        siteRequests={admin ? repo.listSiteRequests() : []}
        agents={repo.listAgentTokens(admin ? null : user.id)}
        threadsCreated={repo.threadsCreated()}
        flash={flash}
        nonce={c.get('nonce')}
      />,
      status,
    );
  };

  const renderSettings = (c: Context<Env>, flash?: Flash, status: 200 | 400 = 200) => {
    const user = c.get('user')!;
    return c.html(
      <SettingsPage
        workspace={workspace}
        user={user}
        config={config}
        mcpUrl={mcpUrl}
        projects={repo.listProjects()}
        notifications={{
          settings: repo.notificationSettings(user.id),
          channels: (notifier?.channels ?? []).map((channel) => ({ id: channel.id, label: channel.label, defaultOn: channel.defaultOn, address: channel.address(user) })),
          quietSeconds: Math.round((notifier?.quietMs ?? 60_000) / 1000),
        }}
        canConfirmEmail={!!mailer}
        external={external}
        canDisconnectGithub={canSignInWithoutGithub(user)}
        flash={flash}
        nonce={c.get('nonce')}
      />,
      status,
    );
  };

  routes.get('/', (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const welcome = c.req.query('welcome') === '1';
    const waiting = c.get('user')!.role !== 'member' && repo.listSiteRequests().length > 0;
    if (repo.threadsCreated() > 0 || welcome || waiting || c.req.query('show') === 'all') return renderWorkspace(c, welcome ? { welcome: true } : undefined);
    return c.html(<StartPage user={c.get('user')!} publicUrl={config.publicUrl} mcpUrl={mcpUrl} projects={repo.listProjects()} nonce={c.get('nonce')} />);
  });

  /** The start page asks this until someone wrote the first thread. */
  routes.get('/started', (c) => (c.get('user') ? c.json({ started: repo.threadsCreated() > 0 }) : c.json({ started: false }, 401)));

  routes.get('/settings', (c) => {
    const saved = c.req.query('saved');
    return requireUser(c) ?? renderSettings(c, saved === 'notifications' || saved === 'handle' || saved === 'name' ? { saved } : undefined);
  });

  // --- sites -----------------------------------------------------------------

  routes.post('/sites', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const project = repo.findProject(String(form.project ?? ''));
    if (!project) return renderWorkspace(c, { error: "That project doesn't exist anymore." }, 400);
    const parsed = parseOriginEntry(String(form.origin ?? '').trim());
    if ('error' in parsed) return renderWorkspace(c, { error: parsed.error }, 400);
    const site = parsed.entry;
    const without = (list: string[]) => list.filter((entry) => entry !== site);
    if (form.action === 'remove') repo.updateProject(project.id, project.name, without(project.origins), without(project.production));
    else repo.updateProject(project.id, project.name, [...without(project.origins), site], form.production ? [...without(project.production), site] : without(project.production));
    return c.redirect('/admin?show=all', 303);
  });

  routes.post('/site-requests', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const project = repo.findProject(String(form.project ?? ''));
    const origin = String(form.origin ?? '');
    if (!project || !isOrigin(origin)) return c.redirect('/admin?show=all');
    const asker = repo.takeSiteRequest(project.id, origin);
    if (form.action === 'add') {
      if (!allows(project.origins, origin)) repo.updateProject(project.id, project.name, [...project.origins, origin]);
      if (asker && mailer) {
        const link = `${config.publicUrl}${connectUrl(project.id, origin, `${origin}/#openparley`)}`;
        await mailer
          .send({
            to: asker.email,
            subject: `You can use OpenParley on ${new URL(origin).host} now`,
            text: [`${c.get('user')!.name} added ${origin} to ${project.name}. Open it with OpenParley switched on:`, link].join('\n'),
          })
          .catch((error) => console.error('Sending a site approval failed:', error));
      }
    }
    return c.redirect('/admin?show=all');
  });

  // --- team ------------------------------------------------------------------

  const seatsTaken = () => repo.listActiveUsers().length + repo.listPendingInvites().length;

  routes.post('/invites', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const role = form.role === 'admin' ? 'admin' : 'member';
    const rawEmail = String(form.email ?? '').trim();
    const email = rawEmail ? emailSchema.safeParse(rawEmail) : null;
    if (email && !email.success) return renderWorkspace(c, { error: email.error.issues[0]!.message }, 400);
    if (limits.members !== null && seatsTaken() >= limits.members) {
      return renderWorkspace(
        c,
        {
          error: `This ${config.limitsUrl ? 'plan' : 'server'} allows up to ${limits.members} ${limits.members === 1 ? 'member' : 'members'}, counting pending invites. ${config.limitsUrl ? 'Upgrade, or remove someone first.' : 'Remove someone or revoke an invite first.'}`,
        },
        400,
      );
    }
    const inviter = c.get('user')!;
    const { token } = repo.createInvite(role, inviter.id, email?.data ?? null);
    const link = `${config.publicUrl}/invite/${token}`;
    // Rendered directly (not redirected) so the token never lands in a URL or browser history.
    if (!email) return renderWorkspace(c, { invite: link });
    if (!mailer) return renderWorkspace(c, { invite: link, to: email.data, mail: 'off' });
    if (inviteMail.blocked(inviter.id)) return renderWorkspace(c, { invite: link, to: email.data, mail: 'failed' });
    inviteMail.fail(inviter.id);
    try {
      await mailer.send(inviteEmail({ to: email.data, inviter, link, projects: repo.listProjects(), site: inviteSite() }));
      return renderWorkspace(c, { invite: link, to: email.data, mail: 'sent' });
    } catch (error) {
      console.error('Sending an invite failed:', error);
      return renderWorkspace(c, { invite: link, to: email.data, mail: 'failed' });
    }
  });

  routes.post('/invites/:id/revoke', (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    repo.revokeInvite(c.req.param('id'));
    return c.redirect('/admin?show=all', 303);
  });

  routes.post('/members/:id', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const target = repo.findActiveUser(c.req.param('id'));
    const me = c.get('user')!;
    if (!target || target.role === 'owner' || target.id === me.id) return c.redirect('/admin?show=all', 303);
    const form = await c.req.parseBody();
    if (form.action === 'remove') {
      if (form.confirm !== 'yes') return renderWorkspace(c, { error: `Tick the box to confirm removing ${target.name}.` }, 400);
      repo.removeUser(target.id);
    } else {
      repo.setRole(target.id, form.role === 'admin' ? 'admin' : 'member');
    }
    return c.redirect('/admin?show=all', 303);
  });

  // --- agents ----------------------------------------------------------------

  // Everyone manages their own agents; an agent can do what its user can in the overlay, minus starting and deleting.
  routes.post('/agents', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const name = agentNameSchema.safeParse(form.name);
    if (!name.success) return renderSettings(c, { error: name.error.issues[0]!.message }, 400);
    const { token } = repo.createAgentToken(c.get('user')!.id, name.data);
    // Rendered directly (not redirected) so the token never lands in a URL or browser history.
    return renderSettings(c, { agent: { name: name.data, token: `${config.mcpTokenPrefix ?? ''}${token}` } });
  });

  // Admins can rename and disconnect anyone's agent, as they can remove anyone.
  routes.post('/agents/:id', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const user = c.get('user')!;
    const name = agentNameSchema.safeParse((await c.req.parseBody()).name);
    if (!name.success) return renderWorkspace(c, { error: name.error.issues[0]!.message }, 400);
    repo.renameAgentToken(c.req.param('id'), user.role === 'member' ? user.id : null, name.data);
    return c.redirect('/admin?show=all', 303);
  });

  routes.post('/agents/:id/revoke', (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const user = c.get('user')!;
    repo.deleteAgentToken(c.req.param('id'), user.role === 'member' ? user.id : null);
    return c.redirect('/admin?show=all', 303);
  });

  // --- projects --------------------------------------------------------------

  routes.post('/projects', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    if (limits.projects !== null && repo.listProjects().length >= limits.projects) {
      return renderSettings(c, { error: `This server allows up to ${limits.projects} projects. Delete one or raise the limit.` }, 400);
    }
    const name = String((await c.req.parseBody()).name ?? '').trim().slice(0, 80);
    if (!name) return renderSettings(c, { error: 'Give the project a name.' }, 400);
    repo.createProject(name, []);
    return c.redirect('/admin/settings#projects', 303);
  });

  routes.post('/projects/:id', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const project = repo.findProject(c.req.param('id'));
    if (!project) return c.redirect('/admin/settings', 303);
    const form = await c.req.parseBody();
    if (form.action === 'delete') {
      if (form.confirm !== 'yes') return renderSettings(c, { error: `Tick the box to confirm deleting ${project.name}.` }, 400);
      repo.deleteProject(project.id);
    } else {
      repo.updateProject(project.id, String(form.name ?? '').trim().slice(0, 80) || project.name, project.origins);
    }
    return c.redirect('/admin/settings#projects', 303);
  });

  // --- your account ----------------------------------------------------------

  routes.post('/name', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const name = nameSchema.safeParse((await c.req.parseBody()).name);
    if (!name.success) return renderSettings(c, { error: name.error.issues[0]!.message }, 400);
    repo.setName(c.get('user')!.id, name.data);
    return c.redirect('/admin/settings?saved=name#account', 303);
  });

  routes.post('/handle', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const handle = handleSchema.safeParse(form.handle);
    if (!handle.success) return renderSettings(c, { error: handle.error.issues[0]!.message }, 400);
    if (!repo.setHandle(c.get('user')!.id, handle.data)) return renderSettings(c, { error: `@${handle.data} is taken. Try another one.` }, 400);
    return c.redirect('/admin/settings?saved=handle#notifications', 303);
  });

  routes.post('/notifications', async (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const user = c.get('user')!;
    const form = await c.req.parseBody();
    const level = asLevel(form.level) ?? 'participating';
    const projects: Record<string, NotifyLevel> = {};
    for (const project of repo.listProjects()) {
      const override = asLevel(form[`project:${project.id}`]);
      if (override && override !== level) projects[project.id] = override;
    }
    repo.saveNotificationLevels(user.id, level, projects);
    for (const channel of notifier?.channels ?? []) repo.setNotificationChannel(user.id, channel.id, form[`channel:${channel.id}`] === 'on');
    return c.redirect('/admin/settings?saved=notifications#notifications', 303);
  });

  routes.post('/github/disconnect', (c) => {
    const denied = requireUser(c);
    if (denied) return denied;
    const user = c.get('user')!;
    if (!canSignInWithoutGithub(user)) return renderSettings(c, { error: "GitHub is your only way to sign in here, so it can't be disconnected." }, 400);
    repo.unlinkGithub(user.id);
    return c.redirect('/admin/settings', 303);
  });

  return { routes, requireUser, renderSettings };
}

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

const asLevel = (value: unknown): NotifyLevel | null => (NOTIFY_LEVELS as readonly unknown[]).includes(value) ? (value as NotifyLevel) : null;

const LEVEL_LABELS: Record<NotifyLevel, string> = {
  off: 'Nothing',
  mentions: 'Only when someone mentions me',
  participating: "Mentions, and threads I'm in",
  everything: 'Everything: every new thread and reply',
};

function ago(time: number, now = Date.now()): string {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'just now';
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return n > 30 && unit === 'day' ? `on ${day(time)}` : `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/** Cursor's one-click install link (cursor.com/docs: MCP deeplinks). */
function cursorInstall(url: string): string {
  return `cursor://anysphere.cursor-deeplink/mcp/install?${new URLSearchParams({ name: 'openparley', config: Buffer.from(JSON.stringify({ url })).toString('base64') })}`;
}

/** VS Code's one-click install link (`vscode:mcp/install?<config>`). */
function vscodeInstall(url: string): string {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'openparley', type: 'http', url }))}`;
}

function inviteEmail({ to, inviter, link, projects, site }: { to: string; inviter: User; link: string; projects: Project[]; site: string | null }) {
  const names = projects.map((p) => p.name);
  const what = names.length === 0 ? 'your team\'s sites' : names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return {
    to,
    replyTo: inviter.email,
    subject: `${inviter.name} invited you to OpenParley`,
    text: [
      `${inviter.name} invited you to review ${what} with OpenParley.`,
      '',
      'Point at any element of the live site and start a thread right there. Your team replies in the thread, and coding agents can pick it up, make the change and reply too. No screenshots, no "the second button, no, the other one".',
      '',
      'Join (the link works once, for 7 days):',
      link,
      '',
      site
        ? `Then you're on ${site} with OpenParley open: press C, click anything and write.`
        : "After that you'll see a link to each site that switches OpenParley on in your browser.",
    ].join('\n'),
  };
}

type Flash =
  | { error: string }
  | { invite: string; to?: string; mail?: 'sent' | 'off' | 'failed' }
  | { agent: { name: string; token: string } }
  | { welcome: true }
  | { saved: 'notifications' | 'handle' | 'name' }
  | { confirmation: string };

// --- views -----------------------------------------------------------------

const SignedIn = ({ user }: { user: User }) => (
  <form method="post" action="/logout" class="row">
    <span class="muted">
      {user.name} · {user.role}
    </span>
    <button type="submit" class="secondary">
      Sign out
    </button>
  </form>
);

const Script = ({ nonce, code }: { nonce: string; code: string }) => <script nonce={nonce} dangerouslySetInnerHTML={{ __html: code }} />;

function Copyable({ id, text }: { id: string; text: string }) {
  return (
    <div class="copy">
      <pre id={id}>{text}</pre>
      <button type="button" class="secondary" data-copy={id}>
        Copy
      </button>
    </div>
  );
}

function ConnectAgent({ mcpUrl }: { mcpUrl: string }) {
  return (
    <>
      <Copyable id="mcp-command" text={connectCommand(AGENTS[0]!, mcpUrl)} />
      <p class="muted" style="margin:8px 0 0">
        For Claude Code; it opens your browser to sign in. Or add to <a href={cursorInstall(mcpUrl)}>Cursor</a> ·{' '}
        <a href={vscodeInstall(mcpUrl)}>VS Code</a>
      </p>
      <details>
        <summary>Pi, Codex or another agent</summary>
        {AGENTS.slice(1).map((agent) => (
          <p>
            <strong>{agent.name}</strong>
            <br />
            <code>{connectCommand(agent, mcpUrl)}</code>
            {agent.inside && (
              <>
                , then <code>{agent.inside}</code> in {agent.name}
              </>
            )}
          </p>
        ))}
        <p>
          <strong>Others</strong>
          <br />
          Add <code>{mcpUrl}</code> as a remote (HTTP) MCP server. It opens a browser to sign in. If it can't do that, create a token under{' '}
          <a href="/admin/settings#tokens">Settings</a>.
        </p>
      </details>
    </>
  );
}

const WAIT_SCRIPT = `const timer = setInterval(async () => {
  const res = await fetch('/admin/started').catch(() => null);
  if (!res) return;
  if (!res.ok) return clearInterval(timer);
  if ((await res.json()).started) location.reload();
}, 5000);`;

function StartPage({ user, publicUrl, mcpUrl, projects, nonce }: { user: User; publicUrl: string; mcpUrl: string; projects: Project[]; nonce: string }) {
  return (
    <Page title="Set up OpenParley" aside={<SignedIn user={user} />}>
      <h1>Set up OpenParley</h1>
      <section>
        <h2 style="margin-top:0">1. Connect your coding agent</h2>
        <ConnectAgent mcpUrl={mcpUrl} />
      </section>
      <section>
        <h2 style="margin-top:0">2. Tell it</h2>
        <Copyable id="tell" text={SETUP_REQUEST} />
        <details>
          <summary>No agent? Add the script tag yourself</summary>
          <p>Put this in the head of every page, in every environment:</p>
          {projects.map((project) => (
            <>
              {projects.length > 1 && <label>{project.name}</label>}
              <Copyable id={`tag-${project.id}`} text={scriptTag(publicUrl, project.id)} />
            </>
          ))}
        </details>
      </section>
      <section>
        <h2 style="margin-top:0">3. Open your app, press C and click anything</h2>
        <p class="muted" role="status" style="margin:0">
          Waiting for your first thread…
        </p>
      </section>
      <p>
        {user.role !== 'member' && (
          <>
            <a href="/admin?show=all">Sites and team</a> ·{' '}
          </>
        )}
        <a href="/admin/settings">Settings</a>
      </p>
      <Script nonce={nonce} code={COPY_SCRIPT + WAIT_SCRIPT} />
    </Page>
  );
}

function InviteFlash({ flash }: { flash: Extract<Flash, { invite: string }> }) {
  return (
    <div class="ok">
      {flash.mail === 'sent' ? (
        <>
          <strong>Invite sent to {flash.to}.</strong> The link works once and expires in 7 days. If it doesn't arrive, send them this link yourself:
        </>
      ) : (
        <>
          <strong>Invite link created.</strong>{' '}
          {flash.mail === 'off'
            ? "This server doesn't send email, so send it to them yourself. "
            : flash.mail === 'failed'
              ? `We couldn't email ${flash.to}, so send it to them yourself. `
              : "Send it to the person you're inviting. "}
          It works once and expires in 7 days, and it won't be shown again.
        </>
      )}
      <Copyable id="invite-link" text={flash.invite} />
    </div>
  );
}

function SiteRow({ project, origin, admin }: { project: Project; origin: string; admin: boolean }) {
  const production = project.production.includes(origin);
  return (
    <tr>
      <td>
        {origin.replace(/^https:\/\//, '')}
        <br />
        <span class="muted">{production ? 'Production: only signed-in teammates see OpenParley.' : 'Everyone who opens it sees OpenParley.'}</span>
      </td>
      <td class="actions">
        {!isWildcard(origin) && <a href={connectUrl(project.id, origin, `${origin}/#openparley`)}>Open</a>}
        {admin && (
          <form method="post" action="/admin/sites">
            <input type="hidden" name="project" value={project.id} />
            <input type="hidden" name="origin" value={origin} />
            <button type="submit" name="action" value="remove" class="secondary" aria-label={`Remove ${origin}`}>
              Remove
            </button>
          </form>
        )}
      </td>
    </tr>
  );
}

function Sites({ projects, admin }: { projects: Project[]; admin: boolean }) {
  return (
    <>
      <h2>Sites</h2>
      <section>
        <table>
          <tr>
            <td>
              localhost
              <br />
              <span class="muted">Always allowed. Asks before signing you in.</span>
            </td>
            <td />
          </tr>
          {projects.map((project) => (
            <>
              {projects.length > 1 && (
                <tr>
                  <td colspan={2}>
                    <strong>{project.name}</strong>
                  </td>
                </tr>
              )}
              {project.origins.filter((origin) => !isLoopback(origin) || project.production.includes(origin)).map((origin) => (
                <SiteRow project={project} origin={origin} admin={admin} />
              ))}
            </>
          ))}
        </table>
      </section>
      {admin && projects.length > 0 && (
        <details class="box">
          <summary>Add a site</summary>
          <form method="post" action="/admin/sites">
            {projects.length > 1 ? (
              <>
                <label for="site-project">Project</label>
                <select id="site-project" name="project">
                  {projects.map((project) => (
                    <option value={project.id}>{project.name}</option>
                  ))}
                </select>
              </>
            ) : (
              <input type="hidden" name="project" value={projects[0]!.id} />
            )}
            <label for="site-origin">Address</label>
            <input id="site-origin" name="origin" required placeholder="https://staging.example.com" />
            <p class="muted hint">
              Only add sites you run: teammates can sign in there. <code>https://*.preview.example.com</code> covers all subdomains; on a shared
              host (<code>*.vercel.app</code>) that includes other people's sites.
            </p>
            <label class="check">
              <input type="checkbox" name="production" value="yes" /> This is production: customers shouldn't see OpenParley
            </label>
            <button type="submit">Add site</button>
          </form>
        </details>
      )}
    </>
  );
}

function SiteRequests({ requests }: { requests: SiteRequest[] }) {
  return (
    <section id="site-requests">
      <strong>Sites teammates asked for</strong>
      <table>
        {requests.map((request) => (
          <tr>
            <td>
              <code>{request.origin}</code> for {request.project.name}
              <br />
              <span class="muted">
                asked by {request.user.name} · {day(request.createdAt)}
              </span>
            </td>
            <td class="actions">
              <form method="post" action="/admin/site-requests">
                <input type="hidden" name="project" value={request.project.id} />
                <input type="hidden" name="origin" value={request.origin} />
                <button type="submit" name="action" value="add">
                  Add
                </button>{' '}
                <button type="submit" name="action" value="dismiss" class="secondary">
                  Dismiss
                </button>
              </form>
            </td>
          </tr>
        ))}
      </table>
      <p class="muted" style="margin:8px 0 0">
        Only add sites you run: every site on the list can sign in anyone in this workspace who opens it.
      </p>
    </section>
  );
}

const titleCase = (text: string) => text[0]!.toUpperCase() + text.slice(1);

function Team({ user, members, invites, config }: { user: User; members: User[]; invites: Invite[]; config: Config }) {
  const { limits, limitsUrl } = config;
  return (
    <>
      <h2>Team</h2>
      <section>
        <table>
          {members.map((member) => (
            <tr>
              <td>
                {member.name} <span class="muted">@{member.handle}</span>
                <br />
                <span class="muted">
                  {titleCase(member.role)} · {member.email}
                </span>
              </td>
              <td class="actions">
                {member.role !== 'owner' && member.id !== user.id && (
                  <details>
                    <summary aria-label={`Change ${member.name}`}>Change</summary>
                    <form method="post" action={`/admin/members/${member.id}`}>
                      <input type="hidden" name="role" value={member.role === 'admin' ? 'member' : 'admin'} />
                      <button type="submit" class="secondary">
                        Make {member.role === 'admin' ? 'member' : 'admin'}
                      </button>
                    </form>
                    <form method="post" action={`/admin/members/${member.id}`} class="row">
                      <input type="hidden" name="action" value="remove" />
                      <label class="check">
                        <input type="checkbox" name="confirm" value="yes" required /> sure?
                      </label>
                      <button type="submit" class="danger">
                        Remove
                      </button>
                    </form>
                  </details>
                )}
              </td>
            </tr>
          ))}
          {invites.map((invite) => (
            <tr>
              <td>
                {invite.email ?? 'Invite link'}
                <br />
                <span class="muted">
                  Invited as {invite.role} · expires {day(invite.expiresAt)}
                </span>
              </td>
              <td class="actions">
                <form method="post" action={`/admin/invites/${invite.id}/revoke`}>
                  <button type="submit" class="secondary">
                    Revoke
                  </button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      </section>
      {limits.members !== null && (
        <p class="muted">
          {members.length} of {limits.members} members{invites.length > 0 && `, ${invites.length} invited`}
          {limitsUrl && (
            <>
              {' '}
              · <a href={limitsUrl}>Add more seats</a>
            </>
          )}
        </p>
      )}
    </>
  );
}

function WorkspacePage(props: {
  workspace: string;
  user: User;
  config: Config;
  mcpUrl: string;
  projects: Project[];
  members: User[];
  invites: Invite[];
  siteRequests: SiteRequest[];
  agents: Array<AgentToken & { userName: string }>;
  threadsCreated: number;
  flash?: Flash;
  nonce: string;
}) {
  const { workspace, user, config, mcpUrl, projects, members, invites, siteRequests, agents, threadsCreated, flash, nonce } = props;
  const { limits, limitsUrl } = config;
  const admin = user.role !== 'member';
  const seatsFull = limits.members !== null && members.length + invites.length >= limits.members;
  return (
    <Page title={workspace} aside={<SignedIn user={user} />}>
      {flash && 'error' in flash && <ErrorBox error={flash.error} />}
      {flash && 'invite' in flash && <InviteFlash flash={flash} />}
      {flash && 'welcome' in flash && (
        <div class="ok">
          <strong>Welcome, {user.name}.</strong> Open one of your team's sites and sign in with the OpenParley button in the corner. Then press C and
          click any element to start a thread on it.
        </div>
      )}
      <h1 style="margin-top:16px">{workspace}</h1>
      {threadsCreated === 0 && (
        <p class="muted">
          No threads yet. <a href="/admin">Set up OpenParley</a> on your app.
        </p>
      )}
      {admin &&
        (seatsFull ? (
          <p class="notice">
            {limits.members === 1 ? 'This workspace is for one person.' : `All ${limits.members} seats are in use, counting pending invites.`}{' '}
            {limitsUrl ? <a href={limitsUrl}>Upgrade to invite more teammates</a> : 'Remove someone or revoke an invite to invite someone new.'}
          </p>
        ) : (
          <details class="box">
            <summary>Invite a teammate</summary>
            <form method="post" action="/admin/invites" class="row">
              <input name="email" type="email" placeholder="name@company.com (empty for just a link)" aria-label="Email of the person you're inviting" style="flex:1;min-width:200px" />
              <select name="role" style="width:auto" aria-label="Role">
                <option value="member">as member</option>
                <option value="admin">as admin</option>
              </select>
              <button type="submit">Invite</button>
            </form>
          </details>
        ))}
      {limits.threads !== null && admin && (
        <p class="muted">
          {threadsCreated} of {limits.threads} threads used
          {limitsUrl && (
            <>
              {' '}
              · <a href={limitsUrl}>{threadsCreated >= limits.threads ? 'Raise the limit' : 'Plans'}</a>
            </>
          )}
        </p>
      )}
      {siteRequests.length > 0 && <SiteRequests requests={siteRequests} />}
      <Sites projects={projects} admin={admin} />
      <h2>Agents</h2>
      {agents.length > 0 && (
        <section>
          <table>
            {agents.map((agent) => (
              <tr>
                <td>
                  {agent.name}
                  <br />
                  <span class="muted">
                    Connected by {agent.userName} · {agent.lastUsedAt ? `last used ${ago(agent.lastUsedAt)}` : 'not used yet'}
                  </span>
                </td>
                <td class="actions">
                  <details>
                    <summary aria-label={`Rename ${agent.name}`}>Rename</summary>
                    <form method="post" action={`/admin/agents/${agent.id}`} class="row">
                      <input name="name" value={agent.name} required maxlength={40} aria-label="Agent name" style="width:auto" />
                      <button type="submit">Save</button>
                    </form>
                  </details>
                  <form method="post" action={`/admin/agents/${agent.id}/revoke`}>
                    <button type="submit" class="secondary" aria-label={`Disconnect ${agent.name}`}>
                      Disconnect
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </table>
        </section>
      )}
      <details class="box" open={agents.length === 0}>
        <summary>{agents.length > 0 ? 'Connect another agent' : 'Connect an agent'}</summary>
        <ConnectAgent mcpUrl={mcpUrl} />
      </details>
      {admin && <Team user={user} members={members} invites={invites} config={config} />}
      <p>
        <a href="/admin/settings">Settings</a>
      </p>
      <Script nonce={nonce} code={COPY_SCRIPT} />
    </Page>
  );
}

/** A row that opens in place. `id` sits inside the details, so a link to it opens the row. */
function Setting({ id, label, detail, action, open, children }: { id: string; label: string; detail: string; action: string; open?: boolean; children: Child }) {
  return (
    <details class="box setting" open={open}>
      <summary>
        <span>
          <strong>{label}</strong>
          <br />
          <span class="muted">{detail}</span>
        </span>
        <span class="action">{action}</span>
      </summary>
      <div id={id}>{children}</div>
    </details>
  );
}

function SettingsPage(props: {
  workspace: string;
  user: User;
  config: Config;
  mcpUrl: string;
  projects: Project[];
  notifications: NotificationProps;
  canConfirmEmail: boolean;
  external: External;
  canDisconnectGithub: boolean;
  flash?: Flash;
  nonce: string;
}) {
  const { workspace, user, config, mcpUrl, projects, notifications, canConfirmEmail, external, canDisconnectGithub, flash, nonce } = props;
  const admin = user.role !== 'member';
  const { channels, settings } = notifications;
  const emailOn = channels.some((channel) => channel.address !== null && (settings.channels[channel.id] ?? channel.defaultOn)) && settings.level !== 'off';
  const accountDetail = [
    ...(external || user.githubId ? [user.githubId ? 'GitHub connected' : 'GitHub not connected'] : []),
    ...(channels.length > 0 ? [`notifications ${emailOn ? 'on' : 'off'}`] : []),
    `@${user.handle}`,
  ].join(' · ');
  return (
    <Page title="Settings" aside={<SignedIn user={user} />}>
      {flash && 'error' in flash && <ErrorBox error={flash.error} />}
      {flash && 'agent' in flash && (
        <div class="ok">
          <strong>{flash.agent.name} can now read and answer threads.</strong> Copy the token now: it won't be shown again. In Claude Code, run:
          <pre>{`claude mcp add --transport http openparley ${mcpUrl} --header "Authorization: Bearer ${flash.agent.token}"`}</pre>
          Other MCP clients: server URL <code>{mcpUrl}</code> (Streamable HTTP), header <code>Authorization: Bearer {flash.agent.token}</code>.
        </div>
      )}
      {flash && 'confirmation' in flash && (
        <div class="ok" role="status">
          We've sent a link to {flash.confirmation}. Open it to confirm your email; it works for 24 hours.
        </div>
      )}
      <p>
        <a href="/admin">‹ {workspace}</a>
      </p>
      <h1>Settings</h1>
      {admin &&
        config.hostSettings?.map((row) => (
          <section class="row" style="justify-content:space-between">
            <span>
              <strong>{row.label}</strong>
              <br />
              <span class="muted">{row.detail}</span>
            </span>
            <a class="action" href={row.url}>
              {row.action}
            </a>
          </section>
        ))}
      {admin && (
        <Setting id="projects" label="Projects" detail={projects.length === 1 ? '1 project' : `${projects.length} projects`} action="Manage">
          <p class="muted">A project is one site or app, with the same script tag in every environment.</p>
          {projects.map((project) => (
            <section>
              <form method="post" action={`/admin/projects/${project.id}`} class="row">
                <input name="name" value={project.name} maxlength={80} aria-label="Project name" style="flex:1;width:auto" />
                <button type="submit" class="secondary">
                  Rename
                </button>
              </form>
              <label>Script tag</label>
              <Copyable id={`tag-${project.id}`} text={scriptTag(config.publicUrl, project.id)} />
              <form method="post" action={`/admin/projects/${project.id}`} class="row" style="margin-top:12px">
                <input type="hidden" name="action" value="delete" />
                <label class="check">
                  <input type="checkbox" name="confirm" value="yes" required /> Delete this project and all its threads
                </label>
                <button type="submit" class="danger">
                  Delete project
                </button>
              </form>
            </section>
          ))}
          <form method="post" action="/admin/projects" class="row">
            <input name="name" required maxlength={80} placeholder="Marketing site" aria-label="New project" style="flex:1;width:auto" />
            <button type="submit">Create project</button>
          </form>
        </Setting>
      )}
      <Setting id="tokens" label="Agent tokens" detail="For agents that can't sign in through the browser" action="Create">
        <form method="post" action="/admin/agents">
          <label for="agent-name">Agent name</label>
          <input id="agent-name" name="name" required maxlength={40} value="Claude Code" />
          <button type="submit">Create a token</button>
        </form>
      </Setting>
      <Setting id="account" label="Your account" detail={accountDetail} action="Edit" open={!!flash && ('saved' in flash || 'confirmation' in flash)}>
        {!user.emailVerified && canConfirmEmail && external && !(flash && 'confirmation' in flash) && (
          <form method="post" action="/admin/email-confirmation" class="notice">
            <strong>Confirm {user.email}</strong> so you can also sign in with GitHub.{' '}
            <button type="submit" class="link">
              Send the confirmation email
            </button>
          </form>
        )}
        <DisplayName user={user} saved={!!flash && 'saved' in flash && flash.saved === 'name'} />
        <Github user={user} external={external} canDisconnect={canDisconnectGithub} />
        <Notifications user={user} projects={projects} {...notifications} saved={flash && 'saved' in flash ? flash.saved : null} />
      </Setting>
      <Script nonce={nonce} code={COPY_SCRIPT} />
    </Page>
  );
}

function DisplayName({ user, saved }: { user: User; saved: boolean }) {
  return (
    <form method="post" action="/admin/name">
      {saved && <p class="ok">Name saved.</p>}
      <label for="name">Your name</label>
      <div class="row">
        <input id="name" name="name" value={user.name} required maxlength={LIMITS.authorName} autocomplete="name" style="flex:1;width:auto" />
        <button type="submit" class="secondary">
          Save
        </button>
      </div>
      <span class="muted">Shown on everything you write, including your earlier comments.</span>
    </form>
  );
}

function Github({ user, external, canDisconnect }: { user: User; external: External; canDisconnect: boolean }) {
  if (!external && !user.githubId) return null;
  return (
    <div class="row" style="justify-content:space-between;margin-top:12px">
      <span>
        <strong>GitHub</strong> <span class="muted">{user.githubId ? (user.githubLogin ?? 'connected') : 'not connected'}</span>
      </span>
      {user.githubId ? (
        canDisconnect ? (
          <form method="post" action="/admin/github/disconnect">
            <button type="submit" class="secondary" style="margin:0">
              Disconnect
            </button>
          </form>
        ) : (
          <span class="muted">your only way to sign in</span>
        )
      ) : (
        external && (
          <a class="button" href={external.url('/admin/settings')}>
            Connect GitHub
          </a>
        )
      )}
    </div>
  );
}

interface NotificationProps {
  settings: NotificationSettings;
  channels: Array<{ id: string; label: string; defaultOn: boolean; address: string | null }>;
  quietSeconds: number;
}

function Notifications({
  user,
  projects,
  settings,
  channels,
  quietSeconds,
  saved,
}: NotificationProps & { user: User; projects: Project[]; saved: 'notifications' | 'handle' | 'name' | null }) {
  const admin = user.role !== 'member';
  return (
    <>
      <h2 id="notifications">Mentions and notifications</h2>
      {saved === 'handle' && <p class="ok">Mention name saved. Teammates mention you as @{user.handle}.</p>}
      <form method="post" action="/admin/handle">
        <label for="handle" style="margin-top:0">Your mention name</label>
        <div class="row">
          <span>@</span>
          <input id="handle" name="handle" value={user.handle} required maxlength={30} autocomplete="nickname" spellcheck={false} style="flex:1;width:auto" />
          <button type="submit" class="secondary">
            Save
          </button>
        </div>
        <span class="muted">Teammates and agents type @{user.handle} to mention you. Lowercase, no spaces; dots, dashes and underscores are fine.</span>
      </form>
      {channels.length === 0 ? (
        <p class="muted">
          This server doesn't send notifications yet.{' '}
          {admin ? (
            <>
              Set <code>RESEND_API_KEY</code> and <code>MAIL_FROM</code> to email people about replies and mentions.
            </>
          ) : (
            'Ask an admin to set up email.'
          )}
        </p>
      ) : (
        <>
          {saved === 'notifications' && <p class="ok">Notification settings saved.</p>}
          <p class="muted">
            Mention a teammate by typing <code>@</code> in a comment and picking them. Updates on a thread are sent together once it has been quiet for{' '}
            {quietSeconds >= 60 && quietSeconds % 60 === 0 ? `${quietSeconds / 60} minute${quietSeconds === 60 ? '' : 's'}` : `${quietSeconds} seconds`}, and
            never about what you did yourself.
          </p>
          <form method="post" action="/admin/notifications">
            <label for="notify-level">{projects.length > 1 ? 'In all projects, notify me about' : 'Notify me about'}</label>
            <select id="notify-level" name="level">
              {NOTIFY_LEVELS.map((level) => (
                <option value={level} selected={settings.level === level}>
                  {LEVEL_LABELS[level]}
                </option>
              ))}
            </select>
            {projects.length > 1 &&
              projects.map((project) => (
                <>
                  <label for={`notify-${project.id}`}>{project.name}</label>
                  <select id={`notify-${project.id}`} name={`project:${project.id}`}>
                    <option value="" selected={!settings.projects[project.id]}>
                      Same as all projects
                    </option>
                    {NOTIFY_LEVELS.map((level) => (
                      <option value={level} selected={settings.projects[project.id] === level}>
                        {LEVEL_LABELS[level]}
                      </option>
                    ))}
                  </select>
                </>
              ))}
            <label>Send them to</label>
            {channels.map((channel) => (
              <label class="check">
                <input
                  type="checkbox"
                  name={`channel:${channel.id}`}
                  checked={settings.channels[channel.id] ?? channel.defaultOn}
                  disabled={channel.address === null}
                />{' '}
                {channel.label}
                {channel.address && <span class="muted"> ({channel.address})</span>}
              </label>
            ))}
            <button type="submit">Save</button>
          </form>
        </>
      )}
    </>
  );
}
