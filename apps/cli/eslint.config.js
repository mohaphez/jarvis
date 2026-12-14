import { defineConfig } from "eslint/config";

import workspace from "../../eslint.config.js";

// The workspace rules, unchanged. The root configuration scopes its TypeScript rules to
// `packages/*/src`; this package applies the same entries to its own sources.
const PACKAGE_SOURCES = "packages/*/src/**/*.ts";

export default defineConfig(
  workspace.map((entry) =>
    entry.files?.length === 1 && entry.files[0] === PACKAGE_SOURCES ? { ...entry, files: ["src/**/*.ts"] } : entry,
  ),
);
