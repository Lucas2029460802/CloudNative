import { defineConfig, devices } from "@playwright/test"

/**
 * End-to-end tests run against a running stack, by default the Docker Compose
 * deployment on http://localhost:8080. Override with E2E_BASE_URL, e.g.
 * E2E_BASE_URL=http://localhost:5173 for the Vite dev server.
 */
const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:8080"

// The app defaults to Chinese; the tests read English text, so save English as the choice.
export const englishStorage = (url: string) => ({
  cookies: [],
  origins: [
    {
      origin: new URL(url).origin,
      localStorage: [{ name: "language", value: "en" }],
    },
  ],
})

export default defineConfig({
  testDir: "tests/e2e",
  // The tests share one database, so run them one at a time.
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL,
    locale: "en-US",
    storageState: englishStorage(baseURL),
    // Match the API's APP_TIME_ZONE so "today" means the same day in browser and API.
    timezoneId: "Asia/Shanghai",
    // The app honours reduced motion; it also keeps axe from sampling colours mid-fade.
    contextOptions: { reducedMotion: "reduce" },
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
})
