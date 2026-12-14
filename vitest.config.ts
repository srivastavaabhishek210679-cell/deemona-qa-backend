import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Embedded Postgres start-up and real browsers can be slow on a busy machine.
    hookTimeout: 90_000,
    testTimeout: 60_000,
  },
});
