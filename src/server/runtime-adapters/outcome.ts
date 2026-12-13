import { matchesImage, matchesTools } from './pins';
import path from 'node:path';
import { decodeSpec } from '../../../scripts/runtime-spec.mjs';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import type { AdapterOutcome, CollectedArtifacts, ExecutionExit, ExecutionPlan } from '../execution/ports';
import { parseJUnit, REPORT_LIMIT, type JUnitCounts } from '../junit';
import { inside, readRegular, safeId } from '../execution/files';
export type ArtifactReader = (file: string, maxBytes: number) => Promise<Uint8Array>;
/** Bounded regular non-symlink read. Executor supplies scoped, immutable collection, never workspace. */
/** noFollowFlag is an optimization, NEVER the authority; tests can emulate Windows absence with0. */
export async function readRegularArtifact(file: string, maxBytes: number, noFollowFlag = constants.O_NOFOLLOW ?? 0): Promise<Uint8Array> {
  if (!path.isAbsolute(file) || !Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid artifact read');
  return readRegular(file, maxBytes, noFollowFlag !== 0);
}
export const readArtifact: ArtifactReader = (file,maxBytes)=>readRegularArtifact(file,maxBytes);
const base = (): AdapterOutcome => ({ status: 'FAILED', testOutcome: 'UNKNOWN', testCount: null, skipped: null, failures: null, errors: null, problem: null });
/** The trusted, executor-validated plan fixes ONE sibling layout. Collection paths
 * cannot choose authority: artifacts is still container-writable, collected/files is not. */
function collectedFilesRoot(plan: ExecutionPlan): string | null {
  const input = plan.input, runId = plan.ownership.runId;
  if (!safeId(runId) || input.identity.runId !== runId || !path.isAbsolute(input.immutableDirectory) || path.resolve(input.immutableDirectory) !== input.immutableDirectory) return null;
  const run = path.dirname(input.immutableDirectory);
  if (path.basename(run) !== runId || input.immutableDirectory !== path.join(run, 'input') || input.buildDirectory !== path.join(run, 'build') || input.artifactsDirectory !== path.join(run, 'artifacts')) return null;
  return path.join(run, 'collected', 'files');
}
/** Opt-in belongs to the immutable adapter plan, never XML shape, paths, or tool claims
 * from the collection. Keep the strict parser for all other families/invalid pins. */
function usesNodeJUnit(plan: ExecutionPlan): boolean {
  const { profile, ownership, input, command } = plan;
  if (profile.adapterFamily !== 'node' && profile.adapterFamily !== 'typescript') return false;
  try {
    if (!matchesImage(plan) || !matchesTools(plan) || command.executable !== '/opt/paircoach/node/bin/node' ||
        !Array.isArray(command.args) || command.args.length !== 2 ||
        command.args[0] !== '/opt/paircoach/runtime-task.mjs' || typeof command.args[1] !== 'string') return false;
    const spec = decodeSpec(command.args[1]);
    return spec.family === profile.adapterFamily && spec.runId === ownership.runId &&
      spec.manifestSha256 === input.identity.manifestSha256 && spec.mode === plan.mode;
  } catch { return false; }
}

type Report = CollectedArtifacts['files'][number];
function validReport(file: Report, root: string): boolean {
  return file.freshForRun === true && Number.isSafeInteger(file.bytes) && file.bytes >= 0 &&
    file.bytes <= REPORT_LIMIT && path.resolve(file.path) === file.path &&
    inside(root, file.path) && /\.xml$/i.test(file.path);
}

async function collectJUnit(plan: ExecutionPlan, artifacts: CollectedArtifacts, read: ArtifactReader): Promise<JUnitCounts | null> {
  const root = collectedFilesRoot(plan);
  if (!root || !Array.isArray(artifacts.files)) return null;
  const files = artifacts.files.filter(f => f.kind === 'JUNIT_XML');
  if (!files.length || files.length > 64 || new Set(files.map(f => f.path)).size !== files.length) return null;
  const dialect = usesNodeJUnit(plan) ? 'node' : 'strict';
  const sum: JUnitCounts = { count: 0, failures: 0, errors: 0, skipped: 0 };
  let total = 0;
  for (const file of files) {
    if (!validReport(file, root)) return null;
    total += file.bytes;
    if (total > 16 * 1024 * 1024) return null;
    const bytes = await read(file.path, REPORT_LIMIT);
    if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) return null;
    const parsed = parseJUnit(new TextDecoder('utf-8', { fatal: true }).decode(bytes), dialect);
    if (!parsed) return null;
    for (const key of Object.keys(sum) as (keyof JUnitCounts)[]) sum[key] += parsed[key];
  }
  return sum;
}

export async function interpretOutcome(plan: ExecutionPlan, exit: ExecutionExit, artifacts: CollectedArtifacts, read: ArtifactReader = readArtifact): Promise<AdapterOutcome> {
  const result = base();
  const sameHandle = exit.handle.runId === plan.ownership.runId && artifacts.handle.runId === exit.handle.runId && artifacts.handle.opaqueId === exit.handle.opaqueId;
  if (!sameHandle || artifacts.inputManifestSha256 !== plan.input.identity.manifestSha256 || !Number.isInteger(exit.exitCode)) {
    result.problem = { code: 'ARTIFACT_IDENTITY_MISMATCH', message: 'Exit/collection/input do not belong to this Run.', recovery: 'Reconcile the retained Run collection; never reuse old reports.', retryable: false }; return result;
  }
  if (plan.mode === 'RUN_MAIN') { result.status = exit.exitCode === 0 ? 'SUCCEEDED' : 'FAILED'; result.testOutcome = 'NOT_APPLICABLE'; return result; }
  const sum = await collectJUnit(plan, artifacts, read).catch(() => null);
  if (!sum) return result; // A zero exit code alone is not evidence that tests passed.
  Object.assign(result, { testCount: sum.count, failures: sum.failures, errors: sum.errors, skipped: sum.skipped });
  result.testOutcome = sum.count === 0 ? 'NO_TESTS' : exit.exitCode === 0 && sum.count > sum.skipped && sum.failures === 0 && sum.errors === 0 ? 'PASSED' : 'FAILED';
  result.status = result.testOutcome === 'PASSED' ? 'SUCCEEDED' : 'FAILED';
  return result;
}
