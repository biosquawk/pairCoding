/** Scoped real-browser rendering/behavior proof of production components with controlled props/callbacks.
 * NOT App/HTTP/WS/Docker/Monaco integration. Existing browser+private libraries only, no installs. */
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveChromiumSourceCoverage } from '../qa/e2e/browser-source-coverage';
import { project, run } from './fixtures';

export async function verifyRuntimeSettingsBrowser({ output, executablePath, revision }: {
  output: string;
  executablePath?: string;
  revision?: string;
}) {
  await mkdir(output, { recursive: true });
  const server = await createServer({
    configFile: false,
    root: process.cwd(),
    cacheDir: path.join(output, 'vite'),
    // The test serves its own HTML. Prebundle this entry instead of scanning the full IDE.
    optimizeDeps: { entries: ['tests/client-v2/browser-entry.tsx'] },
    plugins: [react(), tailwind()],
    server: { host: '127.0.0.1', port: 0, watch: null, ws: false, hmr: false },
    logLevel: 'warn',
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const errors:string[]=[];
  try {
    await server.listen();
    const address=server.httpServer!.address();assert.ok(address && typeof address==='object');
    browser=await chromium.launch({headless:true,executablePath,timeout:15000});
    const page=await browser.newPage({viewport:{width:1365,height:900}});
    page.setDefaultTimeout(8000);
    const screenshot = (name: string) => revision && page.screenshot({path:path.join(output,name)});
    const coverage = process.env.NODE_V8_COVERAGE;
    if (coverage) await page.coverage.startJSCoverage();
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(data=>{window.runtimeFixture=data;},{project:project(),run:run()});
    const html='<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"/></head><body><div id="root"></div><script type="module" src="/tests/client-v2/browser-entry.tsx"></script></body></html>';
    const transformed=await server.transformIndexHtml('/runtime-client-v2-fixture',html);
    await page.route('**/runtime-client-v2-fixture',route=>route.fulfill({contentType:'text/html',body:transformed}));
    // A cold Vite transform under coverage is setup. Keep the 8 s interaction deadline.
    await page.goto(`http://127.0.0.1:${address.port}/runtime-client-v2-fixture`, { timeout: 25_000 });
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    const dialog=page.getByRole('dialog');await dialog.waitFor();
    // Tests-only task has no fake main. Named descriptors, multiline selectors, one save callback.
    const paths=dialog.getByLabel('Ścieżki testów');await paths.fill('../escape.txt');
    await dialog.getByRole('button',{name:'Zapisz ustawienia'}).click();await dialog.getByRole('alert').waitFor();
    assert.equal(await page.getByLabel('Zapisy',{exact:true}).textContent(),'0');assert.equal(await paths.inputValue(),'../escape.txt');
    await paths.fill('tests/Zażółć 😀.txt');
    await dialog.getByRole('button',{name:'Zapisz ustawienia'}).click();
    await page.getByText('409 VERSION_CONFLICT — zachowaj formularz',{exact:false}).waitFor();
    assert.equal(await paths.inputValue(),'tests/Zażółć 😀.txt');assert.equal(await page.getByLabel('Zapisy',{exact:true}).textContent(),'1');
    await screenshot('desktop-conflict-1365x900.png');
    // Tab stays in dialog, Escape closes without a second save, opener focus returns.
    await dialog.getByRole('button',{name:'Anuluj — bez zapisu'}).focus();await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>Boolean(document.activeElement?.closest('[role="dialog"]'))),true);
    await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
    assert.equal(await page.getByRole('button',{name:'Ustawienia wykonania'}).evaluate(el=>document.activeElement===el),true);
    // Offline and permission gates preserve editable fields; no callback runs.
    await page.getByRole('button',{name:'Przełącz offline',exact:true}).click();await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    assert.equal(await dialog.getByRole('button',{name:'Zapisz ustawienia'}).isDisabled(),true);await dialog.getByLabel('Ścieżki testów').fill('draft/offline.txt');
    await page.keyboard.press('Escape');await page.getByRole('button',{name:'Przełącz offline',exact:true}).click();
    await page.getByRole('button',{name:'Przełącz uprawnienie',exact:true}).click();await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    assert.equal(await dialog.getByRole('button',{name:'Zapisz ustawienia'}).isDisabled(),true);await page.keyboard.press('Escape');await page.getByRole('button',{name:'Przełącz uprawnienie',exact:true}).click();
    // Modal draft not overwritten when authoritative version changes behind it.
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();await dialog.getByLabel('Ścieżki testów').fill('keep/version-conflict.txt');
    await page.getByRole('button',{name:'Zmień wersję',exact:true}).evaluate(el=>(el as HTMLButtonElement).click());
    await page.getByText('Konflikt wersji. Zachowano wpisane pola',{exact:false}).waitFor();assert.equal(await dialog.getByLabel('Ścieżki testów').inputValue(),'keep/version-conflict.txt');
    assert.equal(await dialog.getByRole('button',{name:'Zapisz ustawienia'}).isDisabled(),true);await page.keyboard.press('Escape');
    // Mobile migration requires explicit action and retains original until save.
    await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'Legacy',exact:true}).click();
    await page.getByText('LEGACY_RUN_PROFILE_REQUIRES_MIGRATION.',{exact:false}).waitFor();assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);await screenshot('mobile-migration-390x844.png');
    await dialog.getByRole('button',{name:'Przygotuj migrację V2'}).click();await dialog.getByLabel('Ścieżki testów').waitFor();
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)),true,
      'replacing the migration button with a form keeps keyboard focus inside the dialog');
    const rect=await dialog.boundingBox();assert.ok(rect && rect.x>=0 && rect.x+rect.width<=390 && rect.y>=0 && rect.y+rect.height<=844);
    await dialog.getByLabel('Włącz testy').uncheck();await dialog.getByRole('button',{name:'Zapisz ustawienia'}).click();await page.getByText('409 VERSION_CONFLICT — zachowaj formularz',{exact:false}).waitFor();
    assert.match((await page.getByLabel('Wynik testu').textContent())!,/"runProfiles":\[\]/);assert.equal(await dialog.getByLabel('Włącz testy').isChecked(),false);
    await screenshot('mobile-disabled-draft-390x844.png');await page.keyboard.press('Escape');
    // A server-confirmed save closes only after confirmation; changed configuration preserves draft.
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();await dialog.getByLabel('Ścieżki testów').fill('keep/config.txt');
    await page.getByRole('button',{name:'Zmień generację',exact:true}).evaluate(el=>(el as HTMLButtonElement).click());
    await page.getByText('Konflikt wersji. Zachowano wpisane pola',{exact:false}).waitFor();assert.equal(await dialog.getByLabel('Ścieżki testów').inputValue(),'keep/config.txt');
    assert.equal(await dialog.getByRole('button',{name:'Zapisz ustawienia'}).isDisabled(),true);await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Potwierdź następny zapis',exact:true}).click();await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    await dialog.getByRole('button',{name:'Zapisz ustawienia'}).click();await dialog.waitFor({state:'detached'});

    const fixtureClick = (name:string) => page.getByRole('button',{name,exact:true}).evaluate(el=>(el as HTMLButtonElement).click());
    const save = dialog.getByRole('button',{name:'Zapisz ustawienia',exact:true});
    await fixtureClick('Wstrzymaj następny zapis');
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    await dialog.getByLabel('Ścieżki testów').fill('old/paths.txt');
    await save.click();
    await expect(dialog).toHaveAttribute('aria-busy','true');
    await page.keyboard.press('Tab');
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true,
      'Tab stays inside the settings dialog while all save controls are disabled');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true,
      'Shift+Tab also stays inside the settings dialog during the save');
    await fixtureClick('Zamknij z zewnątrz');
    await dialog.waitFor({state:'detached'});
    await fixtureClick('Wstrzymaj następny zapis');
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    await expect(save).toBeEnabled();
    await dialog.getByLabel('Ścieżki testów').fill('new/paths.txt');
    await save.click();
    await expect(dialog).toHaveAttribute('aria-busy','true');
    await fixtureClick('Odrzuć oczekujący zapis');
    await expect(page.getByLabel('Rozliczone zapisy')).toHaveText('1');
    await expect(dialog).toHaveAttribute('aria-busy','true');
    await expect(dialog.getByText('Spóźniony błąd poprzedniego zapisu',{exact:false})).toHaveCount(0);
    await expect(dialog.getByLabel('Ścieżki testów')).toHaveValue('new/paths.txt');
    await fixtureClick('Potwierdź oczekujący zapis');
    await dialog.waitFor({state:'detached'});
    await expect(page.getByLabel('Wynik testu')).toContainText('new/paths.txt');

    await fixtureClick('Przełącz opis profilu');
    await page.getByRole('button',{name:'Ustawienia wykonania'}).click();
    await expect(dialog.getByRole('alert')).toContainText('Ładowanie deskryptorów profilu');
    await expect(save).toBeDisabled();
    await fixtureClick('Przełącz opis profilu');
    await expect(save).toBeEnabled();
    await expect(dialog.getByLabel('Ścieżki testów')).toHaveValue('tests/spec.txt');
    await page.keyboard.press('Escape');

    // Same-run Stop retry; manual editor remains available. Loading state explicit.
    await page.getByRole('button',{name:'Niepotwierdzony Stop',exact:true}).click();assert.equal(await page.getByRole('button',{name:'Uruchom testy',exact:true}).isDisabled(),true);
    await page.getByLabel('Ręczna edycja',{exact:true}).fill('still editable');await screenshot('mobile-stop-unconfirmed-390x844.png');
    await page.getByRole('button',{name:'Ponów Stop',exact:true}).click();assert.equal(await page.getByLabel('Wynik testu').textContent(),'Stop run1');
    await page.getByRole('button',{name:'Ładowanie',exact:true}).click();await page.getByText('Ładowanie gotowości środowiska…',{exact:false}).waitFor();
    assert.deepEqual(errors,[]);
    if (coverage) {
      const scripts = await saveChromiumSourceCoverage(page, new URL(page.url()).origin, output, coverage);
      const settings = scripts.find(script => script.url.endsWith('/src/components/RuntimeSettingsV2.tsx.js'));
      for (const action of ['submit', 'wrapDialogTab'])
        assert.ok(settings?.functions.some(fn => fn.functionName === action && fn.ranges[0].count > 0),
          `Chromium exercised the real settings ${action} handler`);
    }
    if (revision) await writeFile(path.join(output,'proof.json'),JSON.stringify({revision,utc:new Date().toISOString(),browser:browser.version(),node:process.version,viewports:['1365x900','390x844'],status:'PASS_COMPONENT_BROWSER_ONLY',pageErrors:errors,boundary:'Actual production RuntimeSettingsV2/RuntimeStatusV2 React components; controlled props and onSave/onRun/onStop, NOT live API/App/Docker/LSP proof.'},null,2));
    console.log('PASS component browser proof: draft conflicts, late save after reopening, delayed profile, permissions/offline, keyboard/focus, mobile migration and Stop; 0 page errors.');
  } catch (error) {
    if (revision) await writeFile(path.join(output,'failure.json'),JSON.stringify({utc:new Date().toISOString(),revision,error:String(error),pageErrors:errors},null,2));
    throw error;
  } finally {
    try { await browser?.close(); }
    finally { await server.close(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {RUNTIME_PROOF_DIR:output, RUNTIME_BROWSER:executablePath, RUNTIME_REVISION:revision} = process.env;
  if (!output || !executablePath || !revision) throw new Error('Provide RUNTIME_PROOF_DIR/RUNTIME_BROWSER/RUNTIME_REVISION.');
  await verifyRuntimeSettingsBrowser({output, executablePath, revision});
}
