/** Strict facade-shape proof, not a keyword scan. No TypeScript compiler-API dependency. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const facade = readFileSync(new URL('../../src/server/Runner.ts', import.meta.url), 'utf8');
const parser = readFileSync(new URL('../../src/server/runtime-adapters/junit.ts', import.meta.url));
const source = readFileSync(new URL('./junit-c9f30b4.ts', import.meta.url), 'utf8');

test('public facade is exactly the neutral coordinator exports and the shared pure JUnit parser', () => {
  assert.equal(facade, `/** Public neutral lifecycle: the existing coordinator is the sole Runner implementation. */
export { RuntimeRunner as Runner, RuntimeRunner } from './runtime-coordinator/RuntimeRunner';
export type { RuntimeRunAdmission, RuntimeRunnerOptions } from './runtime-coordinator/RuntimeRunner';
import { parseJUnit as parseReport } from './runtime-adapters/junit';

/** Preserve the public format, including its combined failure and error count. */
export function parseJUnit(xml: string): { count: number; failures: number; skipped: number } | null {
  const report = parseReport(xml);
  return report && { count: report.count, failures: report.failures + report.errors, skipped: report.skipped };
}
`);
  // Pin the reviewed implementation as well as the facade. No new import-time
  // host engine, environment forwarding or command dispatch in either layer.
  assert.equal(createHash('sha256').update(parser).digest('hex'),
    'cf234f272114fadc3f5a6841195718f31eaf0c8e42fe4480e87a3c247323d0d4');
});

const parserMarker='/** Conservative JUnit dialect: well-formed XML, real testcase elements, consistent counters. */\n';
test('the independent c9f30b4 reference contains only the original XML import, limit and pure function', () => {
  const marker = source.indexOf(parserMarker);
  assert.ok(marker >= 0);
  assert.equal(source.slice(0, marker), `import { XMLParser, XMLValidator } from 'fast-xml-parser';

const REPORT_LIMIT = 4 * 1024 * 1024;

`);
  const parserAndRemainder=source.slice(marker+parserMarker.length);
  assert.equal(createHash('sha256').update(parserAndRemainder).digest('hex'),
    '89823a07ef4240fd2821a4369bb481153011f9143f5a14c6281d9a6dc1653ddc');
});

test('original pure JUnit function bytes and required XML import/limit stay frozen at c9f30b4',()=>{
  const start=source.indexOf('export function parseJUnit');
  const end=source.indexOf('\n}',start)+2;
  assert.ok(start>=0&&end>start);
  assert.equal(createHash('sha256').update(source.slice(start,end)).digest('hex'),
    '29bffb52a44826e0e885ef578c230338f2a19544770e8df9d3cfabac6e3d5450');
  assert.ok(source.split('\n').includes("import { XMLParser, XMLValidator } from 'fast-xml-parser';"));
  assert.ok(source.split('\n').includes('const REPORT_LIMIT = 4 * 1024 * 1024;'));
});
