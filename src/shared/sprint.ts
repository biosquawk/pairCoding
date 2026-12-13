/** Persisted facts, not a model assessment. Old projects omit sprint. */
export interface LearningTask {
  id:string; topicId:string; title:string; difficulty:number; estimatedMinutes:number;
  exercisePath:string; sourceIds:string[]; kind:'IMPLEMENTATION'|'BUGFIX'; ready:boolean;
}
export interface KnowledgeFragment {
  id:string; sourceKind:'AUTHOR_TRAINING'|'USER_MATERIAL'|'REFERENCE';
  sourceTitle:string; section:string; text:string; quote?:string;
}
export interface LearningPack {
  id:string; version:string; title:string; topics:{id:string;title:string}[];
  ordered?:boolean;
  tasks:LearningTask[]; sources:KnowledgeFragment[];
}
export type SprintAction = 'start'|'new'|'next'|'easier'|'harder'|'deeper'|'bugfix'|'example'|'selfAssess'|'resume'|'topic'|'openTask'|'extend';
export interface SprintRun {
  runId:string; inputVersion:number; outcome:'PASSED'|'FAILED'|'UNKNOWN'; testCount:number|null;
}
export type AttemptOutcome = 'IN_PROGRESS'|'TESTED'|'ASSISTED'|'DECLARED_SKIP'|'INTERRUPTED'|'REVIEW';
export interface SprintAttempt {
  attemptId:string; taskId:string; sessionId:string; startedAt:string;
  outcome:AttemptOutcome; runs:SprintRun[]; help:boolean; selfAssessment:number|null;
}
export interface SprintState {
  previous?:SprintState[];
  sprintId:string; packId:string; packVersion:string; topics:string[];
  startLevel:number; budgetMinutes:number; elapsedMs:number; status:'ACTIVE'|'SUSPENDED'|'FINISHED';
  activeAttemptId:string; attempts:SprintAttempt[];
  recommendation:{taskId:string|null;reason:string};
  requests:{requestId:string;payloadHash:string}[];
}
export interface SprintView {pack:LearningPack;sprint:SprintState|null;currentVersion:number|null}
export interface SprintCommand {
  requestId:string;clientId:string;projectId:string;sessionId:string|null;
  expectedSprintId:string|null;expectedAttemptId:string|null;action:SprintAction;
  topics?:string[];level?:number;budgetMinutes?:number;selfAssessment?:number;topicId?:string;taskId?:string;
}

/** A deterministic, bounded selection over available tasks only. No AI or IO. */
export function hasCurrentSprintPass(attempt: SprintAttempt | undefined, version: number | null): boolean {
  if (!attempt) return false;
  for (let index = attempt.runs.length - 1; index >= 0; index--) {
    const run = attempt.runs[index];
    if (run.inputVersion === version) return run.outcome === 'PASSED';
  }
  return false;
}

function difficultyChange(action:SprintAction, attempt:SprintAttempt|undefined, passed:boolean, version:number|null) {
  if (action !== 'next') return action;
  if (passed) return (attempt?.selfAssessment??3)>=4 ? 'harder' : 'next';
  const failures=attempt?.runs.filter(r=>r.outcome==='FAILED'&&r.inputVersion===version).length??0;
  return failures>=2 ? 'easier' : 'next';
}

function orderedTask(task:LearningTask|undefined, sprint:SprintState, reason:string):SprintState['recommendation'] {
  if (!task) return {taskId:null,reason:'NO_AVAILABLE_TASK'};
  if (task.estimatedMinutes > sprint.budgetMinutes-sprint.elapsedMs/60000)
    return {taskId:null,reason:'BUDGET_SUMMARY_OR_CONTINUE'};
  return {taskId:task.id,reason};
}

