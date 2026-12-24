import type { QueryClient } from "@tanstack/vue-query";

// The session query stores no server data and must stay observed for rechecks.
export function clearProtectedCache(client: QueryClient) {
  client.removeQueries({
    predicate: (query) =>
      !(query.queryKey.length === 1 && query.queryKey[0] === "session"),
  });
  client.getMutationCache().clear();
}
