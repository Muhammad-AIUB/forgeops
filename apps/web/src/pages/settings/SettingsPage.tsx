import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { changePasswordRequestSchema, displayNameSchema } from '@forgeops/contracts';
import { useChangePassword, useSystemHealth, useSystemInfo, useUpdateProfile } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useTheme, type ThemePreference } from '../../app/theme';
import { useMe } from '../../auth/AuthProvider';
import { errorMessage, isApiError } from '../../lib/api';
import { formatDateTime, formatTime } from '../../lib/format';
import { issuesToFieldErrors } from '../../lib/hooks';
import { Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { Callout, ErrorState, InlineError, LoadingBlock } from '../../components/ui/States';
import { DataTable } from '../../components/ui/Table';
import { ChipGroup, TabPanel, Tabs } from '../../components/ui/Tabs';
import { useToast } from '../../components/ui/Toast';
import { ComponentStatusPill, HealthPill, RoleBadge } from '../../components/domain/status';

type Tab = 'profile' | 'password' | 'appearance' | 'system';
const TABS: Tab[] = ['profile', 'password', 'appearance', 'system'];

function ProfileTab() {
  const me = useMe();
  const [name, setName] = useState(me.displayName);
  const [error, setError] = useState<string | null>(null);
  const update = useUpdateProfile();
  const toast = useToast();

  function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = displayNameSchema.safeParse(name);
    if (!parsed.success) return setError('Enter a display name (1–100 characters).');
    setError(null);
    update.mutate(parsed.data, { onSuccess: () => toast.success('Profile updated.') });
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel title="Profile">
        <form noValidate onSubmit={submit} className="space-y-4">
          {update.isError ? <InlineError>{errorMessage(update.error)}</InlineError> : null}
          <Field label="Display name" required error={error}>
            {(p) => <Input {...p} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={update.isPending} disabled={name.trim() === me.displayName} disabledReason="No changes to save">
              Save profile
            </Button>
          </div>
        </form>
      </Panel>
      <Panel title="Account">
        <KeyValue
          columns={1}
          items={[
            { label: 'Email', value: me.email },
            { label: 'Role', value: <RoleBadge role={me.role} /> },
            { label: 'Last sign-in', value: formatDateTime(me.lastLoginAt) },
            { label: 'Session expires', value: formatDateTime(me.sessionExpiresAt) },
          ]}
        />
      </Panel>
    </div>
  );
}

function PasswordTab() {
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const change = useChangePassword();
  const toast = useToast();

  function submit(e: FormEvent) {
    e.preventDefault();
    if (change.isPending) return;
    const parsed = changePasswordRequestSchema.safeParse({ currentPassword: form.currentPassword, newPassword: form.newPassword });
    const next = parsed.success ? {} : issuesToFieldErrors(parsed.error.issues);
    if (form.newPassword !== form.confirm) next.confirm = 'The passwords do not match.';
    setErrors(next);
    if (!parsed.success || next.confirm) return;
    change.mutate(parsed.data, {
      onSuccess: () => {
        setForm({ currentPassword: '', newPassword: '', confirm: '' });
        toast.success('Password changed. Your other sessions were signed out.');
      },
      onError: () => setForm((f) => ({ ...f, currentPassword: '' })),
    });
  }

  return (
    <Panel title="Change password" className="max-w-xl">
      <form noValidate onSubmit={submit} className="space-y-4">
        {change.isError ? (
          <InlineError>
            {isApiError(change.error) && (change.error.status === 401 || change.error.status === 400 || change.error.status === 403)
              ? 'The current password is incorrect or the new password was rejected.'
              : errorMessage(change.error)}
          </InlineError>
        ) : null}
        <Field label="Current password" required error={errors.currentPassword}>
          {(p) => (
            <Input {...p} type="password" autoComplete="current-password" value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} />
          )}
        </Field>
        <Field label="New password" required error={errors.newPassword} hint="At least 12 characters.">
          {(p) => <Input {...p} type="password" autoComplete="new-password" value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} />}
        </Field>
        <Field label="Confirm new password" required error={errors.confirm}>
          {(p) => <Input {...p} type="password" autoComplete="new-password" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} />}
        </Field>
        <p className="text-xs text-subtle">Changing your password signs out all your other sessions.</p>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={change.isPending}>
            Change password
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function AppearanceTab() {
  const { theme, setTheme } = useTheme();
  return (
    <Panel title="Appearance" className="max-w-xl">
      <p className="mb-3 text-[13px] text-muted">Stored in this browser only.</p>
      <ChipGroup<ThemePreference>
        label="Theme"
        value={theme}
        onChange={setTheme}
        options={[
          { value: 'system', label: 'Match system' },
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
        ]}
      />
    </Panel>
  );
}

