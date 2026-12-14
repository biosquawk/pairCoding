/** Real browser DOM reconciliation of App/SprintPanel/SessionPanel on loopback.
 * Only transport and Monaco are replaced; NOT live HTTP/Docker/AI evidence. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer, type ViteDevServer} from 'vite';
import {compile} from '@tailwindcss/node';
import {Scanner} from '@tailwindcss/oxide';
import {chromium,expect,type Browser} from '@playwright/test';
import {MockBackendSimulator} from '../../src/services/simulator';
import {readLearningPack} from '../../src/server/sprint/LearningPack';
import {saveChromiumSourceCoverage} from '../qa/e2e/browser-source-coverage';

test('App keeps one current sprint and Next action across repeated task/environment/chat switches', {timeout:60_000}, async t => {
  await fs.mkdir(path.resolve('target'),{recursive:true});
  const tmp=await fs.mkdtemp(path.resolve('target/app-panels-'));
  let server: ViteDevServer | undefined;
  let browser: Browser | undefined;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally { await fs.rm(tmp, { recursive: true, force: true }); }
    }
  });
  // Compile the real product stylesheet without touching the served dist.
  const css=await compile(await fs.readFile('src/index.css','utf8'),{base:process.cwd(),onDependency:()=>{}});
  const candidates=new Scanner({sources:[{base:path.resolve('src'),pattern:'**/*.{ts,tsx}',negated:false}]}).scan();
  await fs.writeFile(path.join(tmp,'App.css'),css.build(candidates));
  const pack=readLearningPack(), ids=['get-item','create-item','update-item'];
  const javaPack=readLearningPack(path.resolve('learning-packs/java-concurrency'));
  const simulated=new MockBackendSimulator().getFullState();
  const initial={...simulated,transportMode:'LIVE_BACKEND',coachSessionLifecycle:'READY',locale:'pl',
    pendingPaths:[],taskReadError:null,connectionError:null,storageError:null,chatEntries:[],workspaceVersion:1,
    files:simulated.files.map(file=>file.path===simulated.scenario.taskFilePath
      ? {...file,content:'# Long task\n\n'+Array.from({length:100},(_,i)=>'Task paragraph '+i+' with instructions.').join('\n\n')} : file),
    projectSettings:{...simulated.projectSettings,aiConsent:false}};
  await fs.writeFile(path.join(tmp,'fixture.js'),`
    import React,{act} from 'react';
    import {createRoot} from 'react-dom/client';
    import App from '/src/App';
    globalThis.IS_REACT_ACT_ENVIRONMENT=true;
    const pack=${JSON.stringify(pack)},ids=${JSON.stringify(ids)};
    let taskIndex=0,smallView=null,exampleCalls=0;
    const view=()=>smallView??({pack,sprint:{sprintId:'sprint',packId:pack.id,packVersion:pack.version,topics:['http'],
      startLevel:1,budgetMinutes:45,elapsedMs:0,status:'ACTIVE',activeAttemptId:'attempt-'+taskIndex,
      attempts:[{attemptId:'attempt-'+taskIndex,taskId:ids[taskIndex],sessionId:'session-'+taskIndex,
        startedAt:'2026-11-15T00:00:00Z',outcome:'IN_PROGRESS',runs:[],help:false,selfAssessment:null}],
      recommendation:{taskId:ids[(taskIndex+1)%ids.length],reason:'AVAILABLE_IN_SELECTED_TOPICS'},requests:[]}});
    let state={...${JSON.stringify(initial)},durableProject:{id:'project',name:'Fixture',
      projectFile:'/fixture/project.paircoding.json',exercisePath:'/fixture/'+ids[0],
      workspace:{openTabs:[],activePath:null,sidebarTab:'task',bottomTab:'console'},sprint:view().sprint}};
    const listeners=new Set(),actions=[],messages=[],requestedFolders=[];
    let settingsGate, resolveSettings, rejectSettings=false;
    const notify=()=>{for(const listener of listeners)listener(state);};
    const publish=()=>{state={...state,durableProject:{...state.durableProject,
      exercisePath:'/fixture/'+ids[taskIndex],sprint:view().sprint,workspace:{...state.durableProject.workspace,sidebarTab:'files'}}};for(const listener of listeners)listener(state);};
    globalThis.__appPanelsClient={transportMode:'LIVE_BACKEND',getState:()=>state,
      onStateChanged:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},
      readSprint:async()=>view(),sprintAction:async kind=>{
        if(smallView){if(kind!=='example')throw Error('Only one controlled example is allowed');exampleCalls++;return view();}
        actions.push(kind+':'+ids[taskIndex]);
        taskIndex=(taskIndex+1)%ids.length;publish();return view();},
      updateProjectSettings:async settings=>{
        await settingsGate;
        if(rejectSettings)return false;
        state={...state,projectSettings:settings,workspaceVersion:state.workspaceVersion+1};notify();return true;},
      openProject:async root=>{requestedFolders.push(root);return false;},
      selectFile:path=>{state={...state,activePath:path};notify();},
      sendChatMessage:async message=>{messages.push(message);return true;},
      saveProjectWorkspace:async()=>true,sendWindowState:()=>{},getEditorLanguageBinding:()=>null,getReportHistoryScope:()=>null};
    const root=createRoot(document.getElementById('root'));
    globalThis.__appPanels={
      coachFailure:failed=>{state={...state,aiStatus:failed?'FAILED':'READY',aiStatusReason:failed?'ANALYSIS_TIMEOUT':undefined,
        coachFailure:failed?{code:'COACH_CODEX_TIMEOUT'}:undefined};notify();},
      failedRun:()=>{state={...state,activeRun:{status:'FAILED',runId:'failed',testOutcome:'FAILED',logs:[]}};notify();},
      render:()=>act(async()=>root.render(React.createElement(App))),
      click:selector=>act(async()=>{
        const nodes=document.querySelectorAll(selector);
        if(nodes.length!==1)throw Error('Expected unique control '+selector+', got '+nodes.length);
        nodes[0].click();
      }),
      next:()=>act(async()=>{
        const nodes=[...document.querySelectorAll('#sidebar-panel-task button')].filter(b=>b.textContent==='Dalej');
        if(nodes.length!==1)throw Error('Expected unique Next, got '+nodes.length);
        nodes[0].click();
      }),
      otherProject:()=>act(async()=>{
        taskIndex=1; // Change view but retain exercisePath/sprint references: project key must remount cache.
        state={...state,durableProject:{...state.durableProject,id:'other-project',workspace:{...state.durableProject.workspace,sidebarTab:'task'}}};
        for(const listener of listeners)listener(state);
      }),
      returnA:()=>act(async()=>{taskIndex=0;publish();}),
      smallViewport:()=>{globalThis.IS_REACT_ACT_ENVIRONMENT=true;return act(async()=>{
        const pack=${JSON.stringify(javaPack)},task=pack.tasks.find(t=>t.id==='03-completable-combine'),old=view().sprint;
        smallView={pack,sprint:{...old,topics:pack.topics.map(t=>t.id),activeAttemptId:'small',
          attempts:[{...old.attempts[0],attemptId:'small',taskId:task.id}]}};
        state={...state,aiStatus:'OFF',sessionStatus:'RUNNING',projectSettings:{...state.projectSettings,aiConsent:false},
          durableProject:{...state.durableProject,exercisePath:'/fixture/'+task.id,sprint:smallView.sprint}};notify();
      });},
      example:()=>act(async()=>{
        const nodes=[...document.querySelectorAll('.pc-sprint button')].filter(b=>b.textContent==='Przykład');
        if(nodes.length!==1)throw Error('Expected unique Example, got '+nodes.length);
        nodes[0].click();
      }),
      exampleCalls:()=>exampleCalls,
      sprintStatus:status=>act(async()=>{
        smallView={...smallView,sprint:{...smallView.sprint,status}};
        state={...state,durableProject:{...state.durableProject,sprint:smallView.sprint}};notify();
      }),
      differentAttempt:()=>act(async()=>{
        const old=smallView.sprint;
        smallView={...smallView,sprint:{...old,activeAttemptId:'another',attempts:[{...old.attempts[0],attemptId:'another'}]}};
        state={...state,durableProject:{...state.durableProject,sprint:smallView.sprint}};notify();
      }),
      clearChat:()=>act(async()=>{state={...state,chatEntries:[]};notify();}),
      post: (sender,message)=>act(async()=>{
        state={...state,chatEntries:[...state.chatEntries,{id:message,sender,message,timestamp:2}]};
        notify();
      }),
      addCoachReply:()=>act(async()=>{
        state={...state,chatEntries:[...state.chatEntries,
          {id:'new-coach-reply',sender:'COACH',message:'Read this after the earlier answer', timestamp:1}]};
        notify();
      }),
      longChat:()=>act(async()=>{state={...state,chatEntries:Array.from({length:40},(_,i)=>({
        id:'scroll-'+i,sender:'COACH',message:'Long chat message '+i+'\\n'+('Current task context. '.repeat(20)),timestamp:0}))};notify();}),
      browserEvents:()=>{globalThis.IS_REACT_ACT_ENVIRONMENT=false;},
      connection:(isOffline,aiConsent)=>{
        state={...state,isOffline,projectSettings:{...state.projectSettings,aiConsent}};notify();
      },
      holdSettings:()=>{settingsGate=new Promise(resolve=>{resolveSettings=resolve;});},
      refuseSettings:()=>{rejectSettings=true;},
      requestedFolders:()=>requestedFolders,
      confirmSettings:()=>{resolveSettings();settingsGate=undefined;},
      unread:()=>{state={...state,chatEntries:[{id:'automatic',sender:'COACH',message:'Fixture automatic hint',timestamp:0}]};notify();},
      state:()=>({activePath:state.activePath,files:state.files.map(f=>f.path),aiConsent:state.projectSettings.aiConsent,
        workspaceVersion:state.workspaceVersion,messages:[...messages]}),
      snapshot:()=>({taskId:ids[taskIndex],actions:[...actions],
        panels:[...document.querySelectorAll('section[aria-label="Sprint nauki"]')].map(p=>({
          title:p.querySelector('strong')?.textContent,text:p.textContent,
          visible:p.getClientRects().length>0&&!p.closest('[hidden]')})),
        next:[...document.querySelectorAll('#sidebar-panel-task button')].filter(b=>b.textContent==='Dalej').length}),
      close:()=>{globalThis.IS_REACT_ACT_ENVIRONMENT=true;return act(async()=>root.unmount());}
    };
  `);
  server = await createServer({
    configFile: false, cacheDir: path.join(tmp, 'vite'), esbuild: { jsx: 'automatic' },
    server: { host: '127.0.0.1', port: 0, watch: null, ws: false, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [
      'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client',
      'lucide-react', 'ajv/dist/2020.js', 'ajv-formats',
    ] },
    plugins: [{
      name: 'isolated-app-ports', enforce: 'pre',
      resolveId(source) {
        if (source.endsWith('/services/PairCoachClient')) return '\0app-panels:client';
        if (source.endsWith('/components/EditorPanel')) return '\0app-panels:editor';
      },
      load(id) {
        if (id === '\0app-panels:client') return 'export const client=new Proxy({}, {get:(_,name)=>globalThis.__appPanelsClient[name]});';
        if (id === '\0app-panels:editor') return 'export const EditorPanel=()=>null;';
      },
    }],
  });
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const fixturePath = path.relative(process.cwd(), tmp).split(path.sep).join('/');
  // Chromium's Unix singleton socket must fit even when the checkout/TMPDIR is long.
  browser=await chromium.launch({headless:true,env:{...process.env,TMPDIR:'target'},
    executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  const context=await browser.newContext();
  const external:string[]=[],errors:string[]=[];
  await context.route(/^https?:/,route=>{
    if (new URL(route.request().url()).origin === origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  const page=await context.newPage();
  const fixtureUrl = `${origin}/${fixturePath}/index.html`;
  // Only serve the test document here, so Vite keeps the source maps without injecting its dev client.
  await page.route(fixtureUrl, route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><head><link rel="stylesheet" href="App.css"></head><body><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>',
  }));
  const coverage = process.env.NODE_V8_COVERAGE;
  if (coverage) await page.coverage.startJSCoverage();
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(['error','warning'].includes(message.type()))errors.push(message.text());});
  // tsx/esbuild names nested evaluation callbacks with this identity helper.
  await page.addInitScript('globalThis.__name = (fn) => fn;');
  await page.addInitScript(()=>{
    (window as any).__scrollCalls=[];
    const original=Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView=function(options){
      (window as any).__scrollCalls.push({tag:this.tagName,options});
      return original.call(this,options);
    };
  });
  await page.setViewportSize({width:1440,height:900});
  await page.goto(fixtureUrl);
  await page.waitForFunction('typeof __appPanels === "object"');
  await page.evaluate(()=>(window as any).__appPanels.render());
  const snapshot=()=>page.evaluate(()=>(window as any).__appPanels.snapshot());
  const assertCurrent=async(stage:string)=>{
    const s=await snapshot();
    console.log(JSON.stringify({stage,sprints:s.panels.length,next:s.next,titles:s.panels.map((p:{title:string})=>p.title)}));
    assert.equal(s.panels.length,1,stage+': exactly one sprint in DOM, not a stale orphan');
    assert.equal(s.panels[0].visible,true,stage+': sprint is visible in selected task tab');
    assert.equal(s.next,1,stage+': exactly one Next, never first/nth');
    assert.equal(s.panels[0].title,pack.tasks.find(task=>task.id===s.taskId)!.title,stage+': current task');
    for(const old of ids.filter(id=>id!==s.taskId)) {
      assert.ok(!s.panels[0].text.includes(pack.tasks.find(task=>task.id===old)!.title),stage+': no stale task');
    }
    return s;
  };
  await assertCurrent('initial');
  // Real CSS + actual SessionPanel auto-scroll, not a scrollToTop workaround.
  const geometry=()=>page.evaluate(()=>{
    const panel=document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
    const rect=(e:Element)=>{const r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height};};
    const training=panel.querySelector('section[aria-label="Trening i trener"]')!;
    const sprint=panel.querySelector('section[aria-label="Sprint nauki"]');
    const ancestors=[];
    for(let node:HTMLElement|null=panel;node;node=node.parentElement)
      ancestors.push({tag:node.tagName,id:node.id,scrollTop:node.scrollTop,...rect(node)});
    return {panel:rect(panel),training:rect(training),sprint:sprint?rect(sprint):null,ancestors,
      scrollers:[...panel.querySelectorAll<HTMLElement>('*')].filter(e=>getComputedStyle(e).overflowY==='auto')
        .map(e=>({scrollTop:e.scrollTop,clientHeight:e.clientHeight,scrollHeight:e.scrollHeight,...rect(e)})),
      scrollCalls:(window as any).__scrollCalls};
  });
  const beforeChat=await geometry();
  await page.evaluate(()=>(window as any).__appPanels.longChat());
  await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-chat'));
  await expect.poll(async()=>{const g=await geometry();return g.scrollers.some(s=>s.scrollTop>100&&Math.abs(s.scrollTop+s.clientHeight-s.scrollHeight)<2);},
    {timeout:10000}).toBe(true);
  const afterScroll=await geometry();
  assert.ok(afterScroll.scrollCalls.some((call:any)=>call.options?.behavior==='smooth'),'actual chatBottom.scrollIntoView effect ran');
  const history=page.locator('#pc-chat-history');
  await history.evaluate(node=>{node.scrollTop=20; node.dispatchEvent(new Event('scroll'));});
  await page.evaluate(()=>(window as any).__appPanels.addCoachReply());
  const withReply=await geometry();
  assert.equal(withReply.scrollCalls.length,afterScroll.scrollCalls.length,'a new reply must not scroll away from an earlier explanation');
  assert.equal(await history.evaluate(node=>node.scrollTop),20);
  const unread=page.getByRole('button',{name:'Przejdź do nowej wiadomości'});
  await expect(unread).toBeVisible();
  await page.evaluate(()=>(window as any).__appPanels.click('button[aria-controls="pc-chat-history"]'));
  await expect.poll(()=>history.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop)).toBeLessThan(2);
  await expect(unread).toBeHidden();
  // The composer actions can reappear while the student message is scrolling into view.
  // A scroll event on the way down must not be mistaken for reading older messages.
  await history.evaluate(node=>{node.scrollTop=20; node.dispatchEvent(new Event('scroll'));});
  await page.evaluate(async()=>{
    const app=(window as any).__appPanels;
    await app.post('STUDENT','What is the next step?');
    const list=document.getElementById('pc-chat-history')!;
    // Sample an intermediate animation frame, before the reply arrives.
    list.scrollTop=120;
    list.dispatchEvent(new Event('scroll'));
    await app.post('COACH','Compare the two lists.');
  });
  await expect(history.getByText('Compare the two lists.')).toBeInViewport();
  await expect(unread).toBeHidden();
  await expect.poll(()=>history.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop)).toBeLessThan(2);
  await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-task'));
  const returnedTask=await geometry();
  console.log(JSON.stringify({stage:'chat-autoscroll-return-task',beforeChat,afterScroll,returnedTask}));
  for(const [name,r] of Object.entries({training:returnedTask.training,sprint:returnedTask.sprint})) {
    assert.ok(r&&r.height>0&&r.top>=returnedTask.panel.top-1&&r.bottom<=returnedTask.panel.bottom+1,
      name+' stays fully inside task viewport after chat autoscroll');
    for(const ancestor of returnedTask.ancestors)
      assert.ok(r.top>=ancestor.top-1&&r.bottom<=ancestor.bottom+1,name+' is not clipped by '+ancestor.tag+'#'+ancestor.id);
  }
  assert.ok(returnedTask.ancestors.every(a=>a.scrollTop===0),'chat must not scroll task panel or its ancestors');
  await expect(page.locator('#sidebar-tab-task')).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#sidebar-panel-files')).toBeHidden();
  // Negative/control: long markdown still scrolls, without moving fixed actions.
  await page.locator('#sidebar-panel-task').getByText('Task paragraph 99 with instructions.',{exact:true}).evaluate(e=>e.scrollIntoView());
  const afterTaskScroll=await geometry();
  console.log(JSON.stringify({stage:'task-scroll-controls-fixed',afterTaskScroll}));
  assert.ok(afterTaskScroll.scrollers.some(s=>s.scrollTop>100),'long task body remains scrollable');
  assert.deepEqual(afterTaskScroll.training,returnedTask.training,'task scrolling does not move training controls');
  assert.deepEqual(afterTaskScroll.sprint,returnedTask.sprint,'task scrolling does not move sprint actions');
  // End the long-chat geometry fixture before the existing unread-badge scenario.
  await page.evaluate(()=>(window as any).__appPanels.clearChat());
  for(let cycle=0;cycle<6;cycle++) {
    await page.evaluate(tab=>(window as any).__appPanels.click('#sidebar-tab-'+tab),cycle%2?'chat':'environment');
    const inactivePanels=(await snapshot()).panels.length;
    await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-task'));
    const current=await assertCurrent('return '+cycle);
    assert.equal(inactivePanels,0,'leaving task removes its sprint, including hidden orphan nodes');
    await page.evaluate(()=>(window as any).__appPanels.next());
    const updated=await assertCurrent('next '+cycle);
    assert.equal(updated.actions.at(-1),'next:'+current.taskId,'unique action addresses current task');
    assert.equal(updated.actions.length,cycle+1,'one click sends only one action');
  }
  await page.evaluate(()=>(window as any).__appPanels.otherProject());
  await assertCurrent('other project');
  // Real App + settings + FileTree + chat. Only transport/Monaco remain substituted.
  await page.evaluate(()=>(window as any).__appPanels.returnA());
  await assertCurrent('returned A for consent');
  // Reproduce the LIVE ordering: return-A -> files -> consent -> automatic unread -> files -> chat.
  await page.evaluate(()=>(window as any).__appPanels.browserEvents());
  await page.locator('#sidebar-tab-files').click();
  const before=await page.evaluate(()=>(window as any).__appPanels.state());
  const leaf=page.getByRole('button',{name:'Otwórz plik '+before.activePath,exact:true});
  await expect(leaf).toHaveCount(1);
  await leaf.click();
  const settingsButton=page.getByTitle('Ustawienia projektu (AI Consent, Task Mode, Profile)',{exact:true});
  const dialog=page.getByRole('dialog',{name:'Ustawienia Projektu i Trenera AI',exact:true});
  const consent=dialog.getByLabel('Zgoda na asystę Trenera AI (aiConsent)',{exact:true});
  await page.evaluate(()=>(window as any).__appPanels.connection(true,false));
  await settingsButton.click();
  await expect(dialog.getByRole('status')).toHaveText('Oczekiwanie na ustawienia z sesji…');
  await expect(consent).toHaveCount(0);
  await page.evaluate(()=>(window as any).__appPanels.connection(false,true));
  await expect(consent).toBeEnabled();
  await expect(dialog.getByRole('button',{name:'Ustawienia wykonania V2'})).toBeVisible();
  await expect(dialog.getByText('Jawny tryb developerskiej symulacji.')).toHaveCount(0);
  await expect(consent).toBeChecked();
  const cancelSettings = dialog.getByRole('button',{name:'Anuluj',exact:true});
  const closeSettings = dialog.getByRole('button',{name:'Zamknij ustawienia',exact:true});
  const saveSettings = dialog.getByRole('button',{name:'Zapisz Ustawienia',exact:true});
  await closeSettings.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(saveSettings).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(closeSettings).toBeFocused();
  await cancelSettings.click();
  await page.evaluate(()=>(window as any).__appPanels.connection(false,false));
  await settingsButton.click();
  await consent.check();
  await page.evaluate(()=>(window as any).__appPanels.holdSettings());
  await saveSettings.click();
  await expect(dialog).toHaveAttribute('aria-busy','true');
  await expect(closeSettings).toBeDisabled();
  await expect(cancelSettings).toBeDisabled();
  await expect(dialog.getByLabel('Ścieżka pliku zadania:',{exact:true})).toBeDisabled();
  await expect(dialog).toBeFocused({timeout:1500});
  await page.keyboard.press('Tab');
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.evaluate(()=>(window as any).__appPanels.confirmSettings());
  await expect(dialog).toHaveCount(0);
  await expect(settingsButton).toBeFocused();
  const saved=await page.evaluate(()=>(window as any).__appPanels.state());
  assert.equal(saved.aiConsent,true);
  assert.equal(saved.workspaceVersion,before.workspaceVersion+1);
  assert.equal(saved.activePath,before.activePath,'settings preserve the active file');
  assert.deepEqual(saved.files,before.files,'settings preserve file inventory');
  const alert=page.getByRole('alert').filter({hasText:'COACH_CODEX_TIMEOUT'});
  await page.evaluate(()=>(window as any).__appPanels.coachFailure(true));
  await expect(alert).toBeVisible();
  await page.evaluate(()=>(window as any).__appPanels.coachFailure(false));
  await expect(alert).toHaveCount(0);
  await expect(page.locator('#sidebar-tab-files')).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('tab',{name:'Czat',exact:true})).toHaveCount(1);
  await page.evaluate(()=>(window as any).__appPanels.unread());
  // Negative selector control: unread badge is part of the accessible name, not a lost tab/control.
  await expect(page.getByRole('tab',{name:'Czat',exact:true})).toHaveCount(0);
  console.log('Unread chat accessibility: '+await page.locator('#sidebar-tab-chat').ariaSnapshot());
  await expect(page.locator('#sidebar-tab-chat')).toHaveAccessibleName('CzatNieprzeczytane wiadomości');
  await page.locator('#sidebar-tab-files').click();
  await expect(leaf).toHaveCount(1);
  await leaf.click();
  const chatTab=page.getByRole('tablist',{name:'Panel projektu',exact:true}).locator('#sidebar-tab-chat');
  await expect(chatTab).toHaveCount(1);
  await expect(chatTab).toHaveAttribute('aria-controls','sidebar-panel-chat');
  await chatTab.click();
  await expect(chatTab).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('tab',{name:'Czat',exact:true})).toHaveCount(1);
  const chat=page.locator('#sidebar-panel-chat');
  const composer=chat.getByPlaceholder(/^Napisz do Trenera AI/);
  await chat.getByRole('button',{name:'Zmień zadanie',exact:true}).click();
  await expect(composer).toHaveValue('/zadanie ');
  await expect(composer).toBeFocused();
  await expect(chat.getByTitle('Wyślij wiadomość',{exact:true})).toBeDisabled();
  await composer.press('Enter');
  await expect(composer).toHaveValue('/zadanie ');
  await page.locator('#sidebar-tab-files').click();
  await chatTab.click();
  await expect(composer).toHaveValue('/zadanie ');
  await composer.fill('');
  await page.evaluate(()=>(window as any).__appPanels.failedRun());
  await chat.getByRole('button',{name:'Wyjaśnij błąd',exact:true}).click();
  await expect(composer).toHaveValue(/ostatni błąd.*bez gotowego rozwiązania/);
  await expect(composer).toBeFocused();
  assert.deepEqual(await page.evaluate(()=>(window as any).__appPanels.state().messages),[]);
  const message='Fixture explicit current-task HINT';
  await composer.fill(message);
  await composer.dispatchEvent('keydown',{key:'Enter',isComposing:true});
  await expect(composer).toHaveValue(message);
  assert.deepEqual(await page.evaluate(()=>(window as any).__appPanels.state().messages),[]);
  await chat.getByTitle('Wyślij wiadomość',{exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__appPanels.state().messages))
    .toEqual([message]);
  assert.equal((await page.evaluate(()=>(window as any).__appPanels.state())).activePath,before.activePath);
  console.log(JSON.stringify({stage:'consent-unread-chat',settingsSaved:true,filesPreserved:true,
    exactChatNameWithUnread:0,stableChatTab:1,explicitMessages:1}));
  // Same empirical pack/task03 as the host finding, with controlled transport only.
  await page.evaluate(()=>(window as any).__appPanels.smallViewport());
  await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-task'));
  const smallGeometry=()=>page.evaluate(()=>{
    const panel=document.querySelector<HTMLElement>('#sidebar-panel-task')!;
    const sprint=panel.querySelector<HTMLElement>('.pc-sprint')!,body=panel.lastElementChild as HTMLElement;
    const text=body.querySelector<HTMLElement>('.overflow-y-auto')!;
    const rect=(e:Element)=>{const r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height};};
    const next=[...sprint.querySelectorAll('button')].find(b=>b.textContent==='Dalej')!;
    return {body:rect(body),text:{...rect(text),clientHeight:text.clientHeight,scrollTop:text.scrollTop},
      sprint:{...rect(sprint),scrollTop:sprint.scrollTop,scrollHeight:sprint.scrollHeight,clientHeight:sprint.clientHeight},
      next:rect(next),panel:{...rect(panel),scrollTop:panel.scrollTop}};
  });
  const desktop=await smallGeometry();
  await page.setViewportSize({width:1280,height:600});
  const smallDefault=await smallGeometry();
  await page.evaluate(()=>(window as any).__appPanels.example());
  const expanded=await smallGeometry();
  console.log(JSON.stringify({stage:'small-example-reading-viewport',desktop,smallDefault,expanded}));
  assert.equal(await page.evaluate(()=>(window as any).__appPanels.exampleCalls()),1,'one controlled example, no live call');
  assert.ok(expanded.body.height>=96,'expanded example reserves at least the owner-specified 96px reading viewport');
  assert.ok(expanded.text.clientHeight>=95,'markdown viewport is not merely a nonzero wrapper');
  assert.ok(expanded.next.top>=expanded.panel.top&&expanded.next.bottom<=expanded.sprint.bottom,'Next stays visible on expansion');
  const source=javaPack.sources.find(s=>s.id==='completable-combine')!;
  const example=page.locator('.pc-sprint > p').filter({hasText:source.text});
  await expect(example).toHaveCount(1,{timeout:10000});
  await example.evaluate(e=>e.scrollIntoView({block:'end'}));
  const reached=await smallGeometry(),exampleRect=await example.boundingBox();
  assert.ok(exampleRect&&exampleRect.y>=reached.sprint.top&&exampleRect.y+exampleRect.height<=reached.sprint.bottom,'expanded source is reachable inside scoped Sprint scroll');
  await page.locator('#sidebar-panel-task').getByText('Task paragraph 99 with instructions.',{exact:true}).evaluate(e=>e.scrollIntoView());
  const readEnd=await smallGeometry();
  assert.ok(readEnd.text.scrollTop>100,'task end remains reachable independently of expanded source');
  assert.deepEqual(readEnd.body,reached.body,'reading scroll does not displace its reserved viewport');
  await page.evaluate(()=>(window as any).__appPanels.differentAttempt());
  await expect(example,'A new attempt does not inherit the previous attempt’s open hint').toHaveCount(0,{timeout:2500});
  assert.equal(await page.evaluate(()=>(window as any).__appPanels.exampleCalls()),1);
  await page.evaluate(()=>(window as any).__appPanels.longChat());
  await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-chat'));
  await expect.poll(async()=>{const g=await geometry();return g.scrollers.some(s=>s.scrollTop>100&&Math.abs(s.scrollTop+s.clientHeight-s.scrollHeight)<2);},
    {timeout:10000}).toBe(true);
  await page.evaluate(()=>(window as any).__appPanels.click('#sidebar-tab-task'));
  const returnedSmall=await smallGeometry(),returnedControls=await geometry();
  assert.ok(returnedSmall.body.height>=96&&returnedSmall.next.top>=returnedSmall.panel.top&&returnedSmall.next.bottom<=returnedSmall.panel.bottom);
  assert.ok(returnedControls.training.top>=returnedSmall.panel.top&&returnedControls.training.bottom<=returnedSmall.panel.bottom);
  assert.ok(returnedControls.ancestors.every(a=>a.scrollTop===0),'small-screen chat still cannot scroll the actions ancestor');
  await expect(page.locator('#sidebar-tab-task')).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#sidebar-panel-files')).toBeHidden();
  console.log(JSON.stringify({stage:'small-source-text-reachable-chat-return',reached,readEnd,returnedSmall}));
  await page.evaluate(()=>(window as any).__appPanels.sprintStatus('SUSPENDED'));
  await expect(page.getByRole('button',{name:'Wznów sprint'})).toBeVisible();
  await page.evaluate(()=>(window as any).__appPanels.sprintStatus('FINISHED'));
  await page.evaluate(()=>(window as any).__appPanels.browserEvents());
  const panel=page.locator('.pc-sprint');
  await panel.getByRole('button',{name:'Nowy sprint'}).click();
  const minutes=panel.getByLabel('Minuty');
  const begin=panel.getByRole('button',{name:'Rozpocznij sprint'});
  await expect(minutes).toHaveValue('45');
  await expect(begin).toBeEnabled();
  for (const invalid of ['0','1.5','1441']) {
    await minutes.fill(invalid);
    await expect(begin).toBeDisabled();
  }
  await minutes.fill('30');
  await expect(begin).toBeEnabled();
  const topic=panel.getByRole('checkbox').first();
  await topic.uncheck();
  await expect(begin).toBeDisabled();
  await topic.check();
  await expect(begin).toBeEnabled();
  await panel.getByRole('button',{name:'Anuluj'}).click();
  await expect(panel.getByRole('button',{name:'Nowy sprint'})).toBeVisible();
  assert.equal(await page.evaluate(()=>(window as any).__appPanels.exampleCalls()),1);
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#sidebar-tab-files').click();
  await expect(settingsButton).toBeVisible();
  await settingsButton.click();
  const folder=dialog.getByLabel('Lokalny folder zadania');
  await expect(folder).toBeEnabled();
  await folder.fill('   ');
  await folder.press('Enter');
  await expect(dialog.getByText('Podaj ścieżkę lokalnego folderu.')).toBeVisible();
  assert.deepEqual(await page.evaluate(()=>(window as any).__appPanels.requestedFolders()),[]);
  await folder.fill('  /fixture/missing  ');
  const unchanged=await page.evaluate(()=>(window as any).__appPanels.state());
  await folder.press('Enter');
  await expect.poll(()=>page.evaluate(()=>(window as any).__appPanels.requestedFolders()),{timeout:3000}).toEqual(['/fixture/missing']);
  await expect(dialog.getByText('Nie otwarto folderu.',{exact:false})).toBeVisible();
  assert.deepEqual(await page.evaluate(()=>(window as any).__appPanels.state()),unchanged);
  await expect(folder).toBeFocused();
  await page.evaluate(()=>(window as any).__appPanels.refuseSettings());
  await consent.check();
  await saveSettings.click();
  await expect(dialog.getByText('Serwer nie potwierdził ustawień.',{exact:false})).toBeVisible();
  await expect(dialog.getByRole('alert').filter({hasText:'SETTINGS_UNCONFIRMED'})).toBeVisible();
  await expect(consent).toBeChecked();
  await expect(dialog).toHaveAttribute('aria-busy','false');
  await cancelSettings.click();
  await page.evaluate(()=>(window as any).__appPanels.close());
  assert.deepEqual(errors,[],'no duplicate-key, reconciliation, or React warnings');
  assert.deepEqual(external,[],'fixture requests stay on the loopback origin');
  if (coverage) {
    const scripts = await saveChromiumSourceCoverage(page, origin, tmp, coverage);
    const modal = scripts.find(script => script.url.endsWith('/src/components/ProjectSettingsModal.tsx.js'));
    for (const name of ['keys', 'handleSubmit'])
      assert.ok(modal?.functions.some(fn => fn.functionName === name && fn.ranges[0].count > 0),
        `ProjectSettingsModal ${name} ran in Chromium`);
  }
});
