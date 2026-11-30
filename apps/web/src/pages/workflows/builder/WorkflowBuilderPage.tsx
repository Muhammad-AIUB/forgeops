import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useBlocker, useNavigate, useParams } from 'react-router';
import { ArrowDown, ArrowUp, Braces, CircleAlert, CircleCheck, GitMerge, Plus, RefreshCw, Rocket, Save, ServerCog, Trash2, Undo2 } from 'lucide-react';
import {
  DRAFT_REVISION_CONFLICT,
  draftRevisionConflictDetailsSchema,
  validateWorkflowDefinition,
  type ActivityDto,
  type DefinitionIssue,
  type DefinitionValidationDto,
  type DraftRevisionConflictDetails,
  type WorkflowDefinition,
  type WorkflowDetailDto,
} from '@forgeops/contracts';
import { useActivities, useDiscardDraft, usePublishDraft, useReloadWorkflow, useSaveDraft, useValidateDraft, useWorkflow } from '../../../api/queries';
import { usePageMeta } from '../../../app/page-meta';
import { errorMessage, isApiError } from '../../../lib/api';
import { cn, formatRelative } from '../../../lib/format';
import { Badge } from '../../../components/ui/Badge';
import { Button, IconButton } from '../../../components/ui/Button';
import { ConfirmDialog, Dialog } from '../../../components/ui/Dialog';
import { Field, Textarea } from '../../../components/ui/Form';
import { JsonViewer } from '../../../components/ui/JsonViewer';
import { PageHeader } from '../../../components/ui/PageHeader';
import { Panel } from '../../../components/ui/Panel';
import { Callout, EmptyState, ErrorState, InlineError, LoadingBlock } from '../../../components/ui/States';
import { useToast } from '../../../components/ui/Toast';
import { ApprovalRequiredBadge, SimulatedBadge } from '../../../components/domain/status';
import { ActivityPickerDialog } from './ActivityPickerDialog';
import { StepEditor } from './StepEditor';
import {
  createStep,
  fromDefinition,
  groupIssues,
  moveStep,
  removeStep,
  serialize,
  setApproval,
  setStepInput,
  toDefinition,
  updateStep,
  type BuilderStep,
} from './builder-model';

/** The 409 DRAFT_REVISION_CONFLICT details, or null when the error is something else. */
function draftConflictFrom(error: unknown): { details: DraftRevisionConflictDetails | null } | null {
  if (!isApiError(error) || error.status !== 409 || error.code !== DRAFT_REVISION_CONFLICT) return null;
  const parsed = draftRevisionConflictDetailsSchema.safeParse(error.details);
  return { details: parsed.success ? parsed.data : null };
}

/** The draft identity the server last confirmed: sent back on every save and publish. */
interface ServerDraft {
  id: string;
  revision: number;
}

interface DraftConflict {
  action: 'save' | 'publish' | 'discard';
  details: DraftRevisionConflictDetails | null;
}

function issuesFromError(error: unknown): DefinitionIssue[] | null {
  if (!isApiError(error)) return null;
  const details = error.details as { issues?: unknown } | undefined;
  return Array.isArray(details?.issues) ? (details.issues as DefinitionIssue[]) : null;
}

export function WorkflowBuilderPage() {
  const { workflowId = '' } = useParams();
  const workflow = useWorkflow(workflowId);
  const activities = useActivities();
  usePageMeta('Builder', [
    { label: 'Workflows', to: '/workflows' },
    { label: workflow.data?.name ?? 'Workflow', to: `/workflows/${workflowId}` },
  ]);

  // The builder holds unsaved local work, so once it has data it is never unmounted by a later failed
  // background refetch (window focus, invalidation after save) or a later archive: those show a banner.
  const shownFor = useRef<string | null>(null);

  if (!workflow.data || !activities.data) {
    if (workflow.isPending || activities.isPending) return <LoadingBlock label="Loading builder" />;
    const error = workflow.error ?? activities.error;
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState
          error={error}
          onRetry={() => {
            void workflow.refetch();
            void activities.refetch();
          }}
        />
      </div>
    );
  }
  if (workflow.data.archived && shownFor.current !== workflow.data.id) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <EmptyState title="This workflow is archived" description="Archived workflows cannot be edited. Duplicate it to start a new workflow." />
      </div>
    );
  }
  shownFor.current = workflow.data.id;
  return (
    <>
      {workflow.isError || workflow.data.archived ? (
        <div role="alert" className="mb-4">
          <Callout tone="warning" icon={<CircleAlert size={15} />} title={workflow.data.archived ? 'This workflow was archived' : 'Could not refresh this workflow'}>
            {workflow.data.archived
              ? 'Someone archived it while you were editing, so changes can no longer be saved. Your content stays here; copy it from the JSON preview if you need it.'
              : 'Your unsaved changes are kept in the builder. Saving and publishing still check that you are working on the latest draft.'}
          </Callout>
        </div>
      ) : null}
      {/* Keyed by workflow: navigating to another workflow's builder starts fresh instead of carrying state over. */}
      <Builder key={workflow.data.id} workflow={workflow.data} catalog={activities.data.items} />
    </>
  );
}

