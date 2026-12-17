import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const builtinModuleMessage =
  "This package must stay platform-neutral. Platform access belongs in an adapter package.";

export default defineConfig(
  globalIgnores(["**/dist/**", "**/node_modules/**"]),
  {
    files: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-eval": "error",
      "no-implied-eval": "off",
      "@typescript-eslint/no-implied-eval": "error",
      "no-new-func": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportExpression",
          message: "Dynamic import is not allowed: module code never loads into the engine.",
        },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    // The SDK, the session core and the pure profile contract run on any JavaScript platform.
    files: [
      "packages/sdk/src/**/*.ts",
      "packages/core/src/**/*.ts",
      "packages/configuration/src/profile.ts",
      "packages/configuration/src/index.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ regex: "^node:", message: builtinModuleMessage }] },
      ],
    },
  },
);
