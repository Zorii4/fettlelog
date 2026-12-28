<script setup lang="ts">
import { useQuery, useQueryClient } from "@tanstack/vue-query";
const { t } = useI18n();
const api = useApi();
const queryClient = useQueryClient();
type ImportStatus = { state: string };
function useImportStatus(kind: "products" | "reviews") {
  const query = useQuery({
    queryKey: ["imports", kind],
    queryFn: () => api.request<ImportStatus[]>(`/imports/${kind}`),
    refetchInterval: (q) =>
      q.state.data?.some((item) => item.state === "queued") ? 2000 : false,
  });
  watch(query.data, (next, previous) => {
    if (
      previous?.some((item) => item.state === "queued") &&
      !next?.some((item) => item.state === "queued")
    ) {
      void queryClient.invalidateQueries({ queryKey: [kind] });
      if (kind === "reviews")
        void queryClient.invalidateQueries({ queryKey: ["products"] });
    }
  });
  return query;
}
const productImports = useImportStatus("products");
const reviewImports = useImportStatus("reviews");
const activeImport = computed(() =>
  reviewImports.data.value?.some((item) => item.state === "queued")
    ? "reviews"
    : productImports.data.value?.some((item) => item.state === "queued")
      ? "products"
      : undefined,
);
defineProps<{ busy: boolean }>();
defineEmits<{ logout: [] }>();
const collapsed = shallowRef(false);
const open = shallowRef(false);
const items = [
  { path: "/", label: "overview", icon: "i-lucide-layout-dashboard" },
  { path: "/issues", label: "issues", icon: "i-lucide-circle-alert" },
  { path: "/products", label: "products", icon: "i-lucide-package" },
  { path: "/reviews", label: "reviews", icon: "i-lucide-message-square" },
  { path: "/sources", label: "sources", icon: "i-lucide-database" },
  { path: "/analysis", label: "analysis", icon: "i-lucide-sparkles" },
  { path: "/settings", label: "settings", icon: "i-lucide-settings" },
];
</script>
<template>
  <div class="shell" :class="{ collapsed }">
    <aside class="sidebar desktop">
      <div class="brand">FettleLog</div>
      <nav :aria-label="t('menu')">
        <UTooltip
          v-for="item in items"
          :key="item.path"
          :text="t(item.label)"
          :disabled="!collapsed"
          :delay-duration="0"
          :content="{ side: 'right', sideOffset: 8 }"
        >
          <NuxtLink
            :to="item.path"
            :aria-label="t(item.label)"
            exact-active-class="active"
            ><UIcon :name="item.icon" /><span v-if="!collapsed">{{
              t(item.label)
            }}</span></NuxtLink
          >
        </UTooltip>
      </nav>
      <UButton
        color="neutral"
        variant="ghost"
        :aria-label="t(collapsed ? 'expand' : 'collapse')"
        icon="i-lucide-panel-left"
        @click="collapsed = !collapsed"
      />
    </aside>
    <div class="main">
      <header>
        <USlideover v-model:open="open" :title="t('menu')" side="left"
          ><UButton
            class="mobile"
            icon="i-lucide-menu"
            color="neutral"
            variant="ghost"
            :aria-label="t('menu')"
          /><template #body
            ><nav :aria-label="t('menu')">
              <NuxtLink
                v-for="item in items"
                :key="item.path"
                :to="item.path"
                exact-active-class="active"
                @click="open = false"
                ><UIcon :name="item.icon" />{{ t(item.label) }}</NuxtLink
              >
            </nav></template
          ></USlideover
        ><span class="mobile">FettleLog</span
        ><NuxtLink
          v-if="activeImport"
          :to="{ path: '/sources', query: { import: activeImport } }"
          role="status"
          >{{ t("importInProgress") }}</NuxtLink
        ><UButton
          class="logout"
          color="neutral"
          variant="ghost"
          :loading="busy"
          @click="$emit('logout')"
          >{{ t("logout") }}</UButton
        >
      </header>
      <main><slot /></main>
    </div>
  </div>
</template>
<style scoped>
.shell {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  min-height: 100vh;
}
.shell.collapsed {
  grid-template-columns: 72px minmax(0, 1fr);
}
.sidebar {
  background: var(--sidebar);
  border-right: 1px solid var(--border);
  padding: 20px 12px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.brand {
  font-weight: 700;
  padding: 8px;
  overflow: hidden;
}
.collapsed .brand {
  font-size: 0;
}
.collapsed .brand::first-letter {
  font-size: 20px;
}
nav {
  display: grid;
  gap: 4px;
  flex: 1;
}
nav a {
  display: flex;
  gap: 12px;
  align-items: center;
  min-height: 44px;
  padding: 10px;
  border-radius: 8px;
  color: var(--text);
}
nav a:hover,
nav a.active {
  background: var(--accent-soft);
  color: var(--accent);
}
header {
  height: 64px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 24px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.logout {
  margin-left: auto;
}
main {
  padding: 32px;
  max-width: 1400px;
}
.mobile {
  display: none;
}
@media (max-width: 767px) {
  .shell,
  .shell.collapsed {
    display: block;
  }
  .desktop {
    display: none;
  }
  .mobile {
    display: inline-flex;
  }
  main {
    padding: 24px 16px;
  }
}
</style>
