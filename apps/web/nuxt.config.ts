export default defineNuxtConfig({
  ssr: false,
  compatibilityDate: "2026-12-23",
  modules: ["@nuxt/eslint", "@nuxt/ui", "@nuxtjs/i18n", "@pinia/nuxt"],
  ui: { fonts: false },
  css: ["~/assets/css/main.css", "@fontsource-variable/inter"],
  i18n: {
    strategy: "no_prefix",
    defaultLocale: "ru",
    locales: [
      { code: "ru", language: "ru-RU", file: "ru.json" },
      { code: "en", language: "en-US", file: "en.json" },
    ],
    detectBrowserLanguage: { useCookie: true, cookieKey: "fettle_locale" },
  },
  typescript: { strict: true },
});
