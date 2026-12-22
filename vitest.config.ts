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
    /*
     * 单测隔离本机设备文件。
     *
     * `marvisQimei36()` 会读 `~/.dsh/marvis-native/qimei36.txt` 与原生 SDK 的 `getQimei()`；
     * 装了 Marvis 客户端的开发机上那是真设备号，出票来源会从「原生」悄悄变成「本地纯 JS」，
     * 同一份断言在 CI 与本机会得出不同结果。测试里只认显式 `MARVIS_QIMEI36`，
     * 需要本地签票的用例自己设这个变量。
     */
    env: { MARVIS_QIMEI_DISABLE: '1' },
  },
})
