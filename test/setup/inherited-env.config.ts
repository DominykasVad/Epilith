import { defineConfig } from "vitest/config";
import config from "../../vitest.config.js";

// The project's own settings, so that its setup file is what gets tested. Only
// the file to run differs: `pnpm test` must not pick that one up.
export default defineConfig({
  ...config,
  test: { ...config.test, include: ["test/setup/inherited-env.ts"] },
});
