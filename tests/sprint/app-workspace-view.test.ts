/** Actual App / React in Chromium. Controlled client/editor ports, not LIVE transport. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer, type ViteDevServer} from 'vite';
import {chromium, expect, type Browser} from '@playwright/test';
import {MockBackendSimulator} from '../../src/services/simulator';
import {readLearningPack} from '../../src/server/sprint/LearningPack';
import {createWorkspaceViewQueue, workspaceViewKey} from '../../src/ui/projectWorkspaceView';
import type {DurableProject, ProjectWorkspace} from '../../src/shared/durable-project';
import {saveChromiumSourceCoverage} from '../qa/e2e/browser-source-coverage';


const project = (id: string, exercisePath: string): DurableProject => ({id, name: id, directory: '/fixture',
  projectFile: `/fixture/${id}.paircoding.json`, exercisePath, locale: 'pl', workspace: {openTabs:[], activePath:null}});
const view = (file: string) => ({openTabs:[file], activePath:file});
const latch = () => { let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>(done => {resolve = done;}); return {promise, resolve}; };

test('workspace metadata queue coalesces within a scope, drops changed ownership through a fast offline round trip, and recovers from a failed write', async () => {
  const a = project('A', '/fixture/one'), b = project('A', '/fixture/two');
  let state = {transportMode:'LIVE_BACKEND' as const, durableProject:a, isOffline:false, workspaceVersion:0,
    coachSessionLifecycle:'READY' as 'READY' | undefined};
  const sent: ProjectWorkspace[] = [];
  const first = latch(), started = latch();
  const queue = createWorkspaceViewQueue(() => state, async metadata => {
    sent.push(metadata);
    if (metadata.activePath === 'first.java') { started.resolve(true); return first.promise; }
    if (metadata.activePath === 'fail.java') throw Error('controlled persistence failure');
    return true;
  });
  assert.equal(queue.current(workspaceViewKey(b)), null);
  const old = queue.current(workspaceViewKey(a));
  assert.ok(old);
  const inFlight = queue.save(old,view('first.java'));
  await started.promise;
  const oldQueued = queue.save(old,view('old.java'));
  state = {...state,isOffline:true}; queue.observe(state);
  assert.equal(await queue.save(old,view('offline.java')),false);
  state = {...state,isOffline:false}; queue.observe(state);
  const reconnected = queue.current(workspaceViewKey(a));
  assert.ok(reconnected && reconnected !== old);
  const superseded = queue.save(reconnected,view('superseded.java'));
  const latest = queue.save(reconnected,view('latest.java'));
  first.resolve(true);
  assert.deepEqual(await Promise.all([inFlight,oldQueued,superseded,latest]),[false,false,true,true]);
  assert.deepEqual(sent.map(item => item.activePath),['first.java','latest.java']);
  state = {...state,durableProject:b}; queue.observe(state);
  assert.equal(await queue.save(reconnected,view('prior-exercise.java')),false);
  const next = queue.current(workspaceViewKey(b));
  assert.ok(next);
  await assert.rejects(queue.save(next,view('fail.java')),/controlled persistence failure/);
  assert.equal(await queue.save(next,view('next.java')),true);
  state = {...state,workspaceVersion:0,coachSessionLifecycle:undefined};
  assert.equal(queue.current(workspaceViewKey(b)), null);
  assert.deepEqual(sent.map(item => item.activePath),['first.java','latest.java','fail.java','next.java']);
});

test('App restores ordinary and sprint views and does not persist stale metadata after exercise/project switch or offline', {timeout: 60_000}, async t => {
  await fs.mkdir('target',{recursive:true});
  const temp = await fs.mkdtemp(path.resolve('target/app-workspace-view-'));
  let server: ViteDevServer | undefined;
  let browser: Browser | undefined;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally { await fs.rm(temp, {recursive: true, force: true}); }
    }
  });
  const pack = readLearningPack();
  const initial = new MockBackendSimulator().getFullState();
  const [fileA,fileB] = initial.files.filter(file => file.kind==='FILE').map(file=>file.path);
  assert.ok(fileA && fileB && fileA!==fileB);
  const fixture = `
    import React, {act} from 'react';
    import {createRoot} from 'react-dom/client';
    import App from '/src/App';
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const base = ${JSON.stringify(initial)}, pack = ${JSON.stringify(pack)};
    const [fileA,fileB] = ${JSON.stringify([fileA,fileB])};
    const makeView = scrollTop => ({scrollTop,scrollLeft:0,position:{lineNumber:1,column:1},selection:{startLineNumber:1,startColumn:1,endLineNumber:1,endColumn:1}});
    const sprint = index => ({sprintId:'sprint',packId:pack.id,packVersion:pack.version,topics:['http'],startLevel:1,budgetMinutes:45,elapsedMs:0,status:'ACTIVE',activeAttemptId:'attempt-'+index,
      attempts:[{attemptId:'attempt-'+index,taskId:['get-item','create-item'][index],sessionId:'session-'+index,
      startedAt:'2026-11-30T00:00:00Z',outcome:'IN_PROGRESS',runs:[],help:false,selfAssessment:null}],recommendation:{taskId:['create-item','get-item'][index],reason:'AVAILABLE_IN_SELECTED_TOPICS'},requests:[]});
    const make = (id,index,sidebarTab,bottomTab,file) => ({id,name:id,directory:'/fixture',projectFile:'/fixture/'+id+'.paircoding.json',exercisePath:'/fixture/'+id+'/'+index,locale:id==='ordinary'?'en':'pl',
      workspace:{openTabs:[file],activePath:file,sidebarTab,bottomTab,editorViews:{[file]:makeView(index+7)}} ,...(id==='sprint'?{sprint:sprint(index)}:{})});
    const ordinary = make('ordinary',0,'chat','report',fileA), start = make('sprint',0,'task','console',fileA), next = make('sprint',1,'files','report',fileB);
    let state={...base,transportMode:'LIVE_BACKEND',locale:'en',durableProject:null,isOffline:false,workspaceVersion:0,
      activePath:'',pendingPaths:[],taskReadError:null,connectionError:null,storageError:null};
    const listeners=new Set(), writes=[];
    function publish(patch){state={...state,...patch};for(const listener of listeners)listener(state);}
    function confirm(project){publish({durableProject:project,locale:project.locale,activePath:project.workspace.activePath,workspaceVersion:0,coachSessionLifecycle:'READY',isOffline:false});}
    let finish=null, holdNext=false, rejectNext=false, closeCalls=0, holdClose=false, finishClose=null, folderUnavailable=false;
    let releaseFolderRead, releaseOldReport, reportListAttempts=0, vetoCalls=0, releaseOutcome, checks=0;
    const realDateNow=Date.now;
    globalThis.workspaceClient={transportMode:'LIVE_BACKEND',getState:()=>state,onStateChanged:cb=>{listeners.add(cb);return()=>listeners.delete(cb);},
      openDurableProject:async path=>{
        if(path.endsWith('/unavailable.paircoding.json'))return false;
        if(path.endsWith('/slow.paircoding.json')){
          // A WebSocket snapshot can replace the project before the HTTP response.
          confirm({...ordinary,id:'slow',name:'slow',projectFile:path});
          await new Promise(resolve=>{globalThis.releaseOpen=resolve;});
          return true;
        }
        confirm(ordinary);
        return true;
      },
      createDurableProject:async (path,name)=>{globalThis.creationAttempts.push([path,name]);return false;},
      listFolders:async path=>{
        if(path==='/fixture/exercise')return {path,parent:'/fixture',directories:[],projectFiles:[]};
        if(path==='/delayed-missing')await new Promise(resolve=>{releaseFolderRead=resolve;});
        if(path==='/missing' || path==='/delayed-missing')throw Error('Missing fixture folder.');
        if(path==='/fixture' && folderUnavailable)throw Error('This folder is no longer available.');
        return {path:'/fixture',parent:null,directories:[],projectFiles:[
          {name:'unavailable.paircoding.json',path:'/fixture/unavailable.paircoding.json'},
          {name:'slow.paircoding.json',path:'/fixture/slow.paircoding.json'}]};
      },
      listProjectFiles:async()=>({path:'/fixture',parent:null,directories:[]}),
      closeDurableProject:async()=>{
        closeCalls++;
        if(holdClose){holdClose=false;return new Promise(resolve=>{finishClose=resolve;});}
        publish({durableProject:null,workspaceVersion:0,coachSessionLifecycle:undefined,activePath:''});return true;
      },
      sendWindowState:()=>{},getEditorLanguageBinding:()=>null,triggerVeto:()=>{vetoCalls++;},
      setLocale:async locale=>{publish({locale});return true;},
      reconcileRuntimeMutation:async()=>{
        checks++;
        const ok=await new Promise(resolve=>{releaseOutcome=resolve;});
        publish({runtime:{...base.runtime,reconciliationRequired:!ok,error:ok?null:'Still waiting for the result.'}});
        return ok;
      },
      getReportHistoryScope:()=>state.isOffline?null:state.durableProject?.exercisePath??null,
      listReports:async()=>{
        if(++reportListAttempts===1)throw Error('Report list temporarily unavailable.');
        return ['old-session','newer-session','unavailable-session'].map(sessionId=>({sessionId,reportId:sessionId,status:'READY',generatedAt:null}));
      },
      readReport:async sessionId=>{
        if(sessionId==='old-session')await new Promise(resolve=>{releaseOldReport=resolve;});
        if(sessionId==='unavailable-session')throw Error('Saved report unavailable.');
        return {status:'READY',markdown:sessionId==='old-session'?'# Older report content':'# Newer report content'};
      },
      readSprint:async()=>({pack,sprint:state.durableProject.sprint}),
      saveProjectWorkspace:metadata=>{writes.push({project:state.durableProject.id,exercise:state.durableProject.exercisePath,offline:state.isOffline,metadata});
        if(rejectNext){rejectNext=false;return Promise.resolve(false);}
        if(!holdNext)return Promise.resolve(true);holdNext=false;return new Promise(resolve=>{finish=resolve;});},
      selectFile:file=>publish({activePath:file}),updateFileContent:()=>{throw Error('view metadata must never write source');}};
    const root=createRoot(document.getElementById('root'));
    let staleEditor;
    globalThis.workspaceFixture={
      mount:()=>act(async()=>{window.localStorage.setItem('paircoach:recent-projects:v1',JSON.stringify([{name:'ordinary',projectFile:ordinary.projectFile}]));root.render(React.createElement(App));}),
      start:()=>act(async()=>confirm(start)),next:()=>act(async()=>confirm(next)),
      setFolderUnavailable:value=>{folderUnavailable=value;},
      setKeyTime:time=>{Date.now=time===undefined?realDateNow:()=>time;},vetoCalls:()=>vetoCalls,
      finishFolderRead:()=>act(async()=>{releaseFolderRead();}),
      finishOldReport:()=>act(async()=>{releaseOldReport();}),
      uncertain:()=>act(async()=>publish({runtime:{...base.runtime,reconciliationRequired:true}})),
      checks:()=>checks,
      resolve:ok=>act(async()=>{releaseOutcome(ok);}),
      hold:()=>{holdNext=true;},reject:()=>{rejectNext=true;},closeCalls:()=>closeCalls,release:()=>act(async()=>{finish(true);}),
      holdClose:()=>{holdClose=true;},releaseClose:()=>act(async()=>{finishClose(false);}),
      offline:()=>act(async()=>publish({isOffline:true,workspaceVersion:0,files:[]})),
      reconnectAndRelease:()=>act(async()=>{publish({isOffline:false,workspaceVersion:1,files:base.files});finish(true);}),
      replaceInventory:hasFile=>act(async()=>publish({activePath:'',workspaceVersion:2,files:[
        {path:'package',kind:'DIRECTORY',version:1,content:''},
        ...(hasFile ? [{path:'package/main.java',kind:'FILE',version:1,content:'class Main {}'}] : [])
      ]})),
      retainEditor:()=>{staleEditor=globalThis.workspaceEditor.onEditorViewChange;},
      selectTab:i=>act(async()=>globalThis.workspaceEditor.onSelectTab([fileA,fileB][i])),
      closeTab:i=>act(async()=>globalThis.workspaceEditor.onCloseTab([fileA,fileB][i])),
      lateEditor:scroll=>act(async()=>staleEditor(fileB,makeView(scroll))),
      editor:scroll=>act(async()=>globalThis.workspaceEditor.onEditorViewChange(fileB,makeView(scroll))),
      writes:()=>writes,
      click:selector=>act(async()=>{const node=document.querySelector(selector);if(!node)throw Error(selector);node.click();})};
  `;
  await fs.writeFile(path.join(temp,'fixture.jsx'),fixture);
  await fs.writeFile(path.join(temp,'index.html'),'<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="./fixture.jsx"></script>');
  server = await createServer({configFile:false, cacheDir:path.join(temp,'vite'),
    esbuild:{jsx:'automatic'}, server:{host:'127.0.0.1',port:0,watch:null,ws:false,hmr:false},
    optimizeDeps:{noDiscovery:true,include:['react','react/jsx-runtime','react/jsx-dev-runtime','react-dom','react-dom/client','lucide-react','ajv/dist/2020.js','ajv-formats']},
    plugins:[{name:'workspace-app-ports',enforce:'pre',resolveId(source) {
      if (source.endsWith('/services/PairCoachClient')) return '\0workspace-fixture:client';
      if (source.endsWith('/components/EditorPanel')) return '\0workspace-fixture:editor';
    },load(id) {
      if (id === '\0workspace-fixture:client') return 'export const client=new Proxy({}, {get:(_,name)=>globalThis.workspaceClient[name]});';
      if (id === '\0workspace-fixture:editor') return 'export function EditorPanel(props){globalThis.workspaceEditor=props;return null;}';
    }}]});
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const fixturePath = path.relative(process.cwd(),temp).split(path.sep).join('/');
  browser = await chromium.launch({headless:true,env:{...process.env,TMPDIR:'target'},
    executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  const browserContext = await browser.newContext();
  await browserContext.route(/^https?:/,route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await browserContext.newPage();
  const errors:string[]=[];
  page.on('pageerror', error => errors.push(error.message));
  const coverage = process.env.NODE_V8_COVERAGE;
  if (coverage) await page.coverage.startJSCoverage();
  await page.goto(`${origin}/${fixturePath}/index.html`);
  await page.waitForFunction('typeof workspaceFixture === "object"', null, {timeout: 10_000});
  await page.evaluate('workspaceFixture.mount()');
  const run = (code: string) => page.evaluate(code);
  const writes = () => run('workspaceFixture.writes()') as Promise<{project:string;exercise:string;offline:boolean;metadata:ProjectWorkspace}[]>;
  const settle = () => page.waitForTimeout(440);
  const openProject = page.getByRole('button', { name: /^(Open project|Otwórz projekt)$/ });
  await openProject.click();
  const picker = page.getByRole('dialog');
  const pathInput = picker.getByRole('textbox', { name: /Current folder|Bieżący folder/ });
  const projectFile = picker.getByRole('button', { name: /unavailable.paircoding.json/ });
  await expect(pathInput).toHaveValue('/fixture');
  await expect(picker).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(picker.getByRole('button', { name: /^(Cancel|Anuluj)$/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(pathInput).toBeFocused();
  await pathInput.fill('/delayed-missing');
  await page.keyboard.press('Enter');
  await expect(pathInput).toBeDisabled();
  await expect(picker).toBeFocused({timeout:1500});
  await page.keyboard.press('Tab');
  await expect(picker.getByRole('button', { name: /^(Cancel|Anuluj)$/ })).toBeFocused();
  const firstEscape = Date.now();
  await run(`workspaceFixture.setKeyTime(${firstEscape})`);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(openProject).toBeFocused();
  await run('workspaceFixture.finishFolderRead()');
  await openProject.click();
  await expect(pathInput).toHaveValue('/fixture');
  await pathInput.fill('/fixture/exercise');
  await pathInput.press('Enter');
  const guidance = picker.getByText(/\.paircoding\.json.*(?:Open folder|Otwórz folder)/);
  await expect(guidance).toBeVisible({timeout:2000});
  await expect(projectFile).toHaveCount(0);
  await pathInput.fill('/missing');
  await expect(guidance).toHaveCount(0);
  await pathInput.press('Enter');
  await expect(picker.getByRole('alert')).toContainText('Missing fixture folder.');
  await expect(guidance).toHaveCount(0);
  await picker.getByRole('button',{name:/^(Up one level|One level up|Poziom wyżej)$/}).click();
  await expect(pathInput).toHaveValue('/fixture');
  await pathInput.fill('/missing');
  await expect(projectFile).toBeDisabled();
  await pathInput.press('Enter');
  await expect(picker.getByRole('alert')).toContainText('Missing fixture folder.');
  await expect(projectFile).toBeDisabled();
  await pathInput.fill('/fixture');
  await expect(projectFile).toBeEnabled();
  await run('workspaceFixture.setFolderUnavailable(true)');
  await pathInput.press('Enter');
  await expect(picker.getByRole('alert')).toContainText('This folder is no longer available.');
  await expect(projectFile).toBeDisabled();
  await run('workspaceFixture.setFolderUnavailable(false)');
  await pathInput.press('Enter');
  await expect(projectFile).toBeEnabled();
  await expect(picker.getByRole('alert')).toHaveCount(0);
  await projectFile.click();
  await expect(picker.getByRole('alert')).toBeVisible();
  await expect(picker.getByRole('alert')).not.toContainText('Missing fixture folder.');
  await pathInput.fill('/missing');
  await pathInput.press('Enter');
  await expect(picker.getByRole('alert')).toContainText('Missing fixture folder.');
  await pathInput.fill('/fixture');
  await pathInput.press('Enter');
  await expect(projectFile).toBeEnabled();
  await expect(picker.getByRole('alert')).toHaveCount(0);
  await run(`workspaceFixture.setKeyTime(${firstEscape + 200})`);
  await pathInput.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(openProject).toBeFocused();
  assert.equal(await run('workspaceFixture.vetoCalls()'),0,'Escape in two different dialogs is not a double Escape');
  await run('globalThis.creationAttempts=[]');
  await page.getByRole('button',{name:/^(Create project|Utwórz projekt)$/}).click();
  await expect(pathInput).toHaveValue('/fixture');
  const projectName=picker.getByRole('textbox',{name:/Project name|Nazwa projektu/});
  const create=picker.getByRole('button',{name:/^(Create project|Utwórz projekt)$/});
  await projectName.fill('   ');
  await expect(create).toBeDisabled();
  await projectName.press('Enter');
  assert.deepEqual(await run('globalThis.creationAttempts'),[]);
  await projectName.fill('Arrays');
  await create.click();
  await expect(picker.getByRole('alert')).toBeVisible();
  assert.deepEqual(await run('globalThis.creationAttempts'),[['/fixture','Arrays']]);
  await projectName.fill('Arrays 2');
  await pathInput.fill('/unverified');
  await projectName.press('Enter');
  assert.deepEqual(await run('globalThis.creationAttempts'),[['/fixture','Arrays']]);
  await pathInput.fill('/fixture');
  await projectName.press('Enter');
  await expect.poll(() => run('globalThis.creationAttempts'),{timeout:2000})
    .toEqual([['/fixture','Arrays'],['/fixture','Arrays 2']]);
  await expect(projectName).toHaveValue('Arrays 2');
  await picker.getByRole('button',{name:/^(Cancel|Anuluj)$/}).click();
  await expect(picker).toHaveCount(0);
  await openProject.focus();
  await run(`workspaceFixture.setKeyTime(${firstEscape + 300})`);
  await page.keyboard.press('Escape');
  assert.equal(await run('workspaceFixture.vetoCalls()'),0,'closing the picker does not start a veto outside it');
  await run(`workspaceFixture.setKeyTime(${firstEscape + 400})`);
  await page.keyboard.press('Escape');
  assert.equal(await run('workspaceFixture.vetoCalls()'),1,'double Escape outside a dialog still sends VETO');
  await run('workspaceFixture.setKeyTime()');
  await run(`workspaceFixture.click('button[title="/fixture/ordinary.paircoding.json"]')`);
  await expect(page.locator('#sidebar-tab-chat')).toHaveAttribute('aria-selected','true');
  await expect.poll(() => run('document.documentElement.lang')).toBe('en');
  await expect.poll(async () => (await writes()).at(-1)?.metadata).toMatchObject({openTabs:[fileA],activePath:fileA,sidebarTab:'chat',bottomTab:'report'});
  await page.getByRole('button',{name:'Interface and coach language: EN'}).click();
  await expect.poll(() => run('document.documentElement.lang')).toBe('pl');
  await page.getByRole('button',{name:'Język interfejsu i trenera: PL'}).click();
  await expect.poll(() => run('document.documentElement.lang')).toBe('en');
  await run('workspaceFixture.selectTab(1)');
  assert.deepEqual(await run('workspaceEditor.openTabs'),[fileA,fileB],'immediate client publication cannot duplicate the selected tab');
  await run('workspaceFixture.closeTab(1)');
  assert.deepEqual(await run('workspaceEditor.openTabs'),[fileA]);
  assert.equal(await run('workspaceEditor.activePath'),fileA);
  await run('workspaceFixture.closeTab(0)');
  assert.equal(await run('workspaceEditor.activePath'),fileB,'closing the last open tab should not immediately select that same file again');
  await run('workspaceFixture.selectTab(0)');
  await run('workspaceFixture.closeTab(1)');
  assert.deepEqual(await run('workspaceEditor.openTabs'),[fileA],'closing a background file leaves the current editor intact');
  const history = page.getByRole('region', { name: 'Session reports', exact: true });
  const refresh = history.getByRole('button', { name: 'Refresh list', exact: true });
  const reports = history.getByRole('combobox', { name: 'Previous reports', exact: true });
  await refresh.click();
  await expect(history.getByRole('alert')).toContainText('Report list temporarily unavailable.');
  await refresh.click();
  await expect(history.getByRole('alert')).toHaveCount(0);
  await expect(reports.locator('option')).toHaveCount(4);
  await reports.selectOption('old-session');
  await expect(history.getByRole('status')).toHaveText('Loading report…');
  await reports.selectOption('newer-session');
  await expect(history.getByRole('heading', { name: 'Newer report content', exact: true })).toBeVisible();
  await run('workspaceFixture.finishOldReport()');
  await expect(history.getByRole('heading', { name: 'Newer report content', exact: true })).toBeVisible();
  await expect(history.getByRole('heading', { name: 'Older report content', exact: true })).toHaveCount(0);
  await reports.selectOption('unavailable-session');
  await expect(history.getByRole('alert')).toContainText('Saved report unavailable.');
  await expect(history.getByRole('heading', { name: 'Newer report content', exact: true })).toHaveCount(0);
  await reports.selectOption('');
  await expect(history.getByRole('alert')).toHaveCount(0);
  await expect(history.getByRole('heading', { name: 'Current report', exact: true })).toBeVisible();
  await run('workspaceFixture.uncertain()');
  await run('workspaceFixture.click("#sidebar-tab-environment")');
  const environment = page.locator('#project-environment-panel');
  const check = {name:'Check operation outcome',exact:true};
  const checkHere = environment.getByRole('button',check);
  assert.equal(await checkHere.count(),1,'the Run reason directs the student here to resolve an uncertain outcome');
  await checkHere.click();
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await expect(page.getByRole('button',{name:'Checking outcome…'})).toBeDisabled();
  assert.equal(await run('workspaceFixture.checks()'),1);
  await run('workspaceFixture.resolve(false)');
  await run('workspaceFixture.click("#sidebar-tab-environment")');
  await expect(environment).toContainText('Still waiting for the result.');
  await checkHere.click();
  await run('workspaceFixture.resolve(true)');
  await expect(checkHere).toHaveCount(0);
  await expect(environment).toContainText('Operation outcome confirmed.');
  assert.equal(await run('workspaceFixture.checks()'),2);
  await run('workspaceFixture.uncertain()');
  await expect(environment).not.toContainText('Operation outcome confirmed.');
  await expect(checkHere).toBeEnabled();
  await checkHere.click();
  await run('workspaceFixture.resolve(true)');
  await expect(checkHere).toHaveCount(0);
  await run('workspaceFixture.start()');
  await expect(page.locator('#sidebar-tab-task')).toHaveAttribute('aria-selected','true');
  await expect.poll(async () => (await writes()).at(-1)?.exercise).toBe('/fixture/sprint/0');

  // Hold an admitted request and queue another old view behind it before moving exercises.
  const before = (await writes()).length;
  await run('workspaceFixture.hold()');
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await expect.poll(async () => (await writes()).length).toBe(before+1);
  await run('workspaceFixture.click("#sidebar-tab-chat")');
  const taskDraft = page.locator('aside textarea.pc-message-content');
  await taskDraft.fill('/zadanie Zmień tylko pierwsze ćwiczenie');
  await run('workspaceFixture.click("#sidebar-tab-task")');
  await run('workspaceFixture.click("#sidebar-tab-chat")');
  await expect(taskDraft).toHaveValue('/zadanie Zmień tylko pierwsze ćwiczenie');
  await settle();
  await run('workspaceFixture.retainEditor()');
  await run('workspaceFixture.next()');
  await expect(page.locator('#sidebar-tab-task')).toHaveAttribute('aria-selected','true');
  await expect.poll(() => run('document.documentElement.lang')).toBe('pl');
  await run('workspaceFixture.lateEditor(999)');
  await run('workspaceFixture.release()');
  await expect.poll(async () => (await writes()).at(-1)?.exercise).toBe('/fixture/sprint/1');
  const sprintWrites = (await writes()).slice(before);
  assert.equal(sprintWrites.filter(write => write.exercise==='/fixture/sprint/0').length,1,'old queued metadata never hits port');
  assert.ok(sprintWrites.filter(write => write.exercise==='/fixture/sprint/1').every(write =>
    write.metadata.activePath===fileB && write.metadata.sidebarTab==='task' && write.metadata.bottomTab==='report' && write.metadata.editorViews?.[fileB].scrollTop===8));

  // Old metadata already queued behind a real in-flight request must not drain on reconnect.
  const beforeOffline = (await writes()).length;
  await run('workspaceFixture.hold()');
  await run('workspaceFixture.click("#sidebar-tab-chat")');
  assert.equal(await taskDraft.inputValue(), '', 'an unsent task edit must never follow the learner into the next exercise');
  await expect.poll(async () => (await writes()).length).toBe(beforeOffline+1);
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await settle();
  await run('workspaceFixture.click("#sidebar-tab-task")'); // this second stale timer has not fired
  await run('workspaceFixture.offline()');
  const count = (await writes()).length;
  await settle();
  assert.equal((await writes()).length,count);
  assert.deepEqual(await run('workspaceEditor.openTabs'),[fileB]);
  await run('workspaceFixture.reconnectAndRelease()');
  // The queued 'files' view predates both the offline boundary and a newer local panel choice.
  await run('workspaceFixture.editor(27)');
  await expect.poll(async () => (await writes()).at(-1)?.metadata.editorViews?.[fileB].scrollTop).toBe(27);
  assert.ok((await writes()).every(write => !write.offline));
  assert.ok((await writes()).slice(count).every(write => write.metadata.sidebarTab==='task'),'pre-offline queued files view must not be written after reconnect');
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await expect.poll(async () => (await writes()).at(-1)?.metadata.sidebarTab).toBe('files');
  await run('workspaceFixture.reject()');
  const close = page.getByRole('button',{name:'Zamknij projekt',exact:true});
  await close.click();
  await expect(page.getByRole('alert')).toContainText('Zapis projektu niepotwierdzony');
  assert.equal(await run('workspaceFixture.closeCalls()'),0,'no project transition on unconfirmed metadata save');
  assert.deepEqual(await run('workspaceEditor.openTabs'),[fileB]);
  await run('workspaceFixture.replaceInventory(false)');
  assert.deepEqual(await run('workspaceEditor.openTabs'),[],'directories do not become editor tabs');
  await run('workspaceFixture.replaceInventory(true)');
  assert.deepEqual(await run('workspaceEditor.openTabs'),['package/main.java']);
  await run('workspaceFixture.holdClose()');
  await close.click();
  await expect.poll(() => run('workspaceFixture.closeCalls()')).toBe(1);
  await run('workspaceFixture.start()');
  await run('workspaceFixture.releaseClose()');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await openProject.click({timeout:3000});
  await picker.getByRole('button',{name:/slow.paircoding.json/}).click();
  await expect(page.locator('#sidebar-tab-chat')).toHaveAttribute('aria-selected','true');
  await run('globalThis.releaseOpen()');
  await expect(picker).toHaveCount(0,{timeout:2000});
  await run('workspaceFixture.click("#sidebar-tab-files")');
  await expect(openProject).toBeEnabled();
  await expect(page.locator('strong[title="/fixture/slow.paircoding.json"]')).toBeVisible();
  assert.deepEqual(errors,[]);
  if (coverage) {
    const scripts = await saveChromiumSourceCoverage(page, origin, temp, coverage);
    const app = scripts.find(script => script.url.endsWith('/src/App.tsx.js'));
    assert.ok(app, 'expected Vite source coverage for App.tsx');
    assert.ok(app.functions.some(fn => fn.functionName === 'App' && fn.ranges[0].count > 0));
    assert.ok(app.functions.some(fn => fn.functionName === 'handleOpenFinish' && fn.ranges[0].count === 0));
    const pickerSource = scripts.find(script => script.url.endsWith('/src/components/FolderPicker.tsx.js'));
    for (const name of ['browse', 'choose']) {
      assert.ok(pickerSource?.functions.some(fn => fn.functionName === name && fn.ranges[0].count > 0),
        `FolderPicker ${name} ran in Chromium`);
    }
    const historySource = scripts.find(script => script.url.endsWith('/src/components/ReportHistory.tsx.js'));
    for (const name of ['refresh', 'select']) {
      assert.ok(historySource?.functions.some(fn => fn.functionName === name && fn.ranges[0].count > 0),
        `ReportHistory ${name} ran in Chromium`);
    }
  }
});
