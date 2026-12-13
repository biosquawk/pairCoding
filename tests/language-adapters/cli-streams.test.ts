/** Offline checks for the archived language adapter. No Docker or language server is started. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DockerLanguageDriver, type LanguageDockerSpawner } from '../../src/server/language/DockerLanguageDriver';
import { hash } from '../runtime-contract/fixtures';

const endpoint = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
function fixture(t: TestContext) {
  const dockerConfigDirectory = mkdtempSync(join(tmpdir(), 'language-cli-'));
  t.after(() => rmSync(dockerConfigDirectory, { recursive: true, force: true }));
  const cli = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: t.mock.fn(() => true),
  });
  const calls: Parameters<LanguageDockerSpawner>[] = [];
  const spawn: LanguageDockerSpawner = (...args) => {
    calls.push(args);
    return cli as unknown as ReturnType<LanguageDockerSpawner>;
  };
  const options = { executable: process.execPath, dockerConfigDirectory, spawn };
  const driver = new DockerLanguageDriver(options);
  const close = (stdout: string, stderr = '', code = 0) => {
    cli.stdout.end(stdout);
    cli.stderr.end(stderr);
    cli.emit('close', code);
  };
  return { cli, options, calls, driver, close };
}

test('archived driver rejects ambiguous endpoints, invalid argv, deadlines and foreign names before spawn', async t => {
  const { driver, options, calls } = fixture(t);
  for (const invalid of [{executable:'docker'}, {executable:process.execPath+'\n'}, {context:'a b'},
    {host:'remote'}, {context:'default', host:endpoint}]) {
    assert.throws(() => new DockerLanguageDriver({...options, ...invalid}));
  }
  for (const args of [['\0'], ['x'.repeat(65537)], Array(129).fill('a')]) {
    assert.throws(() => driver.command(args), /argv/);
  }
  for (const ms of [0, 10001, 4.5]) await assert.rejects(driver.command([], ms), /deadline/);
  await assert.rejects(driver.inspect('other'), /name/);
  assert.throws(() => driver.attach('other'), /name/);
  assert.equal(calls.length, 0);
});

test('daemon identity uses the selected local endpoint and private configuration', async t => {
  for (const target of [{ host: endpoint }, { context: 'local' }]) {
    const { cli, options, calls, close } = fixture(t);
    const id = new DockerLanguageDriver({ ...options, ...target }).engineId();
    const [executable, argv, spawnOptions] = calls[0];
    assert.equal(executable, process.execPath);
    assert.deepEqual(argv, [...(target.host ? ['--host', endpoint] : ['--context','local']), 'info', '--format','{{json .ID}}']);
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.env?.DOCKER_CONFIG, options.dockerConfigDirectory);
    assert.equal(spawnOptions.env?.HOME, undefined);
    assert.ok(cli.stdin.writableEnded);
    close('"local:1"');
    assert.equal(await id, 'local:1');
  }
  for (const [body, code] of [['"bad identity"',0],['{}',0],['',1]] as const) {
    const { driver, close } = fixture(t);
    const id = driver.engineId();
    close(body, '', code);
    await assert.rejects(id, /identity/);
  }
});

test('inspection distinguishes absence from incomplete, foreign and malformed responses', async t => {
  const inspect = (body: string, error = '', code = 0) => {
    const { driver, close } = fixture(t);
    const result = driver.inspect(hash);
    close(body, error, code);
    return result;
  };
  const row = { Id:hash, Name:'/owned', Image:'image', Config:{Labels:{ role:'test' }},
    State:{ Running:true, Status:'running', StartedAt:'now', ExitCode:0 } };
  assert.deepEqual(await inspect(JSON.stringify(row)), { id:hash, name:'owned', imageId:'image',
    labels:{role:'test'}, running:true, status:'running', startedAt:'now', exitCode:0 });
  for (const bad of [null, {}, {...row, Config:{Labels:[]}}, {...row, Config:{Labels:{role:4}}},
    {...row, State:{ ...row.State, ExitCode:0.1 }}]) await assert.rejects(inspect(JSON.stringify(bad)), /Malformed/);
  const missing = 'Error: No such object: ' + hash;
  assert.equal(await inspect('', missing+'\n', 1), null);
  await assert.rejects(inspect('partial', missing, 1), /unavailable/);
  await assert.rejects(inspect('', missing+'c', 1), /unavailable/);
  await assert.rejects(inspect('x'.repeat(524289)), /truncated/);
});

test('CLI output is bounded separately on each pipe including a split chunk, with explicit timeout and spawn failure', async t => {
  const { driver, cli, close } = fixture(t);
  const result = driver.command(['info']);
  cli.stdout.emit('data', 'ab');
  cli.stderr.write('cd');
  close('x'.repeat(524288), 'y'.repeat(524288), 2);
  assert.deepEqual(await result, { exitCode:2, stdout:'ab'+'x'.repeat(524286), stderr:'cd'+'y'.repeat(524286), truncated:true });
  const timed = fixture(t);
  await assert.rejects(timed.driver.command(['info'], 5), /unknown/);
  assert.deepEqual(timed.cli.kill.mock.calls[0].arguments, ['SIGKILL']);
  timed.close('');
  const failed = fixture(t);
  const command = failed.driver.command(['info']);
  failed.cli.emit('error', Error('spawn failed'));
  failed.close('');
  await assert.rejects(command, /spawn failed/);
});

test('interactive channel preserves protocol bytes and never treats disconnect as a stop receipt', async t => {
  const { driver, cli, calls } = fixture(t);
  const attachment = driver.attach(hash);
  assert.deepEqual(calls[0][1], ['start','--attach','--interactive',hash]);
  attachment.output.write('request');
  assert.equal(cli.stdin.read().toString(), 'request');
  cli.stdout.write('answer');
  assert.equal(attachment.input.read().toString(), 'answer');
  cli.stderr.write(Buffer.alloc(524289, 65));
  attachment.disconnect();
  assert.equal(cli.kill.mock.callCount(), 1);
  cli.emit('close', null);
  const result = await attachment.done;
  assert.equal(result.exitCode, -1);
  assert.equal(result.truncated, true);
  assert.equal(result.stderr.length, 524288);
  assert.equal(result.stdout, '');
  const failed = fixture(t);
  const { done } = failed.driver.attach(hash);
  failed.cli.emit('error', Error('detached'));
  failed.close('');
  await assert.rejects(done, /detached/);
});
