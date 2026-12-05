import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/lib/**'],
    environment: 'node',
    /*
     * The default 5 s is measured on an idle machine, and two suites here are
     * not: `account-store-safety` spawns real node processes to prove the
     * cross-process lock, and `pre-update-backup` rewrites a backup tree seven
     * times. Under the full 177-file run — next to the Windows registry probe,
     * which legitimately takes a minute — they intermittently crossed 5 s and
     * failed as "timed out" rather than as the regression they are meant to
     * catch. A generous ceiling keeps the signal and removes the noise.
     */
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
