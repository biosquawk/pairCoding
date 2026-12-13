import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RuntimeSettingsV2 } from '../../src/components/RuntimeSettingsV2';
import { buildRuntimeSettingsV2, createRuntimeSettingsDraftV2, isRuntimeTaskFieldVisibleV2, type RuntimeSettingsDraftV2 } from '../../src/services/RuntimeClientV2';
import { RuntimeStatusV2 } from '../../src/components/RuntimeStatusV2';
import { emptyLiveState } from '../../src/services/liveMapper';
import { checkingReadiness, headerCapabilities, runBlockReason } from '../../src/ui/runAvailability';
import { t } from '../../src/i18n';
import { verifyRuntimeSettingsBrowser } from './browser-proof';
import { execution, fields, project, run, settings } from './fixtures';
const draft=():RuntimeSettingsDraftV2=>({RUN_MAIN:{enabled:false,fields:{}},RUN_TESTS:{enabled:true,fields:{workingDirectory:'.','entry.kind':'TESTS','tests.paths':'tests/spec.txt','tests.names':'',timeoutMs:'1000'}}});
test('descriptor exact-key settings builder supports tests-only, empty disable and preserves metadata',()=>{
  assert.deepEqual(buildRuntimeSettingsV2(settings(),draft(),fields()),settings());
  const d=draft();d.RUN_TESTS.enabled=false;const disabled=buildRuntimeSettingsV2(settings(),d,fields());assert.deepEqual(disabled.runProfiles,[]);assert.deepEqual(disabled.contextPatterns,['src/**']);assert.equal(disabled.aiConsent,false);
});
test('builder rejects hidden fields, prototype key, invalid selector, bounds, choice and tests-only main',()=>{
  const cases=[(d:any)=>d.RUN_TESTS.fields.timeoutMs='999',(d:any)=>d.RUN_TESTS.fields['entry.kind']='COMMAND',(d:any)=>d.RUN_TESTS.fields['tests.paths']='../escape',(d:any)=>d.RUN_MAIN={...d.RUN_TESTS,enabled:true},(d:any)=>d.RUN_TESTS.fields['entry.className']='hidden'];
  for(const mutate of cases){const d=draft();mutate(d);assert.throws(()=>buildRuntimeSettingsV2(settings(),d,fields()));}
  assert.throws(()=>buildRuntimeSettingsV2(settings(),draft(),[{...fields()[0],key:'__proto__.polluted'} as any]));assert.equal(({} as any).polluted,undefined);
});
test('SSR status loading/empty/error/unconfirmed same-run retry and mode recovery are explicit, neutral',()=>{
  const props={execution:execution(),language:project().capabilities.language,run:run(),connected:true,canExecute:true,onRun:()=>{},onStop:()=>{},onSettings:()=>{}};
  const html=renderToStaticMarkup(React.createElement(RuntimeStatusV2,props));assert.match(html,/Włącz program w ustawieniach/);assert.match(html,/Profil zadania/);assert.match(html,/Dokumentacja: Nie dotyczy \(N\/A\)/);
  const uncertain=renderToStaticMarkup(React.createElement(RuntimeStatusV2,{...props,run:{...run(),status:'PROCESS_STOP_UNCONFIRMED'}}));assert.match(uncertain,/Ponów Stop/);assert.match(uncertain,/nowe uruchomienie zablokowane/);
  const loading=renderToStaticMarkup(React.createElement(RuntimeStatusV2,{...props,execution:null,run:null}));assert.match(loading,/Ładowanie/);
  const failed=renderToStaticMarkup(React.createElement(RuntimeStatusV2,{...props,connected:false,error:'Błąd połączenia'}));assert.match(failed,/role="alert"/);assert.match(failed,/ręczna edycja i draft/);
});
test('waiting for the first runtime check is not a failed operation or a request to prepare again', () => {
  const pending = execution();
  const problem = {code:'RUNTIME_READINESS_PENDING',message:'Execution readiness has not been measured for this editor snapshot.',
    recovery:'Keep editing. The connected session will receive the actual runtime readiness separately.',retryable:true};
  pending.runtime={...pending.runtime, state:'PREPARE_REQUIRED', problem};
  pending.modes.RUN_TESTS={canRun:false,problem};
  const state=emptyLiveState();
  state.runtime={execution:pending,project:null,run:null,pending:null,reconciliationRequired:false,error:null};
  state.capabilities.runMainReason='Program wyłączony.';
  assert.equal(headerCapabilities(state).runTestsReason,checkingReadiness);
  assert.equal(headerCapabilities(state).runMainReason,'Program wyłączony.');
  assert.match(t(checkingReadiness,{},'en'),/keep editing/);
  const html=renderToStaticMarkup(React.createElement(RuntimeStatusV2,{
    execution:pending,language:null,run:null,connected:true,canExecute:true,onRun:()=>{},onStop:()=>{},onSettings:()=>{}}));
  assert.match(html,/Ładowanie gotowości środowiska/);
  assert.match(html,/Możesz dalej pisać/);
  assert.match(html,/Włącz program w ustawieniach/);
  assert.doesNotMatch(html,/Execution readiness has not|PREPARE_REQUIRED/);
});

