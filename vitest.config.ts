import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    // Coverage is root-only: one run covers the unit and integration projects.
    coverage: {
      include: ["apps/*/src/**", "packages/*/src/**"],
      reporter: ["text-summary", "json-summary", "lcov", "html"],
    },
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          // Starts a disposable PostgreSQL container unless TEST_DATABASE_URL is set.
          globalSetup: ["tests/integration/global-setup.ts"],
          // Test files share one database and reset it in beforeEach.
          fileParallelism: false,
          hookTimeout: 120_000,
          testTimeout: 30_000,
        },
      },
    ],
  },
})
