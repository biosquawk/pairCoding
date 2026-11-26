import { defineConfig } from '@playwright/test';
/** Operator supplies an already-running isolated candidate. Never starts/stops a server. */
export default defineConfig({
  testDir: '.', testMatch: 'gui.spec.ts', workers: 1, retries: 0, timeout: 60000, expect: {timeout: 7000},
  outputDir: '../../artifacts/vampire-gui', reporter: [['list']],
  use: {headless: true, viewport: {width: 1600, height: 1000}, trace: 'retain-on-failure', screenshot: 'only-on-failure',
    launchOptions: process.env.PAIRCOACH_QA_BROWSER ? {executablePath: process.env.PAIRCOACH_QA_BROWSER} : {}},
});
