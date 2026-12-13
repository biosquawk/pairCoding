/** Public neutral lifecycle: the existing coordinator is the sole Runner implementation. */
export { RuntimeRunner as Runner, RuntimeRunner } from './runtime-coordinator/RuntimeRunner';
export type { RuntimeRunAdmission, RuntimeRunnerOptions } from './runtime-coordinator/RuntimeRunner';
import { parseJUnit as parseReport } from './runtime-adapters/junit';

/** Preserve the public format, including its combined failure and error count. */
export function parseJUnit(xml: string): { count: number; failures: number; skipped: number } | null {
  const report = parseReport(xml);
  return report && { count: report.count, failures: report.failures + report.errors, skipped: report.skipped };
}
