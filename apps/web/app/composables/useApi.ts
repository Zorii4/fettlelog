import { clearProtectedCache } from "~/utils/clearProtectedCache";

export function useApi() {
  const { $queryClient } = useNuxtApp();
  const session = useSessionStore();
  async function request<T>(
    path: string,
    options: {
      method?: "GET" | "POST";
      headers?: Record<string, string>;
      body?: object;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const revision = session.revision;
    try {
      return await $fetch<T>(`/api/v1${path}`, {
        ...options,
        credentials: "same-origin",
        timeout: 15000,
        retry: 0,
      });
    } catch (error: unknown) {
      const status =
        typeof error === "object" && error !== null && "statusCode" in error
          ? error.statusCode
          : undefined;
      if (
        status === 401 &&
        path !== "/auth/login" &&
        revision === session.revision
      ) {
        const expired = session.authenticated || session.expired;
        session.clear(expired);
        clearProtectedCache($queryClient);
      }
      throw error;
    }
  }
  async function post<T>(path: string, body?: object): Promise<T> {
    const revision = session.revision;
    const { csrfToken } = await request<{ csrfToken: string }>("/auth/csrf", {
      headers: { "X-CSRF-Recovery": "1" },
    });
    if (revision !== session.revision)
      throw new DOMException("Session changed", "AbortError");
    return request<T>(path, {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken },
      body,
    });
  }
  return { request, post };
}
