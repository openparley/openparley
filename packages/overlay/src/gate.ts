// Decides whether the overlay loads at all. Shared by the tiny script-tag loader and `mount()`,
// so it must stay dependency-free: everything imported here ships to every visitor.

export type Launcher = 'always' | 'members';

export interface GateOptions {
  launcher?: Launcher;
  /** Required for `members`: the flag is per sync server. */
  server?: string;
}

const ON = /(^#|&)openparley(&|$)/;
const OFF = /(^#|&)openparley=off(&|$)/;
const SHARE = /(^#|&)parley=/;
// Coming back from signing in (`SIGN_IN_CODE_PARAM` in protocol; spelled out so this file stays dependency-free).
const CODE = /(^#|&)openparley-code=/;

export function normalizeServer(server: string): string {
  return server.replace(/\/+$/, '');
}

/** Set after a successful team sign-in; cleared only by signing out (not by token expiry). */
export function memberKey(server: string): string {
  return `openparley:v1:member:${normalizeServer(server)}`;
}

/**
 * Whether `origin` is one of a project's production sites: exact origins, or `https://*.example.com`
 * for any subdomain (same scheme and port, never the base itself), as the server normalises them.
 */
export function onProduction(entries: readonly string[], origin: string = location.origin): boolean {
  return entries.some((entry) => {
    const [scheme, base] = entry.split('*');
    return base ? origin.startsWith(scheme!) && origin.endsWith(base) && origin.length > entry.length - 1 : entry === origin;
  });
}

/** True when the URL asks for the overlay: `#openparley`, a thread share link, or a sign-in coming back. */
export function hashRequestsOverlay(hash: string = location.hash): boolean {
  return !OFF.test(hash) && (ON.test(hash) || SHARE.test(hash) || CODE.test(hash));
}

/**
 * - `always`: load for every visitor.
 * - `members`: load only in browsers where someone signed in to the team server (or when the URL asks
 *   for it, so a teammate can sign in for the first time). `#openparley=off` resets.
 */
export function gateOpen(options: GateOptions, hash: string = location.hash): boolean {
  if ((options.launcher ?? 'always') === 'always') return true;
  if (!options.server) return false;
  const key = memberKey(options.server);
  if (OFF.test(hash)) {
    setFlag(key, false);
    return false;
  }
  // A link only shows it this once; the browser becomes a member's when someone actually signs in.
  return hashRequestsOverlay(hash) || readFlag(key);
}

/** Runs `onOpen` as soon as the gate is open: now, or after a later `#openparley` hash change. */
export function whenGateOpens(options: GateOptions, onOpen: () => void): () => void {
  if (gateOpen(options)) {
    onOpen();
    return () => {};
  }
  const onHash = () => {
    if (!gateOpen(options)) return;
    window.removeEventListener('hashchange', onHash);
    onOpen();
  };
  window.addEventListener('hashchange', onHash);
  return () => window.removeEventListener('hashchange', onHash);
}

export function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function setFlag(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    // Without storage, gated modes simply need the hash on every visit.
  }
}
