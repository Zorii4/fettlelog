<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { z } from "zod";
import { problemKey } from "~/utils/problem";
import { clearProtectedCache } from "~/utils/clearProtectedCache";

const { t, locale } = useI18n();
const api = useApi();
const session = useSessionStore();
const { $queryClient } = useNuxtApp();
const state = reactive({ password: "" });
const schema = computed(() =>
  z.object({ password: z.string().min(1, t("required")) }),
);
const loginError = shallowRef("");
const busy = shallowRef(false);
const query = useQuery({
  queryKey: ["session"],
  queryFn: async ({ signal }) => {
    const revision = session.revision;
    const result = await api.request<{ authenticated: boolean }>(
      "/auth/session",
      { signal },
    );
    if (
      revision === session.revision &&
      result.authenticated &&
      !session.authenticated
    )
      session.authenticate();
    return null;
  },
});
const statusCode = (error: unknown) =>
  typeof error === "object" && error !== null && "statusCode" in error
    ? error.statusCode
    : undefined;
async function login() {
  busy.value = true;
  loginError.value = "";
  try {
    await api.post("/auth/login", { password: state.password });
    state.password = "";
    session.authenticate();
    await $queryClient.cancelQueries();
    clearProtectedCache($queryClient);
    await query.refetch();
  } catch (error) {
    loginError.value = t(problemKey(error, true));
  } finally {
    busy.value = false;
  }
}
async function logout() {
  busy.value = true;
  try {
    await api.post("/auth/logout");
    session.clear();
    await $queryClient.cancelQueries();
    clearProtectedCache($queryClient);
  } catch (error) {
    if (!session.expired) loginError.value = t(problemKey(error));
  } finally {
    busy.value = false;
  }
}
useHead(() => ({ htmlAttrs: { lang: locale.value }, title: "FettleLog" }));
</script>

<template>
  <UApp>
    <div
      v-if="query.isPending.value && !session.authenticated"
      class="center"
      role="status"
    >
      {{ t("loading") }}
    </div>
    <div v-else-if="!session.authenticated" class="center">
      <div class="login">
        <h1>FettleLog</h1>
        <p>The logbook for product health</p>
        <p
          v-if="query.isError.value && statusCode(query.error.value) !== 401"
          role="alert"
        >
          {{ t("error") }}
        </p>
        <UButton
          v-if="query.isError.value && statusCode(query.error.value) !== 401"
          @click="query.refetch()"
          >{{ t("retry") }}</UButton
        >
        <p v-if="session.expired" role="alert">{{ t("sessionExpired") }}</p>
        <UForm :schema="schema" :state="state" class="form" @submit="login">
          <UFormField :label="t('password')" name="password"
            ><UInput
              v-model="state.password"
              type="password"
              autocomplete="current-password"
              class="w-full"
          /></UFormField>
          <p v-if="loginError" role="alert">{{ loginError }}</p>
          <UButton type="submit" :loading="busy">{{ t("login") }}</UButton>
        </UForm>
      </div>
    </div>
    <ShellLayout v-else :busy="busy" @logout="logout">
      <p v-if="loginError" role="alert">{{ loginError }}</p>
      <NuxtPage />
    </ShellLayout>
  </UApp>
</template>

<style scoped>
.center {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
}
.login {
  width: min(100%, 380px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 32px;
}
h1 {
  font-size: 28px;
  font-weight: 700;
}
p {
  color: var(--muted);
  margin: 8px 0;
}
.form {
  display: grid;
  gap: 16px;
  margin-top: 24px;
}
</style>
