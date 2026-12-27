<script setup lang="ts">
const { t } = useI18n();
const selected = shallowRef<File>();
const preview = shallowRef<{
  id: string;
  counts: Record<string, number>;
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>;
}>();
const history = shallowRef<
  Array<{
    id: string;
    filename: string;
    state: string;
    counts: Record<string, number>;
    errors: unknown[];
  }>
>([]);
const message = shallowRef("");
const busy = shallowRef(false);
let selectionRevision = 0;
function selectFile(event: Event) {
  selectionRevision++;
  selected.value = (event.target as HTMLInputElement).files?.[0];
  preview.value = undefined;
  message.value = "";
}
const csrf = async () =>
  (
    await $fetch<{ csrfToken: string }>("/api/v1/auth/csrf", {
      headers: { "X-CSRF-Recovery": "1" },
    })
  ).csrfToken;
async function refresh() {
  history.value = await $fetch("/api/v1/imports/products");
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
    const result = await $fetch<NonNullable<typeof preview.value>>(
      "/api/v1/imports/products/preview",
      {
        method: "POST",
        body,
        headers: { "X-CSRF-Token": await csrf() },
      },
    );
    if (revision === selectionRevision) preview.value = result;
    await refresh();
  } catch {
    if (revision === selectionRevision) message.value = t("importError");
  } finally {
    busy.value = false;
  }
}
async function confirm() {
  if (!preview.value) return;
  busy.value = true;
  try {
    await $fetch(`/api/v1/imports/products/${preview.value.id}/confirm`, {
      method: "POST",
      headers: { "X-CSRF-Token": await csrf() },
    });
    preview.value = undefined;
    await refresh();
  } catch (error: unknown) {
    const status =
      typeof error === "object" && error !== null && "statusCode" in error
        ? error.statusCode
        : undefined;
    message.value = t(status === 409 ? "importStale" : "importError");
  } finally {
    busy.value = false;
  }
}
function report(
  errors: Array<{ line: number; id: string; reason: string; fields: string[] }>,
) {
  const rows = [
    [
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
    ],
    ...errors.map((e) => [String(e.line), e.id, e.reason, ...e.fields]),
  ];
  const csv = rows
    .map((row) =>
      row
        .map(
          (cell) =>
            `"${String(cell ?? "")
              .replace(/^([=+@-])/, "'$1")
              .replaceAll('"', '""')}"`,
        )
        .join(","),
    )
    .join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob(["\uFEFF", csv], { type: "text/csv" }),
  );
  link.download = "product-errors.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
onMounted(() => {
  void refresh();
});
</script>
<template>
  <section>
    <p>
      <a href="/templates/products.csv" download>{{ t("productTemplate") }}</a>
    </p>
    <input type="file" accept=".csv,text/csv" @change="selectFile" />
    <button :disabled="busy || !selected" @click="upload">
      {{ t("previewImport") }}
    </button>
    <p v-if="message" role="alert">{{ message }}</p>
    <div v-if="preview">
      <p>{{ preview.counts }}</p>
      <button :disabled="busy" @click="confirm">
        {{ t("confirmImport") }}
      </button>
      <button v-if="preview.errors.length" @click="report(preview.errors)">
        {{ t("errorReport") }}
      </button>
    </div>
    <h2>{{ t("importHistory") }}</h2>
    <button @click="refresh">{{ t("refreshImport") }}</button>
    <ul>
      <li v-for="item in history" :key="item.id">
        {{ item.filename }} — {{ item.state }} — {{ item.counts }}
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