export function selectTask(pack:LearningPack,s:SprintState,action:SprintAction,version:number|null):SprintState['recommendation'] {
  const attempt=s.attempts.find(a=>a.attemptId===s.activeAttemptId);
  const current=pack.tasks.find(t=>t.id===attempt?.taskId);
  const visited=new Set(s.attempts.filter(a=>a.outcome!=='IN_PROGRESS').map(a=>a.taskId));
  let candidates=pack.tasks.filter(t=>t.ready && s.topics.includes(t.topicId) && t.id!==current?.id);
  const same=candidates.filter(t=>t.topicId===current?.topicId);
  const passed=hasCurrentSprintPass(attempt,version);
  if (pack.ordered && ['start','new','next'].includes(action)) {
    const unseen = (task:LearningTask) => !visited.has(task.id);
    // After a jump, continue from that lesson before returning to earlier gaps.
    const following = pack.tasks.slice(current ? pack.tasks.indexOf(current) + 1 : 0)
      .find(t=>t.ready && s.topics.includes(t.topicId) && unseen(t));
    return orderedTask(following ?? candidates.find(unseen), s, passed?'PASSED_NEXT':'AVAILABLE_IN_SELECTED_TOPICS');
  }
  const change=difficultyChange(action,attempt,passed,version);
  const harder=change==='harder',easier=change==='easier';
  if(easier) {
    candidates=same.filter(t=>t.difficulty<(current?.difficulty??s.startLevel));
    if(!candidates.length)return {taskId:null,reason:'NO_EASIER_HINT_AVAILABLE'};
  } else if(harder) {
    const higher=same.filter(t=>t.difficulty>(current?.difficulty??s.startLevel));
    candidates=higher.length?higher:candidates.filter(t=>t.topicId!==current?.topicId&&!visited.has(t.id));
  } else if(action==='deeper') candidates=same.filter(t=>!visited.has(t.id));
  else if(action==='bugfix') candidates=candidates.filter(t=>t.kind==='BUGFIX'&&!visited.has(t.id));
  else {
    candidates=candidates.filter(t=>!visited.has(t.id));
    if(same.some(t=>!visited.has(t.id)))candidates=candidates.filter(t=>t.topicId===current?.topicId);
  }
  const remaining=s.budgetMinutes-s.elapsedMs/60000;
  const fitting=candidates.filter(t=>t.estimatedMinutes<=remaining);
  if(!fitting.length)return {taskId:null,reason:candidates.length?'BUDGET_SUMMARY_OR_CONTINUE':'NO_AVAILABLE_TASK'};
  const target=current?.difficulty??s.startLevel;
  fitting.sort((a,b)=> {
    if(easier)return b.difficulty-a.difficulty||a.id.localeCompare(b.id);
    if(harder)return a.difficulty-b.difficulty||a.id.localeCompare(b.id);
    return Math.abs(a.difficulty-target)-Math.abs(b.difficulty-target)||a.id.localeCompare(b.id);
  });
  return {taskId:fitting[0].id,reason:easier?'EASIER':harder?'HARDER':passed?'PASSED_NEXT':'AVAILABLE_IN_SELECTED_TOPICS'};
}

export function selectTopicTask(pack: LearningPack, sprint: SprintState, topicId: string | undefined): SprintState['recommendation'] | undefined {
  if (!topicId || !sprint.topics.includes(topicId) || !pack.topics.some(topic => topic.id === topicId)) return;
  const activeTask = currentAttempt(sprint).taskId;
  if (pack.ordered) {
    const available = pack.tasks.filter(t => t.ready && t.topicId===topicId && t.id!==activeTask);
    const visited = new Set(sprint.attempts.map(a=>a.taskId));
    return orderedTask(available.find(t=>!visited.has(t.id)) ?? available[0], sprint, 'SELECTED_TOPIC');
  }
  const remaining = sprint.budgetMinutes - sprint.elapsedMs / 60000;
  const fitting = pack.tasks.filter(task =>
    task.ready && task.topicId === topicId && task.id !== activeTask && task.estimatedMinutes <= remaining);
  fitting.sort((a, b) => a.difficulty - b.difficulty || a.id.localeCompare(b.id));
  const taskId = fitting[0]?.id ?? null;
  return { taskId, reason: taskId ? 'SELECTED_TOPIC' : 'NO_AVAILABLE_TASK' };
}

export function currentAttempt(s:SprintState):SprintAttempt {
  const a=s.attempts.find(a=>a.attemptId===s.activeAttemptId);
  if(!a)throw Error('SPRINT_ATTEMPT_MISSING');
  return a;
}
export function closeAttempt(a:SprintAttempt,version:number,action:SprintAction):void {
  const tested=hasCurrentSprintPass(a,version);
  a.outcome=tested?(a.help?'ASSISTED':'TESTED'):action==='harder'?'DECLARED_SKIP':a.runs.some(r=>r.outcome==='FAILED')?'REVIEW':'INTERRUPTED';
}
function validId(value: unknown): boolean {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
}
const sprintActionFields: Record<SprintAction, readonly string[]> = {
  start: ['topics', 'level', 'budgetMinutes'],
  new: ['topics', 'level', 'budgetMinutes'],
  next: [], easier: [], harder: [], deeper: [], bugfix: [], example: [], resume: [],
  selfAssess: ['selfAssessment'],
  topic: ['topicId'],
  openTask: ['taskId'],
  extend: ['budgetMinutes'],
};
const sprintCommandFields = ['requestId', 'clientId', 'projectId', 'sessionId', 'expectedSprintId', 'expectedAttemptId', 'action'];

