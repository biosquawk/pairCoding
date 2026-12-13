/** Public startup arguments and the client must identify the same instance, without binding a port. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {publicServerOptions} from '../../src/server/index';
import {PairCoachClient} from '../../src/services/PairCoachClient';
import type {CoachEditStep} from '../../src/types/paircoach';

function testWindow(t: TestContext, origin: string) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const location = new URL('/editor?mock=1&view=task#token=fixture-only', origin);
  const navigations: string[] = [];
  const session = new Map<string,string>();
  const browser = {
    location: Object.assign(location, {assign:(url:string)=>navigations.push(url)}),
    history: {replaceState(_data: unknown, _unused: string, url: string) { location.href = new URL(url, location).href; }},
    sessionStorage: {getItem:(key:string)=>session.get(key) ?? null, setItem:(key:string, value:string)=>session.set(key,value)},
  };
  Object.defineProperty(globalThis, 'window', {configurable:true, value:browser});
  t.after(()=>{
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return {location, navigations, session, browser};
}

for (const host of ['127.0.0.1','localhost']) {
  test('browser returns from simulator to the selected public instance on '+host+' without republishing a token', t=>{
    const {port} = publicServerOptions({PAIRCOACH_HTTP_PORT:'18132'});
    const origin = 'http://'+host+':'+port;
    const {location, navigations, session} = testWindow(t, origin);
    const client = new PairCoachClient();
    assert.equal(client.transportMode, 'MOCK_SIMULATOR');
    assert.equal(location.hash, '');
    assert.ok(session.has('paircoach:client:v3:'+origin));
    client.setTransportMode('MOCK_SIMULATOR');
    assert.deepEqual(navigations, []);
    client.setTransportMode('LIVE_BACKEND');
    assert.deepEqual(navigations, [origin+'/editor?view=task']);
  });
}

test('the development UI and the public CLI cannot accidentally share the Vite endpoint', t=>{
  const {session} = testWindow(t, 'http://localhost:3000');
  new PairCoachClient();
  const {port} = publicServerOptions({});
  assert.equal(port, 8080);
  assert.ok(session.has('paircoach:client:v3:http://127.0.0.1:'+port));
  for (const raw of ['03000','08768','080','6000','-1','65536','18132 ']) {
    assert.throws(()=>publicServerOptions({PAIRCOACH_HTTP_PORT:raw}), /PAIRCOACH_HTTP_PORT/);
  }
});

test('a tab retains its own former key while corrupt or inaccessible storage cannot supply a new identity', t=>{
  const {session,browser} = testWindow(t, 'http://localhost:18132');
  const key = 'paircoach:client:v3:http://localhost:18132';
  session.set(key+'/', 'previous-tab-id');
  new PairCoachClient();
  assert.equal(session.get(key), 'previous-tab-id');
  session.set(key, 'invalid id');
  new PairCoachClient();
  assert.equal(session.get(key), 'invalid id', 'never overwrite invalid client identity with a different one');
  Object.defineProperty(browser, 'sessionStorage', {get:()=>{throw Error('disabled');}});
  assert.equal(new PairCoachClient().transportMode, 'MOCK_SIMULATOR');
});

test('returning control or disconnecting immediately invalidates a buffered coach edit', t=>{
  const client = new PairCoachClient({mode:'MOCK_SIMULATOR'});
  const state: ReturnType<typeof client.getState> = {...client.getState(), writeOwner:'COACH', controlEpoch:3, isOffline:false};
  t.mock.method(client, 'getState', ()=>({...state}));
  const step: CoachEditStep = {path:'src/main.java', interventionId:'current', controlEpoch:3,
    range:{startLine:1,startColumn:1,endLine:1,endColumn:1},text:'// hello'};
  assert.equal(client.canApplyStep(step),true);
  state.controlEpoch++;
  assert.equal(client.canApplyStep(step),false);
  state.isOffline=true;
  assert.equal(client.canApplyStep({...step,controlEpoch:4}),false);
  state.isOffline=false;
  state.writeOwner='STUDENT';
  assert.equal(client.canApplyStep({...step,controlEpoch:4}),false);
});