function SystemTab() {
  const health = useSystemHealth();
  const info = useSystemInfo();
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Panel
        title="System health"
        className="xl:col-span-2"
        flush
        description={health.data ? `Checked ${formatTime(health.dataUpdatedAt)} · refreshes every 30 s` : undefined}
        actions={
          <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} loading={health.isFetching} onClick={() => void health.refetch()}>
            Check now
          </Button>
        }
      >
        {health.isPending ? (
          <div className="p-4">
            <LoadingBlock label="Checking system health" />
          </div>
        ) : health.isError ? (
          <ErrorState error={health.error} title="Health check unavailable" onRetry={() => void health.refetch()} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
              <span className="text-[13px] font-medium">Overall</span>
              <HealthPill status={health.data.status} />
              {health.data.status !== 'healthy' ? (
                <span className="text-xs text-muted">
                  {health.data.status === 'degraded'
                    ? 'Some components report problems or could not be checked.'
                    : 'One or more required components are down.'}
                </span>
              ) : null}
            </div>
            <DataTable
              caption="Component health"
              rows={health.data.components}
              rowKey={(c) => c.name}
              columns={[
                { key: 'name', header: 'Component', cell: (c) => <span className="font-mono text-xs">{c.name}</span> },
                { key: 'status', header: 'Status', cell: (c) => <ComponentStatusPill status={c.status} /> },
                { key: 'detail', header: 'Detail', cell: (c) => <span className="text-muted">{c.detail || '—'}</span> },
                {
                  key: 'latency',
                  header: 'Latency',
                  align: 'right',
                  hideBelow: 'sm',
                  cell: (c) => <span className="tabular-nums text-muted">{c.latencyMs === null ? '—' : `${c.latencyMs} ms`}</span>,
                },
                { key: 'checked', header: 'Checked', align: 'right', hideBelow: 'md', cell: (c) => <span className="tabular-nums text-muted">{formatTime(c.checkedAt)}</span> },
              ]}
            />
          </>
        )}
      </Panel>
      <Panel title="System information">
        {info.isPending ? (
          <LoadingBlock label="Loading system information" />
        ) : info.isError ? (
          <ErrorState error={info.error} onRetry={() => void info.refetch()} />
        ) : (
          <div className="space-y-4">
            {info.data.deploymentNote ? <Callout tone="warning" title="Deployment">{info.data.deploymentNote}</Callout> : null}
            <KeyValue
              columns={1}
              items={[
                { label: 'Version', value: info.data.version, mono: true },
                { label: 'Commit', value: info.data.commit ?? '—', mono: true },
                { label: 'Environment', value: info.data.environment },
                { label: 'Node.js', value: info.data.nodeVersion, mono: true },
                { label: 'Activity Registry', value: info.data.registryVersion, mono: true },
                { label: 'Temporal namespace', value: info.data.temporalNamespace, mono: true },
              ]}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}

export function SettingsPage() {
  usePageMeta('Settings');
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab') as Tab | null;
  const tab: Tab = requested && TABS.includes(requested) ? requested : 'profile';
  useEffect(() => {
    document.getElementById('main')?.scrollTo?.({ top: 0 });
  }, [tab]);
  return (
    <>
      <PageHeader title="Settings" description="Your profile, password and the health of this ForgeOps installation." />
      <Tabs
        idPrefix="settings"
        label="Settings sections"
        value={tab}
        onChange={(t) => setParams(t === 'profile' ? {} : { tab: t }, { replace: true })}
        tabs={[
          { id: 'profile', label: 'Profile' },
          { id: 'password', label: 'Password' },
          { id: 'appearance', label: 'Appearance' },
          { id: 'system', label: 'System' },
        ]}
        className="mb-4"
      />
      <TabPanel idPrefix="settings" tabId={tab}>
        {tab === 'profile' ? <ProfileTab /> : tab === 'password' ? <PasswordTab /> : tab === 'appearance' ? <AppearanceTab /> : <SystemTab />}
      </TabPanel>
    </>
  );
}
