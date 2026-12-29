import { useQuery, useQueryClient } from "@tanstack/vue-query";

type Kind = "products" | "reviews";
export type ImportEntry = {
  id: string;
  filename: string;
  state: string;
  requires_new_preview: boolean;
  created_at: string;
  planned_counts: Record<string, number>;
  saved_counts: { created: number; updated: number } | null;
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>;
};

// The shell owns polling and invalidation for its entire authenticated lifetime.
// Feature views observe the same cache without creating another poller.
export function useImportHistory(kind: () => Kind, monitor = false) {
  const api = useApi();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: computed(() => ["imports", kind()] as const),
    queryFn: ({ queryKey, signal }) =>
      api.request<ImportEntry[]>(`/imports/${queryKey[1]}`, { signal }),
    refetchInterval: monitor
      ? (q) =>
          q.state.data?.some((item) => item.state === "queued") ? 2000 : false
      : false,
  });
  if (monitor) {
    watch(query.data, (next, previous) => {
      if (
        next &&
        previous?.some(
          (item) =>
            item.state === "queued" &&
            !next.some(
              (current) => current.id === item.id && current.state === "queued",
            ),
        )
      ) {
        void client.invalidateQueries({ queryKey: ["products"] });
        void client.invalidateQueries({ queryKey: ["reviews"] });
      }
    });
  }
  return query;
}
