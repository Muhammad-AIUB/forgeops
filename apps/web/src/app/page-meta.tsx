import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export interface Crumb {
  label: string;
  to?: string;
}

export interface PageMeta {
  title: string;
  crumbs: Crumb[];
}

const SetterContext = createContext<(meta: PageMeta) => void>(() => undefined);
const ValueContext = createContext<PageMeta>({ title: '', crumbs: [] });

export function PageMetaProvider({ children }: { children: ReactNode }) {
  const [meta, setMeta] = useState<PageMeta>({ title: '', crumbs: [] });
  return (
    <SetterContext.Provider value={setMeta}>
      <ValueContext.Provider value={meta}>{children}</ValueContext.Provider>
    </SetterContext.Provider>
  );
}

/** Sets the top-bar breadcrumbs and the document title for the current page. */
export function usePageMeta(title: string, crumbs: Crumb[] = []) {
  const set = useContext(SetterContext);
  const serialized = JSON.stringify(crumbs);
  useEffect(() => {
    set({ title, crumbs: JSON.parse(serialized) as Crumb[] });
    document.title = title ? `${title} · ForgeOps` : 'ForgeOps';
  }, [set, title, serialized]);
}

export function usePageMetaValue(): PageMeta {
  return useContext(ValueContext);
}
