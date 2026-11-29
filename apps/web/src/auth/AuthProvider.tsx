import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useLocation, useNavigate } from 'react-router';
import type { LoginRequest, MeDto, Permission } from '@forgeops/contracts';
import { api, isApiError, resetCsrfToken, setUnauthorizedHandler } from '../lib/api';
import { keys } from '../api/queries';
import { Spinner } from '../components/ui/Spinner';
import { ErrorState } from '../components/ui/States';

interface AuthContextValue {
  me: MeDto | null;
  /** Cosmetic permission check: the server still enforces every route. */
  can: (permission: Permission) => boolean;
  login: (body: LoginRequest) => Promise<MeDto>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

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
  const navigate = useNavigate();
  const location = useLocation();
  const meQuery = useQuery({ queryKey: keys.me, queryFn: ({ signal }) => fetchMe(signal), retry: false, staleTime: 60_000 });

  // A 401 from any request means the session ended: clear cached data and go to login.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      qc.setQueryData(keys.me, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      const { pathname, search } = window.location;
      if (!pathname.startsWith('/login')) {
        navigate(`/login?next=${encodeURIComponent(pathname + search)}`, { replace: true });
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [qc, navigate]);

  const me = meQuery.data ?? null;
  const can = useCallback((p: Permission) => !!me?.permissions.includes(p), [me]);

  const login = useCallback(
    async (body: LoginRequest) => {
      const result = await api.post<MeDto>('/auth/login', body, { skipAuthRedirect: true });
      qc.setQueryData(keys.me, result);
      return result;
    },
    [qc],
  );

  const logout = useCallback(async () => {
    try {
      await api.post<void>('/auth/logout', undefined, { skipAuthRedirect: true });
    } finally {
      resetCsrfToken();
      qc.clear();
      qc.setQueryData(keys.me, null);
      navigate('/login', { replace: true });
    }
  }, [qc, navigate]);

  const value = useMemo<AuthContextValue>(() => ({ me, can, login, logout }), [me, can, login, logout]);

  if (meQuery.isPending) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted">
        <Spinner /> Loading session…
      </div>
    );
  }
  if (meQuery.isError && !location.pathname.startsWith('/login')) {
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
  const { me } = useAuth();
  const location = useLocation();
  if (!me) {
    const next = location.pathname + location.search;
    return <Navigate to={next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <>{children}</>;
}
