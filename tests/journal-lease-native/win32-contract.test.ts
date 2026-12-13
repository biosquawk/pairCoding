/** Real private files with simulated Win32 calls. Native platform tests live in lease.test.ts. */
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {JournalLease} from '../../src/server/runtime-coordinator/JournalLease';
import {syncDirectory} from '../../src/server/runtime-coordinator/storage';
import {atomicNoReplace} from '../../src/server/AtomicNoReplace';

const koffi = createRequire(import.meta.url)('koffi');
const owner = 2n ** 55n + 1n, reader = owner + 1n;

function win32(t: TestContext, api: Record<string, Function>) {
  const descriptor = Object.getOwnPropertyDescriptor(process,'platform')!, previous = process.env.SystemRoot;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lease-contract-')));
  t.after(() => {
    Object.defineProperty(process,'platform',descriptor);
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
    t.mock.restoreAll();
    fs.rmSync(root,{recursive:true,force:true});
  });
  t.mock.method(koffi,'load',(library: string) => {
    assert.equal(library,path.join(root,'System32','kernel32.dll'));
    return {func(abi: string, name: string) {
      assert.equal(abi,'__stdcall');
      assert.ok(Object.hasOwn(api,name),name);
      return api[name];
    }};
  });
  process.env.SystemRoot = root;
  Object.defineProperty(process,'platform',{value:'win32',configurable:true});
  return root;
}

function leaseFixture(t: TestContext, fault: string) {
  const closed: bigint[] = [];
  let locks = 0, unlocks = 0, flushes = 0;
  const root = win32(t,{
    CreateFileW(name:string, access:number, share:number, sa:null, disposition:number, flags:number, template:number) {
      assert.equal(name,path.toNamespacedPath(file));
      assert.deepEqual([sa,flags,template],[null,0x00200000,0]);
      if(access === 0x80000000) {
        assert.deepEqual([share,disposition],[3,3]);
        return fault === 'read-refused' ? 0n : reader;
      }
      assert.equal(access,0xC0000000);
      assert.equal(share,1);
      if (disposition === 1 && fault === 'existing') return -1n;
      assert.equal(disposition,fault === 'existing' ? 3 : 1);
      return owner;
    },
    GetLastError: () => fault === 'existing' ? 183 : 5,
    CloseHandle: (h: bigint) => {closed.push(h);return 1;},
    GetFileInformationByHandle(h:bigint, data:Buffer) {
      data.writeUInt32LE(fault === 'reparse' ? 0x400 : 0,0);
      data.writeUInt32LE(42,28);
      data.writeUInt32LE(fault === 'hardlink' ? 2 : 1,40);
      data.writeUInt32LE(h === reader && fault === 'substitution' ? 2 : 1,48);
      return 1;
    },
    GetFileType: () => 1,
    GetHandleInformation: (_h:bigint,data:Buffer) => {data.writeUInt32LE(fault === 'inheritable' ? 1 : 0);return 1;},
    FlushFileBuffers: () => {flushes++;return fault === 'flush' ? 0 : 1;},
    LockFileEx: (h:bigint, flags:number, reserved:number, low:number, high:number, data:Buffer) => {
      assert.deepEqual([h,flags,reserved,low,high],[owner,3,0,1,0]);
      assert.equal(data.length,process.arch === 'ia32' ? 20 : 32);
      locks++;return fault === 'busy' ? 0 : 1;
    },
    UnlockFileEx: (h:bigint) => {assert.equal(h,owner);unlocks++;return 1;},
  });
  const file=path.join(root,'lease.lock');
  fs.writeFileSync(file,'');
  return {file,closed,counts:()=>[locks,unlocks,flushes]};
}

for (const generation of ['new','existing']) test('Win32 contract checks the named handle and releases exactly once for a '+generation+' lease',t=>{
  const f=leaseFixture(t,generation),lease=new JournalLease(f.file);
  lease.assertCurrent();
  lease.close();
  lease.close();
  assert.throws(()=>lease.assertCurrent(),/closed/);
  assert.deepEqual(f.closed,[reader,reader,reader,owner]);
  assert.deepEqual(f.counts(),[1,1,generation === 'new' ? 1 : 0]);
});
for(const [fault,reason] of Object.entries({
  reparse:/Unsafe/,hardlink:/Unsafe/,inheritable:/Unsafe/,busy:/live kernel owner/,flush:/flush failed/,
  substitution:/identity changed/,'read-refused':/current path refused/,
})) test('Win32 partial lease acquisition cleans up after '+fault,t=>{
  const f=leaseFixture(t,fault);
  assert.throws(()=>new JournalLease(f.file),reason);
  assert.deepEqual(f.closed,fault==='substitution'?[reader,owner]:[owner]);
  assert.equal(f.counts()[1],['flush','substitution','read-refused'].includes(fault)?1:0);
});

test('only unsupported Win32 directory flush failures are tolerated',t=>{
  const root=win32(t,{});
  let code='EPERM';
  t.mock.method(fs,'openSync',()=>{throw Object.assign(Error(code),{code});});
  syncDirectory(root);
  code='EIO';
  assert.throws(()=>syncDirectory(root),{code:'EIO'});
});

test('Win32 atomic move keeps Unicode names, never overwrites or retries, and preserves refusal codes',t=>{
  let failure=0,calls=0;
  const root=win32(t,{
    MoveFileExW(from:string,to:string,flags:number) {
      calls++;
      assert.deepEqual([from,to,flags],[path.toNamespacedPath(source),path.toNamespacedPath(target),0]);
      if (failure === -1) throw Error('native call unavailable');
      return failure === 0 ? 1 : 0;
    },
    GetLastError:()=>failure
  });
  const source=path.join(root,'źródło 1'),target=path.join(root,'cel 2');
  for(const name of ['relative',source+'\0']) {
    assert.throws(()=>atomicNoReplace(name,target),{code:'ATOMIC_MOVE_UNAVAILABLE'});
    assert.throws(()=>atomicNoReplace(source,name),{code:'ATOMIC_MOVE_UNAVAILABLE'});
  }
  assert.equal(calls,0);
  atomicNoReplace(source,target);
  assert.equal(calls,1);
  for(const [number,code] of [[80,'EEXIST'],[183,'EEXIST'],[2,'ENOENT'],[3,'ENOENT'],[5,'EACCES'],[32,'EIO'],[-1,'ATOMIC_MOVE_UNAVAILABLE']] as const){
    failure=number;
    const before: number=calls;
    assert.throws(()=>atomicNoReplace(source,target),{code});
    assert.equal(calls,before+1);
  }
});
