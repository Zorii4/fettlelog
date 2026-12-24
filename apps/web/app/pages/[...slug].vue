<script setup lang="ts">
defineOptions({ name: "NotFoundPage" });
const { t } = useI18n();
</script>
<template>
  <div>
    <h1>404</h1>
    <p>{{ t("notFound") }}</p>
    <NuxtLink to="/">{{ t("home") }}</NuxtLink>
  </div>
</template>
<style scoped>
h1 {
  font-size: 28px;
  font-weight: 650;
}
p {
  margin: 16px 0;
}
</style>
