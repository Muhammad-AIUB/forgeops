/**
 * Restores the original API URL of a request that reached the Vercel Function through the root vercel.json rewrite.
 *
 * Why this exists: outside Next.js, Vercel's `api/` routing turns every bracketed file-name segment (including
 * `[...path]`) into a single-segment match, so no file name can catch `/api/v1/...`. The root vercel.json therefore
 * rewrites every `/api/<rest>` request to the one function, `/api/index`, and carries `<rest>` in the
 * `__forgeops_api_path` query parameter:
 *
 *   { "source": "/api/(.*)", "destination": "/api/index?__forgeops_api_path=$1" }
 *
 * Vercel's documentation does not say whether a function reached through a rewrite sees the original URL or the
 * rewritten one. This function makes the routing correct either way, before NestJS sees the request:
 *  - the path is the original one (anything other than the function's own path): the parameter is removed and
 *    the path is kept, so a value sent by a client can never switch the route;
 *  - the path is the function's own (`/api`, `/api/index`): the original path is rebuilt as `/api/<value>`.
 * Every other query parameter is kept byte for byte, in order. Without the parameter (local server, tests, a
 * direct call) the URL is returned untouched.
 *
 * Unsafe or ambiguous values (dot segments, empty segments, a leading slash, backslash, NUL, `?`, `#`, invalid
 * percent-encoding, or the parameter given twice) are never guessed at: the request is routed to the bare `/api`
 * path, which has no route, so the API answers with its JSON 404. Choosing a path through this parameter grants
 * nothing a client could not get by requesting that path directly; authentication, CSRF and RBAC run in NestJS on
 * the restored URL exactly as before.
 */

/** Query parameter that the root vercel.json rewrite uses to carry the path below `/api/`. */
export const API_PATH_PARAM = '__forgeops_api_path';

/** Paths under which the function itself can be addressed (its file is `api/index.js`). */
const FUNCTION_PATHS = new Set(['/api', '/api/', '/api/index', '/api/index.js']);

/** Where an unusable value is sent: no NestJS route matches it, so the client gets the API's JSON 404. */
const NO_ROUTE = '/api';

export function restoreApiUrl(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return url;
  const path = url.slice(0, queryStart);
  const parts = url.slice(queryStart + 1).split('&');

  const values: string[] = [];
  const kept: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    const key = eq === -1 ? part : part.slice(0, eq);
    if (safeDecode(key) === API_PATH_PARAM) values.push(eq === -1 ? '' : part.slice(eq + 1));
    else kept.push(part);
  }
  if (values.length === 0) return url;

  const query = kept.length > 0 ? `?${kept.join('&')}` : '';
  if (values.length > 1) return NO_ROUTE + query;
  if (!FUNCTION_PATHS.has(path)) return path + query;

  const rest = rebuildPath(values[0] as string);
  return (rest === undefined ? NO_ROUTE : `/api/${rest}`) + query;
}

/**
 * Turns the carried value back into a path below `/api/`. The value is decoded once (Vercel may or may not have
 * percent-encoded the captured path when it put it into the query), then each segment is encoded again; existing
 * `%XX` escapes are left as they are, so a segment is never encoded twice.
 */
function rebuildPath(value: string): string | undefined {
  const decoded = safeDecode(value);
  if (decoded === undefined || decoded === '') return decoded;
  if (/[\\?#\0]/.test(decoded)) return undefined;
  const segments = decoded.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] as string;
    const isTrailingSlash = segment === '' && i === segments.length - 1;
    if ((segment === '' && !isTrailingSlash) || segment === '.' || segment === '..') return undefined;
    // A segment still holding escapes (the value was encoded twice) must not hide a dot segment or a separator.
    const plain = safeDecode(segment);
    if (plain !== undefined && (plain === '.' || plain === '..' || /[/\\?#\0]/.test(plain))) return undefined;
  }
  return segments.map(encodeSegment).join('/');
}

/** Encodes every character that is not allowed in a path segment (RFC 3986 `pchar`), keeping valid `%XX` escapes. */
function encodeSegment(segment: string): string {
  return segment.replace(/%(?![0-9A-Fa-f]{2})|[^A-Za-z0-9\-._~!$&'()*+,;=:@%]/gu, (c) => encodeURIComponent(c));
}

function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}