test('header and environment explain temporary blocks without disabling Stop or losing the underlying readiness', () => {
  const state=emptyLiveState();
  state.transportMode='LIVE_BACKEND';
  state.writeOwner='STUDENT';
  state.isOffline=false;
  state.capabilities.canRunTests=true;
  assert.equal(runBlockReason(state),undefined);
  assert.equal(headerCapabilities(state),state.capabilities);
  state.runtime={execution:execution(),project:null,run:null,pending:null,reconciliationRequired:false,error:null};
  const maintenance={blocked:true,pending:true,uncertain:false,canPrepare:false,canReconcile:false,message:null};
  for (const [current,pattern] of [
    [{...state,isOffline:true},/ponownie/],
    [{...state,writeOwner:'COACH' as const},/przerwij trenerowi/],
    [{...state,fileConflict:{path:'f',diskContent:'a',localDraftContent:'b'}},/konflikt/],
    [{...state,runtime:{...state.runtime,pending:'SAVE' as const}},/operacji/],
    [{...state,runtime:{...state.runtime,reconciliationRequired:true}},/wynik/],
    [{...state,runtime:{...state.runtime,maintenance}},/przygotowania/],
  ] as const) {
    const reason=runBlockReason(current);
    assert.ok(reason);
    const header=headerCapabilities(current,reason);
    assert.equal(header.canRunTests,false);
    assert.equal(header.runTestsReason,reason);
    assert.match(reason,pattern);
    const html=renderToStaticMarkup(React.createElement(RuntimeStatusV2,{
      execution:execution(),language:null,run:run(),connected:true,canExecute:true,runBlocked:reason,
      onRun:()=>{},onStop:()=>{},onSettings:()=>{}}));
    assert.ok(html.includes(reason));
    assert.match(html,/<button (?![^>]* disabled=)[^>]*>Zatrzymaj<\/button>/);
  }
  assert.equal(headerCapabilities(state).canRunTests,true);
  assert.equal(runBlockReason({...state,transportMode:'MOCK_SIMULATOR',isOffline:true}),undefined);
});

