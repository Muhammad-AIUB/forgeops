import { Compass } from 'lucide-react';
import { usePageMeta } from '../app/page-meta';
import { ButtonLink } from '../components/ui/Button';
import { EmptyState } from '../components/ui/States';

export function NotFoundPage() {
  usePageMeta('Not found');
  return (
    <div className="rounded-md border border-border bg-surface">
      <EmptyState
        icon={<Compass size={22} />}
        title="Page not found"
        description="The address does not match any ForgeOps page."
        action={<ButtonLink to="/">Go to overview</ButtonLink>}
      />
    </div>
  );
}
