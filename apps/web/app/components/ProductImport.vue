<script setup lang="ts">
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import { problemKey } from "~/utils/problem";

const props = withDefaults(defineProps<{ kind?: "products" | "reviews" }>(), {
  kind: "products",
});
const base = computed(() => `/imports/${props.kind}`);
const api = useApi();
const queryClient = useQueryClient();
const { t } = useI18n();
const selected = shallowRef<File>();
const preview = shallowRef<{
  id: string;
  counts: Record<string, number>;
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>;
}>();
type ImportEntry = {
  id: string;
  filename: string;
  state: string;
  created_at: string;
  counts: Record<string, number>;
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>;
};
const {
  data: history,
  refetch: refresh,
  isError: historyError,
} = useQuery({
  queryKey: computed(() => ["imports", props.kind]),
  queryFn: () => api.request<ImportEntry[]>(base.value),
  refetchInterval: (query) =>
    query.state.data?.some((item) => item.state === "queued") ? 2000 : false,
});
watch(history, (next, previous) => {
  if (
    previous?.some((item) => item.state === "queued") &&
    !next?.some((item) => item.state === "queued")
  ) {
    void queryClient.invalidateQueries({ queryKey: [props.kind] });
    if (props.kind === "reviews")
      void queryClient.invalidateQueries({ queryKey: ["products"] });
  }
});
const { locale } = useI18n();
const timezone = useState(
  "timezone",
  () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
);
function date(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone.value,
  }).format(new Date(value));
}
const countKeys = [
  "created",
  "updated",
  "unchanged",
  "rejected",
  "duplicates",
] as const;
const message = shallowRef("");
const busy = shallowRef(false);
let selectionRevision = 0;
function selectFile(event: Event) {
  selectionRevision++;
  selected.value = (event.target as HTMLInputElement).files?.[0];
  preview.value = undefined;
  message.value = "";
}
async function upload() {
  if (!selected.value) return;
  const revision = ++selectionRevision;
  const file = selected.value;
  preview.value = undefined;
  busy.value = true;
  message.value = "";
  try {
    const body = new FormData();
    body.append("file", file);
    const result = await api.post<NonNullable<typeof preview.value>>(
      `${base.value}/preview`,
      body,
    );
    if (revision === selectionRevision) preview.value = result;
    await refresh();
  } catch (error) {
    if (revision === selectionRevision) message.value = t(problemKey(error));
  } finally {
    busy.value = false;
  }
}
async function confirm() {
  if (!preview.value) return;
  busy.value = true;
  try {
    await api.post(`${base.value}/${preview.value.id}/confirm`);
    preview.value = undefined;
    await refresh();
  } catch (error: unknown) {
    const status =
      typeof error === "object" && error !== null && "statusCode" in error
        ? error.statusCode
        : undefined;
    message.value = t(status === 409 ? "importStale" : problemKey(error));
  } finally {
    busy.value = false;
  }
}
function report(
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>,
) {
  const rows = [
    props.kind === "products"
      ? [
          "line",
          "product_id",
          "reason",
          "source_product_id",
          "name",
          "sku",
          "category",
          "brand",
          "description",
          "image_url",
          "attributes_json",
        ]
      : [
          "line",
          "review_id",
          "reason",
          "source_review_id",
          "product_id",
          "date",
          "rating",
          "text",
          "pros",
          "cons",
        ],
    ...errors.map((e) => [String(e.line), e.id, e.reason, ...e.fields]),
  ];
  const csv = rows
    .map((row) =>
      row
        .map(
          (cell) =>
            `"${String(cell ?? "")
              .replace(/^(?=[\s\uFEFF]*[=+@-]|[\t\r\n])/, "'")
              .replaceAll('"', '""')}"`,
        )
        .join(","),
    )
    .join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob(["\uFEFF", csv], { type: "text/csv" }),
  );
  link.download = `${props.kind}-errors.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
</script>
<template>
  <section>
    <p>
      <a :href="`/templates/${kind}.csv`" download>{{
        t(kind === "products" ? "productTemplate" : "reviewTemplate")
      }}</a>
    </p>
    <input type="file" accept=".csv,text/csv" @change="selectFile" />
    <button :disabled="busy || !selected" @click="upload">
      {{ t("previewImport") }}
    </button>
    <p v-if="message" role="alert">{{ message }}</p>
    <div v-if="preview">
      <p v-for="key in countKeys" :key="key">
        {{ t(`importCount.${key}`) }}: {{ preview.counts[key] ?? 0 }}
      </p>
      <button :disabled="busy" @click="confirm">
        {{ t("confirmImport") }}
      </button>
      <button v-if="preview.errors.length" @click="report(preview.errors)">
        {{ t("errorReport") }}
      </button>
    </div>
    <h2>{{ t("importHistory") }}</h2>
    <button @click="refresh()">{{ t("refreshImport") }}</button>
    <p v-if="historyError" role="alert">{{ t("error") }}</p>
    <ul>
      <li v-for="item in history" :key="item.id">
        {{ item.filename }} — {{ date(item.created_at) }} —
        {{ t(`importState.${item.state}`) }}
        <span v-for="key in countKeys" :key="key">
          · {{ t(`importCount.${key}`) }}: {{ item.counts[key] ?? 0 }}</span
        >
        <button
          v-if="item.errors.length"
          @click="
            report(
              item.errors as Array<{
                line: number;
                id: string;
                reason: string;
                fields: string[];
              }>,
            )
          "
        >
          {{ t("errorReport") }}
        </button>
      </li>
    </ul>
  </section>
</template>
