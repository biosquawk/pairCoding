import { XMLParser, XMLValidator } from 'fast-xml-parser';
export const REPORT_LIMIT = 4 * 1024 * 1024;
export interface JUnitCounts { count: number; failures: number; errors: number; skipped: number }
type Dialect = 'strict' | 'node';
type Counts = { tests: number; failures: number; errors: number; skipped: number };
const counters = ['tests', 'failures', 'errors', 'skipped'] as const;
type Element = Record<string, unknown>;

function children(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) throw new Error('Invalid children');
  return value;
}

function countCase(value: unknown, totals: Counts) {
  // fast-xml-parser uses an empty string for a self-closing testcase.
  const test = value as Element;
  if (test.testcase !== undefined || test.testsuite !== undefined || test.testsuites !== undefined) {
    throw new Error('Nested test in testcase');
  }
  const failed = Number(test.failure !== undefined);
  const error = Number(test.error !== undefined);
  const skipped = Number(test.skipped !== undefined);
  if (failed + error + skipped > 1) throw new Error('Conflicting outcomes');
  totals.tests++;
  totals.failures += failed;
  totals.errors += error;
  totals.skipped += skipped;
}

function checkCounts(suite: Element, totals: Counts, optional: boolean) {
  for (const key of counters) {
    const declared = suite['@_' + key];
    if (declared === undefined && (optional || (key !== 'tests' && totals[key] === 0))) continue;
    if (typeof declared !== 'string' || !/^\d+$/.test(declared) || Number(declared) !== totals[key]) {
      throw new Error('Inconsistent ' + key);
    }
  }
}

function suiteElement(value: unknown, dialect: Dialect): Element {
  if (dialect === 'node' && value === '') return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid suite');
  const suite = value as Element;
  if (['testsuites', 'failure', 'error', 'skipped'].some(key => suite[key] !== undefined)) {
    throw new Error('Unexpected suite child');
  }
  return suite;
}

function visit(value: unknown, dialect: Dialect, depth: number): Counts {
  if (depth > 64) throw new Error('Too many nested suites');
  const suite = suiteElement(value, dialect);
  const nested = children(suite.testsuite);
  const aggregate = depth === 0 || nested.length > 0;
  if (dialect === 'strict' && aggregate && (suite.testcase !== undefined || !nested.length)) {
    throw new Error('Invalid aggregate');
  }
  // All counts come from actual XML elements in a bounded document.
  const totals: Counts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const child of nested) {
    const counts = visit(child, dialect, depth + 1);
    for (const key of counters) totals[key] += counts[key];
  }
  for (const test of children(suite.testcase)) countCase(test, totals);
  checkCounts(suite, totals, aggregate || dialect === 'node');
  return totals;
}

/** Strict default preserves the legacy conservative dialect. Node's reporter also
 * emits direct root cases and omits counters; count real elements, never comments.
 * Only the trusted outcome adapter selects that dialect. Errors remain separate.
 */
export function parseJUnit(xml: string, dialect: Dialect = 'strict'): JUnitCounts | null {
  if (Buffer.byteLength(xml) > REPORT_LIMIT || /<!\s*(DOCTYPE|ENTITY)/i.test(xml) || XMLValidator.validate(xml) !== true) return null;
  const parser = new XMLParser({ ignoreDeclaration: true, ignorePiTags: true, ignoreAttributes: false, attributeNamePrefix: '@_',
    parseAttributeValue: false, processEntities: false, isArray: name => name === 'testsuite' || name === 'testcase' });
  try {
    const parsed = parser.parse(xml);
    // The XML validator accepts sibling root suites. A report is one document.
    if (Object.keys(parsed).length !== 1) return null;
    if (parsed.testsuites === undefined && parsed.testsuite?.length !== 1) return null;
    const root = parsed.testsuites ?? { testsuite: parsed.testsuite };
    const totals = visit(root, dialect, 0);
    return { count: totals.tests, failures: totals.failures, errors: totals.errors, skipped: totals.skipped };
  } catch { return null; }
}
