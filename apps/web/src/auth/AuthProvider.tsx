import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { notifyManager, useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router';
import type { LoginRequest, MeDto, Permission, SignupRequest } from '@forgeops/contracts';
import { api, isApiError, resetCsrfToken, setUnauthorizedHandler } from '../lib/api';
import { keys } from '../api/queries';
import { Spinner } from '../components/ui/Spinner';
import { ErrorState } from '../components/ui/States';

interface AuthContextValue {
  me: MeDto | null;
  /** Cosmetic permission check: the server still enforces every route. */
  can: (permission: Permission) => boolean;
  login: (body: LoginRequest) => Promise<MeDto>;
  /** Self-service sign-up (ADR-027): creates the account and its own workspace, and signs in. */
  signup: (body: SignupRequest) => Promise<MeDto>;
  logout: () => Promise<void>;
  /** Why the session ended in this tab (null: it never existed). RequireAuth hands it to the sign-in page. */
  endedReason: LoginNotice | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Why the user was sent to the sign-in page; handed over in router state, never in the URL. */
export type LoginNotice = 'session-expired' | 'signed-out';

export interface LoginRouteState {
  notice?: LoginNotice;
  /** Email pre-filled after accepting an invitation (ADR-026 §7). */
  email?: string;
}

async function fetchMe(signal: AbortSignal): Promise<MeDto | null> {
  try {
    return await api.get<MeDto>('/auth/me', undefined, { signal, skipAuthRedirect: true });
  } catch (error) {
    if (isApiError(error) && error.status === 401) return null;
    throw error;
  }
}

/** Account and workspace together: cached data belongs to exactly one such pair (ADR-027). */
function identityOf(me: MeDto): string {
  return `${me.id}:${me.workspace.id}`;
}

/** Every cached query except the auth query itself. */
const WORKSPACE_DATA = { predicate: (q: Query) => q.queryKey[0] !== 'auth' };

/**
 * Drops everything cached for the previous account. Resetting is synchronous: requests still in flight are cancelled
 * (a late answer is ignored) and mounted queries refetch as the new account. A mutation sent as the previous account
 * cannot be cancelled and may still write its answer into the cache, so the data is dropped once more when it settles.
 */
function dropWorkspaceData(qc: QueryClient): void {
  void qc.resetQueries(WORKSPACE_DATA);
  const mutations = qc.getMutationCache();
  const pending = mutations.findAll({ status: 'pending' });
  if (pending.length === 0) return;
  const unsubscribe = mutations.subscribe(() => {
    if (pending.some((m) => m.state.status === 'pending')) return;
    unsubscribe();
    void qc.resetQueries(WORKSPACE_DATA);
  });
}

/**
 * Tells this browser's other tabs that the shared session cookie now belongs to someone else (sign-in, sign-up) or to
 * no one (sign-out). The message carries no data: each tab asks the server who it is. Tabs of one browser profile
 * share the cookie and the channel alike, so the channel reaches exactly the tabs that are affected.
 */
const AUTH_CHANNEL = 'forgeops-auth';
const SESSION_CHANGED = 'session-changed';

function openAuthChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(AUTH_CHANNEL);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const location = useLocation();
  const [endedReason, setEndedReason] = useState<LoginNotice | null>(null);

  // The session cookie is shared by every tab: signing out and in (or signing up) as someone else in another tab
  // changes who this tab is without a 401 here. `cacheOwner` is the account the cached data was loaded for. Before a
  // different account becomes visible to any component, that data is dropped — in the same synchronous, batched step
  // that delivers the new identity, so no render pairs one account with the other's data (ADR-027): neither the old
  // data under the new identity, nor freshly refetched data under the old one. The same account coming back
  // (revalidation, signing in again) keeps the cache.
  const cacheOwner = useRef<string | null>(null);
  const claimCache = useCallback(
    (next: MeDto | null) => {
      if (!next) return;
      const owner = cacheOwner.current;
      cacheOwner.current = identityOf(next);
      if (!owner || owner === cacheOwner.current) return;
      notifyManager.batch(() => {
        qc.setQueryData(keys.me, next);
        dropWorkspaceData(qc);
      });
    },
    [qc],
  );

  const meQuery = useQuery({
    queryKey: keys.me,
    queryFn: async ({ signal }) => {
      const next = await fetchMe(signal);
      claimCache(next);
      return next;
    },
    retry: false,
    staleTime: 60_000,
  });

  // Another tab signed in, signed up or signed out. Without this, this tab would keep the previous account's name and
  // cached pages on screen while its requests are already answered for the new session, until the identity query
  // next goes stale. Requests in flight are stopped first; the identity is then read again, and `claimCache` drops
  // the previous account's data before the new account is shown (or the tab goes to sign-in when no session is left).
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const ch = openAuthChannel();
    channel.current = ch;
    if (!ch) return;
    ch.onmessage = (event: MessageEvent) => {
      if (event.data !== SESSION_CHANGED) return;
      void qc.cancelQueries(WORKSPACE_DATA);
      resetCsrfToken();
      // The identity query's own function runs (it calls `claimCache`); a failed request keeps the current state.
      void qc.refetchQueries({ queryKey: keys.me }).then(() => {
        const state = qc.getQueryState<MeDto | null>(keys.me);
        if (state?.status !== 'success' || state.data) return;
        // Signed out elsewhere: nothing of the account stays in this tab.
        setEndedReason('signed-out');
        qc.removeQueries(WORKSPACE_DATA);
        cacheOwner.current = null;
      });
    };
    return () => {
      channel.current = null;
      ch.close();
    };
  }, [qc]);
  const announceSessionChange = useCallback(() => channel.current?.postMessage(SESSION_CHANGED), []);

  // A 401 from any request means the session ended: clear cached data. RequireAuth then sends the user to sign in
  // (one redirect, from the router's own location, so ?next= and the notice are never lost to a competing navigation).
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setEndedReason('session-expired');
      qc.setQueryData(keys.me, null);
      qc.removeQueries(WORKSPACE_DATA);
      cacheOwner.current = null;
    });
    return () => setUnauthorizedHandler(null);
  }, [qc]);

  const me = meQuery.data ?? null;

  // A direct switch from one account to another also remounts the pages, so nothing a component still holds for the
  // previous account (form state, a kept previous page of a list) outlives it. Derived during render, so the pages
  // are never committed once under the new account first.
  const identity = me ? identityOf(me) : null;
  const [shown, setShown] = useState({ identity, generation: 0 });
  if (shown.identity !== identity) {
    setShown({ identity, generation: shown.identity && identity ? shown.generation + 1 : shown.generation });
  }

  const can = useCallback((p: Permission) => !!me?.permissions.includes(p), [me]);

  const login = useCallback(
    async (body: LoginRequest) => {
      const result = await api.post<MeDto>('/auth/login', body, { skipAuthRedirect: true });
      setEndedReason(null);
      claimCache(result);
      qc.setQueryData(keys.me, result);
      announceSessionChange();
      return result;
    },
    [qc, claimCache, announceSessionChange],
  );

  const signup = useCallback(
    async (body: SignupRequest) => {
      const result = await api.post<MeDto>('/auth/signup', body, { skipAuthRedirect: true });
      setEndedReason(null);
      claimCache(result);
      qc.setQueryData(keys.me, result);
      announceSessionChange();
      return result;
    },
    [qc, claimCache, announceSessionChange],
  );

  const logout = useCallback(async () => {
    try {
      await api.post<void>('/auth/logout', undefined, { skipAuthRedirect: true });
    } finally {
      // RequireAuth performs the redirect to /login (without ?next=) once the session is gone.
      setEndedReason('signed-out');
      resetCsrfToken();
      qc.clear();
      cacheOwner.current = null;
      qc.setQueryData(keys.me, null);
      announceSessionChange();
    }
  }, [qc, announceSessionChange]);

  const value = useMemo<AuthContextValue>(() => ({ me, can, login, signup, logout, endedReason }),
    [me, can, login, signup, logout, endedReason],
  );

  if (meQuery.isPending) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted">
        <Spinner /> Loading session…
      </div>
    );
  }
  if (meQuery.isError && !location.pathname.startsWith('/login') && !location.pathname.startsWith('/signup')) {
    return (
      <div className="flex h-full items-center justify-center">
        <ErrorState error={meQuery.error} title="Could not reach ForgeOps" onRetry={() => void meQuery.refetch()} retrying={meQuery.isFetching} />
      </div>
    );
  }

  return (
    <AuthContext.Provider value={value}>
      <Fragment key={shown.generation}>{children}</Fragment>
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

/** The signed-in user; only call below RequireAuth. */
export function useMe(): MeDto {
  const { me } = useAuth();
  if (!me) throw new Error('useMe called without a session');
  return me;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { me, endedReason } = useAuth();
  const location = useLocation();
  if (!me) {
    const state: LoginRouteState | undefined = endedReason ? { notice: endedReason } : undefined;
    const next = location.pathname + location.search;
    // After signing out, start fresh at the dashboard; otherwise come back to where the user was.
    const to = endedReason === 'signed-out' || next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
    return <Navigate to={to} replace state={state} />;
  }
  return <>{children}</>;
}
