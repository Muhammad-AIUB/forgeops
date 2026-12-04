/**
 * Process restrictions for the untrusted Worker Runtime (ADR-021 security assessment F-04).
 *
 * The Worker Runtime is started under the Node.js permission model (`node --permission`, stable in
 * Node.js 24) with read access limited to its own code, its dependencies and its key files, and with no
 * file-system writes, child processes, worker threads, native add-ons or WASI.
 *
 * WHAT THIS IS NOT: the Node.js permission model is a guard rail against accidental or buggy behaviour of
 * activity code running in this process. It is NOT a security sandbox against malicious code (Node.js
 * documents this), it does not restrict the network in Node.js 24, and it does not replace a dedicated OS
 * user, a container with dropped capabilities, or network egress rules. Those remain infrastructure
 * requirements (security assessment R-01, R-02).
 */
export interface PermissionApi {
  has(scope: string, reference?: string): boolean;
}

/**
 * Scopes that must be denied process-wide for the restricted mode to count as active. `fs.read` checked
 * without a path is true only when reads are unrestricted (`--allow-fs-read=*`), which must not count as
 * restricted (security re-review). `net` is deliberately absent: Node.js 24 has no network permission and
 * `has('net')` returns false even though the network is NOT restricted.
 */
export const DENIED_SCOPES = ['fs.read', 'fs.write', 'child', 'worker', 'addon', 'wasi', 'inspector'] as const;

export interface RestrictionStatus {
  ok: boolean;
  /** Human-readable names of the missing restrictions (no paths or values). */
  missing: string[];
}

export function checkProcessRestrictions(permission: PermissionApi | undefined = currentPermissionApi()): RestrictionStatus {
  if (!permission) return { ok: false, missing: ['permission model not enabled'] };
  const missing = DENIED_SCOPES.filter((scope) => safeHas(permission, scope)).map((scope) => `${scope} allowed`);
  return { ok: missing.length === 0, missing };
}

function safeHas(permission: PermissionApi, scope: string): boolean {
  try {
    return permission.has(scope);
  } catch {
    // An unknown scope on some Node.js version: treat as not proven denied.
    return true;
  }
}

function currentPermissionApi(): PermissionApi | undefined {
  const candidate = (process as unknown as { permission?: PermissionApi }).permission;
  return candidate && typeof candidate.has === 'function' ? candidate : undefined;
}
