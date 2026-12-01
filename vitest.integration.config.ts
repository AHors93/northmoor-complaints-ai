import { defineConfig } from 'vitest/config';

/** Tests against the docker-compose Postgres. Start it first with `pnpm db:up`. */
export default defineConfig({
  test: {
    include: ['{packages,services}/*/test/**/*.int.test.ts', 'evals/**/*.int.test.ts'],
    globalSetup: ['services/rag/test/integration/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
