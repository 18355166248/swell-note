import { defineConfig, devices } from "@playwright/test"

const preview = process.env.SWELL_E2E_PREVIEW === "1"

export default defineConfig({
  expect: { timeout: 8_000 },
  fullyParallel: false,
  reporter: "list",
  testDir: "./e2e",
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:4173",
    channel: "chrome",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: preview ? "pnpm preview --host 127.0.0.1 --port 4173 --strictPort" : "pnpm dev --host 127.0.0.1 --port 4173",
    reuseExistingServer: !preview,
    timeout: 120_000,
    url: "http://127.0.0.1:4173",
  },
  projects: [
    { name: "desktop-chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" } },
    { name: "mobile-chrome", use: { ...devices["Pixel 7"], channel: "chrome" } },
  ],
})
