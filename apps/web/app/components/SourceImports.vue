<script setup lang="ts">
const { t } = useI18n();
const route = useRoute();
const items = computed(() => [
  { label: t("products"), value: "products", slot: "products" as const },
  { label: t("reviews"), value: "reviews", slot: "reviews" as const },
]);
</script>
<template>
  <UTabs
    :items="items"
    :default-value="route.query.import === 'reviews' ? 'reviews' : 'products'"
  >
    <template #products><ProductImport /></template>
    <template #reviews><ProductImport kind="reviews" /></template>
  </UTabs>
</template>
