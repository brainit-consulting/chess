import { defineConfig } from "vite";

export default defineConfig({
  // Default: Vercel + local dev (root domain)
  base: "/",
  test: {
    // Several engine tests run real Max searches. The 5s default fails them on a loaded
    // runner when test files run in parallel; the time-budget assertions inside the tests
    // are what check speed, not this limit.
    testTimeout: 60000
  }
});
