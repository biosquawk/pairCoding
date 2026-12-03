import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CODEX_CONTEXT_ROTATION_BYTES, resumedContext, shouldRotateNativeContext, type ContextCursor } from '../../src/server/coach/CodexProvider';
import type { CoachContext } from '../../src/server/coach/context';

const h=(s:unknown)=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
const base:CoachContext={workspaceVersion:1,controlEpoch:1,taskMode:'IMPLEMENTATION',taskFilePath:null,reviewNotesPath:'review.md',activeFilePath:'a.ts',
 timer:{status:'RUNNING',elapsedMs:0,limitMs:null},documents:[{path:'a.ts',version:2,content:'same'},{path:'b.ts',version:1,content:'new'}],omittedPaths:[],
 messages:[{messageId:'old',author:'STUDENT',text:'old',createdAt:'2026-01-01T00:00:00.000Z'},
 {messageId:'new',author:'STUDENT',text:'new',createdAt:'2026-01-01T00:00:01.000Z'}],lastRun:{runId:'run-new'} as any,previousInterventions:[]};

test('resume deltas are scoped to the confirmed thread and include changed/removal/new facts',()=>{
 const cursor:ContextCursor={threadId:'thread-a',docs:new Map([['a.ts',h('same')],['removed.ts',h('gone')]]),messages:new Set(['old']),runHash:h({runId:'run-old'}),confirmedInputBytes:1};
 const delta=resumedContext(base,'thread-a',cursor) as any;
 assert.equal(delta.contextDelta,true);assert.deepEqual(delta.documents.map((d:any)=>d.path),['b.ts']);
 assert.deepEqual(delta.removedDocumentPaths,['removed.ts']);assert.deepEqual(delta.messages.map((m:any)=>m.messageId),['new']);
 assert.equal(delta.lastRun.runId,'run-new');
 const rotated=resumedContext(base,'thread-b',cursor) as any;
 assert.equal(rotated.contextDelta,undefined);assert.equal(rotated.documents.length,2);assert.equal(rotated.messages.length,2);
});

test('native resume rotates at 128 KiB of confirmed serialized-input cost',()=>{
 assert.equal(CODEX_CONTEXT_ROTATION_BYTES,128*1024);
 assert.equal(shouldRotateNativeContext({confirmedInputBytes:CODEX_CONTEXT_ROTATION_BYTES-1}),false);
 assert.equal(shouldRotateNativeContext({confirmedInputBytes:CODEX_CONTEXT_ROTATION_BYTES}),true);
 assert.equal(shouldRotateNativeContext(undefined),false);
});
