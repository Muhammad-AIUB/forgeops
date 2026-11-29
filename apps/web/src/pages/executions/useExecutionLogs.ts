import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExecutionLogDto, ExecutionLogPageDto } from '@forgeops/contracts';
import { api } from '../../lib/api';
import { POLL } from '../../api/queries';

export const LOG_PAGE_LIMIT = 200;
const MAX_PAGES_PER_TICK = 10;

/**
 * Incremental execution logs: each request asks only for entries after the cursor returned by
 * the previous one (`nextAfterId`). Polls while the execution is active; when it becomes
 * terminal, fetches once more to collect the final entries and then stops.
 */
export function useExecutionLogs(executionId: string, active: boolean) {
  const [logs, setLogs] = useState<ExecutionLogDto[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const cursorRef = useRef<string | null>(null);
  const inFlight = useRef(false);
  const currentId = useRef(executionId);

  const fetchMore = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const forId = executionId;
    try {
      for (let i = 0; i < MAX_PAGES_PER_TICK; i += 1) {
        const res = await api.get<ExecutionLogPageDto>(`/executions/${forId}/logs`, {
          afterId: cursorRef.current ?? undefined,
          limit: LOG_PAGE_LIMIT,
        });
        if (currentId.current !== forId) return;
        const batch = res?.items ?? [];
        const cursor = res?.nextAfterId ?? batch[batch.length - 1]?.id ?? cursorRef.current;
        cursorRef.current = cursor;
        if (batch.length > 0) setLogs((prev) => [...prev, ...batch]);
        if (batch.length < LOG_PAGE_LIMIT) break;
      }
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [executionId]);

  useEffect(() => {
    currentId.current = executionId;
    cursorRef.current = null;
    setLogs([]);
    setLoading(true);
    setError(null);
  }, [executionId]);

  useEffect(() => {
    void fetchMore();
    if (!active) return;
    const t = setInterval(() => void fetchMore(), POLL.execution);
    return () => clearInterval(t);
  }, [active, fetchMore]);

  return { logs, error, loading, refetch: fetchMore };
}
