import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { articleToMarkdown } from './markdown';
import { generatedFiles, renderHtml, securityTxt } from './pages';

const docsHtml = await Bun.file(join(import.meta.dir, 'public/docs.html')).text();

describe('docs for coding agents', () => {
  test('docs.md has every section of the docs page, with absolute links', () => {
    const md = generatedFiles(docsHtml)['docs.md']!;
    for (const [, heading] of docsHtml.matchAll(/<h2 id="[^"]+">([^<]+)<\/h2>/g)) expect(md).toContain(`## ${heading!.replace(/&amp;/g, '&')}`);
    expect(md).toStartWith('# OpenParley docs\n');
    expect(md).toContain('### Codex\n\n```\ncodex mcp add openparley --url https://mcp.openparley.dev/mcp\n```');
    expect(md).toContain('[On production](https://openparley.dev/docs#production)');
    expect(md).not.toMatch(/<\/?(p|a|code|strong|td|li)\b/);
  });

  test('the AGENTS.md snippet is filled in, in the page and in docs.md', () => {
    expect(renderHtml(docsHtml)).not.toContain('{{');
    expect(renderHtml(docsHtml)).toContain('list_threads');
    expect(generatedFiles(docsHtml)['docs.md']).toContain('## OpenParley\n\nFeedback on the UI lives in OpenParley threads');
  });

  test('setup.md gets an agent connected and on to get_setup, without placeholders', () => {
    const setup = generatedFiles(docsHtml)['setup.md']!;
    expect(setup).toContain('- Claude Code: run `claude mcp add --transport http openparley https://mcp.openparley.dev/mcp && claude mcp login openparley`.');
    expect(setup).toContain('- Pi: run `pi mcp add openparley --url https://mcp.openparley.dev/mcp && pi mcp login openparley`.');
    expect(setup).toContain('Call the `get_setup` tool');
    expect(setup).not.toContain('YOUR');
  });

  test('refuses HTML it does not know how to convert', () => {
    expect(() => articleToMarkdown('<article><p>ok</p><details>lost</details></article>', '/x')).toThrow('Unconverted HTML');
  });
});

describe('crawler and security files', () => {
  test('robots.txt points at the sitemap, which lists every page with a canonical URL', async () => {
    const files = generatedFiles(docsHtml);
    expect(files['robots.txt']).toContain('Sitemap: https://openparley.dev/sitemap.xml');
    const listed = [...files['sitemap.xml']!.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => url).sort();
    const pages = await Promise.all(
      ['index', 'docs', 'imprint', 'terms', 'privacy', 'dpa'].map((name) => Bun.file(join(import.meta.dir, `public/${name}.html`)).text()),
    );
    const canonical = pages.map((html) => html.match(/<link rel="canonical" href="([^"]+)"/)![1]).sort();
    expect(listed).toEqual(canonical);
  });

  test('security.txt has the RFC 9116 fields and expires within a year', () => {
    const txt = securityTxt(new Date('2026-11-12T15:30:00Z'));
    expect(txt).toContain('Contact: mailto:support@openparley.dev');
    expect(txt).toContain('Expires: 2027-11-12T00:00:00.000Z');
    expect(txt).toContain('Canonical: https://openparley.dev/.well-known/security.txt');
  });
});
