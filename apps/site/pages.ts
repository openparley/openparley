// Generated parts of the site, shared by the build (production) and serve.ts (dev and e2e), so both
// serve the same thing. The setup prompt and AGENTS.md snippet come from the sync server's source.
import { AGENTS, AGENTS_SNIPPET, connectPrompt } from '../../apps/sync/src/setup-prompt';
import { renderLegal } from './legal';
import { articleToMarkdown } from './markdown';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const MCP_URL = 'https://mcp.openparley.dev/mcp';
const agentCommands = AGENTS.map(({ name, add, signIn, then }) => {
  const inside = signIn.startsWith('/');
  const commands = inside ? add(MCP_URL) : `${add(MCP_URL)}\n${signIn}`;
  const next = inside ? `<p>Then, in ${name}, run <code>${signIn}</code>${then ? `, ${then}` : ''}.</p>` : '';
  return `<h3 id="${name.toLowerCase().replaceAll(' ', '-')}">${name}</h3>\n<pre><code>${escapeHtml(commands)}</code></pre>\n${next}`;
}).join('\n');

/** Fills `{{AGENT_COMMANDS}}`, `{{AGENTS_SNIPPET}}` and the `{{legal.*}}` business details in a page. */
export const renderHtml = (html: string) => renderLegal(html.replaceAll('{{AGENT_COMMANDS}}', agentCommands).replaceAll('{{AGENTS_SNIPPET}}', escapeHtml(AGENTS_SNIPPET)));

const ORIGIN = 'https://openparley.dev';
const PAGES = ['/', '/docs', '/imprint', '/terms', '/privacy', '/dpa'];
const DAY = 24 * 60 * 60 * 1000;

/** RFC 9116. Expires is required; a year past the build, so any deploy renews it. */
export function securityTxt(now = new Date()): string {
  const expires = new Date(Math.floor(now.getTime() / DAY) * DAY + 365 * DAY).toISOString();
  return [
    'Contact: mailto:support@openparley.dev',
    'Contact: https://github.com/openparley/openparley/security/advisories/new',
    `Expires: ${expires}`,
    'Preferred-Languages: en, nl',
    `Canonical: ${ORIGIN}/.well-known/security.txt`,
    'Policy: https://github.com/openparley/openparley/blob/master/SECURITY.md',
    '',
  ].join('\n');
}

export function generatedFiles(docsHtml: string): Record<string, string> {
  const docs = articleToMarkdown(renderHtml(docsHtml), '/docs').replace(
    /^# Docs\n/,
    '# OpenParley docs\n\n> Markdown version of https://openparley.dev/docs, for coding agents. Index: https://openparley.dev/llms.txt\n',
  );
  const setup = connectPrompt();
  const urls = PAGES.map((path) => `  <url><loc>${ORIGIN}${path}</loc></url>`).join('\n');
  return {
    'docs.md': docs,
    'setup.md': setup,
    'llms-full.txt': `${docs}\n---\n\n${setup}`,
    'robots.txt': `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    'sitemap.xml': `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
    '.well-known/security.txt': securityTxt(),
  };
}
