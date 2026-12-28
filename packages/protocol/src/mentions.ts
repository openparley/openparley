import type { Author } from './index';

/**
 * Mentions are plain text: `@` and a member's name as it shows on their comments. The text is the
 * source of truth, so the protocol has no mention field and agents (MCP) mention people the same way
 * the overlay does. Shared by the server (who to notify) and the overlay (what to highlight).
 * `start` is the `@`, `end` is just past the name.
 */
export function findMentions(text: string, members: readonly Author[]): Array<{ id: string; start: number; end: number }> {
  const found = [];
  for (let start = text.indexOf('@'); start !== -1; start = text.indexOf('@', start + 1)) {
    if (WORD.test(text[start - 1] ?? '')) continue;
    let best: { id: string; start: number; end: number } | null = null;
    for (const { id, name } of members) {
      const end = start + 1 + name.length;
      // The longest name wins: `@Sam Smith` isn't Sam. Names are whole: `@miami` isn't Mia.
      if (end > (best?.end ?? start + 1) && text.slice(start + 1, end).toLowerCase() === name.toLowerCase() && !WORD.test(text[end] ?? '')) best = { id, start, end };
    }
    if (best) found.push(best);
  }
  return found;
}

const WORD = /[\p{L}\p{N}_]/u;
