import type { CookieOptions } from 'express';

export function sessionCookieOptions(secure: boolean, maxAgeMs: number): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path: '/', maxAge: maxAgeMs };
}

/**
 * Options for clearing the session cookie on logout: the same attributes it was set with (minus its lifetime), so the
 * browser matches and removes it, and the clearing Set-Cookie header keeps HttpOnly, Secure and SameSite.
 */
export function clearSessionCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path: '/' };
}

/** The CSRF cookie must be readable by the SPA (double-submit pattern), so it is not HttpOnly. */
export function csrfCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: false, secure, sameSite: 'strict', path: '/' };
}
