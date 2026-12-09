import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import {
  Bell,
  Boxes,
  ChevronRight,
  FolderKanban,
  LayoutDashboard,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  ScrollText,
  Settings,
  ShieldCheck,
  Sun,
  User,
  Users,
  Workflow,
  X,
} from 'lucide-react';
import type { Permission } from '@forgeops/contracts';
import { useAuth, useMe } from '../../auth/AuthProvider';
import { usePendingApprovalCount } from '../../api/queries';
import { PageMetaProvider, usePageMetaValue } from '../../app/page-meta';
import { useTheme, type ThemePreference } from '../../app/theme';
import { cn } from '../../lib/format';
import { CountBadge } from '../ui/Badge';
import { DropdownMenu } from '../ui/DropdownMenu';
import { IconButton } from '../ui/Button';
import { useToast } from '../ui/Toast';
import { RoleBadge } from '../domain/status';
import { NotificationsBell } from './NotificationsBell';

interface NavItem {
  to: string;
  label: string;
  Icon: ComponentType<{ size?: number; className?: string }>;
  permission?: Permission;
  end?: boolean;
  badge?: 'approvals';
}

export const NAV_ITEMS: NavItem[] = [
  { to: '/', label: 'Overview', Icon: LayoutDashboard, end: true },
  { to: '/projects', label: 'Projects', Icon: FolderKanban, permission: 'project:read' },
  { to: '/workflows', label: 'Workflows', Icon: Workflow, permission: 'workflow:read' },
  { to: '/executions', label: 'Executions', Icon: Play, permission: 'execution:read' },
  { to: '/approvals', label: 'Approvals', Icon: ShieldCheck, permission: 'execution:read', badge: 'approvals' },
  { to: '/activities', label: 'Activity Registry', Icon: Boxes, permission: 'activity:read' },
  { to: '/audit', label: 'Audit Logs', Icon: ScrollText, permission: 'audit:read' },
  { to: '/team', label: 'Team', Icon: Users, permission: 'member:manage' },
  { to: '/settings', label: 'Settings', Icon: Settings },
];

const COLLAPSE_KEY = 'forgeops.sidebar.collapsed';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch {
    return false;
  }
}

function Logo({ compact }: { compact?: boolean }) {
  return (
    <Link to="/" className="flex items-center gap-2 rounded-sm" aria-label="ForgeOps overview">
      <span aria-hidden="true" className="flex h-6 w-6 items-center justify-center rounded-sm bg-accent font-mono text-[12px] font-bold text-accent-fg">
        F
      </span>
      {compact ? null : <span className="text-[14px] font-semibold tracking-tight text-fg">ForgeOps</span>}
    </Link>
  );
}

