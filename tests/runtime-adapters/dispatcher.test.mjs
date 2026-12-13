import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { runTask, verifyBuildCopy } from '../../scripts/runtime-task.mjs';

const javaPom = '<project><properties><maven.compiler.release>17</maven.compiler.release></properties>' +
  '<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.14.0</version></plugin>' +
  '<plugin><artifactId>maven-surefire-plugin</artifactId><version>3.5.3</version></plugin>' +
  '<plugin><artifactId>spring-boot-maven-plugin</artifactId><version>4.1.2</version></plugin></plugins></build></project>';

function task(family, entry, mode = 'RUN_MAIN') {
  const tests = { paths: [], names: [] };
  if (mode === 'RUN_TESTS') {
    if (family === 'java-maven') tests.names = ['ExampleTest'];
    else tests.paths = ['sample.' + ({node:'js', typescript:'ts', python:'py'})[family]];
  }
  return { family, release: family === 'java-maven' ? 21 : null, mode, preview:false, schemaVersion:1,
    runId:'run-1', manifestSha256:'7'.repeat(64), cache:'/cache/0', task:{workingDirectory:'.', entry, tests} };
}

// Keep the dispatcher on its actual image paths while mapping filesystem calls
// to a private fixture. All process launches are recorded, never executed.
function image(t, toolError) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR, 'dispatcher-'));
  const original = {...fs};
  const map = file => typeof file === 'string' && /^\/(input|workspace|cache|artifacts)(\/|$)/.test(file) ? path.join(root, file) : file;
  const put = (file, bytes) => {
    original.mkdirSync(path.dirname(map(file)), {recursive:true});
    original.writeFileSync(map(file), bytes);
  };
  put('/input/source', 'same');
  put('/workspace/source', 'same');
  put('/cache/0/m2/dependency', 'ready');
  const results = [];
  const child = new EventEmitter();
  child.kill = signal => { child.signal = signal; };
  const oldExit = process.exitCode;
  const before = ['SIGTERM','SIGINT'].map(signal => process.listeners(signal));
  t.after(() => {
    if (child.listenerCount('exit')) child.emit('exit', 1);
    process.exitCode = oldExit;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    original.rmSync(root,{recursive:true,force:true});
    assert.deepEqual(['SIGTERM','SIGINT'].map(signal => process.listeners(signal)), before);
  });
  for (const fn of ['mkdirSync','readdirSync','lstatSync','readFileSync','writeFileSync','existsSync']) {
    t.mock.method(fs,fn,(file,...args) => original[fn](map(file),...args));
  }
  t.mock.method(fs,'cpSync',(a,b,...rest) => original.cpSync(map(a),map(b),...rest));
  t.mock.method(fs,'symlinkSync',() => assert.fail('Unexpected link in the image fixture'));
  t.mock.method(childProcess,'spawnSync',(exe,args,options) => {
    results.push({exe,args,options});
    if (toolError) return toolError;
    if (args.some(arg => arg.endsWith(':effective-pom'))) put('/workspace/.paircoach/runtime/effective-pom.xml', javaPom);
    if (args.some(arg => arg.endsWith(':build-classpath'))) put('/workspace/.paircoach/runtime/classpath.txt','/cache/deps.jar');
    return {status:0, stdout:Buffer.from('javac 21.0.4'), stderr:Buffer.alloc(0)};
  });
  t.mock.method(childProcess,'spawn',(exe,args,options) => {
    results.push({exe,args,options});
    return child;
  });
  syncBuiltinESMExports();
  return {results, child, put, map, read:file => original.readFileSync(map(file),'utf8')};
}

test('build comparison rejects a redirected inventory root even when its bytes are identical', t => {
  const {map} = image(t);
  const alias = path.join(path.dirname(map('/input')),'alias');
  t.mock.restoreAll(); syncBuiltinESMExports();
  fs.symlinkSync(map('/input'),alias,'dir');
  assert.throws(() => verifyBuildCopy(alias,map('/workspace')), /directory|root|link/i);
});

test('spawn failure releases both stop handlers without waiting for a missing exit event', t => {
  const {child} = image(t);
  const log = t.mock.method(console,'error',()=>{});
  const counts = ['SIGTERM','SIGINT'].map(signal => process.listenerCount(signal));
  runTask(task('node',{kind:'SCRIPT',path:'sample.js'}));
  child.emit('error',new Error('spawn denied'));
  assert.equal(process.exitCode,1);
  assert.equal(log.mock.calls[0].arguments[0],'spawn denied');
  assert.deepEqual(['SIGTERM','SIGINT'].map(signal => process.listenerCount(signal)),counts);
  assert.equal(child.listenerCount('exit'),0);
});

