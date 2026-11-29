import type { CookieOptions } from 'express';

export function sessionCookieOptions(secure: boolean, maxAgeMs: number): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path: '/', maxAge: maxAgeMs };
}

/** The CSRF cookie must be readable by the SPA (double-submit pattern), so it is not HttpOnly. */
export function csrfCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: false, secure, sameSite: 'strict', path: '/' };
}
