import { ExternalLink, GitBranch, Unplug } from 'lucide-react';
import type { ProjectDto } from '@forgeops/contracts';
import { Badge } from '../../components/ui/Badge';
import { KeyValue } from '../../components/ui/Panel';

const PROVIDER_LABEL = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', other: 'Other' } as const;

export function IntegrationBadge() {
  return (
    <Badge tone="neutral" icon={<Unplug size={11} aria-hidden="true" />} title="No repository integration is configured; ForgeOps does not contact the repository.">
      Not connected
    </Badge>
  );
}

export function RepositoryCell({ project }: { project: ProjectDto }) {
  if (!project.repository) return <span className="text-subtle">None</span>;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono text-xs text-muted">{project.repository.url.replace(/^https:\/\//, '')}</span>
      <IntegrationBadge />
    </div>
  );
}

/** Repository metadata is descriptive only: no integration exists in the MVP (ADR-022). */
export function RepositoryDetails({ project }: { project: ProjectDto }) {
  const repo = project.repository;
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2.5 rounded-md border border-border bg-surface-2 px-3 py-2.5">
        <Unplug size={15} className="mt-0.5 shrink-0 text-subtle" aria-hidden="true" />
        <div className="text-[13px]">
          <p className="font-medium text-fg">Not connected — no integration configured</p>
          <p className="text-muted">
            Repository details are stored as reference metadata only. ForgeOps does not read from, write to or receive events from the repository.
          </p>
        </div>
      </div>
      {repo ? (
        <KeyValue
          items={[
            { label: 'Provider', value: PROVIDER_LABEL[repo.provider] },
            {
              label: 'URL',
              value: (
                <a href={repo.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 break-all font-mono text-xs text-accent hover:underline">
                  {repo.url}
                  <ExternalLink size={12} aria-hidden="true" />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              ),
            },
            {
              label: 'Default branch',
              value: (
                <span className="inline-flex items-center gap-1 font-mono text-xs">
                  <GitBranch size={12} aria-hidden="true" />
                  {repo.defaultBranch}
                </span>
              ),
            },
            { label: 'Integration status', value: <IntegrationBadge /> },
          ]}
        />
      ) : (
        <p className="text-[13px] text-muted">No repository metadata recorded for this project.</p>
      )}
    </div>
  );
}
