import { defineConfig } from "@playwright/test";
import base from "../../playwright.config.ts";

export default defineConfig({
  ...base,
  testDir: ".",
  timeout: 120000,
  outputDir: "../../test-artifacts/inbox",
});
