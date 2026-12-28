<script setup lang="ts">
defineOptions({ name: "SectionPage" });
const { t, locale, setLocale } = useI18n();
const route = useRoute();
const color = useColorMode();
const timezoneError = shallowRef(false);
const sections: Record<string, string> = {
  "": "overview",
  issues: "issues",
  products: "products",
  reviews: "reviews",
  sources: "sources",
  analysis: "analysis",
  settings: "settings",
};
const section = computed(() =>
  typeof route.params.section === "string" ? route.params.section : "",
);
const title = computed(() =>
  Object.hasOwn(sections, section.value) ? sections[section.value] : undefined,
);
const timezone = useState(
  "timezone",
  () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
);
onMounted(() => {
  timezone.value = localStorage.getItem("fettle_timezone") || timezone.value;
});
function saveTimezone(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    timezoneError.value = false;
    timezone.value = value;
    localStorage.setItem("fettle_timezone", value);
  } catch {
    timezoneError.value = true;
    (event.target as HTMLInputElement).value = timezone.value;
  }
}
</script>
<template>
  <div v-if="!title">
    <h1>404</h1>
    <p>{{ t("notFound") }}</p>
    <NuxtLink to="/">{{ t("home") }}</NuxtLink>
  </div>
  <div v-else>
    <h1>{{ t(title) }}</h1>
    <div v-if="section === 'settings'" class="settings">
      <label
        >{{ t("language")
        }}<select
          :value="locale"
          @change="
            setLocale(($event.target as HTMLSelectElement).value as 'ru' | 'en')
          "
        >
          <option value="ru">Русский</option>
          <option value="en">English</option>
        </select></label
      >
      <label
        >{{ t("theme")
        }}<select v-model="color.preference">
          <option value="system">{{ t("system") }}</option>
          <option value="light">{{ t("light") }}</option>
          <option value="dark">{{ t("dark") }}</option>
        </select></label
      >
      <label
        >{{ t("timezone") }}<input :value="timezone" @change="saveTimezone"
      /></label>
      <p>{{ t("timezoneLocal") }}</p>
      <p v-if="timezoneError" role="alert">{{ t("invalidTimezone") }}</p>
    </div>
    <SourceImports v-else-if="section === 'sources'" />
    <ProductCatalog v-else-if="section === 'products'" />
    <ReviewList v-else-if="section === 'reviews'" />
    <p v-else>{{ t("unavailable") }}</p>
  </div>
</template>
<style scoped>
h1 {
  font-size: 28px;
  font-weight: 650;
  margin-bottom: 24px;
}
p {
  color: var(--muted);
}
.settings {
  display: grid;
  gap: 20px;
  max-width: 360px;
}
label {
  display: grid;
  gap: 8px;
}
select,
input {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px;
}
</style>
