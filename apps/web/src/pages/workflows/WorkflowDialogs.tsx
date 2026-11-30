import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { createWorkflowRequestSchema, duplicateWorkflowRequestSchema, updateWorkflowRequestSchema, type WorkflowDetailDto } from '@forgeops/contracts';
import {
  useCreateWorkflow,
  useDuplicateWorkflow,
  useProjects,
  useStartExecution,
  useUpdateWorkflow,
  useWorkflowVersions,
} from '../../api/queries';
import { errorMessage, newIdempotencyKey } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { issuesToFieldErrors } from '../../lib/hooks';
import { Button } from '../../components/ui/Button';
import { Dialog } from '../../components/ui/Dialog';
import { Field, Input, Select, Textarea } from '../../components/ui/Form';
import { InlineError, LoadingBlock } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';

function ProjectSelect({ value, onChange, id, ...aria }: { value: string; onChange: (v: string) => void; id: string; 'aria-describedby'?: string }) {
  const projects = useProjects({ page: 1, pageSize: 100, archived: 'false', sort: 'name', order: 'asc' });
  return (
    <Select id={id} {...aria} value={value} onChange={(e) => onChange(e.target.value)} disabled={projects.isPending}>
      <option value="">No project</option>
      {projects.data?.items.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </Select>
  );
}

export function CreateWorkflowDialog({ open, onClose, defaultProjectId }: { open: boolean; onClose: () => void; defaultProjectId?: string }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [projectId, setProjectId] = useState(defaultProjectId ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useCreateWorkflow();
  const navigate = useNavigate();
  const toast = useToast();

  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setProjectId(defaultProjectId ?? '');
      setErrors({});
      create.reset();
    }
    // reset only when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (create.isPending) return;
    const parsed = createWorkflowRequestSchema.safeParse({ name, description, projectId: projectId || null });
    if (!parsed.success) return setErrors(issuesToFieldErrors(parsed.error.issues));
    setErrors({});
    create.mutate(parsed.data, {
      onSuccess: (w) => {
        toast.success('Workflow created. Add steps in the builder.');
        onClose();
        navigate(`/workflows/${w.id}/builder`);
      },
    });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New workflow"
      description="Name the workflow, then add steps in the builder."
      dismissible={!create.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="create-workflow-form" loading={create.isPending}>
            Create workflow
          </Button>
        </>
      }
    >
      <form id="create-workflow-form" noValidate onSubmit={submit} className="space-y-4">
        {create.isError ? <InlineError>{errorMessage(create.error)}</InlineError> : null}
        <Field label="Name" required error={errors.name}>
          {(p) => <Input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Description" error={errors.description}>
          {(p) => <Textarea {...p} value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <Field label="Project" error={errors.projectId}>
          {(p) => <ProjectSelect {...p} value={projectId} onChange={setProjectId} />}
        </Field>
      </form>
    </Dialog>
  );
}

export function EditWorkflowDialog({ open, onClose, workflow }: { open: boolean; onClose: () => void; workflow: WorkflowDetailDto }) {
  const [name, setName] = useState(workflow.name);
  const [description, setDescription] = useState(workflow.description);
  const [projectId, setProjectId] = useState(workflow.projectId ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const update = useUpdateWorkflow(workflow.id);
  const toast = useToast();

  useEffect(() => {
    if (open) {
      setName(workflow.name);
      setDescription(workflow.description);
      setProjectId(workflow.projectId ?? '');
      setErrors({});
      update.reset();
    }
    // reset only when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (update.isPending) return;
    const parsed = updateWorkflowRequestSchema.safeParse({ name, description, projectId: projectId || null });
    if (!parsed.success) return setErrors(issuesToFieldErrors(parsed.error.issues));
    update.mutate(parsed.data, {
      onSuccess: () => {
        toast.success('Workflow details saved.');
        onClose();
      },
    });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Edit workflow details"
      dismissible={!update.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={update.isPending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="edit-workflow-form" loading={update.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-workflow-form" noValidate onSubmit={submit} className="space-y-4">
        {update.isError ? <InlineError>{errorMessage(update.error)}</InlineError> : null}
        <Field label="Name" required error={errors.name}>
          {(p) => <Input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Description" error={errors.description}>
          {(p) => <Textarea {...p} value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <Field label="Project" error={errors.projectId}>
          {(p) => <ProjectSelect {...p} value={projectId} onChange={setProjectId} />}
        </Field>
      </form>
    </Dialog>
  );
}

export function DuplicateWorkflowDialog({ open, onClose, workflow }: { open: boolean; onClose: () => void; workflow: WorkflowDetailDto }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const duplicate = useDuplicateWorkflow(workflow.id);
  const navigate = useNavigate();
  const toast = useToast();

  useEffect(() => {
    if (open) {
      setName(`${workflow.name} (copy)`.slice(0, 120));
      setError(null);
      duplicate.reset();
    }
    // reset only when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (duplicate.isPending) return;
    const parsed = duplicateWorkflowRequestSchema.safeParse({ name });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Enter a name');
    duplicate.mutate(parsed.data.name, {
      onSuccess: (w) => {
        toast.success('Workflow duplicated.');
        onClose();
        navigate(`/workflows/${w.id}`);
      },
    });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Duplicate workflow"
      description="Creates a new, separate workflow based on this one. Execution history is not copied."
      dismissible={!duplicate.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={duplicate.isPending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="duplicate-workflow-form" loading={duplicate.isPending}>
            Duplicate
          </Button>
        </>
      }
    >
      <form id="duplicate-workflow-form" noValidate onSubmit={submit} className="space-y-4">
        {duplicate.isError ? <InlineError>{errorMessage(duplicate.error)}</InlineError> : null}
        <Field label="New workflow name" required error={error}>
          {(p) => <Input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}

/**
 * Starts a new execution of a chosen published version. The idempotency key is created when the
 * dialog opens, so a double click or a retry after a network error cannot start two executions.
 */
export function RunWorkflowDialog({
  open,
  onClose,
  workflow,
  defaultVersionId,
}: {
  open: boolean;
  onClose: () => void;
  workflow: Pick<WorkflowDetailDto, 'id' | 'name' | 'latestPublishedVersionId'>;
  defaultVersionId?: string | null;
}) {
  const versions = useWorkflowVersions(workflow.id, open);
  const published = useMemo(
    () => (versions.data ?? []).filter((v) => v.status === 'PUBLISHED').sort((a, b) => (b.versionNumber ?? 0) - (a.versionNumber ?? 0)),
    [versions.data],
  );
  const [versionId, setVersionId] = useState('');
  const keyRef = useRef<string>('');
  const start = useStartExecution();
  const navigate = useNavigate();
  const toast = useToast();

  useEffect(() => {
    if (open) {
      keyRef.current = newIdempotencyKey();
      start.reset();
      setVersionId(defaultVersionId ?? workflow.latestPublishedVersionId ?? '');
    }
    // reset only when the dialog opens (a new idempotency key per opening)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (open && !versionId && published[0]) setVersionId(published[0].id);
  }, [open, versionId, published]);

  function run() {
    if (!versionId || start.isPending) return;
    start.mutate(
      { workflowId: workflow.id, workflowVersionId: versionId, idempotencyKey: keyRef.current },
      {
        onSuccess: (res) => {
          toast.success('Execution started.');
          onClose();
          navigate(`/executions/${res.executionId}`);
        },
      },
    );
  }

  const selected = published.find((v) => v.id === versionId);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Run ${workflow.name}`}
      description="Each execution is pinned to the published version you choose."
      dismissible={!start.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={start.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={run}
            loading={start.isPending}
            disabled={!versionId || published.length === 0}
            disabledReason={published.length === 0 ? 'Publish a version before running this workflow' : 'Choose a version'}
          >
            Start execution
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {start.isError ? <InlineError>{errorMessage(start.error)}</InlineError> : null}
        {versions.isPending ? (
          <LoadingBlock label="Loading versions" />
        ) : versions.isError ? (
          <InlineError>{errorMessage(versions.error)}</InlineError>
        ) : published.length === 0 ? (
          <p className="text-[13px] text-muted">This workflow has no published version yet. Publish the draft from the builder first.</p>
        ) : (
          <>
            <Field label="Published version" required>
              {(p) => (
                <Select {...p} value={versionId} onChange={(e) => setVersionId(e.target.value)}>
                  {published.map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.versionNumber} — {formatDateTime(v.publishedAt)}
                      {v.id === workflow.latestPublishedVersionId ? ' (latest)' : ''}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {selected ? (
              <p className="text-xs text-subtle">
                {selected.definition.steps.length} step{selected.definition.steps.length === 1 ? '' : 's'}
                {selected.changeNote ? ` · ${selected.changeNote}` : ''}
              </p>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