function Builder({ workflow, catalog }: { workflow: WorkflowDetailDto; catalog: ActivityDto[] }) {
  const initialDef = workflow.draft?.definition ?? workflow.latestPublished?.definition ?? { steps: [] };
  const [steps, setSteps] = useState<BuilderStep[]>(() => fromDefinition(initialDef));
  const [baseline, setBaseline] = useState(() => serialize(fromDefinition(initialDef)));
  // Updated only from successful server responses (load, save, reload); never guessed locally.
  const [serverDraft, setServerDraft] = useState<ServerDraft | null>(workflow.draft ? { id: workflow.draft.id, revision: workflow.draft.revision } : null);
  const draftId = serverDraft?.id ?? null;
  const [conflict, setConflict] = useState<DraftConflict | null>(null);
  // The user's own content kept after loading the latest draft, so it can be re-applied or copied.
  const [recovered, setRecovered] = useState<WorkflowDefinition | null>(null);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(workflow.draft?.createdAt ?? null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [changeNote, setChangeNote] = useState('');
  const [serverResult, setServerResult] = useState<(DefinitionValidationDto & { snapshot: string }) | null>(null);
  const [serverIssues, setServerIssues] = useState<DefinitionIssue[] | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());

  const save = useSaveDraft(workflow.id);
  const discard = useDiscardDraft(workflow.id);
  const validate = useValidateDraft(workflow.id);
  const publish = usePublishDraft(workflow.id);
  const reload = useReloadWorkflow(workflow.id);
  const toast = useToast();
  const navigate = useNavigate();

  const current = useMemo(() => serialize(steps), [steps]);
  const dirty = current !== baseline;
  const definition = useMemo(() => toDefinition(steps), [steps]);
  const validation = useMemo(() => validateWorkflowDefinition(definition), [definition]);
  const grouped = useMemo(() => groupIssues(validation.issues), [validation.issues]);
  const catalogByKey = useMemo(() => new Map(catalog.map((a) => [`${a.type}@${a.version}`, a])), [catalog]);
  const activityFor = (s: BuilderStep) => catalogByKey.get(`${s.activityType}@${s.activityVersion}`);

  const selectedIndex = steps.findIndex((s) => s.key === selectedKey);
  const selected = selectedIndex >= 0 ? steps[selectedIndex] : undefined;

  useEffect(() => {
    if (!selectedKey && steps[0]) setSelectedKey(steps[0].key);
  }, [selectedKey, steps]);

  // Unsaved-changes guard: in-app navigation and tab close/reload.
  const unsavedWork = dirty || recovered !== null;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => unsavedWork && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (!unsavedWork) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [unsavedWork]);

  function addActivity(activity: ActivityDto) {
    const step = createStep(activity, steps);
    setSteps((s) => [...s, step]);
    setSelectedKey(step.key);
    setPickerOpen(false);
    setAnnouncement(`Added step ${step.name} at position ${steps.length + 1}.`);
  }

  function move(index: number, delta: -1 | 1) {
    const step = steps[index];
    const target = index + delta;
    if (!step || target < 0 || target >= steps.length) return;
    setSteps((s) => moveStep(s, index, delta));
    setAnnouncement(`Moved ${step.name} to position ${target + 1} of ${steps.length}.`);
    requestAnimationFrame(() => itemRefs.current.get(step.key)?.focus());
  }

  function remove(index: number) {
    const step = steps[index];
    if (!step) return;
    const next = removeStep(steps, index);
    setSteps(next);
    setSelectedKey(next[Math.min(index, next.length - 1)]?.key ?? null);
    setAnnouncement(`Removed step ${step.name}.`);
  }

  function onItemKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (e.altKey && e.key === 'ArrowUp') {
      e.preventDefault();
      move(index, -1);
    } else if (e.altKey && e.key === 'ArrowDown') {
      e.preventDefault();
      move(index, 1);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const next = steps[index + (e.key === 'ArrowUp' ? -1 : 1)];
      if (next) itemRefs.current.get(next.key)?.focus();
    } else if (e.key === 'Delete') {
      e.preventDefault();
      remove(index);
    }
  }

  function onSave() {
    if (save.isPending || conflict) return;
    setServerIssues(null);
    const snapshot = current;
    save.mutate(
      { definition, draftId: serverDraft?.id ?? null, expectedRevision: serverDraft?.revision ?? null },
      {
        onSuccess: (version) => {
          setBaseline(snapshot);
          setServerDraft({ id: version.id, revision: version.revision });
          setDraftSavedAt(version.createdAt);
          toast.success('Draft saved.');
        },
        onError: (e) => {
          const stale = draftConflictFrom(e);
          if (stale) {
            // Keep everything the user typed; never retry or overwrite automatically.
            setConflict({ action: 'save', details: stale.details });
            toast.error('Draft not saved: someone else changed this draft.');
            return;
          }
          setServerIssues(issuesFromError(e));
          toast.error(`Draft not saved: ${errorMessage(e)}`);
        },
      },
    );
  }

  /**
   * Conflict recovery: loads the latest server state into the builder. The user's current content is kept
   * as `recovered` so it can be re-applied on top of the latest revision (and saved explicitly) or copied.
   */
  function onLoadLatest() {
    if (reload.isPending) return;
    const mine = definition;
    const hadChanges = dirty || conflict !== null;
    reload.mutate(undefined, {
      onSuccess: (latest) => {
        const latestDef = latest.draft?.definition ?? latest.latestPublished?.definition ?? { steps: [] };
        const next = fromDefinition(latestDef);
        setSteps(next);
        setBaseline(serialize(next));
        setSelectedKey(next[0]?.key ?? null);
        setServerDraft(latest.draft ? { id: latest.draft.id, revision: latest.draft.revision } : null);
        setDraftSavedAt(latest.draft?.createdAt ?? null);
        setServerResult(null);
        setServerIssues(null);
        setConflict(null);
        if (hadChanges) setRecovered(mine);
        toast.info(latest.draft ? `Loaded the latest draft (revision ${latest.draft.revision}).` : 'Loaded the latest version. There is no draft any more.');
      },
      onError: (e) => toast.error(`Could not load the latest draft: ${errorMessage(e)}. Your changes are still in the builder.`),
    });
  }

  function onReapplyRecovered() {
    if (!recovered) return;
    const next = fromDefinition(recovered);
    setSteps(next);
    setSelectedKey(next[0]?.key ?? null);
    setRecovered(null);
    setAnnouncement('Your changes were re-applied on top of the latest draft. Review them, then save.');
  }

  function onValidate() {
    const snapshot = current;
    validate.mutate(definition, {
      onSuccess: (res) => setServerResult({ ...res, snapshot }),
      onError: (e) => toast.error(`Server validation failed: ${errorMessage(e)}`),
    });
  }

  function onDiscard() {
    const resetTo = fromDefinition(workflow.latestPublished?.definition ?? { steps: [] });
    const finish = () => {
      setSteps(resetTo);
      setBaseline(serialize(resetTo));
      setSelectedKey(resetTo[0]?.key ?? null);
      setServerResult(null);
      setServerIssues(null);
      setConfirmDiscard(false);
    };
    if (serverDraft) {
      discard.mutate({ draftId: serverDraft.id, expectedRevision: serverDraft.revision }, {
        onSuccess: () => {
          setServerDraft(null);
          setDraftSavedAt(null);
          finish();
          toast.success('Draft discarded.');
        },
        onError: (e) => {
          setConfirmDiscard(false);
          // NO_DRAFT here means the draft this builder loaded was published or discarded by someone else.
          const gone =
            isApiError(e) && e.code === 'NO_DRAFT'
              ? { details: { expectedDraftId: serverDraft.id, expectedRevision: serverDraft.revision, currentDraftId: null, currentRevision: null } }
              : null;
          const stale = draftConflictFrom(e) ?? gone;
          if (stale) {
            // Someone else saved a newer revision: it was not deleted, and the user's content stays.
            setConflict({ action: 'discard', details: stale.details });
            toast.error('Not discarded: someone else changed this draft.');
            return;
          }
          toast.error(errorMessage(e));
        },
      });
    } else {
      finish();
    }
  }

  function onPublish() {
    if (!serverDraft || publish.isPending || conflict) return;
    const note = changeNote.trim();
    publish.mutate(
      { draftId: serverDraft.id, expectedRevision: serverDraft.revision, ...(note ? { changeNote: note } : {}) },
      {
        onSuccess: (version) => {
          setPublishOpen(false);
          setServerDraft(null);
          toast.success(`Published version v${version.versionNumber ?? ''}.`);
          navigate(`/workflows/${workflow.id}?tab=versions`);
        },
        onError: (e) => {
          const stale = draftConflictFrom(e);
          if (stale) {
            // Nothing was published: the reviewed revision is no longer the current draft.
            setPublishOpen(false);
            setConflict({ action: 'publish', details: stale.details });
            toast.error('Not published: someone else changed this draft.');
            return;
          }
          const issues = issuesFromError(e);
          if (issues) setServerIssues(issues);
        },
      },
    );
  }

  const publishBlockReason = conflict
    ? 'Load the latest draft first'
    : dirty
    ? 'Save the draft before publishing'
    : !draftId
      ? 'Save a draft first; only a saved draft can be published'
      : !validation.valid
        ? 'Fix the validation issues before publishing'
        : null;
  const serverResultCurrent = serverResult && serverResult.snapshot === current ? serverResult : null;
  const workflowIssues = grouped.get(-1) ?? [];

  return (
    <>
      <PageHeader
        title={`Builder · ${workflow.name}`}
        description="Steps run one after another, in order. Activities come from the allowlisted Activity Registry."
        meta={
          <>
            {dirty ? <Badge tone="warning">Unsaved changes</Badge> : draftId ? <Badge tone="info">Draft saved</Badge> : <Badge>No draft</Badge>}
            {draftSavedAt && draftId ? <span>Draft saved {formatRelative(draftSavedAt)}</span> : null}
            {serverDraft ? <span>Revision {serverDraft.revision}</span> : null}
            {workflow.latestPublishedVersionNumber ? <span>Latest published: v{workflow.latestPublishedVersionNumber}</span> : <span>Never published</span>}
          </>
        }
        actions={
          <>
            <Button icon={<Braces size={14} />} aria-pressed={showJson} onClick={() => setShowJson((v) => !v)}>
              {showJson ? 'Hide JSON' : 'JSON preview'}
            </Button>
            <Button icon={<ServerCog size={14} />} onClick={onValidate} loading={validate.isPending} disabled={steps.length === 0} disabledReason="Add a step first">
              Validate on server
            </Button>
            <Button
              variant="danger-ghost"
              icon={<Undo2 size={14} />}
              disabled={(!dirty && !draftId) || conflict !== null}
              disabledReason={conflict ? 'Load the latest draft first' : 'Nothing to discard'}
              onClick={() => setConfirmDiscard(true)}
            >
              Discard
            </Button>
            <Button
              icon={<Save size={14} />}
              onClick={onSave}
              loading={save.isPending}
              disabled={!dirty || conflict !== null}
              disabledReason={conflict ? 'Load the latest draft first' : 'No unsaved changes'}
            >
              Save draft
            </Button>
            <Button
              variant="primary"
              icon={<Rocket size={14} />}
              disabled={!!publishBlockReason}
              disabledReason={publishBlockReason}
              onClick={() => {
                publish.reset();
                setChangeNote('');
                setPublishOpen(true);
              }}
            >
              Publish
            </Button>
          </>
        }
      />

      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>

      {conflict ? (
        <div role="alert" className="mb-4">
          <Callout
            tone="danger"
            icon={<CircleAlert size={15} />}
            title={
              conflict.action === 'publish'
                ? 'Not published: someone else changed this draft'
                : conflict.action === 'discard'
                  ? 'Not discarded: someone else changed this draft'
                  : 'Draft not saved: someone else changed this draft'
            }
            action={
              <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} loading={reload.isPending} onClick={onLoadLatest}>
                Load latest draft
              </Button>
            }
          >
            <p>
              {conflict.details?.currentRevision != null
                ? `The server now has revision ${conflict.details.currentRevision} of the draft${
                    conflict.details.expectedRevision != null && conflict.details.currentDraftId === conflict.details.expectedDraftId
                      ? `; you were editing revision ${conflict.details.expectedRevision}`
                      : ''
                  }.`
                : 'The draft you were editing was published or discarded by someone else.'}{' '}
              {conflict.action === 'publish' ? 'Nothing was published. ' : conflict.action === 'discard' ? 'Nothing was discarded. ' : 'Nothing was overwritten. '}
              Your changes are still in the builder. Load the latest draft to continue; a copy of your changes stays available so you can re-apply them.
            </p>
          </Callout>
        </div>
      ) : null}

      {recovered ? (
        <div className="mb-4 space-y-2">
          <Callout
            tone="warning"
            icon={<GitMerge size={15} />}
            title="Your changes from before the reload"
            action={
              <div className="flex gap-2">
                <Button size="sm" onClick={() => setRecovered(null)}>
                  Dismiss
                </Button>
                <Button size="sm" variant="primary" onClick={onReapplyRecovered}>
                  Re-apply my changes
                </Button>
              </div>
            }
          >
            <p>
              The builder now shows the latest server state{serverDraft ? ` (revision ${serverDraft.revision})` : ''}. Re-applying replaces it with your
              version; nothing is saved until you choose Save draft. You can also copy your version below.
            </p>
          </Callout>
          <JsonViewer value={recovered} label="Your unsaved version" maxHeight={240} />
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(260px,340px)_1fr]">
        <div className="space-y-4">
          <Panel
            title={`Steps (${steps.length})`}
            flush
            actions={
              <Button size="sm" variant="primary" icon={<Plus size={13} />} onClick={() => setPickerOpen(true)}>
                Add step
              </Button>
            }
          >
            {steps.length === 0 ? (
              <EmptyState
                title="No steps yet"
                description="Add the first step from the Activity Registry."
                action={
                  <Button size="sm" icon={<Plus size={13} />} onClick={() => setPickerOpen(true)}>
                    Add step
                  </Button>
                }
              />
            ) : (
              <>
                <p className="border-b border-border px-3 py-1.5 text-[11px] text-subtle">
                  Tip: focus a step and press Alt+↑ / Alt+↓ to reorder, Delete to remove.
                </p>
                <ol aria-label="Workflow steps" className="divide-y divide-border">
                  {steps.map((step, index) => {
                    const activity = activityFor(step);
                    const stepIssues = grouped.get(index) ?? [];
                    const isSelected = step.key === selectedKey;
                    const approval = (activity?.approvalRequired ?? false) || step.requiresApproval === true;
                    return (
                      <li key={step.key} className={cn('flex items-stretch', isSelected && 'bg-accent-soft/60')}>
                        <button
                          ref={(el) => {
                            if (el) itemRefs.current.set(step.key, el);
                            else itemRefs.current.delete(step.key);
                          }}
                          type="button"
                          aria-current={isSelected ? 'step' : undefined}
                          aria-label={`Step ${index + 1}: ${step.name}${stepIssues.length ? `, ${stepIssues.length} issue${stepIssues.length === 1 ? '' : 's'}` : ''}`}
                          onClick={() => setSelectedKey(step.key)}
                          onKeyDown={(e) => onItemKeyDown(e, index)}
                          className={cn('flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2.5 text-left', isSelected && 'shadow-[inset_2px_0_0_var(--c-accent)]')}
                        >
                          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border border-border-strong bg-surface font-mono text-[11px] tabular-nums text-muted">
                            {index + 1}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">{step.name || 'Untitled step'}</span>
                            <span className="block truncate font-mono text-[11px] text-subtle">{step.activityType}</span>
                            <span className="mt-1 flex flex-wrap gap-1">
                              {approval ? <ApprovalRequiredBadge label="Approval" /> : null}
                              {activity?.simulated ? <SimulatedBadge /> : null}
                              {stepIssues.length > 0 ? (
                                <Badge tone="danger" icon={<CircleAlert size={11} aria-hidden="true" />}>
                                  {stepIssues.length} issue{stepIssues.length === 1 ? '' : 's'}
                                </Badge>
                              ) : null}
                            </span>
                          </span>
                        </button>
                        <div className="flex shrink-0 flex-col justify-center gap-0.5 pr-1.5">
                          <IconButton size="sm" label={`Move step ${index + 1} up`} icon={<ArrowUp size={13} />} disabled={index === 0} onClick={() => move(index, -1)} showTooltip={false} />
                          <IconButton
                            size="sm"
                            label={`Move step ${index + 1} down`}
                            icon={<ArrowDown size={13} />}
                            disabled={index === steps.length - 1}
                            onClick={() => move(index, 1)}
                            showTooltip={false}
                          />
                        </div>
                        <div className="flex shrink-0 items-center pr-1.5">
                          <IconButton size="sm" variant="danger-ghost" label={`Remove step ${index + 1}`} icon={<Trash2 size={13} />} onClick={() => remove(index)} showTooltip={false} />
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </>
            )}
          </Panel>

          <Panel title="Validation" description="Live check in the browser. The server re-validates on save and publish.">
            <div className="space-y-3" aria-live="polite">
              {validation.valid ? (
                <p className="flex items-center gap-1.5 text-[13px] text-success">
                  <CircleCheck size={14} aria-hidden="true" /> Definition is valid.
                </p>
              ) : (
                <div>
                  <p className="flex items-center gap-1.5 text-[13px] font-medium text-danger">
                    <CircleAlert size={14} aria-hidden="true" /> {validation.issues.length} issue{validation.issues.length === 1 ? '' : 's'} to fix
                  </p>
                  <ul className="mt-2 space-y-1.5" aria-label="Validation issues">
                    {workflowIssues.map((i, n) => (
                      <li key={`w-${n}`} className="text-xs text-muted">
                        {i.message}
                      </li>
                    ))}
                    {[...grouped.entries()]
                      .filter(([idx]) => idx >= 0)
                      .flatMap(([idx, list]) =>
                        list.map((i, n) => (
                          <li key={`${idx}-${n}`}>
                            <button
                              type="button"
                              onClick={() => setSelectedKey(steps[idx]?.key ?? null)}
                              className="text-left text-xs text-muted hover:text-fg hover:underline"
                            >
                              <span className="font-medium text-fg">Step {idx + 1}</span>
                              {i.field ? <span className="font-mono"> · {i.field}</span> : null}: {i.message}
                            </button>
                          </li>
                        )),
                      )}
                  </ul>
                </div>
              )}
              {serverResultCurrent ? (
                <div className="border-t border-border pt-3">
                  {serverResultCurrent.valid ? (
                    <p className="flex items-center gap-1.5 text-xs text-success">
                      <ServerCog size={13} aria-hidden="true" /> Server validation passed for the current content.
                    </p>
                  ) : (
                    <>
                      <p className="flex items-center gap-1.5 text-xs font-medium text-danger">
                        <ServerCog size={13} aria-hidden="true" /> Server reported {serverResultCurrent.issues.length} issue
                        {serverResultCurrent.issues.length === 1 ? '' : 's'}
                      </p>
                      <ul className="mt-1.5 space-y-1">
                        {serverResultCurrent.issues.map((i, n) => (
                          <li key={n} className="text-xs text-muted">
                            <span className="font-mono">{i.path || 'definition'}</span>: {i.message}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              ) : serverResult ? (
                <p className="border-t border-border pt-3 text-xs text-subtle">The server result is out of date; validate again after your changes.</p>
              ) : null}
              {serverIssues && serverIssues.length > 0 ? (
                <InlineError>
                  <p className="font-medium">The server rejected the definition:</p>
                  <ul className="mt-1 list-disc pl-4">
                    {serverIssues.map((i, n) => (
                      <li key={n}>
                        <span className="font-mono">{i.path || 'definition'}</span>: {i.message}
                      </li>
                    ))}
                  </ul>
                </InlineError>
              ) : null}
            </div>
          </Panel>
        </div>

        <div className="min-w-0 space-y-4">
          {selected ? (
            <StepEditor
              key={selected.key}
              step={selected}
              index={selectedIndex}
              activity={activityFor(selected)}
              issues={grouped.get(selectedIndex) ?? []}
              onChange={(patch) => setSteps((s) => updateStep(s, selectedIndex, patch))}
              onInput={(name, value) => setSteps((s) => setStepInput(s, selectedIndex, name, value))}
              onApproval={(on) => setSteps((s) => setApproval(s, selectedIndex, on, activityFor(selected)?.approvalRequired ?? false))}
            />
          ) : (
            <div className="rounded-md border border-dashed border-border-strong bg-surface">
              <EmptyState title="Select a step to configure it" description="Step inputs are rendered from the activity's input fields in the Registry." />
            </div>
          )}
          {showJson ? (
            <Panel title="Definition JSON" description="Exactly what Save draft sends to the server.">
              <JsonViewer value={definition} label="Draft definition JSON" maxHeight={420} />
            </Panel>
          ) : null}
        </div>
      </div>

      <ActivityPickerDialog open={pickerOpen} onClose={() => setPickerOpen(false)} activities={catalog} onPick={addActivity} />

      <ConfirmDialog
        open={confirmDiscard}
        title={draftId ? 'Discard the saved draft?' : 'Discard unsaved changes?'}
        message={
          draftId
            ? 'The saved draft is deleted and the builder resets to the latest published version. Published versions are not affected.'
            : 'Your unsaved changes are lost and the builder resets to the last saved state.'
        }
        confirmLabel="Discard"
        pending={discard.isPending}
        onConfirm={onDiscard}
        onCancel={() => setConfirmDiscard(false)}
      />

      <Dialog
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title="Publish a new version"
        description="Publishing creates an immutable version. The server assigns the version number."
        dismissible={!publish.isPending}
        footer={
          <>
            <Button onClick={() => setPublishOpen(false)} disabled={publish.isPending}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Rocket size={14} />} onClick={onPublish} loading={publish.isPending}>
              Publish version
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {publish.isError ? (
            <InlineError>
              {isApiError(publish.error) && (publish.error.code === 'DRAFT_CHANGED' || publish.error.code === DRAFT_REVISION_CONFLICT)
                ? 'The draft changed since you loaded it (another session may have saved it). Reload the builder to review the latest draft before publishing.'
                : isApiError(publish.error) && publish.error.code === 'NO_DRAFT'
                  ? 'There is no saved draft to publish. Save the draft and try again.'
                  : errorMessage(publish.error)}
            </InlineError>
          ) : null}
          <p className="text-[13px] text-muted">
            {steps.length} step{steps.length === 1 ? '' : 's'}
            {workflow.latestPublishedVersionNumber ? `; the current latest version is v${workflow.latestPublishedVersionNumber}.` : '; this will be the first version.'}
          </p>
          <Field label="Change note" hint="Optional, up to 500 characters. Shown in the version history.">
            {(p) => <Textarea {...p} value={changeNote} maxLength={500} onChange={(e) => setChangeNote(e.target.value)} />}
          </Field>
        </div>
      </Dialog>

      <ConfirmDialog
        open={blocker.state === 'blocked'}
        title="Leave without saving?"
        message={
          recovered && !dirty
            ? 'Your changes from before the reload have not been re-applied or saved. They will be lost if you leave.'
            : 'You have unsaved changes in this workflow draft. They will be lost if you leave.'
        }
        confirmLabel="Leave page"
        cancelLabel="Stay"
        onConfirm={() => blocker.proceed?.()}
        onCancel={() => blocker.reset?.()}
      />
    </>
  );
}
