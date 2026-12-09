import { useEffect } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { isDesktop, listTasks, normalizeError } from './bridge';

export function useProjectTasks(projectId: string, enabled = true) {
  const client = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: ['tasks', projectId],
    queryFn: ({ pageParam }) => listTasks(projectId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: result => result.next_cursor ?? undefined,
    enabled: isDesktop && Boolean(projectId) && enabled,
    refetchInterval: enabled ? 2000 : false,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (enabled && query.error && normalizeError(query.error).code === 'CURSOR_EXPIRED') {
      void client.resetQueries({ queryKey: ['tasks', projectId], exact: true });
    }
  }, [enabled, query.error, projectId, client]);
  return query;
}
