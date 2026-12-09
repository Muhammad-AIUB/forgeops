import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const location = useLocation();
  const [endedReason, setEndedReason] = useState<LoginNotice | null>(null);
  const meQuery = useQuery({ queryKey: keys.me, queryFn: ({ signal }) => fetchMe(signal), retry: false, staleTime: 60_000 });

  // A 401 from any request means the session ended: clear cached data. RequireAuth then sends the user to sign in
  // (one redirect, from the router's own location, so ?next= and the notice are never lost to a competing navigation).
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setEndedReason('session-expired');
      qc.setQueryData(keys.me, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
    });
    return () => setUnauthorizedHandler(null);
  }, [qc]);

  const me = meQuery.data ?? null;

  // The session cookie is shared by every tab: signing out and in (or signing up) as someone else in another tab
  // changes who this tab is without a 401 here. Data cached for the previous account or workspace is dropped, so it
  // is never shown to the new one (ADR-027); mounted queries refetch as the new account.
  const identity = me ? `${me.id}:${me.workspace.id}` : null;
  const previousIdentity = useRef(identity);
  useEffect(() => {
    const previous = previousIdentity.current;
    previousIdentity.current = identity;
    if (previous && identity && previous !== identity) {
      void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
    }
  }, [identity, qc]);

  const can = useCallback((p: Permission) => !!me?.permissions.includes(p), [me]);

  const login = useCallback(
    async (body: LoginRequest) => {
      const result = await api.post<MeDto>('/auth/login', body, { skipAuthRedirect: true });
      setEndedReason(null);
      qc.setQueryData(keys.me, result);
      return result;
    },
    [qc],
  );

  const signup = useCallback(
    async (body: SignupRequest) => {
      const result = await api.post<MeDto>('/auth/signup', body, { skipAuthRedirect: true });
      setEndedReason(null);
      qc.setQueryData(keys.me, result);
      return result;
    },
    [qc],
  );

  const logout = useCallback(async () => {
    try {
      await api.post<void>('/auth/logout', undefined, { skipAuthRedirect: true });
    } finally {
      // RequireAuth performs the redirect to /login (without ?next=) once the session is gone.
      setEndedReason('signed-out');
      resetCsrfToken();
      qc.clear();
      qc.setQueryData(keys.me, null);
    }
  }, [qc]);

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

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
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