/** Validate the wire envelope. Action-specific values are checked against the current sprint. */
export function validSprintCommandEnvelope(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as SprintCommand;
  if (typeof command.action !== 'string' || !Object.hasOwn(sprintActionFields, command.action)) return false;
  if (command.action === 'openTask' && !validId(command.taskId)) return false;
  const requiredIds = [command.requestId, command.clientId, command.projectId];
  const optionalIds = [command.sessionId, command.expectedSprintId, command.expectedAttemptId];
  const fields = [...sprintCommandFields, ...sprintActionFields[command.action]];
  return requiredIds.every(validId) && optionalIds.every(id => id === null || validId(id)) &&
    Object.keys(command).every(key => fields.includes(key));
}
function integerInRange(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function validSprintSettings(sprint: SprintState): boolean {
  return [sprint.sprintId, sprint.packId, sprint.packVersion, sprint.activeAttemptId].every(validId) &&
    ['ACTIVE', 'SUSPENDED', 'FINISHED'].includes(sprint.status) &&
    integerInRange(sprint.startLevel, 1, 5) && integerInRange(sprint.budgetMinutes, 1, 1440) &&
    integerInRange(sprint.elapsedMs, 0, Number.MAX_SAFE_INTEGER);
}
function validSprintTopics(topics: SprintState['topics']): boolean {
  return Array.isArray(topics) && topics.length > 0 && topics.length <= 20 &&
    topics.every(validId) && new Set(topics).size === topics.length;
}
function validSprintRecommendation(value: SprintState['recommendation']): boolean {
  return !!value && (value.taskId === null || validId(value.taskId)) &&
    typeof value.reason === 'string' && value.reason.length <= 200;
}
function validSprintRequest(request: SprintState['requests'][number]): boolean {
  return !!request && validId(request.requestId) && typeof request.payloadHash === 'string' &&
    /^[a-f0-9]{64}$/.test(request.payloadHash);
}
function validSprintRun(run: SprintRun): boolean {
  return !!run && validId(run.runId) && integerInRange(run.inputVersion, 0, Number.MAX_SAFE_INTEGER) &&
    ['PASSED', 'FAILED', 'UNKNOWN'].includes(run.outcome) &&
    (run.testCount === null || integerInRange(run.testCount, 0, Number.MAX_SAFE_INTEGER));
}
function validSprintRuns(runs: SprintRun[]): boolean {
  if (!Array.isArray(runs) || runs.length > 1000) return false;
  const ids = new Set<string>();
  for (const run of runs) {
    if (!validSprintRun(run) || ids.has(run.runId)) return false;
    ids.add(run.runId);
  }
  return true;
}
function validSprintAttempt(attempt: SprintAttempt): boolean {
  return !!attempt && [attempt.attemptId, attempt.taskId, attempt.sessionId].every(validId) &&
    typeof attempt.startedAt === 'string' && Number.isFinite(Date.parse(attempt.startedAt)) &&
    typeof attempt.help === 'boolean' &&
    ['IN_PROGRESS', 'TESTED', 'ASSISTED', 'DECLARED_SKIP', 'INTERRUPTED', 'REVIEW'].includes(attempt.outcome) &&
    (attempt.selfAssessment === null || integerInRange(attempt.selfAssessment, 1, 5)) &&
    validSprintRuns(attempt.runs);
}
function validSprintAttempts(attempts: SprintAttempt[], activeAttemptId: string): boolean {
  if (!Array.isArray(attempts) || attempts.length > 1000) return false;
  const ids = new Set<string>();
  for (const attempt of attempts) {
    if (!validSprintAttempt(attempt) || ids.has(attempt.attemptId)) return false;
    ids.add(attempt.attemptId);
  }
  return ids.has(activeAttemptId);
}
/** Reject corrupt state on durable reopen. IO identities are checked by the server. */
export function validSprint(value: unknown, depth = 0): value is SprintState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sprint = value as SprintState;
  const previous = sprint.previous;
  if (previous !== undefined && (!Array.isArray(previous) || previous.length > 20 ||
    depth > 0 || !previous.every(item => validSprint(item, depth + 1)))) return false;
  return validSprintSettings(sprint) && validSprintTopics(sprint.topics) &&
    validSprintRecommendation(sprint.recommendation) &&
    Array.isArray(sprint.requests) && sprint.requests.length <= 1000 && sprint.requests.every(validSprintRequest) &&
    validSprintAttempts(sprint.attempts, sprint.activeAttemptId);
}
