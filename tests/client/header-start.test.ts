import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium, expect } from '@playwright/test';
import { createPairCoachServer } from '../../src/server/http';

test('HeaderBar actual Start handler -> real POST200/lifecycle RUNNING; Pause and Resume use WS actions', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-header-'));
  const root = path.join(dir, 'root'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'challenge.md'), '# Task\n');
  const app = createPairCoachServer({ rootPath: root, port: 0, devBootstrap: true, staticDir: path.resolve('dist') });
  t.after(async () => { try { await app.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
  const port = await app.listen();
  fs.mkdirSync('target', { recursive: true });
  const browser = await chromium.launch({ env: { ...process.env, TMPDIR: 'target' },
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    const page = await browser.newPage();
    const isStart = (request: import('@playwright/test').Request) =>
      new URL(request.url()).pathname === '/api/session/start' && request.method() === 'POST';
    const actions: string[] = [];
    let startRequests = 0;
    page.on('request', request => { if (isStart(request)) startRequests++; });
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/ws/session') return;
      socket.on('framesent', ({ payload }) => {
        const message = JSON.parse(String(payload));
        if (message.type === 'TIMER_ACTION') actions.push(message.payload.action);
      });
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    const header = page.locator('header.app-menu');
    await expect(header.getByRole('button', {name:'Uruchom testy'})).toBeVisible();
    for (const width of [1366, 1024, 1920, 1280]) {
      await page.setViewportSize({width,height:800});
      const clipped = await header.locator('button, select, #session-timer').evaluateAll(elements => elements.filter(element => {
        const box = element.getBoundingClientRect();
        if (!box.width) return false;
        const hit = document.elementFromPoint(box.x + box.width/2, box.y + box.height/2);
        return box.x < -1 || box.right > window.innerWidth+1 || !element.contains(hit);
      }).map(element => element.getAttribute('aria-label') || element.textContent || element.id));
      assert.deepEqual(clipped, [], 'controls accessible without horizontal scrolling at '+width+'px');
      const meter = await header.locator('#session-token-meter').boundingBox();
      const timer = await header.locator('#session-timer').boundingBox();
      assert.ok(meter && timer && meter.x+meter.width <= timer.x+1 && meter.y < timer.y+timer.height && timer.y < meter.y+meter.height);
    }
    const started = page.waitForResponse(response => isStart(response.request()));
    await page.getByTitle('Start sesji', { exact: true }).click();
    assert.equal((await started).status(), 200);
    assert.equal(app.session.getSession().lifecycle, 'RUNNING');
    await page.getByTitle('Pauza czasu', { exact: true }).click();
    await expect.poll(() => app.session.getSession().timer.status).toBe('PAUSED');
    await page.getByTitle('Wznów czas', { exact: true }).click();
    await expect.poll(() => app.session.getSession().timer.status).toBe('RUNNING');
    assert.deepEqual(actions, ['PAUSE', 'RESUME']);
    assert.equal(startRequests, 1);
  } finally { await browser.close(); }
});
