import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["dist/", "coverage/", "node_modules/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "no-warning-comments": "error",
    },
  },
  {
    files: [
      "src/state/**/*.ts",
      "src/artifacts/**/*.ts",
      "src/persistence/**/*.ts",
      "src/events/**/*.ts",
      "src/scheduler/**/*.ts",
      "src/coordinator/**/*.ts",
      "src/tools/**/*.ts",
      "src/runtime/**/*.ts",
      "src/agents/**/*.ts",
      "src/changes/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/host/*", "**/host/**", "**/client/*", "**/client/**"],
              message: "Engine modules must not import host or client code.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/runtime/omega/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@future-agi/omega-*"],
              message: "Omega SDK imports must stay isolated inside src/runtime/omega/.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/client/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:sqlite",
              message: "Clients must not open SQLite stores directly.",
            },
          ],
          patterns: [
            {
              group: [
                "**/persistence/*",
                "**/persistence/**",
                "**/artifacts/*",
                "**/artifacts/**",
                "**/coordinator/*",
                "**/coordinator/**",
                "**/host/rainbase-host*",
                "**/host/data-dir-lock*",
              ],
              message: "Clients must communicate only through the control boundary protocol.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
