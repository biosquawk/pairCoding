/** Stable private execution identity. Never derive installation ownership from a container/PID.
 * The composition root supplies an approved application-state directory OUTSIDE the workspace.
 */
import path from 'node:path';
import fs from 'node:fs';
const requireEmptyState = (directory: string) => fs.readdirSync(directory).length === 0;
import { randomUUID } from 'node:crypto';
import { validId, AppError } from '../errors';
import type { ExecutionPlan } from '../execution/ports';
import { canonical, canonicalDirectory, createRecord, privateDirectory, readRecord, replaceRecord, sha256 } from './storage';
import { DurableRunJournal } from '../execution/DurableRunJournal';
export interface RuntimeExecutionLayout {
  readonly stateDirectory: string;
  readonly runRoot: string;
  readonly journalDirectory: string;
  readonly installationId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
}
function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function installationOwner(bytes: Buffer, workspaceRoot: string, projectId: string): string | undefined {
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record || canonical(Object.keys(record).sort()) !== canonical(['installationId','projectId','version','workspaceRoot']) ||
      record.version !== 1 || record.workspaceRoot !== workspaceRoot || record.projectId !== projectId || !validId(record.installationId))
    return;
  return record.installationId;
}
const planHash = (plan: ExecutionPlan) => sha256(canonical(plan));

export function createRuntimeExecutionLayout(applicationStateDirectory: string, workspaceRoot: string, projectId: string, readOnlyRoots: readonly string[] = []): RuntimeExecutionLayout {
  canonicalDirectory(workspaceRoot);
  if (!validId(projectId) || !path.isAbsolute(applicationStateDirectory) ||
      path.normalize(applicationStateDirectory) !== applicationStateDirectory ||
      inside(workspaceRoot, applicationStateDirectory) || inside(applicationStateDirectory, workspaceRoot) ||
      readOnlyRoots.some(root => !path.isAbsolute(root) || inside(root, applicationStateDirectory) || inside(applicationStateDirectory, root)))
    throw new AppError(409, 'UNSAFE_RUNTIME_STATE', 'Execution state must be an approved private directory separate from original sources.');
  privateDirectory(applicationStateDirectory);
  const projects = path.join(applicationStateDirectory, 'projects'); privateDirectory(projects);
  const stateDirectory = path.join(projects, sha256(workspaceRoot)); privateDirectory(stateDirectory);
  const file = path.join(stateDirectory, 'installation.json');
  let bytes = readRecord(file, 4096, true);
  if (bytes === null) {
    if (requireEmptyState(stateDirectory) === false) throw new AppError(409, 'RUNTIME_OWNERSHIP_CHANGED', 'Prior runtime state has no durable installation identity. Preserve it for recovery.');
    const next = Buffer.from(canonical({ version: 1, workspaceRoot, projectId, installationId: randomUUID() }));
    try { createRecord(file, next); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    bytes = readRecord(file, 4096)!;
  }
  const installationId = installationOwner(bytes, workspaceRoot, projectId);
  if (!installationId)
    throw new AppError(409, 'RUNTIME_OWNERSHIP_CHANGED', 'Retain original execution ownership; do not replace installation identity.');
  const runRoot = path.join(stateDirectory, 'runs'); privateDirectory(runRoot);
  const journalDirectory = path.join(stateDirectory, 'journal'); privateDirectory(journalDirectory);
  return Object.freeze({ stateDirectory, runRoot, journalDirectory, installationId, projectId, workspaceRoot });
}

async function retireRelocatedRuns(retained: RuntimeExecutionLayout, plans: readonly ExecutionPlan[],
  retiredPlanHashes: readonly string[], unresolvedRun: boolean): Promise<string[]> {
  const {workspaceRoot, stateDirectory, journalDirectory, runRoot, projectId, installationId} = retained;
  // existsSync follows a dangling link and also hides lookup failures. Only
  // a genuinely absent original name permits re-anchoring a moved exercise.
  if (unresolvedRun || fs.lstatSync(workspaceRoot, {throwIfNoEntry:false}) ||
      journalDirectory !== path.join(stateDirectory, 'journal') || runRoot !== path.join(stateDirectory, 'runs') ||
      path.basename(stateDirectory) !== sha256(workspaceRoot)) throw Error('Foreign retained layout');
  canonicalDirectory(journalDirectory);
  const bytes = readRecord(path.join(stateDirectory, 'installation.json'), 4096)!;
  if (!installationId || installationOwner(bytes, workspaceRoot, projectId) !== installationId)
    throw Error('Foreign retained layout');

  const records = await new DurableRunJournal(journalDirectory, installationId).list();
  const retired = new Set(retiredPlanHashes);
  const activePlans = plans.filter(plan => !retired.has(planHash(plan)));
  const activeHashes = new Set(activePlans.map(planHash));
  const settled = new Set(records.map(record => planHash(record.plan)));
  if (records.some(record => record.phase !== 'REMOVED') || records.length !== activePlans.length ||
      settled.size !== records.length || activeHashes.size !== activePlans.length ||
      ![...activeHashes].every(hash => settled.has(hash)) ||
      activePlans.some(plan => plan.input.projectId !== projectId))
    throw Error('Foreign retained layout: original Run ownership is unresolved');
  return [...retiredPlanHashes, ...settled];
}

function readRetainedLayout(bytes: Buffer): {layout: RuntimeExecutionLayout; retired: string[]} {
  const value = JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
  if (!value || ![1,2].includes(value.version)) throw Error('Corrupt retained execution layout');
  const body = value.version === 2 ? {layout:value.layout, retiredPlanHashes:value.retiredPlanHashes} : value.layout;
  if (value.sha256 !== sha256(canonical(body))) throw Error('Corrupt retained execution layout');
  if (!value.layout) throw Error('Foreign retained layout');
  const retired = value.version === 2 ? value.retiredPlanHashes : [];
  if (!Array.isArray(retired) || !retired.every((digest: unknown) =>
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))) throw Error('Corrupt retired Run inventory');
  return {layout:value.layout, retired};
}