test('completed results are marked after a later save and the notice clears on a new run', () => {
  const props={execution:execution(), language:null, connected:true, canExecute:true,
    onRun:()=>{}, onStop:()=>{}, onSettings:()=>{}, workspaceVersion:2};
  const render = (overrides: Partial<ReturnType<typeof run>>) => renderToStaticMarkup(React.createElement(RuntimeStatusV2,
    {...props,run:{...run(), status:'SUCCEEDED',testOutcome:'PASSED',workspaceVersionAtStart:1,...overrides}}));
  assert.match(render({}), /uruchom testy ponownie/);
  assert.match(render({status:'FAILED', testOutcome:'FAILED'}), /uruchom testy ponownie/);
  assert.match(render({mode:'RUN_MAIN',testOutcome:'NOT_APPLICABLE'}), /uruchom program ponownie/);
  assert.doesNotMatch(render({workspaceVersionAtStart:2}), /poprzedniej wersji/);
  assert.doesNotMatch(render({status:'RUNNING'}), /poprzedniej wersji/);
  const changed=render({workspaceChangedDuringRun:true});
  assert.match(changed,/Kod zmienił się od uruchomienia/);
  assert.doesNotMatch(changed,/poprzedniej wersji/);
});
test('SSR dialog uses labels, tests-only descriptor, [] instructions and non-destructive migration UX',()=>{
  const props={open:true,settings:settings(),expectedWorkspaceVersion:1,execution:execution(),connected:true,canSave:true,onSave:async()=>({ok:false as const,message:'conflict'}),onClose:()=>{}};
  const html=renderToStaticMarkup(React.createElement(RuntimeSettingsV2,props));assert.match(html,/role="dialog"/);assert.match(html,/htmlFor|for=/);assert.match(html,/Tylko testy/);assert.match(html,/pustą listę \[\]/);
  const legacy={runProfiles:[{executable:'legacy-not-interpreted'}],privateUnrelated:{value:'retain'}};
  const migration=renderToStaticMarkup(React.createElement(RuntimeSettingsV2,{...props,settings:legacy,migrationDraft:settings()}));assert.match(migration,/LEGACY_RUN_PROFILE_REQUIRES_MIGRATION/);assert.match(migration,/Przygotuj migrację V2/);assert.equal(JSON.stringify(legacy).includes('legacy-not-interpreted'),true);
});
test('GUI components have no runtime family/image/command/executor selection branches',async()=>{
  const {readFile}=await import('node:fs/promises');
  for(const file of ['RuntimeSettingsV2.tsx','RuntimeStatusV2.tsx']){
    const source=await readFile(new URL(`../../src/components/${file}`,import.meta.url),'utf8');
    assert.doesNotMatch(source,/adapterFamily|SPRING_BOOT|java-maven|pylsp|jdt|Docker|imageLock|executable|dockerArgs|\.command\b/);
  }
});

test('Runtime settings keep keyboard focus and the current draft in Chromium', { timeout: 60_000 }, async t => {
  await mkdir('target', { recursive: true });
  const output = await mkdtemp(path.resolve('target/runtime-settings-browser-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  await verifyRuntimeSettingsBrowser({
    output,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  });
});

test('unadvertised test selectors survive a partial settings form when changing the timeout',()=>{
  const base=settings(),d=draft();
  const advertised=fields().filter(field=>field.key!=='tests.paths');
  delete d.RUN_TESTS.fields['tests.paths'];
  d.RUN_TESTS.fields.timeoutMs='1600';
  const next=buildRuntimeSettingsV2(base,d,advertised);
  assert.equal(next.runProfiles[0].timeoutMs,1600);
  assert.deepEqual(next.runProfiles[0].task.tests,base.runProfiles[0].task.tests);
  d.RUN_TESTS.fields['tests.paths']='other.txt';
  assert.throws(()=>buildRuntimeSettingsV2(base,d,advertised),/tests.paths/);
});

test('unknown entry kinds cannot expose type-specific fields or access prototype values',()=>{
  for(const kind of ['constructor','__proto__','toString','UNKNOWN']){
    assert.equal(isRuntimeTaskFieldVisibleV2('entry.path',kind),false);
    assert.equal(isRuntimeTaskFieldVisibleV2('entry.kind',kind),true);
  }
});

test('editing one shared timeout retains the complete saved program entry for each supported kind',()=>{
  const entries:import('../../src/shared/runtime-v2').TaskEntry[]=[
    {kind:'SCRIPT',path:'src/main.py'}, {kind:'MODULE',name:'app.main'},
    {kind:'JAVA_MAIN',className:'sample.Main'}, {kind:'SPRING_BOOT',containerPort:8080,healthPath:'/health'},
  ];
  for (const entry of entries) {
    const base=settings();
    base.runProfiles=[{kind:'RUN_MAIN',timeoutMs:1000,task:{workingDirectory:'.',entry,tests:{paths:[],names:[]}}}];
    const draft=createRuntimeSettingsDraftV2(base);
    draft.RUN_MAIN.fields.timeoutMs='1800';
    const saved=buildRuntimeSettingsV2(base,draft,fields().filter(field=>field.key==='timeoutMs'));
    assert.equal(saved.runProfiles[0].timeoutMs,1800);
    assert.deepEqual(saved.runProfiles[0].task,base.runProfiles[0].task);
  }
});
