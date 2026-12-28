<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import type { TableColumn } from "@nuxt/ui";
import type { Product, ProductList } from "~/features/catalog/types";
const { t, locale } = useI18n();
const api = useApi();
const route = useRoute();
const router = useRouter();
const stringQuery = (key: string) =>
  typeof route.query[key] === "string"
    ? (route.query[key] as string)
    : undefined;
const searchInput = ref(stringQuery("search") ?? "");
watch(
  () => route.query.search,
  () => {
    searchInput.value = stringQuery("search") ?? "";
  },
);
const page = computed(() => {
  const n = Number(stringQuery("page"));
  return Number.isInteger(n) && n > 0 && n <= 100000 ? n : 1;
});
const pageSize = computed(() =>
  ["25", "50", "100"].includes(stringQuery("pageSize") ?? "")
    ? Number(stringQuery("pageSize"))
    : 25,
);
const archive = computed(() =>
  ["active", "archived", "all"].includes(stringQuery("archive") ?? "")
    ? stringQuery("archive")!
    : "active",
);
const sort = computed(() =>
  [
    "priority",
    "name",
    "name_desc",
    "rating",
    "rating_desc",
    "reviews",
    "reviews_desc",
  ].includes(stringQuery("sort") ?? "")
    ? stringQuery("sort")!
    : "priority",
);
const category = computed(() => stringQuery("category"));
const params = computed(() => {
  const p = new URLSearchParams({
    search: (stringQuery("search") ?? "").slice(0, 500),
    page: String(page.value),
    pageSize: String(pageSize.value),
    archive: archive.value,
    sort: sort.value,
  });
  if (category.value !== undefined) p.set("category", category.value);
  return p.toString();
});
const query = useQuery({
  queryKey: computed(() => ["products", params.value]),
  queryFn: ({ signal }) =>
    api.request<ProductList>(`/products?${params.value}`, { signal }),
});
watch(
  [page, () => query.data.value, () => query.isFetching.value],
  ([current, data, fetching]) => {
    if (!data || fetching) return;
    const last = Math.max(1, Math.ceil(data.total / pageSize.value));
    if (current > last)
      void router.replace({ query: { ...route.query, page: String(last) } });
  },
);
function rating(value: number | null) {
  return value === null
    ? t("catalog.notAvailable")
    : new Intl.NumberFormat(locale.value, { maximumFractionDigits: 2 }).format(
        value,
      );
}
const columns = computed<TableColumn<Product>[]>(() => [
  { accessorKey: "name", header: t("catalog.product") },
  { accessorKey: "category", header: t("catalog.category") },
  { id: "rating", header: t("catalog.rating") },
  { id: "problems", header: t("issues") },
  { id: "analysis", header: t("analysis") },
]);
function update(key: string, value: string | undefined, resetPage = true) {
  void router.push({
    query: {
      ...route.query,
      [key]: value,
      ...(resetPage ? { page: undefined } : {}),
    },
  });
}
function reset() {
  searchInput.value = "";
  void router.push({ query: {} });
}
</script>
<template>
  <section class="catalog">
    <form
      class="filters"
      @submit.prevent="update('search', searchInput || undefined)"
    >
      <label
        >{{ t("catalog.search") }}
        <UInput
          v-model="searchInput"
          :placeholder="t('catalog.searchPlaceholder')"
          maxlength="500"
      /></label>
      <UButton type="submit">{{ t("catalog.searchButton") }}</UButton>
      <label
        >{{ t("catalog.category") }}
        <select
          :value="
            category === undefined
              ? '__all__'
              : category === ''
                ? '__none__'
                : `category:${category}`
          "
          @change="
            update(
              'category',
              ($event.target as HTMLSelectElement).value === '__all__'
                ? undefined
                : ($event.target as HTMLSelectElement).value === '__none__'
                  ? ''
                  : ($event.target as HTMLSelectElement).value.slice(9),
            )
          "
        >
          <option value="__all__">{{ t("catalog.allCategories") }}</option>
          <option
            v-for="c in query.data.value?.categories"
            :key="c"
            :value="c === '' ? '__none__' : `category:${c}`"
          >
            {{ c || t("catalog.noCategory") }}
          </option>
        </select>
      </label>
      <label
        >{{ t("catalog.archiveFilter") }}
        <select
          :value="archive"
          @change="
            update('archive', ($event.target as HTMLSelectElement).value)
          "
        >
          <option value="active">{{ t("catalog.active") }}</option>
          <option value="archived">{{ t("catalog.archived") }}</option>
          <option value="all">{{ t("catalog.all") }}</option>
        </select>
      </label>
      <label
        >{{ t("catalog.sort") }}
        <select
          :value="sort"
          @change="update('sort', ($event.target as HTMLSelectElement).value)"
        >
          <option value="priority">{{ t("catalog.prioritySort") }}</option>
          <option value="name">{{ t("catalog.nameAsc") }}</option>
          <option value="name_desc">{{ t("catalog.nameDesc") }}</option>
          <option value="rating_desc">{{ t("catalog.ratingDesc") }}</option>
          <option value="rating">{{ t("catalog.ratingAsc") }}</option>
          <option value="reviews_desc">{{ t("catalog.reviewsDesc") }}</option>
          <option value="reviews">{{ t("catalog.reviewsAsc") }}</option>
        </select>
      </label>
      <UButton color="neutral" variant="outline" @click="reset">{{
        t("catalog.reset")
      }}</UButton>
    </form>
    <p v-if="query.isPending.value" role="status">{{ t("loading") }}</p>
    <div v-else-if="query.isError.value" role="alert">
      {{ t("error") }}
      <UButton @click="query.refetch()">{{ t("retry") }}</UButton>
    </div>
    <template v-else-if="query.data.value">
      <p v-if="!query.data.value.items.length">{{ t("catalog.empty") }}</p>
      <div v-else class="desktop-table">
        <UTable :data="query.data.value.items" :columns="columns">
          <template #name-cell="{ row }"
            ><div class="product">
              <ProductImage :url="row.original.image_url" />
              <div>
                <NuxtLink
                  :to="{
                    path: `/products/${row.original.id}`,
                    query: route.query,
                  }"
                  >{{ row.original.name }}</NuxtLink><small
                  >{{ row.original.external_id
                  }}<template v-if="row.original.sku">
                    · {{ row.original.sku }}</template
                  ></small
                ><small v-if="row.original.archived_at">{{
                  t("catalog.archived")
                }}</small>
              </div>
            </div></template
          >
          <template #category-cell="{ row }">{{
            row.original.category || t("catalog.noCategory")
          }}</template>
          <template #rating-cell="{ row }"
            >{{ rating(row.original.average_rating) }} · {{ t("reviews") }}:
            {{ row.original.review_count }}</template
          >
          <template #problems-cell>{{ t("catalog.notAvailable") }}</template>
          <template #analysis-cell>{{ t("catalog.notAvailable") }}</template>
        </UTable>
      </div>
      <div class="mobile-cards">
        <article
          v-for="item in query.data.value.items"
          :key="item.id"
          class="card"
        >
          <ProductImage :url="item.image_url" />
          <div>
            <NuxtLink
              :to="{ path: `/products/${item.id}`, query: route.query }"
              >{{ item.name }}</NuxtLink><small
              >{{ item.external_id
              }}<template v-if="item.sku"> · {{ item.sku }}</template></small
            ><small
              >{{ item.category || t("catalog.noCategory")
              }}<template v-if="item.archived_at">
                · {{ t("catalog.archived") }}</template
              ></small
            ><small
              >{{ t("catalog.rating") }}: {{ rating(item.average_rating) }} ·
              {{ t("reviews") }}: {{ item.review_count }} · {{ t("issues") }}:
              {{ t("catalog.notAvailable") }} · {{ t("analysis") }}:
              {{ t("catalog.notAvailable") }}</small
            >
          </div>
        </article>
      </div>
      <div class="pagination">
        <label
          >{{ t("catalog.perPage") }}
          <select
            :value="pageSize"
            @change="
              update('pageSize', ($event.target as HTMLSelectElement).value)
            "
          >
            <option>25</option>
            <option>50</option>
            <option>100</option>
          </select></label
        ><UPagination
          :page="page"
          :items-per-page="pageSize"
          :total="query.data.value.total"
          @update:page="update('page', String($event), false)"
        /><span>{{ t("catalog.total") }}: {{ query.data.value.total }}</span>
      </div>
    </template>
  </section>
</template>
<style scoped>
.catalog {
  display: grid;
  gap: 24px;
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
}
label {
  display: grid;
  gap: 5px;
  font-size: 14px;
}
select {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px;
  max-width: 230px;
}
.product,
.card {
  display: flex;
  align-items: center;
  gap: 12px;
}
.product > div,
.card > div {
  min-width: 0;
  overflow-wrap: anywhere;
}
a {
  color: var(--accent);
  font-weight: 600;
}
small {
  display: block;
  color: var(--muted);
  margin-top: 4px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.pagination {
  display: flex;
  align-items: end;
  gap: 16px;
  flex-wrap: wrap;
}
.mobile-cards {
  display: none;
}
@media (max-width: 767px) {
  .desktop-table {
    display: none;
  }
  .mobile-cards {
    display: grid;
    gap: 10px;
  }
  .card {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    align-items: start;
  }
}
</style>