/** Stable per-project anchor is independent of today's runnable settings/configuration.
 * On the first upgraded startup, original admissions locate the original private layout;
 * no scanning/discovery or later prepared-cache lookup is permitted. */
export async function retainRuntimeExecutionLayout(dataDirectory:string, applicationStateDirectory:string,
  workspaceRoot:string, projectId:string, plans:readonly ExecutionPlan[],
  readOnlyRoots:readonly string[]=[], unresolvedRun=false):Promise<RuntimeExecutionLayout & { retiredPlanHashes: readonly string[] }> {
  const file=path.join(dataDirectory,'runtime-execution-layout.json'), bytes=readRecord(file,1024*1024,true);
  let retained:RuntimeExecutionLayout|undefined;
  let retiredPlanHashes: string[] = [];
  let moved = false;
  if(bytes) {
    const previous = readRetainedLayout(bytes);
    retained = previous.layout;
    retiredPlanHashes = previous.retired;
    if (retained.workspaceRoot === workspaceRoot) {
      if (retained.projectId !== projectId) throw Error('Foreign retained layout');
      applicationStateDirectory=path.dirname(path.dirname(retained.stateDirectory));
    } else {
      retiredPlanHashes = await retireRelocatedRuns(retained, plans, retiredPlanHashes, unresolvedRun);
      retained = undefined;
      moved = true;
    }
  } else if(plans.length) {
    // immutableDirectory = <state>/runs/<exactRunId>/input. All original admissions
    // must independently select the SAME layout; ambiguity is a fence, never new ownership.
    const roots=plans.map(p=>path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(p.input.immutableDirectory))))));
    if(new Set(roots).size!==1)throw Error('Original Run admissions disagree on private execution layout');
    applicationStateDirectory=roots[0];
  }
  const layout=createRuntimeExecutionLayout(applicationStateDirectory,workspaceRoot,projectId,readOnlyRoots);
  if(retained && canonical(retained)!==canonical(layout))throw Error('Retained execution layout changed');
  const retired = new Set(retiredPlanHashes);
  for(const plan of plans)if(!retired.has(planHash(plan)) && (plan.ownership.installationId!==layout.installationId ||
    plan.input.projectId!==projectId || plan.input.immutableDirectory!==path.join(layout.runRoot,plan.ownership.runId,'input') ||
    plan.input.buildDirectory!==path.join(layout.runRoot,plan.ownership.runId,'build') ||
    plan.input.artifactsDirectory!==path.join(layout.runRoot,plan.ownership.runId,'artifacts')))throw Error('Original Run does not belong to retained layout');
  if(!bytes)createRecord(file,Buffer.from(canonical({version:1,layout,sha256:sha256(canonical(layout))})));
  if(moved) {
    const body = {layout, retiredPlanHashes};
    replaceRecord(file,Buffer.from(canonical({version:2,...body,sha256:sha256(canonical(body))})));
  }
  return Object.freeze({...layout, retiredPlanHashes:Object.freeze(retiredPlanHashes)});
}
