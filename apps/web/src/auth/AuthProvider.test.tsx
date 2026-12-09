import { useEffect, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MutationObserver, useQuery } from '@tanstack/react-query';
import { Outlet, type RouteObject } from 'react-router';
import type { MeDto } from '@forgeops/contracts';
import { keys } from '../api/queries';
import { api } from '../lib/api';
import { baseHandlers, makeDashboard, makeMe } from '../test/fixtures';
import { apiError, mockApi, renderApp } from '../test/utils';
import { AuthProvider, useAuth } from './AuthProvider';

const first: MeDto = makeMe('OWNER');
const other: MeDto = {
  ...makeMe('OWNER'),
  id: '99999999-9999-4999-8999-999999999999',
  email: 'someone-else@example.test',
  displayName: 'Someone Else',
  workspace: { id: '00000000-0000-4000-8000-00000000b002', name: 'Other workspace' },
};

interface Secret {
  workspace: string;
}
const secretKey = ['projects', 'detail', 'probe'];

/**
 * A page below AuthProvider that records, on every render, who is signed in and whose data it was handed. A pair
 * naming two different workspaces is exactly the leak: one account's data rendered under another identity.
 */
function probeRoutes(renders: string[], mounts: { count: number }): RouteObject[] {
  function Probe() {
    const { me, login } = useAuth();
    const [draft, setDraft] = useState('');
    const secret = useQuery({
      queryKey: secretKey,
      queryFn: ({ signal }) => api.get<Secret>('/secret', undefined, { signal }),
      enabled: !!me,
    });
    useEffect(() => {
      mounts.count += 1;
    }, []);
    renders.push(`${me?.workspace.name ?? 'nobody'} sees ${secret.data?.workspace ?? 'nothing'}`);
    return (
      <div>
        <p>
          {me?.workspace.name ?? 'Signed out'}: {secret.data?.workspace ?? 'no data'}
        </p>
        <input aria-label="Draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="button" onClick={() => void login({ email: other.email, password: 'not-a-real-password' })}>
          Sign in as the other account
        </button>
      </div>
    );
  }
  return [
    {
      element: (
        <AuthProvider>
          <Outlet />
        </AuthProvider>
      ),
      children: [{ path: '*', element: <Probe /> }],
    },
  ];
}