for (const [family,entry,mode,expected] of [
  ['node',{kind:'SCRIPT',path:'sample.js'},'RUN_MAIN','/workspace/sample.js'],
  ['node',{kind:'TESTS'},'RUN_TESTS','--test-reporter-destination=/artifacts/junit-node.xml'],
  ['typescript',{kind:'TESTS'},'RUN_TESTS','/workspace/.paircoach/runtime/compiled/sample.js'],
  ['python',{kind:'MODULE',name:'app.main'},'RUN_MAIN','app.main'],
  ['python',{kind:'SCRIPT',path:'run.py'},'RUN_MAIN','run.py'],
  ['python',{kind:'TESTS'},'RUN_TESTS','--junitxml=/artifacts/junit-python.xml'],
  ['java-maven',{kind:'JAVA_MAIN',className:'Example'},'RUN_MAIN','Example'],
  ['java-maven',{kind:'SPRING_BOOT',containerPort:8123,healthPath:'/ready'},'RUN_MAIN','spring-boot:run'],
  ['java-maven',{kind:'TESTS'},'RUN_TESTS','-Dtest=ExampleTest'],
]) test('dispatcher selects ' + family + ' ' + entry.kind + ' and preserves the actual exit', t => {
  const {results,child,put,read} = image(t);
  assert.equal(runTask(task(family,entry,mode)),child);
  const command = results.at(-1);
  assert.ok(command.args.includes(expected));
  assert.equal(command.options.cwd,family === 'typescript' ? '/workspace/.paircoach/runtime/compiled' : '/workspace');
  for (const call of results) {
    assert.equal(call.options.shell,false);
    assert.equal(call.options.env.HOME,'/workspace/.paircoach/runtime/home');
  }
  const receipt = JSON.parse(read('/artifacts/runtime-input.json'));
  assert.equal(receipt.runId,'run-1');
  assert.equal(receipt.actualJDK, family === 'java-maven' ? 21 : null);
  assert.equal(receipt.targetRelease, family === 'java-maven' ? 17 : null);
  if (family === 'java-maven' && mode === 'RUN_TESTS') {
    put('/workspace/target/surefire-reports/TEST-example.xml','<testsuite tests="0"/>');
    child.emit('exit',1);
    assert.equal(read('/artifacts/junit/TEST-example.xml'),'<testsuite tests="0"/>');
    assert.equal(process.exitCode,1);
  } else {
    child.emit('exit',0);
    assert.equal(process.exitCode,0);
  }
});
test('termination of an active run forwards the stop and does not report success', t => {
  const {child} = image(t);
  runTask(task('node',{kind:'TESTS'},'RUN_TESTS'));
  process.listeners('SIGINT').at(-1)();
  assert.equal(child.signal,'SIGTERM');
  child.emit('exit',null,'SIGTERM');
  assert.equal(process.exitCode,128);
});
for (const [failure,expected] of [
  [{signal:'SIGKILL'},/SIGKILL/], [{error:new Error('tool absent')},/tool absent/], [{status:3},/Tool exit 3/],
]) test('a failed tool prevents Java dispatch ' + expected.source, t => {
  const {results} = image(t,failure);
  assert.throws(() => runTask(task('java-maven',{kind:'TESTS'},'RUN_TESTS')),expected);
  assert.equal(results.length,1);
});

test('build check compares nested files, checks depth and rejects excluded inputs', t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR, 'copy-check-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const work = path.join(root,'work'), source = path.join(root,'source');
  for (const dir of [source,work]) {
    fs.mkdirSync(path.join(dir,'src','nested'),{recursive:true});
    fs.writeFileSync(path.join(dir,'src','nested','example.py'),'print(1)');
  }
  verifyBuildCopy(source,work);
  fs.writeFileSync(path.join(work,'src','nested','example.py'),'print(2)');
  assert.throws(() => verifyBuildCopy(source,work), /differs/);
  fs.writeFileSync(path.join(work,'.env'),'omitted');
  assert.throws(() => verifyBuildCopy(source,work), /Excluded/);
  fs.mkdirSync(path.join(source,...Array(65).fill('d')),{recursive:true});
  assert.throws(() => verifyBuildCopy(source,work), /depth/);
});
test('dispatch refuses reused artifacts or an existing build before executing a child', t => {
  const {results,put} = image(t);
  const spec = task('python',{kind:'SCRIPT',path:'x.py'});
  put('/artifacts/old.xml','stale');
  assert.throws(() => runTask(spec),/Artifacts directory/);
  put('/workspace/.paircoach/runtime/old','stale');
  assert.throws(() => runTask(spec), /Build state/);
  assert.equal(results.length,0);
});

test('Maven reads prepared dependencies from the read-only tail and leaves no copy in the retained run', t => {
  const {results,child,map,read} = image(t);
  runTask(task('java-maven',{kind:'TESTS'},'RUN_TESTS'));
  for (const {exe,args} of results.filter(call => call.exe.endsWith('/mvn'))) {
    assert.ok(args.includes('--offline'));
    assert.ok(args.includes('-Dmaven.repo.local=/workspace/.paircoach/runtime/m2'));
    assert.ok(args.includes('-Dmaven.repo.local.tail=/cache/0/m2'));
  }
  child.emit('exit',0);
  assert.deepEqual(fs.readdirSync(map('/workspace/.paircoach/runtime/m2')),[]);
  assert.equal(read('/cache/0/m2/dependency'),'ready');
});
