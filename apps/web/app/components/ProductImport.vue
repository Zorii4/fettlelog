<script setup lang="ts">
import { useImportHistory } from "~/composables/useImportHistory";
import { problemKey } from "~/utils/problem";
import { useQueryClient } from "@tanstack/vue-query";

const props = withDefaults(defineProps<{ kind?: "products" | "reviews" }>(), {
  kind: "products",
});
const base = computed(() => `/imports/${props.kind}`);
const api = useApi();
const session = useSessionStore();
const queryClient = useQueryClient();
let mounted = true;
onBeforeUnmount(() => {
  mounted = false;
});
const currentSession = (revision: number) =>
  session.authenticated && session.revision === revision;
const { t } = useI18n();
const selected = shallowRef<File>();
const preview = shallowRef<{
  id: string;
  counts: Record<string, number>;
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>;
}>();
const {
  data: history,
  refetch: refresh,
  isError: historyError,
} = useImportHistory(() => props.kind);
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
  const sessionRevision = session.revision;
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
    if (!mounted || !currentSession(sessionRevision)) return;
    if (revision === selectionRevision) preview.value = result;
    await refresh();
  } catch (error) {
    if (
      mounted &&
      currentSession(sessionRevision) &&
      revision === selectionRevision
    )
      message.value = t(problemKey(error));
  } finally {
    if (mounted) busy.value = false;
  }
}
async function confirm() {
  if (!preview.value) return;
  const sessionRevision = session.revision;
  const kind = props.kind;
  busy.value = true;
  try {
    await api.post(`${base.value}/${preview.value.id}/confirm`);
    if (!currentSession(sessionRevision)) return;
    if (mounted) preview.value = undefined;
    await queryClient.invalidateQueries({ queryKey: ["imports", kind] });
    if (!currentSession(sessionRevision)) return;
    void queryClient.invalidateQueries({ queryKey: ["products"] });
    void queryClient.invalidateQueries({ queryKey: ["reviews"] });
  } catch (error: unknown) {
    const status =
      typeof error === "object" && error !== null && "statusCode" in error
        ? error.statusCode
        : undefined;
    if (mounted && currentSession(sessionRevision))
      message.value = t(status === 409 ? "importStale" : problemKey(error));
  } finally {
    if (mounted) busy.value = false;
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
    ...errors.map((e) => [
      String(e.line),
      e.id,
      e.reason === "invalid_attribute_number"
        ? t("invalidAttributeNumber")
        : e.reason,
      ...e.fields,
    ]),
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
      <p>{{ t("importPlanned") }}</p>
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
        <span> · {{ t("importPlanned") }}</span>
        <span v-for="key in countKeys" :key="key">
          · {{ t(`importCount.${key}`) }}:
          {{ item.planned_counts[key] ?? 0 }}</span
        >
        <span v-if="item.saved_counts">
          · {{ t("importSaved") }}: {{ t("importCount.created") }}:
          {{ item.saved_counts.created }}, {{ t("importCount.updated") }}:
          {{ item.saved_counts.updated }}</span
        >
        <span v-if="item.requires_new_preview"> · {{ t("importStale") }}</span>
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
