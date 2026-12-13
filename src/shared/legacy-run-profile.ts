import type { RunProfile } from './protocol';

type Fields = Partial<Record<keyof RunProfile, unknown>>;
const boundedText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024;

export function legacyRunProfileIssue({ executable, cwd, args, timeoutMs, testReportFormat, testReportGlob }: Fields) {
  if (!boundedText(executable) || /[\0\r\n]/.test(executable) || !boundedText(cwd) || cwd.includes('\0'))
    return 'COMMAND';
  if (!Array.isArray(args) || args.length > 100 ||
      args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0')))
    return 'ARGUMENTS';
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000)
    return 'TIMEOUT';
  if (testReportFormat !== 'NONE' && testReportFormat !== 'JUNIT_XML') return 'REPORT_FORMAT';
  if (testReportGlob !== null && !boundedText(testReportGlob)) return 'REPORT_GLOB';
  return null;
}
