import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureInviteToken, forgetInviteToken, invitationLink } from './invite-token';

const TOKEN = 'A'.repeat(20) + '-_' + 'b'.repeat(21);

describe('invite token capture (ADR-026 §13)', () => {
  beforeEach(() => forgetInviteToken());
  afterEach(() => {
    forgetInviteToken();
    window.history.replaceState(null, '', '/');
  });

  it('reads the fragment token on /invite and removes it from the address bar at once', () => {
    window.history.replaceState(null, '', `/invite#token=${TOKEN}`);
    const lengthBefore = window.history.length;
    const replace = vi.spyOn(window.history, 'replaceState');

    expect(captureInviteToken()).toBe(TOKEN);

    expect(replace).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/invite');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(TOKEN);
    // Replaced, not pushed: session history gains no entry holding the token.
    expect(window.history.length).toBe(lengthBefore);
  });

  it('keeps the token in memory only until it is forgotten', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    window.history.replaceState(null, '', `/invite#token=${TOKEN}`);
    captureInviteToken();
    // A second call (for example StrictMode re-running an initializer) still gets it.
    expect(captureInviteToken()).toBe(TOKEN);
    forgetInviteToken();
    expect(captureInviteToken()).toBeNull();
    expect(setItem).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain(TOKEN);
  });

  it('removes any fragment on /invite, even without a token, and keeps the query string', () => {
    window.history.replaceState(null, '', '/invite?x=1#something-else');
    expect(captureInviteToken()).toBeNull();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?x=1');

    window.history.replaceState(null, '', '/invite#token=');
    expect(captureInviteToken()).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('does nothing on other paths', () => {
    window.history.replaceState(null, '', `/login#token=${TOKEN}`);
    expect(captureInviteToken()).toBeNull();
    expect(window.location.hash).toBe(`#token=${TOKEN}`);
  });

  it('builds the link from the app origin, with the token in the fragment', () => {
    expect(invitationLink(TOKEN, 'https://forgeops.example')).toBe(`https://forgeops.example/invite#token=${TOKEN}`);
    expect(invitationLink(TOKEN)).toBe(`${window.location.origin}/invite#token=${TOKEN}`);
  });
});
