import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import type { ActivityDto } from '@forgeops/contracts';
import { Button } from '../../../components/ui/Button';
import { Dialog } from '../../../components/ui/Dialog';
import { SearchInput } from '../../../components/ui/Form';
import { EmptyState } from '../../../components/ui/States';
import { ApprovalRequiredBadge, RiskBadge, SimulatedBadge, UnavailableBadge } from '../../../components/domain/status';

export function ActivityPickerDialog({
  open,
  onClose,
  activities,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  activities: ActivityDto[];
  onPick: (activity: ActivityDto) => void;
}) {
  const [q, setQ] = useState('');
  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return activities;
    return activities.filter((a) => `${a.displayName} ${a.type} ${a.description} ${a.category}`.toLowerCase().includes(term));
  }, [activities, q]);

  return (
    <Dialog open={open} onClose={onClose} title="Add a step" description="Choose an allowlisted activity from the Activity Registry." size="lg">
      <SearchInput aria-label="Filter activities" placeholder="Filter activities" value={q} onChange={(e) => setQ(e.target.value)} className="mb-3" />
      {filtered.length === 0 ? (
        <EmptyState title="No activities match" />
      ) : (
        <ul className="max-h-[55vh] divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Activities">
          {filtered.map((a) => {
            const unavailable = a.availability.status !== 'available';
            return (
              <li key={`${a.type}@${a.version}`} className="flex flex-wrap items-start gap-3 px-3 py-3 sm:flex-nowrap">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-medium">{a.displayName}</span>
                    <span className="font-mono text-[11px] text-subtle">
                      {a.type}@{a.version}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">{a.description}</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <RiskBadge risk={a.risk} />
                    {a.approvalRequired ? <ApprovalRequiredBadge /> : null}
                    {a.simulated ? <SimulatedBadge /> : null}
                    {unavailable ? <UnavailableBadge reason={a.availability.reason} /> : null}
                  </div>
                  {unavailable ? <p className="mt-1 text-xs text-subtle">Unavailable: {a.availability.reason ?? 'no reason given'}</p> : null}
                </div>
                <Button
                  size="sm"
                  icon={<Plus size={13} />}
                  disabled={unavailable}
                  disabledReason={unavailable ? (a.availability.reason ?? 'This activity is unavailable') : null}
                  onClick={() => {
                    onPick(a);
                    setQ('');
                  }}
                  aria-label={`Add ${a.displayName}`}
                >
                  Add
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
