/** Actual Monaco and EditorPanel in Chromium with controlled workspace events. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium, expect, type Browser } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { saveChromiumSourceCoverage } from '../qa/e2e/browser-source-coverage';

test('Monaco locks the right file during coach control and Undo, and renders the current hint', { timeout: 60_000 }, async t => {
  await fs.mkdir('target', { recursive: true });
  const fixture = await fs.mkdtemp(path.resolve('target/editor-panel-browser-'));
  let browser: Browser | undefined;
  let server: ViteDevServer | undefined;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally { await fs.rm(fixture, { recursive: true, force: true }); }
    }
  });
  await fs.writeFile(path.join(fixture, 'index.html'), `<!doctype html><meta charset="utf-8">
    <style>#root{height:560px}.h-full{height:100%}.flex{display:flex}.flex-col{flex-direction:column}
    .flex-1{flex:1}.min-h-0{min-height:0}.relative{position:relative}.z-30{z-index:30}
    .shrink-0{flex-shrink:0}.overflow-hidden{overflow:hidden}.overflow-auto{overflow:auto}
    .whitespace-pre-wrap{white-space:pre-wrap}</style>
    <div id="root"></div><script type="module" src="./fixture.jsx"></script>`);
  await fs.writeFile(path.join(fixture, 'fixture.jsx'), `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {EditorPanel} from '/src/components/EditorPanel.tsx';
    import {setUiLocale} from '/src/i18n.ts';
    setUiLocale('pl');
    const file = {path:'main.txt', kind:'FILE', version:1, content:'student'};
    const other = {path:'notes.txt', kind:'FILE', version:1, content:'notes'};
    const changes = [], historyRequests = [], listeners = new Set();
    let releaseHistory;
    const state = {scenario:{id:'fixture'}, files:[file,other], writeOwner:'STUDENT', isOffline:false, transportMode:'LIVE_BACKEND'};
    const noop = () => {}, subscribe = () => noop;
    globalThis.panelClient = {
      getState:() => state, setBuiltinLanguageProvider:noop,
      getEditorViewScope:() => null, clearEditorView:noop,
      onStateChanged(listener){listeners.add(listener);return () => listeners.delete(listener);},
      onFileUpdated:subscribe, onCoachStep:subscribe, onVetoExecuted:subscribe,
      fileHistory:async path => ({path, documentVersion:1, undo:path===file.path ? 1 : 0, redo:0}),
      changeFileHistory:(path, action) => {
        historyRequests.push({path,action});
        return new Promise(resolve => { releaseHistory=resolve; });
      },
    };
    const root = createRoot(document.getElementById('root'));
    let activeHintBubble = null, activePath = file.path, fileConflict = null;
    function render() {
      root.render(<EditorPanel projectId="fixture" files={state.files} activePath={activePath}
        openTabs={[file.path,other.path]} writeOwner={state.writeOwner} controlEpoch={0} fileConflict={fileConflict}
        activePointer={null} activeHintBubble={activeHintBubble} activeProposal={null}
        isBottomPanelVisible={false} activeBottomTab="console" onSelectTab={path => {activePath = path;render();}} onCloseTab={noop}
        onContentChange={(filePath, content) => changes.push({filePath, content})}
        onDismissBubble={() => {activeHintBubble = null;render();}} onBubblePosChange={noop}
        onProposalResponse={noop} onResolveConflict={noop}/>);
    }
    globalThis.editorFixture = {
      changes:() => changes,
      historyRequests:() => historyRequests,
      releaseHistory:() => releaseHistory(null),
      setOwner(owner){state.writeOwner=owner;for(const listener of listeners)listener(state);render();},
      showOffTabConflict(){activePath=other.path;fileConflict={path:file.path,localDraftContent:'draft',diskContent:'disk'};render();},
      showHint(text='Sprawdź wartość.'){activeHintBubble={id:'hint', path:file.path, documentVersion:1, line:1,
        text, severity:'NEUTRAL', createdAt:0};render();},
    };
    render();
  `);
  server = await createServer({ configFile: false, cacheDir: path.join(fixture, 'vite'),
    esbuild: { jsx: 'automatic' },
    server: { host: '127.0.0.1', port: 0, watch: null, ws: false, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [
      'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client',
      'lucide-react', 'ajv/dist/2020.js', 'ajv-formats', '@monaco-editor/react', 'monaco-editor',
    ] },
    plugins: [{
      name: 'editor-panel-client',
      enforce: 'pre',
      resolveId(source) { if (source.endsWith('/services/PairCoachClient')) return '\0editor-panel:client'; },
      load(id) { if (id === '\0editor-panel:client') return 'export const client=new Proxy({}, {get:(_,name)=>globalThis.panelClient[name]});'; },
    }],
  });
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true, env: { ...process.env, TMPDIR: 'target' },
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const page = await browser.newPage();
  await page.route(/^https?:/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  const coverage = process.env.NODE_V8_COVERAGE;
  if (coverage) await page.coverage.startJSCoverage();
  await page.goto(`${origin}/${path.relative(process.cwd(), fixture).split(path.sep).join('/')}/index.html`);

  const input = page.getByRole('textbox', { name: 'Edytor pliku main.txt' });
  const lines = page.locator('.monaco-editor .view-lines');
  await expect(lines).toContainText('student', { timeout: 15_000 }).catch(error => {
    throw new Error('Editor failed to mount. Browser errors ' + JSON.stringify(errors), { cause: error });
  });
  await input.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' live');
  await expect.poll(() => page.evaluate('editorFixture.changes()')).toEqual([{filePath:'main.txt', content:'student live'}]);
  await page.evaluate('editorFixture.setOwner("COACH")');
  await page.keyboard.insertText(' blocked');
  await expect(lines).toContainText('student live');
  assert.equal(await page.evaluate('editorFixture.changes().length'), 1);
  await page.evaluate('editorFixture.setOwner("STUDENT"); editorFixture.showHint()');
  const bubble = page.getByRole('region', { name: 'Wskazówka trenera', exact: true });
  await expect(bubble.getByText('Sprawdź wartość.', { exact: true })).toBeVisible();
  await expect(bubble).toHaveAttribute('data-hint-mode', 'overlay');
  const move = bubble.getByRole('button', { name: 'Przenieś wskazówkę (strzałki)', exact: true });
  const resize = bubble.getByRole('button', { name: 'Zmień rozmiar wskazówki (strzałki)', exact: true });
  const original = (await bubble.boundingBox())!;
  await move.press('ArrowLeft');
  await expect.poll(async () => (await bubble.boundingBox())?.x).toBeLessThan(original.x);
  await expect.poll(() => move.evaluate(element => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
  const moved = (await move.boundingBox())!;
  await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.move(moved.x - 22, moved.y + moved.height / 2, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await move.boundingBox())?.x).toBeLessThan(moved.x);
  await resize.press('ArrowRight');
  await expect.poll(async () => (await bubble.boundingBox())?.width).toBeGreaterThan(original.width);
  await bubble.getByRole('button', { name: 'Zamknij dymek', exact: true }).click();
  await expect(bubble).toHaveCount(0);

  await page.evaluate(() => (globalThis as any).editorFixture.showHint('Sprawdź wartość.\n'.repeat(6)));
  await expect(resize).toBeVisible();
  const fullHeight = (await bubble.boundingBox())!.height;
  assert.ok(fullHeight > 70 && fullHeight < 228, `hint uses its content height: ${fullHeight}`);
  await resize.press('ArrowUp');
  await expect.poll(async () => (await bubble.boundingBox())?.height).toBeLessThan(fullHeight);
  const reducedHeight = (await bubble.boundingBox())!.height;
  await resize.press('ArrowRight');
  await expect.poll(async () => (await bubble.boundingBox())?.width).toBeGreaterThan(original.width);
  await expect.poll(async () => (await bubble.boundingBox())?.height).toBe(reducedHeight);
  await resize.press('ArrowDown');
  await expect.poll(async () => (await bubble.boundingBox())?.height).toBe(fullHeight);
  await bubble.getByRole('button', { name: 'Zamknij dymek', exact: true }).click();

  await input.focus();
  await page.keyboard.insertText(' again');
  await expect.poll(() => page.evaluate('editorFixture.changes()')).toEqual([
    {filePath:'main.txt', content:'student live'}, {filePath:'main.txt', content:'student live again'},
  ]);
  assert.equal(errors.length, 0, errors.join('\n'));
  await page.getByRole('button', { name: 'Cofnij zmianę', exact: true }).click();
  await expect.poll(() => page.evaluate('editorFixture.historyRequests()')).toEqual([{path:'main.txt',action:'UNDO'}]);
  await input.focus();
  await page.keyboard.insertText(' blocked during undo');
  await expect(lines).not.toContainText('blocked during undo');
  await page.getByRole('tab', { name: /notes.txt/ }).click();
  const notes = page.getByRole('textbox', { name: 'Edytor pliku notes.txt' });
  await notes.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' while undo waits');
  await expect.poll(() => page.evaluate('editorFixture.changes().at(-1)'))
    .toEqual({filePath:'notes.txt',content:'notes while undo waits'});
  await page.evaluate('editorFixture.releaseHistory()');

  await page.evaluate('editorFixture.showOffTabConflict()');
  await expect(page.getByRole('textbox', { name: 'Edytor pliku notes.txt' })).toBeVisible();
  await page.getByRole('status').getByRole('button', { name: 'Otwórz plik main.txt', exact: true }).click({timeout:3000});
  await expect(page.getByRole('button', { name: 'Zachowaj mój lokalny draft', exact: true })).toBeVisible();
  await page.getByText('Porównaj zachowane wersje', {exact:true}).click();
  await expect(page.getByRole('textbox', { name: 'Draft lokalny konfliktu', exact: true })).toHaveValue('draft');
  // Monaco 0.55 can reject a pending WordHighlighter debounce on tab/view changes.
  const unexpected = errors.filter(error =>
    !(error.startsWith('Canceled: Canceled\n') && error.includes('Delayer.cancel') &&
      /WordHighlighter\.(?:dispose|restore)/.test(error)));
  assert.deepEqual(unexpected, []);

  if (coverage) {
    const scripts = await saveChromiumSourceCoverage(page, origin, fixture, coverage);
    const editor = scripts.find(script => script.url.endsWith('/src/components/EditorPanel.tsx.js'));
    assert.ok(editor?.functions.some(fn => fn.functionName === 'handleEditorMount' && fn.ranges[0].count > 0),
      'the real EditorPanel mounted Monaco');
    assert.ok(editor?.functions.some(fn => fn.functionName === 'changeHistory' && fn.ranges[0].count > 0),
      'Chromium exercised the real editor history handler');
    const hint = scripts.find(script => script.url.endsWith('/src/components/CoachHintBubble.tsx.js'));
    for (const action of ['begin', 'move', 'arrows'])
      assert.ok(hint?.functions.some(fn => fn.functionName === action && fn.ranges[0].count > 0),
        `Chromium exercised the real hint ${action} handler`);
  }
});
