/**
 * Invitation token handling in the browser (ADR-026 §4, §13).
 *
 * The invitation link is `/invite#token=<token>`. The token lives in the URL fragment, which browsers never send to
 * a server. `captureInviteToken()` runs in `main.tsx` before the router is created, so it reads the fragment and
 * removes it from the address bar with `history.replaceState` before React renders, before any request is made and
 * before anything else can read the URL. The token is then kept in this module's memory only until the invite page
 * takes it into its component state and calls `forgetInviteToken()`. It is never written to localStorage,
 * sessionStorage, cookies, the React Query cache, the page title or the console.
 */

export const INVITE_PATH = '/invite';

let captured: string | null = null;

/**
 * Whether the router renders the invite page for this path. React Router matches route paths case-insensitively and
 * ignores trailing slashes, so `/invite/` and `/Invite` show the invite page too; the fragment must be removed on
 * every such path, or the token would stay in the address bar and session history.
 */
function isInvitePath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '').toLowerCase() === INVITE_PATH;
}

/**
 * On the invite page's path: removes any fragment from the address bar (replacing the current history entry, so
 * neither the address bar nor session history keeps it) and remembers its `token` value in memory. Elsewhere it
 * changes nothing. Returns the remembered token; calling it again returns the same token until `forgetInviteToken()`
 * is called.
 */
export function captureInviteToken(): string | null {
  const { pathname, search, hash } = window.location;
  if (isInvitePath(pathname) && hash) {
    const token = new URLSearchParams(hash.slice(1)).get('token');
    window.history.replaceState(window.history.state, '', `${pathname}${search}`);
    captured = token && token.length > 0 ? token : null;
  }
  return captured;
}

/** Drops the in-memory copy once the invite page holds the token in its own state. */
export function forgetInviteToken(): void {
  captured = null;
}

/** Builds the link the Owner shares, from this app's own origin (ADR-026 §4: no server-provided URL). */
export function invitationLink(token: string, origin: string = window.location.origin): string {
  return `${origin}${INVITE_PATH}#token=${token}`;
}
