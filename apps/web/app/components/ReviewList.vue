<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import type { TableColumn } from "@nuxt/ui";
type Review = {
  id: string;
  external_id: string;
  product_id: string;
  product_name: string;
  category: string;
  archived_at: string | null;
  current_revision: number;
  published_at: string;
  publication_kind: "date" | "datetime" | "unknown";
  publication_date: string | null;
  rating: number | null;
  body: string;
  pros: string;
  cons: string;
  analysis_status: "pending" | "no_text";
};
type Result = { items: Review[]; total: number };
const props = defineProps<{ productId?: string }>();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const api = useApi();
const timezone = useState(
  "timezone",
  () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
);
const keys = [
  "search",
  "productExternal",
  "category",
  "rating",
  "from",
  "to",
  "text",
  "status",
  "archive",
  "page",
  "pageSize",
] as const;
const urlKey = (key: string) => (props.productId ? `review_${key}` : key);
const get = (key: string) => {
  const value = route.query[urlKey(key)];
  return typeof value === "string" ? value : "";
};
const form = reactive({
  search: get("search"),
  productExternal: get("productExternal"),
  category: get("category"),
  rating: get("rating"),
  from: get("from"),
  to: get("to"),
  text: get("text") || "all",
  status: get("status") || "all",
  archive: get("archive") || (props.productId ? "all" : "active"),
});
watch(
  () => route.query,
  () =>
    Object.assign(form, {
      search: get("search"),
      productExternal: get("productExternal"),
      category: get("category"),
      rating: get("rating"),
      from: get("from"),
      to: get("to"),
      text: get("text") || "all",
      status: get("status") || "all",
      archive: get("archive") || (props.productId ? "all" : "active"),
    }),
);
const page = computed(() => {
  const n = Number(get("page"));
  return Number.isInteger(n) && n > 0 && n <= 100000 ? n : 1;
});
const pageSize = computed(() =>
  ["25", "50", "100"].includes(get("pageSize")) ? Number(get("pageSize")) : 25,
);
const params = computed(() => {
  const p = new URLSearchParams();
  for (const key of keys) {
    const value = get(key);
    if (value) p.set(key, value);
  }
  p.set("page", String(page.value));
  p.set("pageSize", String(pageSize.value));
  p.set("timezone", timezone.value);
  if (props.productId) {
    p.set("product", props.productId);
    if (!get("archive")) p.set("archive", "all");
  }
  return p.toString();
});
const query = useQuery({
  queryKey: computed(() => ["reviews", params.value]),
  queryFn: ({ signal }) =>
    api.request<Result>(`/reviews?${params.value}`, { signal }),
});
const columns = computed<TableColumn<Review>[]>(() => [
  { accessorKey: "product_name", header: t("reviewsUi.product") },
  { id: "content", header: t("reviewsUi.review") },
  { accessorKey: "rating", header: t("catalog.rating") },
  { id: "date", header: t("reviewsUi.date") },
  { accessorKey: "analysis_status", header: t("analysis") },
]);
const chosen = ref<Review>();
const open = ref(false);
function show(item: Review) {
  chosen.value = item;
  open.value = true;
}
function updateQuery(next: Record<string, string | undefined>) {
  const mapped = Object.fromEntries(
    Object.entries(next).map(([key, value]) => [urlKey(key), value]),
  );
  void router.push({ query: { ...route.query, ...mapped } });
}
function submit() {
  updateQuery({
    ...form,
    page: undefined,
    productExternal: form.productExternal || undefined,
    category: form.category || undefined,
    rating: form.rating || undefined,
    from: form.from || undefined,
    to: form.to || undefined,
    search: form.search || undefined,
  });
}
function clear() {
  const next = Object.fromEntries(keys.map((k) => [k, undefined]));
  updateQuery(next);
}
function formattedDate(item: Review) {
  const value =
    item.publication_kind === "date" && item.publication_date
      ? `${item.publication_date}T00:00:00Z`
      : item.published_at;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeZone: item.publication_kind === "date" ? "UTC" : timezone.value,
  }).format(new Date(value));
}
function excerpt(item: Review) {
  return (
    [item.body, item.pros, item.cons].find(
      (value) => value.trim().length > 0,
    ) || t("reviewsUi.noText")
  );
}
</script>
<template>
  <section class="reviews">
    <form class="filters" @submit.prevent="submit">
      <label
        >{{ t("reviewsUi.search")
        }}<UInput v-model="form.search" maxlength="500"
      /></label>
      <label
        >{{ t("catalog.externalId")
        }}<UInput v-model="form.productExternal" maxlength="1024"
      /></label>
      <label
        >{{ t("catalog.category") }}<UInput v-model="form.category"
      /></label>
      <label
        >{{ t("catalog.rating")
        }}<select v-model="form.rating">
          <option value="">{{ t("catalog.all") }}</option>
          <option v-for="n in 5" :key="n" :value="String(n)">{{ n }}</option>
        </select></label
      >
      <label
        >{{ t("reviewsUi.from") }}<input v-model="form.from" type="date"
      /></label>
      <label
        >{{ t("reviewsUi.to") }}<input v-model="form.to" type="date"
      /></label>
      <label
        >{{ t("reviewsUi.text")
        }}<select v-model="form.text">
          <option value="all">{{ t("catalog.all") }}</option>
          <option value="yes">{{ t("reviewsUi.hasText") }}</option>
          <option value="no">{{ t("reviewsUi.noText") }}</option>
        </select></label
      >
      <label
        >{{ t("reviewsUi.status")
        }}<select v-model="form.status">
          <option value="all">{{ t("catalog.all") }}</option>
          <option value="pending">{{ t("reviewsUi.pending") }}</option>
          <option value="no_text">{{ t("reviewsUi.noText") }}</option>
        </select></label
      >
      <label
        >{{ t("catalog.archiveFilter")
        }}<select v-model="form.archive">
          <option value="active">{{ t("catalog.active") }}</option>
          <option value="archived">{{ t("catalog.archived") }}</option>
          <option value="all">{{ t("catalog.all") }}</option>
        </select></label
      >
      <UButton type="submit">{{ t("catalog.searchButton") }}</UButton><UButton
        color="neutral"
        variant="outline"
        @click="clear"
        >{{ t("catalog.reset") }}</UButton
      >
    </form>
    <p v-if="query.isPending.value" role="status">{{ t("loading") }}</p>
    <div v-else-if="query.isError.value" role="alert">
      {{ t("error") }}
      <UButton @click="query.refetch()">{{ t("retry") }}</UButton>
    </div>
    <template v-else-if="query.data.value">
      <p v-if="!query.data.value.items.length">{{ t("reviewsUi.empty") }}</p>
      <div v-else class="desktop-table">
        <UTable :data="query.data.value.items" :columns="columns">
          <template #content-cell="{ row }"
            ><button class="review-link" @click="show(row.original)">
              {{ excerpt(row.original) }}
            </button></template
          >
          <template #rating-cell="{ row }">{{
            row.original.rating ?? "—"
          }}</template>
          <template #date-cell="{ row }">
            {{ formattedDate(row.original) }}
            <span
              v-if="row.original.publication_kind === 'unknown'"
              :title="t('reviewsUi.legacyDate')"
              >{{ t("reviewsUi.dateUnknown") }}</span
            >
          </template>
          <template #analysis_status-cell="{ row }">{{
            t(`reviewsUi.${row.original.analysis_status}`)
          }}</template>
        </UTable>
      </div>
      <div class="mobile-cards">
        <article v-for="item in query.data.value.items" :key="item.id">
          <button class="review-link" @click="show(item)">
            {{ excerpt(item) }}
          </button>
          <p>
            {{ item.product_name }} · {{ item.rating ?? "—" }} ·
            {{ formattedDate(item) }}
            <span
              v-if="item.publication_kind === 'unknown'"
              :title="t('reviewsUi.legacyDate')"
              >{{ t("reviewsUi.dateUnknown") }}</span
            >
          </p>
          <p>{{ t(`reviewsUi.${item.analysis_status}`) }}</p>
        </article>
      </div>
      <div class="pagination">
        <label
          >{{ t("catalog.perPage")
          }}<select
            :value="pageSize"
            @change="
              updateQuery({
                pageSize: ($event.target as HTMLSelectElement).value,
                page: undefined,
              })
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
          @update:page="updateQuery({ page: String($event) })"
        /><span>{{ t("catalog.total") }}: {{ query.data.value.total }}</span>
      </div>
    </template>
    <USlideover
      v-model:open="open"
      :title="t('reviewsUi.fullReview')"
      :description="chosen?.product_name"
    >
      <template #body
        ><div v-if="chosen" class="review-detail">
          <p>{{ t("reviewsUi.reviewId") }}: {{ chosen.external_id }}</p>
          <p>
            {{ t("reviewsUi.date") }}: {{ formattedDate(chosen) }} ·
            {{ t("catalog.rating") }}: {{ chosen.rating ?? "—" }}
          </p>
          <p>
            {{ t("reviewsUi.status") }}:
            {{ t(`reviewsUi.${chosen.analysis_status}`) }}
          </p>
          <p v-if="chosen.publication_kind === 'unknown'">
            {{ t("reviewsUi.legacyDate") }}
          </p>
          <p v-if="chosen.archived_at">{{ t("catalog.archived") }}</p>
          <template v-if="chosen.body"
            ><h3>{{ t("reviewsUi.review") }}</h3>
            <p class="original">{{ chosen.body }}</p></template
          ><template v-if="chosen.pros"
            ><h3>{{ t("reviewsUi.pros") }}</h3>
            <p class="original">{{ chosen.pros }}</p></template
          ><template v-if="chosen.cons"
            ><h3>{{ t("reviewsUi.cons") }}</h3>
            <p class="original">{{ chosen.cons }}</p></template
          >
          <p v-if="chosen.analysis_status === 'no_text'">
            {{ t("reviewsUi.noTextExplanation") }}
          </p>
        </div></template
      >
    </USlideover>
  </section>
</template>
<style scoped>
.reviews {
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
select,
input {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px;
  max-width: 230px;
}
.review-link {
  color: var(--accent);
  text-align: left;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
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
.original {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.review-detail {
  display: grid;
  gap: 12px;
}
.review-detail h3 {
  font-weight: 600;
}
.review-detail p {
  overflow-wrap: anywhere;
}
@media (max-width: 767px) {
  .desktop-table {
    display: none;
  }
  .mobile-cards {
    display: grid;
    gap: 10px;
  }
  .mobile-cards article {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    overflow-wrap: anywhere;
  }
}
</style>