function SidebarNav({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { can } = useAuth();
  const showApprovals = can('execution:read');
  const pending = usePendingApprovalCount(showApprovals);
  const items = NAV_ITEMS.filter((i) => !i.permission || can(i.permission));
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5 px-2">
      {items.map(({ to, label, Icon, end, badge }) => {
        const count = badge === 'approvals' ? (pending.data ?? 0) : 0;
        return (
          <NavLink
            key={to}
            to={to}
            end={end}
            onClick={onNavigate}
            title={collapsed ? label : undefined}
            className={({ isActive }) =>
              cn(
                'group relative flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium transition-colors',
                isActive ? 'bg-surface-3 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg',
                collapsed && 'justify-center px-0',
              )
            }
          >
            {({ isActive }) => (
              <>
                {isActive ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent" /> : null}
                <Icon size={16} className="shrink-0" />
                {collapsed ? (
                  <span className="sr-only">{label}</span>
                ) : (
                  <span className="flex-1 truncate">{label}</span>
                )}
                {count > 0 ? (
                  <span className={cn(collapsed && 'absolute -right-0.5 -top-0.5')}>
                    <CountBadge count={count} label={`${count} pending approvals`} />
                  </span>
                ) : null}
              </>
            )}
          </NavLink>
        );
      })}
    </nav>
  );
}

function Breadcrumbs() {
  const { title, crumbs } = usePageMetaValue();
  const all = [...crumbs, { label: title }];
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1 text-[13px]">
        {all.map((c, i) => {
          const last = i === all.length - 1;
          return (
            <li key={i} className={cn('flex min-w-0 items-center gap-1', !last && 'hidden sm:flex')}>
              {'to' in c && c.to && !last ? (
                <Link to={c.to} className="truncate text-muted hover:text-fg">
                  {c.label}
                </Link>
              ) : (
                <span className={cn('truncate', last ? 'font-medium text-fg' : 'text-muted')} aria-current={last ? 'page' : undefined}>
                  {c.label}
                </span>
              )}
              {!last ? <ChevronRight size={13} className="shrink-0 text-subtle" aria-hidden="true" /> : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

const THEME_ICON: Record<ThemePreference, typeof Sun> = { system: Monitor, light: Sun, dark: Moon };
const THEME_NEXT: Record<ThemePreference, ThemePreference> = { system: 'light', light: 'dark', dark: 'system' };

function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const Icon = THEME_ICON[theme];
  const next = THEME_NEXT[theme];
  return <IconButton label={`Theme: ${theme}. Switch to ${next}`} icon={<Icon size={16} />} onClick={() => setTheme(next)} />;
}

function UserMenu() {
  const me = useMe();
  const { logout } = useAuth();
  const toast = useToast();
  const initials = me.displayName
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return (
    <DropdownMenu
      label="User menu"
      header={
        <div className="min-w-0">
          <p className="truncate text-[13px] font-medium text-fg">{me.displayName}</p>
          <p className="truncate text-xs text-subtle">{me.email}</p>
          <p className="mt-1 truncate text-xs text-muted" title="Workspace">
            {me.workspace.name}
          </p>
          <div className="mt-1.5">
            <RoleBadge role={me.role} />
          </div>
        </div>
      }
      items={[
        { label: 'Profile', icon: <User size={14} />, to: '/settings?tab=profile' },
        { label: 'Notifications', icon: <Bell size={14} />, to: '/notifications' },
        { label: 'Settings', icon: <Settings size={14} />, to: '/settings' },
        {
          label: 'Sign out',
          icon: <LogOut size={14} />,
          danger: true,
          onSelect: () => {
            logout().catch(() => toast.error('Sign out failed. Your session may already have ended.'));
          },
        },
      ]}
      trigger={(props) => (
        <button
          {...props}
          type="button"
          aria-label={`User menu for ${me.displayName}`}
          className="flex h-8 items-center gap-2 rounded-md px-1.5 hover:bg-surface-2"
        >
          <span aria-hidden="true" className="flex h-6 w-6 items-center justify-center rounded-full bg-surface-3 text-[11px] font-semibold text-fg">
            {initials || '?'}
          </span>
          <span className="hidden max-w-36 truncate text-[13px] font-medium text-fg md:block">{me.displayName}</span>
        </button>
      )}
    />
  );
}

function MobileDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      prev?.focus();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 lg:hidden">
      <div aria-hidden="true" className="absolute inset-0 bg-overlay" onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Navigation" className="absolute inset-y-0 left-0 flex w-64 flex-col border-r border-border bg-surface py-3">
        <div className="mb-3 flex items-center justify-between px-4">
          <Logo />
          <IconButton label="Close navigation" icon={<X size={16} />} onClick={onClose} showTooltip={false} />
        </div>
        <SidebarNav collapsed={false} onNavigate={onClose} />
      </div>
    </div>
  );
}

export function AppLayout() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();

  useEffect(() => setDrawerOpen(false), [location.pathname]);

  function toggleCollapsed() {
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1');
      } catch {
        // ignore unavailable storage
      }
      return !c;
    });
  }

  return (
    <PageMetaProvider>
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">
        Skip to content
      </a>
      <div className="flex h-full">
        <aside
          className={cn(
            'hidden shrink-0 flex-col border-r border-border bg-surface py-3 lg:flex',
            collapsed ? 'w-14' : 'w-56',
          )}
        >
          <div className={cn('mb-4 flex items-center', collapsed ? 'justify-center' : 'px-4')}>
            <Logo compact={collapsed} />
          </div>
          <div className="flex-1 overflow-y-auto">
            <SidebarNav collapsed={collapsed} />
          </div>
          <div className={cn('mt-2 border-t border-border px-2 pt-2', collapsed && 'flex justify-center')}>
            <IconButton
              label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              icon={collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
              onClick={toggleCollapsed}
            />
          </div>
        </aside>
        <MobileDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-surface px-3 sm:px-4">
            <IconButton className="lg:hidden" label="Open navigation" icon={<Menu size={17} />} onClick={() => setDrawerOpen(true)} showTooltip={false} />
            <div className="min-w-0 flex-1">
              <Breadcrumbs />
            </div>
            <div className="flex items-center gap-1">
              <ThemeToggle />
              <NotificationsBell />
              <UserMenu />
            </div>
          </header>
          <main id="main" tabIndex={-1} className="flex-1 overflow-y-auto px-4 py-5 outline-none sm:px-6">
            <div className="mx-auto max-w-[1400px]">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </PageMetaProvider>
  );
}