const leaks = (renders: string[]) =>
  renders.filter((r) => r === `${other.workspace.name} sees ${first.workspace.name}` || r === `${first.workspace.name} sees ${other.workspace.name}`);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('AuthProvider', () => {
  it('drops data cached for the previous account when another tab signed in as someone else (ADR-027)', async () => {
    // The session cookie is shared by all tabs: /auth/me starts answering for another account without any 401.
    let me: MeDto = first;
    mockApi({ ...baseHandlers(), 'GET /auth/me': () => me, 'GET /dashboard/summary': makeDashboard() });
    const { client } = renderApp('/');
    await waitFor(() => expect(client.getQueryData<MeDto>(keys.me)?.workspace.name).toBe('Acme platform'));

    const cachedKey = ['workflows', 'detail', 'of-the-first-workspace'];
    client.setQueryData(cachedKey, { name: 'Secret pipeline' });

    me = other;
    await client.invalidateQueries({ queryKey: keys.me });

    await waitFor(() => expect(client.getQueryData(cachedKey)).toBeUndefined());
    expect(client.getQueryData<MeDto>(keys.me)?.workspace.id).toBe(other.workspace.id);
  });

  it('keeps cached data when the same account is re-read', async () => {
    mockApi({ ...baseHandlers(), 'GET /dashboard/summary': makeDashboard() });
    const { client } = renderApp('/');
    await waitFor(() => expect(client.getQueryData<MeDto>(keys.me)?.workspace.name).toBe('Acme platform'));

    const cachedKey = ['workflows', 'detail', 'mine'];
    client.setQueryData(cachedKey, { name: 'Release checks' });
    await client.invalidateQueries({ queryKey: keys.me });

    expect(client.getQueryData(cachedKey)).toEqual({ name: 'Release checks' });
  });

  it('never renders the previous account\'s data under the new identity, not even for one frame', async () => {
    let me: MeDto = first;
    const api = mockApi({ 'GET /auth/me': () => me, 'GET /secret': () => ({ workspace: me.workspace.name }) });
    const renders: string[] = [];
    const mounts = { count: 0 };
    const { client } = renderApp('/', { routes: probeRoutes(renders, mounts) });
    await screen.findByText('Acme platform: Acme platform');
    await userEvent.type(screen.getByLabelText('Draft'), 'typed as the first account');

    // Another tab signs in as someone else; this tab finds out when it re-reads /auth/me.
    me = other;
    await act(() => client.invalidateQueries({ queryKey: keys.me }));

    await screen.findByText('Other workspace: Other workspace');
    expect(leaks(renders)).toEqual([]);
    // The auth query itself was not reset (the app never fell back to "Loading session…"), only re-read once.
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2);
    // The page was remounted, so state held by components for the previous account is gone too.
    expect(mounts.count).toBe(2);
    expect(screen.getByLabelText('Draft')).toHaveValue('');
  });

  it('ignores a response that was still in flight for the previous account', async () => {
    let me: MeDto = first;
    const held = deferred<Secret>();
    let secretCalls = 0;
    mockApi({
      'GET /auth/me': () => me,
      // The second request is sent as the first account and answered only after the switch.
      'GET /secret': () => (++secretCalls === 2 ? held.promise : { workspace: me.workspace.name }),
    });
    const renders: string[] = [];
    const { client } = renderApp('/', { routes: probeRoutes(renders, { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');

    void client.invalidateQueries({ queryKey: secretKey });
    await waitFor(() => expect(secretCalls).toBe(2));

    me = other;
    await act(() => client.invalidateQueries({ queryKey: keys.me }));
    await screen.findByText('Other workspace: Other workspace');

    await act(async () => {
      held.resolve({ workspace: first.workspace.name });
      await held.promise;
    });
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(client.getQueryData<Secret>(secretKey)).toEqual({ workspace: other.workspace.name });
    expect(leaks(renders)).toEqual([]);
  });

  it('drops what a mutation sent as the previous account writes into the cache after the switch', async () => {
    let me: MeDto = first;
    const held = deferred<Secret>();
    mockApi({ 'GET /auth/me': () => me, 'GET /secret': () => ({ workspace: me.workspace.name }) });
    const { client } = renderApp('/', { routes: probeRoutes([], { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');

    const savedKey = ['workflows', 'detail', 'saved-by-the-first-account'];
    const mutation = new MutationObserver(client, {
      mutationFn: () => held.promise,
      onSuccess: (data) => client.setQueryData(savedKey, data),
    });
    const saving = mutation.mutate();

    me = other;
    await act(() => client.invalidateQueries({ queryKey: keys.me }));
    await screen.findByText('Other workspace: Other workspace');

    await act(async () => {
      held.resolve({ workspace: first.workspace.name });
      await saving;
    });
    await waitFor(() => expect(client.getQueryData(savedKey)).toBeUndefined());
  });

  it('drops the cache when a different account signs in after the session ended in another tab', async () => {
    let me: MeDto | null = first;
    mockApi({
      'GET /auth/me': () => me ?? apiError(401, 'UNAUTHENTICATED', 'Not signed in.'),
      'GET /secret': () => ({ workspace: me?.workspace.name }),
      'POST /auth/login': () => (me = other),
    });
    const renders: string[] = [];
    const { client } = renderApp('/', { routes: probeRoutes(renders, { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');

    // Signed out elsewhere: /auth/me answers 401, which clears nothing by itself.
    me = null;
    await act(() => client.invalidateQueries({ queryKey: keys.me }));
    await screen.findByText('Signed out: Acme platform');

    await userEvent.click(screen.getByRole('button', { name: 'Sign in as the other account' }));

    await screen.findByText('Other workspace: Other workspace');
    expect(leaks(renders)).toEqual([]);
  });

  /** What another tab of the same browser does after it signed in, signed up or signed out. */
  function announceFromAnotherTab() {
    const tab = new BroadcastChannel('forgeops-auth');
    tab.postMessage('session-changed');
    tab.close();
  }

  it('re-reads who is signed in as soon as another tab changes the session, without waiting for a refetch', async () => {
    let me: MeDto = first;
    const api = mockApi({ 'GET /auth/me': () => me, 'GET /secret': () => ({ workspace: me.workspace.name }) });
    const renders: string[] = [];
    renderApp('/', { routes: probeRoutes(renders, { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(1);

    // The other tab signs in as someone else. Nothing in this tab is touched: no focus, no navigation, no 401.
    me = other;
    announceFromAnotherTab();

    await screen.findByText('Other workspace: Other workspace');
    expect(leaks(renders)).toEqual([]);
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2);
  });

  it('shows nothing of the account once another tab signed out', async () => {
    let me: MeDto | null = first;
    mockApi({
      'GET /auth/me': () => me ?? apiError(401, 'UNAUTHENTICATED', 'Not signed in.'),
      'GET /secret': () => ({ workspace: me?.workspace.name }),
    });
    const { client } = renderApp('/', { routes: probeRoutes([], { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');

    me = null;
    announceFromAnotherTab();

    await screen.findByText('Signed out: no data');
    expect(client.getQueryData(secretKey)).toBeUndefined();
  });

  it('tells the other tabs when this tab signs in', async () => {
    let me: MeDto = first;
    mockApi({ 'GET /auth/me': () => me, 'GET /secret': () => ({ workspace: me.workspace.name }), 'POST /auth/login': () => (me = other) });
    renderApp('/', { routes: probeRoutes([], { count: 0 }) });
    await screen.findByText('Acme platform: Acme platform');
    const otherTab = new BroadcastChannel('forgeops-auth');
    const heard = new Promise<unknown>((resolve) => {
      otherTab.onmessage = (event: MessageEvent) => resolve(event.data);
    });

    await userEvent.click(screen.getByRole('button', { name: 'Sign in as the other account' }));

    expect(await heard).toBe('session-changed');
    otherTab.close();
  });

  it('keeps cached data when the same account signs in again', async () => {
    let me: MeDto | null = first;
    const api = mockApi({
      'GET /auth/me': () => me ?? apiError(401, 'UNAUTHENTICATED', 'Not signed in.'),
      'GET /secret': () => ({ workspace: me?.workspace.name }),
      'POST /auth/login': () => (me = first),
    });
    const mounts = { count: 0 };
    const { client } = renderApp('/', { routes: probeRoutes([], mounts) });
    await screen.findByText('Acme platform: Acme platform');
    const cachedKey = ['workflows', 'detail', 'mine'];
    client.setQueryData(cachedKey, { name: 'Release checks' });

    me = null;
    await act(() => client.invalidateQueries({ queryKey: keys.me }));
    await screen.findByText('Signed out: Acme platform');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in as the other account' }));
    await waitFor(() => expect(api.callsTo('POST', '/auth/login')).toHaveLength(1));
    await screen.findByText('Acme platform: Acme platform');

    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(client.getQueryData(cachedKey)).toEqual({ name: 'Release checks' });
    expect(mounts.count).toBe(1);
  });
});
