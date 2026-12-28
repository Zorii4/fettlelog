<script setup lang="ts">
const props = defineProps<{ url: string }>();
const failed = ref(false);
watch(
  () => props.url,
  () => {
    failed.value = false;
  },
);
const src = computed(() => {
  try {
    const value = new URL(props.url);
    return ["http:", "https:"].includes(value.protocol) &&
      !value.username &&
      !value.password
      ? value.href
      : "";
  } catch {
    return "";
  }
});
</script>
<template>
  <span class="image" aria-hidden="true">
    <img
      v-if="src && !failed"
      :src="src"
      alt=""
      loading="lazy"
      referrerpolicy="no-referrer"
      @error="failed = true"
    />
    <UIcon v-else name="i-lucide-package" />
  </span>
</template>
<style scoped>
.image {
  display: inline-grid;
  place-items: center;
  width: 56px;
  height: 56px;
  flex: none;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--muted);
  overflow: hidden;
  font-size: 24px;
}
img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
</style>
