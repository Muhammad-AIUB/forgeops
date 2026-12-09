import { describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { MeDto } from '@forgeops/contracts';
import { keys } from '../api/queries';
import { baseHandlers, makeDashboard, makeMe } from '../test/fixtures';
import { mockApi, renderApp } from '../test/utils';

describe('AuthProvider', () => {
  it('drops data cached for the previous account when another tab signed in as someone else (ADR-027)', async () => {
    // The session cookie is shared by all tabs: /auth/me starts answering for another account without any 401.
    let me: MeDto = makeMe('OWNER');
    const other: MeDto = {
      ...makeMe('OWNER'),
      id: '99999999-9999-4999-8999-999999999999',
      email: 'someone-else@example.test',
      displayName: 'Someone Else',
      workspace: { id: '00000000-0000-4000-8000-00000000b002', name: 'Other workspace' },
    };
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
});
