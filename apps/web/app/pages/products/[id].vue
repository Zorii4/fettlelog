<script setup lang="ts">
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import type { Product } from "~/features/catalog/types";
import { problemKey } from "~/utils/problem";
defineOptions({ name: "ProductDetailPage" });
const { t, locale } = useI18n();
const route = useRoute();
const api = useApi();
const queryClient = useQueryClient();
const id = computed(() => String(route.params.id));
const query = useQuery({
  queryKey: computed(() => ["products", "detail", id.value]),
  queryFn: ({ signal }) =>
    api.request<Product>(`/products/${encodeURIComponent(id.value)}`, {
      signal,
    }),
});
const confirmOpen = ref(false);
const busy = ref(false);
const error = ref("");
const copied = ref(false);
const menuItems = computed(() => [
  { label: t("catalog.copyId"), onSelect: () => void copyId() },
  {
    label: t(
      query.data.value?.archived_at ? "catalog.restore" : "catalog.archive",
    ),
    onSelect: () => {
      if (query.data.value?.archived_at) void changeArchive();
      else confirmOpen.value = true;
    },
  },
]);
const tabs = computed(() => [
  { label: t("overview"), value: "overview", slot: "overview" as const },
  { label: t("issues"), value: "issues", slot: "future" as const },
  { label: t("reviews"), value: "reviews", slot: "reviews" as const },
  { label: t("catalog.history"), value: "history", slot: "future" as const },
]);
async function changeArchive() {
  if (!query.data.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api.post(
      `/products/${encodeURIComponent(id.value)}/${query.data.value.archived_at ? "restore" : "archive"}`,
    );
    confirmOpen.value = false;
    await queryClient.invalidateQueries({ queryKey: ["products"] });
  } catch (e) {
    error.value = t(problemKey(e));
  } finally {
    busy.value = false;
  }
}
async function copyId() {
  try {
    await navigator.clipboard.writeText(query.data.value!.external_id);
    copied.value = true;
  } catch {
    copied.value = false;
  }
}
</script>
<template>
  <div class="detail">
    <NuxtLink :to="{ path: '/products', query: route.query }"
      >← {{ t("catalog.back") }}</NuxtLink
    >
    <p v-if="query.isPending.value" role="status">{{ t("loading") }}</p>
    <div v-else-if="query.isError.value" role="alert">
      {{
        (query.error.value as { statusCode?: number })?.statusCode === 404
          ? t("notFound")
          : t("error")
      }}
      <UButton @click="query.refetch()">{{ t("retry") }}</UButton>
    </div>
    <template v-else-if="query.data.value">
      <header>
        <ProductImage :url="query.data.value.image_url" />
        <div>
          <h1>{{ query.data.value.name }}</h1>
          <p>
            {{ t("catalog.externalId") }}: {{ query.data.value.external_id }}
            <template v-if="query.data.value.sku">
              · {{ t("catalog.sku") }}: {{ query.data.value.sku }}</template
            >
          </p>
          <p>
            {{ query.data.value.category || t("catalog.noCategory") }} ·
            {{ query.data.value.source_name }}
          </p>
          <p v-if="query.data.value.archived_at">{{ t("catalog.archived") }}</p>
        </div>
      </header>
      <p class="metrics">
        {{ t("catalog.rating") }}:
        {{
          query.data.value.average_rating === null
            ? t("catalog.notAvailable")
            : new Intl.NumberFormat(locale, {
                maximumFractionDigits: 2,
              }).format(query.data.value.average_rating)
        }}
        · {{ t("reviews") }}: {{ query.data.value.review_count }} ·
        {{ t("issues") }}: {{ t("catalog.notAvailable") }} ·
        {{ t("analysis") }}: {{ t("catalog.notAvailable") }}
      </p>
      <div class="actions">
        <UDropdownMenu :items="menuItems"
          ><UButton
            color="neutral"
            variant="outline"
            :loading="busy"
            trailing-icon="i-lucide-chevron-down"
            >{{ t("catalog.actions") }}</UButton
          ></UDropdownMenu
        >
        <span v-if="copied" role="status">{{ t("catalog.copied") }}</span>
        <UModal
          v-model:open="confirmOpen"
          :title="t('catalog.archive')"
          :description="t('catalog.archiveExplanation')"
        >
          <template #footer
            ><UButton
              color="neutral"
              variant="outline"
              @click="confirmOpen = false"
              >{{ t("catalog.cancel") }}</UButton
            ><UButton :loading="busy" @click="changeArchive">{{
              t("catalog.archive")
            }}</UButton>
            <p v-if="error" role="alert">{{ error }}</p></template
          >
        </UModal>
      </div>
      <p v-if="error && !confirmOpen" role="alert">{{ error }}</p>
      <UTabs :items="tabs" default-value="overview" class="w-full">
        <template #overview
          ><div class="overview">
            <h2>{{ t("catalog.importedDetails") }}</h2>
            <dl>
              <template v-if="query.data.value.brand"
                ><dt>{{ t("catalog.brand") }}</dt>
                <dd>{{ query.data.value.brand }}</dd></template
              ><template v-if="query.data.value.description"
                ><dt>{{ t("catalog.description") }}</dt>
                <dd class="description">
                  {{ query.data.value.description }}
                </dd></template
              ><template
                v-if="
                  query.data.value.attributes &&
                  Object.keys(query.data.value.attributes).length
                "
                ><dt>{{ t("catalog.attributes") }}</dt>
                <dd>
                  <dl>
                    <template
                      v-for="(value, key) in query.data.value.attributes"
                      :key="key"
                      ><dt>{{ key }}</dt>
                      <dd>
                        {{
                          typeof value === "object"
                            ? JSON.stringify(value)
                            : value
                        }}
                      </dd></template
                    >
                  </dl>
                </dd></template
              >
            </dl>
            <p>{{ t("catalog.metricsUnavailable") }}</p>
          </div></template
        >
        <template #reviews><ReviewList :product-id="id" /></template>
        <template #future
          ><p class="overview">{{ t("catalog.future") }}</p></template
        >
      </UTabs>
    </template>
  </div>
</template>
<style scoped>
.detail {
  display: grid;
  gap: 24px;
}
a {
  color: var(--accent);
}
header {
  display: flex;
  gap: 16px;
  align-items: start;
  overflow-wrap: anywhere;
}
h1 {
  font-size: 28px;
  font-weight: 650;
}
h2 {
  font-size: 20px;
  font-weight: 600;
  margin-bottom: 16px;
}
header p {
  color: var(--muted);
  margin-top: 5px;
}
.actions {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
.overview {
  padding: 20px 0;
  overflow-wrap: anywhere;
}
dt {
  color: var(--muted);
  margin-top: 12px;
}
dd {
  margin-top: 4px;
}
.description {
  white-space: pre-wrap;
}
</style>
