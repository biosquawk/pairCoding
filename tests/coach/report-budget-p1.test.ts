import test from 'node:test';
import assert from 'node:assert/strict';
import { fitReportPayload, REPORT_AI_BYTES } from '../../src/server/http';

test('complete report provider serialization is byte bounded, including multibyte metadata and chat', () => {
  const facts = { session: { title: '課題'.repeat(90_000) }, chat: [{ text: '😀'.repeat(90_000) }],
    snapshot: { paths: ['路径'.repeat(20_000)] }, events: [], runs: [], documents: ['文'.repeat(80_000)] };
  const output = fitReportPayload(facts);
  assert.ok(Buffer.byteLength(JSON.stringify(output), 'utf8') <= REPORT_AI_BYTES);
  assert.equal(facts.chat[0].text.length, 180_000, 'local source facts are not mutated');
  assert.ok(output.chat[0].text.endsWith('…'));
});

