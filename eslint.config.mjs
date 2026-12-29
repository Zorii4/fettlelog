import js from "@eslint/js";
import tseslint from "typescript-eslint";
import withNuxt from "./apps/web/.nuxt/eslint.config.mjs";

export default withNuxt(
  {
    ignores: [
      "**/dist/**",
      "**/.output/**",
      "**/.nuxt/**",
      "**/node_modules/**",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ["**/*.ts"],
  })),
  {
    files: ["apps/web/**/*.vue"],
    rules: { "vue/html-self-closing": ["error", { html: { void: "always" } }] },
  },
  {
    files: ["apps/api/**/*.ts"],
    rules: {
      "@typescript-eslint/no-extraneous-class": [
        "error",
        { allowWithDecorator: true },
      ],
    },
  },
);
