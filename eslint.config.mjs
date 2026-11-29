import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }] },
  },
  {
    files: ["**/*.mjs"],
    languageOptions: {
      globals: { process: "readonly", fetch: "readonly", URL: "readonly", AbortController: "readonly" },
    },
  },
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
];
