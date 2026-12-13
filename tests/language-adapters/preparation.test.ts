import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { SelectedCacheLanguageAuthority } from '../../src/server/language/SelectedCacheLanguageAuthority';
import { preparationFixture } from './preparation-fixture';

test('archived Python and Java evidence requires the pinned manifest and a stable daemon, then checks the exact receipt again', async t => {
  for (const java of [false,true]) {
    const f = preparationFixture(t, java);
    const lock = f.runtime.languageImage;
    assert.ok(lock);
    if (java) f.responses[1] = { ...f.inspected, RepoDigests:[],
      Descriptor:{digest:lock.digest, size:125, mediaType:'application/vnd.oci.image.manifest.v1+json'} };
    const image = await f.verify();
    assert.equal(image.imageId,lock.imageId);
    assert.deepEqual(f.calls, [['info','--format','{{json .}}'],['image','inspect',lock.imageId],['info','--format','{{json .}}']]);
    image.assertCurrent();
    f.save({...f.receipt,extra:true});
    assert.throws(()=>image.assertCurrent());
  }
});

test('missing tools, repeated probes and changed tool stdout fail before any inspect', async t => {
  for (const java of [false,true]) {
    const {save,receipt,verify,calls} = preparationFixture(t,java);
    const first = receipt.tools[0];
    for (const tools of [[],[first,first],[{...first,stdout:'wrong'}, ...receipt.tools.slice(1)],
      [{...first,container:{...first.container, State:{Running:true, ExitCode:0}}}, ...receipt.tools.slice(1)]]) {
      save({...receipt,tools});
      await assert.rejects(verify(),/preparation/);
    }
    save(receipt, receipt);
    await assert.rejects(verify(),/preparation/);
    assert.equal(calls.length,0);
  }
});

test('a correct config ID alone and a daemon switch during inspection cannot authorize an image', async t => {
  const wrongDigest = preparationFixture(t);
  wrongDigest.inspected.RepoDigests.length = 0;
  await assert.rejects(wrongDigest.verify(),/preparation/);
  const changed = preparationFixture(t);
  changed.responses[2] = {...changed.receipt.engine, ID:'other'};
  await assert.rejects(changed.verify(),/preparation/);
  assert.equal(changed.calls.length,3);
});

test('selection retains the real source and rejects stale overlays, lost copy ownership and external disk writes', async t => {
  const f = preparationFixture(t);
  const {scope,snapshot,lease,cache} = f;
  const selection = new SelectedCacheLanguageAuthority({
    async resolveCache(_runtime,_kind,_run,actual){ assert.equal(actual,lease); return cache; },
  },f.verifier,f.store);
  assert.throws(()=>selection.capture(scope,snapshot));
  await selection.prepare(scope,snapshot,lease);
  const binding = selection.capture(scope,snapshot);
  assert.equal(binding.source.projectRoot,f.projectRoot);
  assert.equal(binding.source.dependencies?.root,cache.cacheRoot);
  assert.ok(Object.isFrozen(binding.source.files));
  assert.equal(selection.isCurrent({...scope,sessionId:'other'},snapshot,binding),false);
  assert.equal(selection.isCurrent(scope,{...snapshot,revision:'v2'},binding),false);
  assert.equal(selection.isCurrent(scope,snapshot,{...binding,engineId:'other'}),false);
  lease.assertCurrent = () => { throw Error('released'); };
  assert.equal(selection.isCurrent(scope,snapshot,binding),true);
  assert.throws(()=>selection.assertCopyLease(scope,snapshot,binding),/released/);
  writeFileSync(f.disk,'changed');
  assert.equal(selection.isCurrent(scope,snapshot,binding),false);
  selection.invalidate();
  assert.throws(()=>selection.capture(scope,snapshot));
});

test('selection rechecks lease and files after asynchronous preparation before reading the image', async t => {
  for (const invalidate of [true,false]) {
    const {scope, snapshot, lease, cache, verifier, store, calls, disk} = preparationFixture(t);
    const selection = new SelectedCacheLanguageAuthority({async resolveCache(){
      if (invalidate) selection.invalidate();
      else writeFileSync(disk,'new data');
      return cache;
    }},verifier,store);
    await assert.rejects(selection.prepare(scope,snapshot,lease));
    assert.deepEqual(calls,[]);
    assert.throws(()=>selection.capture(scope,snapshot));
  }
});
