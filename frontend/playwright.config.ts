import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  timeout: 75_000,
  use: {
    actionTimeout: 10_000,
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000",
    viewport: { width: 1410, height: 900 },
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROME_PATH },
  },
});
