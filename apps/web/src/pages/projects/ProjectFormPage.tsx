import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { createProjectRequestSchema, updateProjectRequestSchema, type ProjectDto, type RepositoryMetadata } from '@forgeops/contracts';
import { useCreateProject, useProject, useUpdateProject } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { errorMessage } from '../../lib/api';
import { issuesToFieldErrors } from '../../lib/hooks';
import { Button, ButtonLink } from '../../components/ui/Button';
import { Checkbox, Field, Input, Select, Textarea } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { Panel } from '../../components/ui/Panel';
import { ErrorState, InlineError, LoadingBlock } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';

interface FormState {
  name: string;
  slug: string;
  description: string;
  hasRepo: boolean;
  provider: RepositoryMetadata['provider'];
  url: string;
  defaultBranch: string;
}

const EMPTY: FormState = { name: '', slug: '', description: '', hasRepo: false, provider: 'github', url: '', defaultBranch: 'main' };

function fromProject(p: ProjectDto): FormState {
  return {
    name: p.name,
    slug: p.slug,
    description: p.description,
    hasRepo: !!p.repository,
    provider: p.repository?.provider ?? 'github',
    url: p.repository?.url ?? '',
    defaultBranch: p.repository?.defaultBranch ?? 'main',
  };
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

export function ProjectCreatePage() {
  usePageMeta('New project', [{ label: 'Projects', to: '/projects' }]);
  return <ProjectForm />;
}

export function ProjectEditPage() {
  const { projectId = '' } = useParams();
  const project = useProject(projectId);
  usePageMeta('Edit', [
    { label: 'Projects', to: '/projects' },
    { label: project.data?.name ?? 'Project', to: `/projects/${projectId}` },
  ]);
  if (project.isPending) return <LoadingBlock label="Loading project" />;
  if (project.isError) return <ErrorState error={project.error} onRetry={() => void project.refetch()} />;
  return <ProjectForm project={project.data} />;
}

function ProjectForm({ project }: { project?: ProjectDto }) {
  const editing = !!project;
  const [form, setForm] = useState<FormState>(project ? fromProject(project) : EMPTY);
  const [slugTouched, setSlugTouched] = useState(editing);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const create = useCreateProject();
  const update = useUpdateProject(project?.id ?? '');
  const navigate = useNavigate();
  const toast = useToast();
  const pending = create.isPending || update.isPending;

  useEffect(() => {
    if (!slugTouched && !editing) setForm((f) => ({ ...f, slug: slugify(f.name) }));
  }, [form.name, slugTouched, editing]);

  const patch = (p: Partial<FormState>) => setForm((f) => ({ ...f, ...p }));

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setSubmitError(null);
    const repository = form.hasRepo ? { provider: form.provider, url: form.url, defaultBranch: form.defaultBranch } : null;
    const onError = (err: unknown) => setSubmitError(errorMessage(err));
    if (editing) {
      const parsed = updateProjectRequestSchema.safeParse({ name: form.name, description: form.description, repository });
      if (!parsed.success) return setErrors(issuesToFieldErrors(parsed.error.issues));
      setErrors({});
      update.mutate(parsed.data, {
        onSuccess: (p) => {
          toast.success('Project updated.');
          navigate(`/projects/${p.id}`);
        },
        onError,
      });
    } else {
      const parsed = createProjectRequestSchema.safeParse({ name: form.name, slug: form.slug, description: form.description, repository });
      if (!parsed.success) return setErrors(issuesToFieldErrors(parsed.error.issues));
      setErrors({});
      create.mutate(parsed.data, {
        onSuccess: (p) => {
          toast.success('Project created.');
          navigate(`/projects/${p.id}`);
        },
        onError,
      });
    }
  }

  return (
    <>
      <PageHeader title={editing ? `Edit ${project.name}` : 'New project'} />
      <form noValidate onSubmit={onSubmit} className="max-w-2xl space-y-4">
        {submitError ? <InlineError>{submitError}</InlineError> : null}
        <Panel title="Details">
          <div className="space-y-4">
            <Field label="Name" required error={errors.name}>
              {(p) => <Input {...p} value={form.name} maxLength={100} onChange={(e) => patch({ name: e.target.value })} />}
            </Field>
            <Field
              label="Slug"
              required={!editing}
              error={errors.slug}
              hint={editing ? 'The slug cannot be changed after creation.' : '2–63 lowercase letters, digits or dashes.'}
            >
              {(p) => (
                <Input
                  {...p}
                  className="font-mono"
                  value={form.slug}
                  disabled={editing}
                  onChange={(e) => {
                    setSlugTouched(true);
                    patch({ slug: e.target.value });
                  }}
                />
              )}
            </Field>
            <Field label="Description" error={errors.description}>
              {(p) => <Textarea {...p} rows={3} maxLength={2000} value={form.description} onChange={(e) => patch({ description: e.target.value })} />}
            </Field>
          </div>
        </Panel>
        <Panel title="Repository metadata" description="Reference only. No integration is configured, so ForgeOps never contacts the repository.">
          <div className="space-y-4">
            <Checkbox label="Record repository metadata" checked={form.hasRepo} onChange={(e) => patch({ hasRepo: e.target.checked })} />
            {form.hasRepo ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Provider" required error={errors['repository.provider']}>
                  {(p) => (
                    <Select {...p} value={form.provider} onChange={(e) => patch({ provider: e.target.value as FormState['provider'] })}>
                      <option value="github">GitHub</option>
                      <option value="gitlab">GitLab</option>
                      <option value="bitbucket">Bitbucket</option>
                      <option value="other">Other</option>
                    </Select>
                  )}
                </Field>
                <Field label="Default branch" required error={errors['repository.defaultBranch']}>
                  {(p) => <Input {...p} className="font-mono" value={form.defaultBranch} onChange={(e) => patch({ defaultBranch: e.target.value })} />}
                </Field>
                <Field label="Repository URL" required error={errors['repository.url']} hint="Must use https://" className="sm:col-span-2">
                  {(p) => (
                    <Input {...p} type="url" className="font-mono" placeholder="https://github.com/org/repo" value={form.url} onChange={(e) => patch({ url: e.target.value })} />
                  )}
                </Field>
              </div>
            ) : null}
          </div>
        </Panel>
        <div className="flex justify-end gap-2">
          <ButtonLink to={editing ? `/projects/${project.id}` : '/projects'}>Cancel</ButtonLink>
          <Button type="submit" variant="primary" loading={pending}>
            {editing ? 'Save changes' : 'Create project'}
          </Button>
        </div>
      </form>
    </>
  );
}
