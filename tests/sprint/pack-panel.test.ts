/** Real SprintPanel DOM, with an isolated client port; not live runtime proof. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium,expect as baseExpect} from '@playwright/test';
const expect=baseExpect.configure({timeout:10000});
import {readLearningPack} from '../../src/server/sprint/LearningPack';
import {MockBackendSimulator} from '../../src/services/simulator';

test('SprintPanel uses Java and REST pack defaults and only displays current-version passes', {timeout:60_000},async t=>{
  await fs.mkdir('target',{recursive:true});
  const dir=await fs.mkdtemp(path.resolve('target/pack-panel-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const packs=[readLearningPack(fileURLToPath(new URL('../../learning-packs/java-concurrency/',import.meta.url))),readLearningPack()];
  await build({stdin:{contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {SprintPanel} from './src/components/SprintPanel';
    const packs=${JSON.stringify(packs)};let state=${JSON.stringify(new MockBackendSimulator().getFullState())};
    const actions=[];let index=0,completedSprint=null,reads=0,version=1;
    const client={readSprint:async()=>{reads++;return {pack:packs[index],sprint:completedSprint,currentVersion:completedSprint?version:null};},
      sprintAction:async(kind,extra)=>{actions.push({kind,...extra});return {pack:packs[index],sprint:null,currentVersion:null};}};
    const root=createRoot(document.getElementById('root'));
    const render=key=>root.render(React.createElement(SprintPanel,{key,client,state}));
    globalThis.fixture={actions,reads:()=>reads,render:i=>{index=i;render(i);},
      showPassed:()=>{
        const pack=packs[index];
        completedSprint={sprintId:'ui-sprint',packId:pack.id,packVersion:pack.version,topics:['http'],
          startLevel:1,budgetMinutes:45,elapsedMs:0,status:'ACTIVE',activeAttemptId:'attempt',requests:[],
          attempts:[{attemptId:'attempt',taskId:'get-item',sessionId:'session',startedAt:'2026-12-12T12:00:00Z',
            outcome:'IN_PROGRESS',runs:[{runId:'passed',inputVersion:1,outcome:'PASSED',testCount:2}],help:false,selfAssessment:null}],
          recommendation:{taskId:'create-item',reason:'PASSED_NEXT'}};
        state={...state,workspaceVersion:1};render('results');
      },
      edit:()=>{state={...state,workspaceVersion:2};render('results');},
      run:status=>{
        version=2;
        const passed=status==='SUCCEEDED';
        completedSprint=structuredClone(completedSprint);
        completedSprint.recommendation.reason=passed?'PASSED_NEXT':'AVAILABLE_IN_SELECTED_TOPICS';
        if(passed)completedSprint.attempts[0].runs.push({runId:'new',inputVersion:2,outcome:'PASSED',testCount:2});
        state={...state,activeRun:{runId:'new',status,testOutcome:passed?'PASSED':'UNKNOWN'}};render('results');
      },
    };
  `,resolveDir:process.cwd()},outfile:path.join(dir,'panel.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'}});
  await fs.writeFile(path.join(dir,'index.html'),'<!doctype html><div id="root"></div><script src="panel.js"></script>');
  const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined,env:{...process.env,TMPDIR:'target'}});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(10000);page.setDefaultNavigationTimeout(10000);
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route(/^https?:/,route=>route.abort());
  await page.goto(pathToFileURL(path.join(dir,'index.html')).href);
  for(const [i,pack] of packs.entries()) {
    await page.evaluate(i=>(window as any).fixture.render(i),i);
    await expect(page.locator('section strong')).toHaveText(pack.title);
    const selected=page.locator('input[type=checkbox]:checked');
    await expect(selected).toHaveCount(1);
    await expect(selected.locator('..')).toHaveText(pack.topics[0].title);
    await expect(page.locator('section')).not.toContainText('HTTP-verified');
    await expect(page.locator('section')).not.toContainText('sprawdzeniu HTTP');
    if(i===0)await expect(page.locator('section')).not.toContainText('REST');
    await page.getByRole('button',{name:'Rozpocznij sprint',exact:true}).click();
    await expect.poll(()=>page.evaluate(()=>(window as any).fixture.actions.length)).toBe(i+1);
    const sent=await page.evaluate(()=>(window as any).fixture.actions.at(-1));
    assert.equal(sent.kind,'start');assert.deepEqual(sent.topics,[pack.topics[0].id]);
  }
  await page.evaluate(()=>(window as any).fixture.showPassed());
  const recentPass=page.getByText('Świeże PASSED — następne zadanie',{exact:true});
  await expect(recentPass).toBeVisible();
  const reads=await page.evaluate(()=>(window as any).fixture.reads());
  await page.evaluate(()=>(window as any).fixture.edit());
  await expect(recentPass).toHaveCount(0);
  await expect(page.getByText('Dobór z wybranych tematów',{exact:true})).toBeVisible();
  assert.equal(await page.evaluate(()=>(window as any).fixture.reads()),reads,'editing does not fetch another sprint');
  await page.evaluate(()=>(window as any).fixture.run('RUNNING'));
  await expect.poll(()=>page.evaluate(()=>(window as any).fixture.reads())).toBe(reads+1);
  await page.evaluate(()=>(window as any).fixture.run('SUCCEEDED'));
  await expect(recentPass).toBeVisible({timeout:2500});
  await expect(page.getByLabel('Pewność (opcjonalnie)')).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).fixture.reads())).toBe(reads+2);
  const contents=page.getByRole('button',{name:/Spis zadań/});
  await contents.click();
  const dialog=page.getByRole('dialog',{name:'Spis zadań'});
  await expect(dialog.getByRole('searchbox')).toBeFocused();
  const rows=dialog.locator('section button');
  await expect(rows).toHaveCount(packs[1].tasks.length);
  await expect(dialog.locator('[aria-current="step"]')).toContainText(packs[1].tasks[0].title);
  await expect(rows.nth(3)).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await contents.click();
  await dialog.getByRole('combobox').selectOption('http');
  await expect(rows).toHaveCount(3);
  await dialog.getByRole('searchbox').fill('3');
  await expect(rows).toHaveCount(1);
  await rows.click();
  await expect.poll(()=>page.evaluate(()=>(window as any).fixture.actions.at(-1)))
    .toEqual({kind:'openTask',taskId:'update-item'});
  assert.deepEqual(errors,[]);
});
