import { coachTraceId } from './coach/CoachOtlpOutbox';
import { CoachTelemetry, coachMetrics, sessionSummaries } from './coach/CoachTelemetry';
import { isCoachModelTier, isLegacyCoachModelTier } from '../shared/coachModel';
import { llmSettings } from './coach/llmConfig';
import {localizeDiagnostic} from '../shared/localizeDiagnostic';
import { DurableProjectStore } from './DurableProjectStore';
import { isLocale, validProjectWorkspace, type Locale, type DurableProjectState } from '../shared/durable-project';
import { providerObservation } from './coach/provider';
import { ConnectorManager } from './coach/ConnectorManager';
import { coachLocaleInstruction } from './coach/prompt';
import { coachApiSecrets } from './coach/credentials';
import { ModelBudget } from './coach/ModelBudget';
import { TokenUsageStore } from './coach/TokenUsageStore';
import { tokenUsageSocketProtocol } from '../shared/token-usage';
import { canRequestCoachFromEdit } from './coach/editorRequest';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {listFolders} from './FolderBrowser';
import { validId } from './errors';
import { WebSocketServer, WebSocket } from 'ws';
import { WorkspaceService } from './WorkspaceService';
import { SessionController } from './SessionController';
import { WriteGate } from './WriteGate';
import { CoachAdapter, type CoachProvider } from './CoachAdapter';
import { ReportService, REPORT_HISTORY_LIMIT, REPORT_SYSTEM_PROMPT, type FrozenFacts, type ReportSummary } from './ReportService';
import { isContextPathAllowed, matchesContextPattern, redactChatText, redactSecrets, REPORT_AI_BYTES } from './coach/context';
import type { Settings } from '../shared/protocol';
import {projectCoachRunFacts, projectRunFacts, type RunFacts} from './coach/runFacts';
import type { ChatEntry, CoachDecision, Document, Proposal, Report, Run } from '../shared/protocol';
import { apiError, CommandLedger, TransportError, validateRequest, type CommandLedgerOptions, type ClientMessage } from './transport';
import { validateReconcileMutationRequestV2, validateMutationOutcomeV2, validateRunV2, validateV2WireShape, validateV2Request } from '../shared/validation-v2';
import type { ProjectV2, RunRequestV2, RunV2, SessionBundleV2, UpdateSettingsRequestV2 } from '../shared/runtime-v2';
import type { LanguageView } from '../shared/language-v2';
import { validateLanguageClientMessage } from '../shared/validation-v2';
import type { LanguageDockerDriver } from './language/DockerLanguageDriver';
import type { LanguageBootstrapV2 } from '../shared/language-authority-v2';
import { createRuntimeExecution } from './runtime-coordinator/RuntimeExecution';
import { retainRuntimeExecutionLayout } from './runtime-coordinator/RuntimeExecutionLayout';
import { createRuntimeDockerTransport } from './runtime-coordinator/RuntimeDockerTransport';
import type { DockerTransport } from './execution/DockerTransport';
import type { RuntimeEnvironment, RuntimeReadinessDependencies } from './runtime-config';
import { createRuntimeStartup, requireRuntimeWorkspace, type RuntimeStartup } from './runtime-coordinator/RuntimeStartup';
import { validateRuntimeOpenProjectRequest, validateRuntimeClientMessage, validateRuntimeNetworkPrepareRequest } from './runtime-coordinator/RuntimeHttpValidation';
import { readRuntimeProject, applyRuntimeSettingsMetadata, describeUnavailableExecution, describeUnmeasuredExecution } from './runtime-coordinator/RuntimeProject';
import { RuntimeSettingsMutation } from './runtime-coordinator/RuntimeSettingsMutation';
import { DurableMutationJournal } from './runtime-coordinator/MutationJournal';
import { RuntimeRunMutation } from './runtime-coordinator/RuntimeRunMutation';
import { RuntimeNetworkMaintenance, type RuntimeNetworkPrepareRequest } from './runtime-coordinator/RuntimeNetworkMaintenance';
import { RuntimeClientOwnership } from './runtime-coordinator/RuntimeClientOwnership';
import {canonical,sha256} from './runtime-coordinator/storage';
import {readLearningPack,installLearningTask,learningTaskPath,projectPackPath} from './sprint/LearningPack';
import {sprintContext,sprintReportFacts} from './sprint/sprintFacts';
import {selectTask,selectTopicTask,currentAttempt,closeAttempt,hasCurrentSprintPass,validSprintCommandEnvelope,type SprintState,type SprintView,type SprintCommand} from '../shared/sprint';
import type { ReconcileMutationRequestV2 } from '../shared/runtime-mutation-v2';

/** Network AI receives structural Run facts, never local stdout/stderr or future Run fields. */
export type ReportAIFacts = Pick<FrozenFacts, 'session'|'snapshot'|'chat'|'events'> & {
  runs: RunFacts[];
  [key:string]: unknown;
};

/** Enforce the budget on the complete, final provider serialization (UTF-8 bytes). */
export { REPORT_AI_BYTES };
function findReportTrimTargets(root: { value: unknown }) {
  let text: { owner: Record<string, unknown>; key: string; value: string; bytes: number } | undefined;
  let array: unknown[] | undefined;
  function visit(owner: Record<string, unknown>, key: string): void {
    const value = owner[key];
    if (typeof value === 'string') {
      const bytes = Buffer.byteLength(value, 'utf8');
      if (bytes > (text?.bytes ?? 0)) text = { owner, key, value, bytes };
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value) && value.length > (array?.length ?? 0)) array = value;
    for (const child of Object.keys(value)) visit(value as Record<string, unknown>, child);
  }
  visit(root, 'value');
  return { text, array };
}

// Limit chronological history before trimming individual fields. Otherwise old
// Run IDs can crowd out the learner's question and even short source snippets.
function limitReportHistory(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const facts = value as Record<string, unknown>;
  for (const [key, omitted] of [['runs', 'earlierRunsOmitted'], ['events', 'earlierEventsOmitted']]) {
    const history = facts[key];
    if (!Array.isArray(history) || history.length <= REPORT_HISTORY_LIMIT) continue;
    facts[omitted] = history.length - REPORT_HISTORY_LIMIT;
    facts[key] = history.slice(-REPORT_HISTORY_LIMIT);
  }
}

export function fitReportPayload<T>(value: T, budget = REPORT_AI_BYTES): T {
  const root = { value: structuredClone(value) };
  limitReportHistory(root.value);
  while (Buffer.byteLength(JSON.stringify(root.value), 'utf8') > budget) {
    const { text, array } = findReportTrimTargets(root);
    if (!text) {
      if (!array) throw new Error('REPORT_AI_BUDGET_UNSATISFIABLE');
      array.pop();
      continue;
    }
    const points = Array.from(text.value);
    const keep = points.length > 2 ? Math.floor(points.length / 2) : 0;
    // Halving a long multibyte string is deterministic and never splits a code point.
    text.owner[text.key] = keep ? points.slice(0, keep).join('') + '…' : '';
  }
  return root.value;
}
export interface ServerOptions {
  learningPackPath?:string;
  rootPath?: string; dataDir?: string; token?: string; port?: number;
  observabilityDirectory?: string;
  /** Programmatic options, not HTTP/config/env discovery surfaces. Production composition is index. */
  runtimeArguments?: readonly string[]; runtimeEnvironment?: RuntimeEnvironment;
  runtimeTransport?: Pick<DockerTransport, 'run'>;
  /** Inert historical test seam. Lightweight never constructs a language driver/owner. */
  runtimeLanguageDriver?: LanguageDockerDriver;
  /** Trusted programmatic dependency only, never an env/task/HTTP selector. */
  dockerExecutable?: string;
  runtimeReadiness?: RuntimeReadinessDependencies;
  ledgerOptions?: CommandLedgerOptions; openLedgerOptions?: CommandLedgerOptions;
  devBootstrap?: boolean; staticDir?: string; enableCoach?: boolean; enableExecution?: boolean;
  reportGenerate?: (facts: ReportAIFacts, signal: AbortSignal) => Promise<string>;
  coachProvider?: CoachProvider;
  coachFactory?: (context: ServiceContext) => CoachService;
  executionFactory?: (context: ServiceContext) => ExecutionServices;
}
export interface ServiceContext {
  workspace: WorkspaceService; session: SessionController; gate: WriteGate;
  emit: (type: string, payload: unknown) => void;
  onProposal: (decision: Extract<CoachDecision, {kind:'PROPOSE'}>) => void;
  /** Custom coach services must honor this policy for admission and late asynchronous decisions. */
  canAnalyze?: () => boolean;
  /** Admit a synchronous current context read after SAME FIFO release, excluding language capture. */
  readContext?: <T>(read: () => T, signal: AbortSignal) => Promise<T>;
}
export interface CoachService {
  trigger(reason: 'EDIT'|'CHAT'|'RUN'|'START'|'OVERTIME', message?: ChatEntry): void;
  savedEdit?(document: Readonly<Document>, previousContent: string, editKind?: string): void;
  updateRun?(run:Run):void;
  presenceChanged?(): void;
  resetExerciseThread?(): void;
  connectorChanged?(): void;
  resetAttempt?():void;
  controlReady(payload: any): void; stepRendered(payload: any): void; abort(): void; close(): void;
}
export interface ExecutionServices {
  runner: { setApprovedProfiles(profiles: any[]):void; start(profile: any): Run; get(id: string): Run; stop(id:string): Promise<Run>; stopAll():Promise<void>; list():Run[] };
  reports: { finish(reason: Report['reason'],facts:any):Report; get(sessionId:string):Report; retry(sessionId:string):Report; list?():ReportSummary[]; cancelLocale?():void; close():void };
}
function fail(status: number, code: string, message: string): never { throw new TransportError(status,code,message); }
const clone = <T>(value:T):T => structuredClone(value);

const httpMutationRoutes = new Map<string, { status: number; validate: (body: unknown) => boolean }>([
  ['POST /api/project/open', { status: 201, validate: validateRuntimeOpenProjectRequest }],
  ['PUT /api/project/settings', { status: 200, validate: body => validateV2Request('UpdateSettingsRequest', body) }],
  ['POST /api/file', { status: 200, validate: body => validateRequest('FileOperationRequest', body) }],
  ['POST /api/file-history', { status: 200, validate: body => validateRequest('EditHistoryRequest', body) }],
  ['POST /api/session/start', { status: 200, validate: body => validateRequest('StartSessionRequest', body) }],
  ['POST /api/session/veto', { status: 200, validate: body => validateRequest('VetoRequest', body) }],
  ['POST /api/run', { status: 202, validate: body => validateV2Request('RunRequest', body) }],
  ['POST /api/session/finish', { status: 202, validate: body => validateRequest('FinishRequest', body) }],
  ['POST /api/session/report/retry', { status: 202, validate: body => validateRequest('SessionCommand', body) }],
]);
const httpStopRun = { status: 202, validate: (body: unknown) => validateRequest('SessionCommand', body) };

export function createPairCoachServer(options: ServerOptions = {}) {
  const usageStores = new Map<string, WeakRef<TokenUsageStore>>();
  const connectors = new ConnectorManager();
  const selectableConnector = options.enableCoach === true && !options.coachProvider && !options.coachFactory;
  const token = options.token || randomBytes(32).toString('hex');
  const sensitiveValues = [token, ...coachApiSecrets()];
  const modelCatalog = (() => { try { return llmSettings(); } catch { return undefined; } })();
  const modelOptions = modelCatalog?.profiles.map(({id, label}) => ({id, label}));
  // An old Auto selection resolves to the configured default.
  modelOptions?.sort((a,b) => Number(b.id === modelCatalog?.defaultProfile) - Number(a.id === modelCatalog?.defaultProfile));

  const devBootstrap = options.devBootstrap ?? process.env.NODE_ENV !== 'production';
  const port = options.port ?? 8080;
  if(!Number.isInteger(port) || port<0 || port>65535) fail(400,'INVALID_PORT','Use a valid loopback port.');
  if ([8765,8766,8767,8768].includes(port)) fail(400,'PORT_FORBIDDEN','Port zastrzeżony.');
  const observationRoot = options.observabilityDirectory ?? process.env.PAIRCOACH_OBSERVABILITY_DIR ??
    (options.dataDir ? path.join(options.dataDir,'coach-observability') :
      port === 0 ? undefined : path.join(homedir(),'.local','state','paircoach','observability-'+port));
  const telemetry = observationRoot ? new CoachTelemetry(path.resolve(observationRoot),{
    secrets:sensitiveValues, endpoint:process.env.PAIRCOACH_OTLP_ENDPOINT, pricing:process.env.PAIRCOACH_LLM_PRICING,
  }) : undefined;
  // Construct/recover the real canonical V2 core before listen, never a mock/temp project.
  // A configured Docker transport is a separate composition step; absence cannot run a host task.
  const startupOptions = { argv: [...(options.runtimeArguments ?? [])],
    environment: options.runtimeEnvironment, dataDir:options.dataDir };
  const startupTransports = new WeakMap<RuntimeStartup, { transport: DockerTransport; install(transport: DockerTransport): void }>();
  const constructStartup = async (root?: string, empty=false) => {
    let installed: DockerTransport | undefined = options.runtimeTransport;
    const transport: DockerTransport = { run: (args, bounds) => {
      if(!installed) throw new TransportError(503, 'DOCKER_CLI_UNAVAILABLE', 'Canonical runtime transport is not available. Manual editing remains available.');
      return installed.run(args, bounds);
    } };
    const value = await createRuntimeStartup({ ...startupOptions, explicitWorkspaceRoot: root, transport, empty });
    startupTransports.set(value, { transport, install(value) { installed = value; } });
    return value;
  };
  let startup: RuntimeStartup;
  let workspace!: WorkspaceService, session!: SessionController, gate!: WriteGate;
  function currentCore() {
    if(!startup) fail(409,'PROJECT_INITIALIZING','Canonical project recovery has not completed. Await listen before accessing the core.');
    if(closing) fail(503,'SESSION_CLOSED','Server is closed.');
    return requireRuntimeWorkspace(startup);
  }
  const makeCore = (root: string) => constructStartup(root);
  const sessionLedgerOptions={...options.ledgerOptions};
  const makeLedgers=()=>({ledger:new CommandLedger(sessionLedgerOptions),proposalOutcomes:new CommandLedger(sessionLedgerOptions)});
  let {ledger,proposalOutcomes}=makeLedgers();
  // OpenProjectRequest has no old sessionId: never forget an open receipt on adoption.
  const openLedger=new CommandLedger({...options.openLedgerOptions,
    limitMessage:options.openLedgerOptions?.limitMessage ?? 'Osiągnięto budżet otwarć projektów tego serwera. Zachowaj dane i uruchom ponownie lokalny serwer.'});
  let durable:DurableProjectStore|null=null, locale:Locale='pl', projectError:string|null=null;
  let chat:ChatEntry[] = [], proposals:Proposal[] = [], report:Report|null = null, lastCoachRun:RunV2|undefined;
  const facts:unknown[] = [];
  let seq = 0, closing = false, transitioning = false, persistingFinish = false;
  let controlPreparing = false; // Existing CONTROL_PREPARE is not represented by Session.writeOwner yet.
  let coach:CoachService|undefined, execution:ExecutionServices|undefined;
  let reports:ExecutionServices['reports']|undefined;
  let runtimeExecution: ReturnType<typeof createRuntimeExecution> | undefined;
  type Peer = {
    id: string;
    clientId: string | null;
    authenticated: boolean;
    refreshing: boolean;
    readinessDeferred: boolean;
    alive: boolean;
    count: number;
    since: number;
    queued: number;
    queue: Promise<void>;
    handshakeGeneration: string | null;
    leaseSession: SessionController | null;
  };
  const peers = new Map<WebSocket, Peer>();
  const projectHandoffMs = 3000;
  let projectHandoff: { session: SessionController; timer: NodeJS.Timeout } | undefined;
  const server = http.createServer((req,res) => { void handleHttp(req,res); });
  server.requestTimeout = 10000; server.headersTimeout = 10000; server.maxHeadersCount = 64;
  const wss = new WebSocketServer({ noServer:true, maxPayload: 6*1024*1024, perMessageDeflate:false });

  function envelope(type:string,payload:unknown,messageId:string=randomUUID()) {
    const message = {protocolVersion:'3.0',messageId,sessionId:session.state.sessionId,seq:++seq,type,payload};
    session.state.lastServerSeq = seq;
    if(type==='SESSION_SNAPSHOT') (payload as SessionBundleV2).session.lastServerSeq=seq;
    return message;
  }
  function recordRunState(run: Run) {
    recordSprintRun(run);
    if (!run.finishedAt) return;
    facts.push({ type: 'RUN', run: clone(run) });
    if (!durable || !validateRunV2(run)) return;
    const summary = projectCoachRunFacts(run, text => redactSecrets(text, sensitiveValues));
    const outputTail = summary.outputTail ?? '';
    lastCoachRun = { ...run, outputTail, outputTruncated: run.outputTruncated || outputTail !== run.outputTail,
      processProblem: summary.processProblem ?? null, serviceReadiness: null };
  }

  function recordPublishedMessage(message: ReturnType<typeof envelope>) {
    const { type, payload } = message;
    if (type === 'COACH_STEP_EDIT' || type === 'CONTROL_STATE') facts.push(clone(message));
    if (durable && type === 'COACH_STEP_EDIT') {
      const sprint = durable.snapshot().sprint;
      if (sprint && sprintOwnsCurrent(sprint)) durable.update(state => { currentAttempt(state.sprint!).help = true; });
    }
    if (durable && (type === 'COACH_STEP_EDIT' || type === 'RUN_STATE')) {
      observeProject(type, (payload as { path?: string }).path ?? null);
    }
    if (type === 'RUN_STATE') recordRunState(payload as Run);
    if (type === 'SESSION_REPORT') report = clone(payload as Report);
    recordPublishedConversation(message);
  }

  function recordPublishedConversation(message: ReturnType<typeof envelope>) {
    const { type, payload } = message;
    const isChatHint = type === 'COACH_HINT_BUBBLE' && (payload as { source?: string }).source !== 'EDITOR_REQUEST';
    if (type !== 'CHAT_REPLY' && type !== 'ACTION_PROPOSAL' && !isChatHint) return;
    chat.push({
      messageId: isChatHint ? (payload as { id: string }).id : message.messageId,
      author: 'COACH',
      text: type === 'ACTION_PROPOSAL' ? (payload as Proposal).questionText : (payload as { text: string }).text,
      createdAt: (payload as { createdAt?: string }).createdAt ?? new Date().toISOString(),
      locale,
    });
    if (!durable) chat = chat.slice(-100);
    persistProject();
  }

  function sendPublishedMessage(message: ReturnType<typeof envelope>, encoded: string, usageSnapshot: string | null) {
    for (const [ws, peer] of peers) {
      if (!peer.authenticated || ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > 8 * 1024 * 1024) {
        ws.close(1013, 'Slow consumer');
        continue;
      }
      if (ws.protocol === tokenUsageSocketProtocol) ws.send(usageSnapshot ?? encoded);
      else if (message.type === 'TOKEN_USAGE_UPDATED')
        ws.send(JSON.stringify({ ...message, type: 'SESSION_STATE', payload: session.getSession() }));
      else ws.send(encoded);
    }
  }

  function notifyCoachOfPublishedRun(run: Run) {
    if (!run.finishedAt) return;
    if (durable?.snapshot().sprint) respondState();
    coach?.updateRun?.(clone(run));
    if (!transitioning && !coach?.updateRun) {
      session.noteNewFact('RUN');
      coach?.trigger('RUN');
    }
  }

  // All authenticated peers see every seq, including targeted ACKs. Payloads contain no credentials.
  function emit(type:string,payload:unknown,messageId?:string) {
    if (closing) return;
    const usageUpdate=type==='TOKEN_USAGE_UPDATED';
    const usagePeers=(usageUpdate || type==='SESSION_SNAPSHOT') &&
      [...peers].some(([ws,peer])=>peer.authenticated && ws.protocol===tokenUsageSocketProtocol);
    if (usageUpdate && !usagePeers) return;
    if (type==='SESSION_REPORT' && (payload as Report).sessionId!==session.state.sessionId) return;
    if(type==='CONTROL_PREPARE')controlPreparing=true;
    if(type==='CONTROL_STATE')controlPreparing=false;
    if(['CHAT_REPLY','COACH_HINT_BUBBLE','COACH_POINTER','ACTION_PROPOSAL','COACH_STEP_EDIT','CONTROL_PREPARE'].includes(type))payload={...(payload as object),locale,...(['CHAT_REPLY','COACH_HINT_BUBBLE'].includes(type)?{createdAt:new Date().toISOString()}:{})};
    const message = envelope(type,payload,messageId), encoded = JSON.stringify(message);
    const usageSnapshot = type==='SESSION_SNAPSHOT' && usagePeers && binding
      ? JSON.stringify({...message,payload:{...(payload as SessionBundleV2),tokenUsage:binding.usage()}}) : null;
    recordPublishedMessage(message);
    sendPublishedMessage(message, encoded, usageSnapshot);
    // A full snapshot resets the existing client's PREPARE/step cache. Publish readiness
    // only after the actual control handoff has settled, never over an in-flight intervention.
    if(type==='CONTROL_STATE' && session.state.writeOwner==='STUDENT')queueMicrotask(()=>{
      for(const [ws,peer] of peers)if(peer.readinessDeferred)refreshReadiness(ws);
    });
    // Coach updates can publish more frames. Send this sequence before reentering emit.
    if (type === 'RUN_STATE') notifyCoachOfPublishedRun(payload as Run);
  }
  async function getProject(measureReadiness=true,admitRead?:<T>(read:()=>T)=>Promise<T>):Promise<ProjectV2> {
    const bound = startup, core = currentCore(), sessionId = core.session.state.sessionId;
    const assertCurrent = () => {
      if (startup !== bound || core.session.state.sessionId !== sessionId || closing || transitioning)
        fail(409, 'PROJECT_STATE_CHANGED', 'Project or session changed during the read. Preserve drafts and synchronize.');
    };
    const project = await readRuntimeProject({ core, sessionId, configuration:bound.configuration,
      readiness:options.runtimeReadiness ?? runtimeExecution?.readiness ?? { execution:{ readiness:async()=> { throw binding?.runtimeError ?? Error('Execution composition unavailable'); } }, probe:bound.prepared },
      measureReadiness, admitRead, assertCurrent, readLanguage:()=>languageProjection(bound) });
    assertCurrent();
    if(binding?.runtimeError && core.readSettings().settings !== null) {
      const problem = {code:'RUNTIME_STATE_UNAVAILABLE',message:'Execution state or owned Docker client configuration cannot be safely initialized.',
        recovery:'Place the runtime configuration outside original/prepared sources, retain prior ownership and repair the private canonical runtime state. Manual editing remains available.',retryable:true};
      project.capabilities.execution = describeUnavailableExecution(project.capabilities.execution, problem);
    }
    return project;
  }
  function assertMutationScope(bound:RuntimeStartup, clientId:string) {
    if(startup!==bound || transitioning || closing) fail(409,'PROJECT_STATE_CHANGED','Mutation binding changed; retain the exact original request.');
    currentCore().session.assertClient(clientId,currentCore().session.state.sessionId);
  }
  function languageProjection(bound:RuntimeStartup):LanguageView {
    // Server conveys configuration only, never browser worker readiness.
    const configured=bound.configuration.resolved??bound.configuration.local;
    const local=['builtin','off'].includes(configured?.profile.language.provider??'');
    const problem=local ? null : bound.configuration.problem ?? {
      code:'LOCAL_LANGUAGE_UNAVAILABLE',message:'Local language features are not configured.',
      recovery:'Repair the runtime configuration; manual editing remains available.',retryable:true};
    return {projectId:requireRuntimeWorkspace(bound).workspace.projectId,
      profileId:configured?.profile.id ?? 'unconfigured',configurationGeneration:bound.configuration.configurationGeneration,
      providerGeneration:bound.configuration.configurationGeneration,state:'OFF',autocomplete:'OFF',docs:'N/A',problem};
  }
  async function saveSettings(original:UpdateSettingsRequestV2):Promise<ProjectV2> {
    const request=clone(original), bound=startup, owner=binding!, core=currentCore();
    assertMutationScope(bound,request.clientId);core.session.assertClient(request.clientId,request.sessionId);
    owner.clients.assertBound(request.clientId,request.sessionId);
    const epoch=core.session.state.controlEpoch, source=core.readSettings(), configuration=bound.configuration;
    const assertAdmission=()=>{
      assertMutationScope(bound,request.clientId);core.session.assertClient(request.clientId,request.sessionId);
      if(core.session.state.controlEpoch!==epoch || core.session.state.writeOwner!=='STUDENT') fail(409,'WRITE_OWNER_CONFLICT','Student control changed during SAVE.');
      if(bound.configuration!==configuration || core.workspace.workspaceVersion!==request.expectedWorkspaceVersion ||
          core.readSettings().sourceSha256!==source.sourceSha256) fail(409,'PROJECT_STATE_CHANGED','SAVE source/version/configuration changed.');
    };
    let capabilities:ProjectV2['capabilities']|undefined;
    const operation=owner.saves.execute({request,humanConfirmed:true,expectedSourceSha256:source.sourceSha256},(lease,files)=>{
      lease.assertCurrent();assertAdmission();
      if(!capabilities) throw Error('No prepared original SAVE capabilities');
      const project:ProjectV2={projectId:core.workspace.projectId,rootPath:core.workspace.rootPath,sessionId:request.sessionId,
        workspaceVersion:request.expectedWorkspaceVersion+1,files,settings:clone(request.settings),capabilities:clone(capabilities)};
      if(!validateV2WireShape('Project',project)) throw Error('Invalid original postcommit Project');
      return project;
    },()=>{
      // Called by actual authority AFTER durable commit, under the same root exclusion and BEFORE
      // publishing the new version. No late-response/stale UI application to a replacement core.
      applyRuntimeSettingsMetadata(core.workspace,request.settings);
    },async()=>{
      assertAdmission();
      // SAVE confirms persistence, not execution admission. Never hold its original HTTP
      // confirmation behind engine/cache/tool probes. The immutable staged result is an
      // explicitly unmeasured, fail-closed projection; the ordinary post-response snapshot
      // performs current readiness. Run still has its independent real admission checks.
      let execution = describeUnmeasuredExecution(configuration, request.settings, 'SAVE');
      const language=languageProjection(bound);
      if(owner.runtimeError) {
        const problem={code:'RUNTIME_STATE_UNAVAILABLE',message:'Execution state cannot be safely initialized.',
          recovery:'Repair canonical private runtime storage. Manual editing remains available.',retryable:true};
        execution = describeUnavailableExecution(execution, problem);
      }
      capabilities={execution,language};
    });
    const outcome=await owner.track(operation);
    if(outcome.state==='UNKNOWN') fail(503,'MUTATION_OUTCOME_UNKNOWN','Retain the exact original SAVE and reconcile its durable outcome before any new RUN/SAVE.');
    if(outcome.state==='DEFINITIVELY_ABORTED') fail(409,'MUTATION_DEFINITIVELY_ABORTED','The original SAVE was definitively aborted. Refresh state before a new request.');
    return clone(outcome.result);
  }
  async function startRun(original:RunRequestV2) {
    const request=clone(original), bound=startup, owner=binding!;
    assertMutationScope(bound,request.clientId);
    currentCore().session.assertClient(request.clientId,request.sessionId);
    owner.clients.assertBound(request.clientId,request.sessionId);
    if(!owner.runs) fail(503,'RUNTIME_UNAVAILABLE','Neutral runtime is unavailable. Repair runtime configuration; no host fallback exists.');
    const outcome=await owner.track(owner.runs.execute(request));
    if(outcome.state==='UNKNOWN') fail(503,'MUTATION_OUTCOME_UNKNOWN','Retain the exact original RUN and reconcile before any new RUN/SAVE.');
    if(outcome.state==='DEFINITIVELY_ABORTED') fail(409,'MUTATION_DEFINITIVELY_ABORTED','Original RUN was definitively aborted; use a new request only after synchronization.');
    return clone(outcome.result);
  }
  async function prepareServiceNetwork(original:RuntimeNetworkPrepareRequest) {
    const request=clone(original),bound=startup,owner=binding!,core=currentCore();
    const epoch=core.session.state.controlEpoch,version=core.workspace.workspaceVersion,generation=bound.configuration.configurationGeneration;
    const authorize=(retained:boolean)=>{
      assertMutationScope(bound,request.clientId);
      owner.clients.assertBound(request.clientId,request.sessionId);
      if(!retained)core.session.assertClient(request.clientId,request.sessionId);
      if(core.session.state.writeOwner!=='STUDENT' || core.session.state.controlEpoch!==(retained?epoch:request.controlEpoch))
        fail(409,'STALE_EPOCH','Maintenance requires unchanged student control.');
      if(core.session.state.lifecycle==='FINISHED')fail(409,'SESSION_FINISHED','Finished session cannot prepare a network.');
      if(core.workspace.workspaceVersion!==(retained?version:request.expectedWorkspaceVersion) || bound.configuration.configurationGeneration!==(retained?generation:request.configurationGeneration))
        fail(409,'PROJECT_STATE_CHANGED','Maintenance requires the exact source/configuration.');
      owner.mutations.assertNoPendingRuns();
      if(owner.runtime?.runner.list().some(r=>['QUEUED','RUNNING','STOPPING','PROCESS_STOP_UNCONFIRMED'].includes(r.status)))
        fail(409,'RUN_IN_PROGRESS','Active/unsettled Run excludes service network maintenance.');
    };
    if(!owner.runtime)fail(503,'RUNTIME_UNAVAILABLE','Repair/select a verified runtime first; maintenance never falls back to host execution.');
    return owner.track(owner.network.execute(request,authorize,(recovery,context,stage)=>owner.runtime!.prepareServiceNetwork(request,recovery,context,stage,()=>authorize(recovery))));
  }
  function currentRuntimeRun() {
    // Read the genuine active neutral owner, including output/version changes not RUN_STATE events.
    // Do not invent V2 profile identity for a legacy injected executionFactory.
    return execution ? null : runtimeExecution?.runner.list(session.state.sessionId).at(-1) ?? null;
  }
  function recoverMutation(owner: NonNullable<typeof binding>, mutation: ReconcileMutationRequestV2['mutation']) {
    if (mutation.kind === 'SAVE') return owner.saves.recover(mutation.request);
    if (owner.runs) return owner.runs.recover(mutation.request);
    const { clientId, sessionId, requestId } = mutation.request;
    return owner.mutations.reconcile({projectId:mutation.projectId,sessionId,clientId,requestId,kind:'RUN',payload:mutation.request});
  }

  async function reconcileMutation(body:ReconcileMutationRequestV2) {
    const mutation=clone(body.mutation), bound=startup, owner=binding!, core=currentCore(), request=mutation.request;
    assertMutationScope(bound,request.clientId);
    if(mutation.projectId!==core.workspace.projectId) fail(403,'MUTATION_SCOPE_FORBIDDEN','Cannot reconcile a mutation from another project.');
    owner.clients.assertBound(request.clientId,request.sessionId);
    const outcome=await owner.track(recoverMutation(owner,mutation));
    assertMutationScope(bound,request.clientId);
    // UNKNOWN must NOT supply a current snapshot as if it proved the original effect.
    const current=outcome.state==='UNKNOWN' ? null : {project:await getProject(),run:currentRuntimeRun()};
    assertMutationScope(bound,request.clientId);
    const response={mutation,...outcome,current};
    if(!validateMutationOutcomeV2(response)) throw Error('Actual reconcile result violates the frozen contract');
    return response;
  }
  async function getBundle(measureReadiness=false,onMaterialized?:()=>void):Promise<SessionBundleV2> {
    return readBundle(measureReadiness,onMaterialized);
  }
  async function readBundle(measureReadiness:boolean,onMaterialized?:()=>void):Promise<SessionBundleV2> {
    const bound=startup, core=currentCore();
    let settingsHash!:string|null, activePath!:string|null;
    let activeDocument:SessionBundleV2['activeDocument']=null,materialized=false;
    const project=await getProject(measureReadiness,read=>core.workspace._withQueuedRead(()=>{
      if(startup!==bound)fail(409,'PROJECT_STATE_CHANGED','Project binding changed before source materialization.');
      if(!materialized) {
        settingsHash=core.readSettings().sourceSha256;
        activePath=core.session.state.activeFilePath || core.workspace.settings.taskFilePath;
        if(activePath) {
          try {activeDocument=core.workspace.getDocument(activePath);}
          catch(error) {
            // Selected-file errors remain explicit file-GET problems. Never hide
            // a root/version authority failure or an unrelated WORKSPACE_BUSY.
            if(!['FILE_NOT_FOUND','FILE_TOO_LARGE','NOT_A_FILE','UNSUPPORTED_ENCODING','UNSAFE_PATH','PATH_CASE_CONFLICT','DISK_CONFLICT'].includes((error as {code?:string}).code??''))throw error;
          }
        }
        const source=read(); // settings + guarded file projection in THIS synchronous admission
        onMaterialized?.();materialized=true;
        return source;
      }
      return read(); // final readable/source validation, after any intervening capture terminal
    }));
    if(startup!==bound) fail(409,'PROJECT_STATE_CHANGED','Project binding changed.');
    const state=core.session.getSession();
    if((state.activeFilePath || core.workspace.settings.taskFilePath)!==activePath)fail(409,'PROJECT_STATE_CHANGED','Selected document changed during readiness.');
    if(state.sessionId!==project.sessionId || core.workspace.workspaceVersion!==project.workspaceVersion || state.workspaceVersion!==project.workspaceVersion ||
      core.readSettings().sourceSha256!==settingsHash) fail(409,'PROJECT_STATE_CHANGED','Snapshot changed while preparing the actual binding.');
    if(languageProjection(bound).providerGeneration!==project.capabilities.language.providerGeneration)fail(409,'PROJECT_STATE_CHANGED','Local provider configuration changed during snapshot.');
    return {session:state,project,activeDocument,proposals:clone(proposals),lastRun:clone(currentRuntimeRun()),report:clone(report),chat:clone(chat),languageBootstrap:binding?.bootstrap()??null};
  }
  function captureReadinessSource(core: ReturnType<typeof currentCore>) {
    return {
      workspaceVersion: core.workspace.workspaceVersion,
      settingsHash: core.readSettings().sourceSha256,
      controlEpoch: core.session.state.controlEpoch,
      viewPath: core.session.state.activeFilePath,
    };
  }

  function readinessSourceChanged(core: ReturnType<typeof currentCore>, source: ReturnType<typeof captureReadinessSource> | undefined) {
    return source !== undefined && (core.workspace.workspaceVersion !== source.workspaceVersion ||
      core.readSettings().sourceSha256 !== source.settingsHash ||
      core.session.state.controlEpoch !== source.controlEpoch ||
      core.session.state.activeFilePath !== source.viewPath);
  }

  /** Read-only, one in-flight measurement per authenticated peer. Never holds the source
   * FIFO across a probe or queues CODE_CHANGED/Veto behind readiness. No cached authority. */
  function refreshReadiness(ws:WebSocket) {
    const peer=peers.get(ws), bound=startup;
    if(!peer?.authenticated || peer.refreshing)return;
    if(controlPreparing || session.state.writeOwner!=='STUDENT'){peer.readinessDeferred=true;return;}
    const generation=peer.handshakeGeneration;
    const current=()=>{
      if(peers.get(ws)!==peer || !peer.authenticated || peer.handshakeGeneration!==generation ||
          startup!==bound || closing || transitioning || ws.readyState!==WebSocket.OPEN)return false;
      try {
        const core=currentCore();
        core.session.assertClient(peer.clientId!,core.session.state.sessionId);
        binding!.clients.assertBound(peer.clientId!,core.session.state.sessionId);
        return true;
      } catch { return false; }
    };
    peer.refreshing=true;peer.readinessDeferred=false;
    void (async()=>{
      while(current()) {
        const core=currentCore();
        let source: ReturnType<typeof captureReadinessSource> | undefined;
        try {
          const bundle=await getBundle(true,()=>{
            if(!current())fail(409,'PROJECT_STATE_CHANGED','Readiness peer changed before source materialization.');
            source = captureReadinessSource(core);
          });
          if(!current())return;
          if(controlPreparing || core.session.state.writeOwner!=='STUDENT'){peer.readinessDeferred=true;return;}
          // An intervening edit/settings/Veto may invalidate a measured projection, never
          // the original edit ACK. Re-read only on witnessed source/control change.
          if(readinessSourceChanged(core, source) || bundle.session.lastServerSeq!==core.session.state.lastServerSeq)continue;
          emit('SESSION_SNAPSHOT',bundle);return;
        } catch(error) {
          if(!current())return;
          if((error as {code?:string}).code==='PROJECT_STATE_CHANGED' && readinessSourceChanged(core, source))continue;
          emit('ERROR',apiError(error));
          return; // A failed read grants nothing; a later refresh/reconnect retries.
        }
      }
    })().catch(error=>{if(current())emit('ERROR',apiError(error));}).finally(()=>{
      peer.refreshing = false;
      if (peers.get(ws) !== peer || !peer.authenticated) return;
      // Re-enter through the same admission check for a new HELLO or a missed
      // refresh. It leaves the refresh deferred while the coach owns the editor.
      if (peer.handshakeGeneration !== generation || (peer.readinessDeferred && current())) refreshReadiness(ws);
    });
  }
  function refreshConnectedReadiness() { for(const [ws,peer] of peers)if(peer.authenticated)refreshReadiness(ws); }
  async function snapshot() { const bundle=await getBundle(); emit('SESSION_SNAPSHOT',bundle);
    if(bundle.project.capabilities.execution.runtime.problem?.code==='RUNTIME_READINESS_PENDING')refreshConnectedReadiness();
  }
  function postProposal(decision:Extract<CoachDecision,{kind:'PROPOSE'}>) {
    // Defense in depth for stale/injected CoachService implementations bypassing the adapter.
    if(decision.proposalKind==='GENERATE_TESTS') {
      emit('ERROR',{code:'COACH_RESPONSE_REJECTED',message:'Generowanie testów jest niedostępne; zachowano pracę.',retryable:false,requestId:null,currentVersion:null});
      return;
    }
    const proposal:Proposal = {proposalId:randomUUID(),kind:decision.proposalKind,questionText:decision.questionText,yesLabel:locale==='en'?'Yes, proceed':'Tak, wykonaj',noLabel:locale==='en'?'No, keep working':'Nie, pracuję dalej',basedOnWorkspaceVersion:workspace.workspaceVersion,expiresAt:new Date(Date.now()+60000).toISOString(),paths:decision.paths,snapshotId:decision.snapshotId,resetTimer:false};
    proposals=proposals.filter(p=>Date.parse(p.expiresAt)>Date.now()).slice(-9); proposals.push(proposal); emit('ACTION_PROPOSAL',proposal);
  }
  type Core = ReturnType<typeof currentCore>;
  function prepareUsage({workspace:boundWorkspace,session:boundSession}:Core,
    desk:DurableProjectStore|null, restoredMeasurement?: string) {
    const project = desk?.view();
    const persistedTier = project?.coachModelTier;
    if (persistedTier) boundSession.setCoachModelTier(persistedTier);
    const usageDirectory = desk?.desk ?? boundWorkspace.dataDir;
    const usageProjectId = project?.id ?? boundWorkspace.projectId;
    const usageKey = usageDirectory + '\0' + usageProjectId;
    const usageStore = usageStores.get(usageKey)?.deref() ?? new TokenUsageStore(usageDirectory, usageProjectId);
    // A long-lived desktop server can see many exercises. Do not retain
    // their directories once the associated stores have gone away.
    for (const [key, ref] of usageStores) if (!ref.deref()) usageStores.delete(key);
    usageStores.set(usageKey, new WeakRef(usageStore));
    let measurementId = restoredMeasurement ?? (desk ? boundSession.state.sessionId : boundWorkspace.projectId);
    const modelBudget = new ModelBudget((call, scope) => {
      if (!scope) return;
      usageStore.record(scope, call);
      if (binding?.usageStore === usageStore && !transitioning && !closing) emit('TOKEN_USAGE_UPDATED', binding.usage());
    }, () => measurementId, usageDirectory);
    return {
      usageStore, modelBudget, usage: () => usageStore.snapshot(measurementId),
      get measurementId() { return measurementId; },
      setMeasurementId(value: string) { measurementId = value; },
    };
  }

  function createBoundCoach(boundContext: ServiceContext, desk: DurableProjectStore | null,
    modelBudget: ModelBudget, restoredMeasurement?: string): CoachService | undefined {
    if (!options.enableCoach) return undefined;
    if (options.coachFactory) return options.coachFactory(boundContext);
    const saved = desk?.snapshot();
    return new CoachAdapter({
      ...boundContext,
      provider: options.coachProvider ?? connectors.bind(desk ? key => desk.nativeSession(key) : undefined, modelBudget),
      restoredMessages: saved?.chat,
      restoredRun: restoredMeasurement ? saved?.session?.lastCoachRun : undefined,
      locale: () => locale,
      contextExtras: desk ? () => {
        const durableProject = desk.coachContext();
        const active = desk.activeSprint();
        if (!active) return { durableProject };
        const pack = learningPack(desk);
        const sprint = sprintOwnsCurrent(active, pack)
          ? sprintContext(pack, active, boundContext.workspace.workspaceVersion) : undefined;
        return { durableProject, sprint };
      } : undefined,
      telemetry:telemetry ? {service:telemetry, projectId:desk?.view().id ?? boundContext.workspace.projectId,
        exerciseId:boundContext.workspace.rootPath} : undefined,
      sensitiveValues, editorRequestDebounceMs: 1200,
    });
  }

  // Preparation owns its core, listeners and services. Nothing may publish to the old binding.
  async function prepareBinding(core:Core, owner:RuntimeStartup, desk:DurableProjectStore|null=durable, restoredMeasurement?: string) {
    const {workspace:boundWorkspace,session:boundSession}=core;
    const meter = prepareUsage(core, desk, restoredMeasurement);
    const { modelBudget } = meter;
    let active=false, disposed=false;
    let boundCoach:CoachService|undefined, boundExecution:ExecutionServices|undefined;
    let boundReports:ExecutionServices['reports']|undefined;
    let boundRuntime: ReturnType<typeof createRuntimeExecution> | undefined, runtimeError:unknown;
    let localBootstrap:LanguageBootstrapV2|null=null;
    let layout:Awaited<ReturnType<typeof retainRuntimeExecutionLayout>>|undefined;
    let mutations:DurableMutationJournal|undefined, clients:RuntimeClientOwnership|undefined;
    let saves:RuntimeSettingsMutation|undefined, runs:RuntimeRunMutation|undefined, network:RuntimeNetworkMaintenance|undefined;
    const pending=new Set<Promise<unknown>>();
    function track<T>(operation:Promise<T>):Promise<T> {pending.add(operation);void operation.finally(()=>pending.delete(operation)).catch(()=>{});return operation;}
    const listeners:{source:WorkspaceService|SessionController;event:string;handler:(...args:any[])=>void}[]=[];
    const publish=(type:string,payload:unknown)=>{
      if(!active)return;
      emit(type,payload);
    };
    const boundContext:ServiceContext={...core,emit:publish,onProposal:decision=>{if(active)postProposal(decision);},
      canAnalyze:()=>active && !transitioning && !closing && !connectors.switching,
      readContext:async<T>(read:()=>T,signal:AbortSignal):Promise<T>=>{
        const assertBound=()=>{
          if(signal.aborted || !active || disposed || startup!==owner || transitioning || closing)
            fail(409,'COACH_CONTEXT_REVOKED','Actual coach project binding changed during context admission.');
        };
        const checked=()=>{assertBound();const value=read();assertBound();return value;};
        assertBound();
        // Ordinary mutation FIFO only: no language source/capture/readiness dependency.
        await boundWorkspace._withQueuedMutation(async()=>{});
        const value=checked();
        assertBound();return value;
      }};
    const on=(source:WorkspaceService|SessionController,event:string,handler:(...args:any[])=>void)=>{
      source.on(event,handler);listeners.push({source,event,handler});
    };
    async function dispose() {
      if(disposed)return;
      disposed=true;active=false;
      await Promise.allSettled([...pending]);
      await network?.close();
      await mutations?.close();
      // Continue cleanup even if a closing report cannot persist INTERRUPTED on a failed disk.
      for(const {source,event,handler} of listeners)source.off(event,handler);
      try {boundCoach?.close();} finally {
        try {boundReports?.close();} finally {core.close();}
      }
    }
    try {
      // One canonical journal per real project, independent of config/daemon readiness.
      mutations=new DurableMutationJournal(path.join(boundWorkspace.dataDir,'runtime-mutations'));
      clients=new RuntimeClientOwnership(path.join(boundWorkspace.dataDir,'runtime-clients'),boundWorkspace.projectId);
      saves=new RuntimeSettingsMutation(core,mutations);
      network=new RuntimeNetworkMaintenance(path.join(boundWorkspace.dataDir,'runtime-network-maintenance'),boundWorkspace.projectId);
      if(options.enableExecution) {
        try {
          const admissions=mutations.runAdmissions();
          layout = await retainRuntimeExecutionLayout(boundWorkspace.dataDir,path.join(path.dirname(owner.arguments.runtimeConfigPath), '.paircoach-runtime'),
            boundWorkspace.rootPath, boundWorkspace.projectId, admissions.map(a=>a.stage.plan),owner.arguments.preparedRuntimeRoots,
            mutations.hasUnresolvedRun());
          const client = startupTransports.get(owner)!;
          if(!options.runtimeTransport) client.install(createRuntimeDockerTransport({ stateDirectory:layout.stateDirectory, executable:options.dockerExecutable }));
          boundRuntime = createRuntimeExecution({core, configuration:owner.configuration, prepared:owner.prepared, layout,
            transport:client.transport, serviceNetwork:`paircoach-${layout.installationId}-service-http-v1`, emit:(type,payload)=>{
              // Old-session owners remain queryable/stoppable but NEVER become the new
              // session's lastRun/coach facts/report or authenticated Run stream.
              if(boundRuntime?.runner.belongsToSession((payload as {runId:string}).runId,boundSession.state.sessionId))publish(type,payload);
            },
            assertCurrent:()=>{if(disposed || startup!==owner || transitioning || closing) fail(409,'PROJECT_STATE_CHANGED','Runtime binding changed during admission.');}});
        } catch(error) {runtimeError=error;} // ONLY execution is unavailable; real editor/recovery stay live.
      }
      // Original admission recovery is independent of today's configuration/daemon availability.
      runs=new RuntimeRunMutation(core,mutations,boundRuntime ?? {start:async()=>fail(503,'RUNTIME_UNAVAILABLE','Neutral runtime is unavailable; no host fallback exists.')});
      if(boundRuntime) {
        try {
          const retired = new Set(layout!.retiredPlanHashes);
          const admissions = mutations.runAdmissions().filter(a => !retired.has(sha256(canonical(a.stage.plan))));
          await boundRuntime.recover(admissions,(identity,stage)=>runs!.validate(identity.payload as RunRequestV2,stage),
            (identity,stage)=>mutations!.revokeRunDispatch(identity,stage));
          // Publish only original acceptance recovery, never a new start/current result.
          for(const a of admissions)await runs.recover(a.identity.payload as RunRequestV2);
          await mutations.recoverUnstagedRuns(boundWorkspace.projectId);
        } catch(error) {runtimeError=error;}
      }
      if(options.executionFactory) { boundExecution=options.executionFactory(boundContext); boundReports=boundExecution.reports; }
      else if(options.enableExecution) {
        // Reports are independent from Run availability; NEVER instantiate the legacy host Runner.
        const reportPort = connectors.bind(undefined, modelBudget);
        boundReports=new ReportService({dataDir:desk ? desk.desk : boundWorkspace.dataDir,projectId:boundWorkspace.projectId,emit:(type,payload)=>{
          if(!persistingFinish)publish(type,payload);
        },get generate() { return reportGenerator(reportPort); },locale:()=>locale,
          observe:(frozen,retry) => telemetry?.begin({sessionId:frozen.session.sessionId,
            projectId:desk?.view().id ?? boundWorkspace.projectId, exerciseId:boundWorkspace.rootPath,
            provider:providerObservation(options.reportGenerate || options.coachFactory ? undefined : options.coachProvider ?? reportPort),
            modelTier:frozen.session.coachModelTier,
            reason:retry ? 'REPORT_RETRY' : 'REPORT',intent:'REPORT'})});
      }
      boundCoach = createBoundCoach(boundContext, desk, modelBudget, restoredMeasurement);
      on(boundWorkspace,'external',(payload:unknown)=>{
        // The built-in adapter observes the workspace itself. Custom coaches
        // still need the composition to revoke their outstanding work.
        if (options.coachFactory) boundCoach?.abort();
        publish('EXTERNAL_FILE_SYNC',payload);
        publish('SESSION_STATE',boundSession.getSession());
      });
      on(boundSession,'state',()=>{publish('SESSION_STATE',boundSession.getSession());if(active) scheduleProjectSave();});
      on(boundWorkspace,'changed',(change:{actor?:string;path?:string})=>{
        if (!active) return;
        if (change.actor !== 'STUDENT') observeProject('EDIT_'+(change.actor??'UNKNOWN'),change.path??null);
        scheduleProjectSave();
      });
      on(boundSession,'overtime',()=>{publish('CHAT_REPLY',{replyTo:null,text:locale==='en'?'Time limit reached. You can continue editing and finish the attempt yourself.':'Limit czasu minął. Możesz dalej pisać i samodzielnie zakończyć próbę.'});if(active)boundCoach?.trigger('OVERTIME');});
      on(boundWorkspace,'watcherError',(error:unknown)=>publish('ERROR',apiError(error)));
      on(boundSession,'control',(payload:unknown)=>publish('CONTROL_STATE',payload));
      on(boundSession,'veto',()=>boundCoach?.abort());
      return {execution:boundExecution,runtime:boundRuntime,runtimeError,
        usageStore:meter.usageStore, usage:meter.usage,
        get measurementId(){return meter.measurementId;}, setMeasurementId:meter.setMeasurementId,
        bootstrap:()=>clone(localBootstrap),connectLocal(connectionGeneration:string){
        const resolved=owner.configuration.resolved??owner.configuration.local;
        localBootstrap=resolved && ['builtin','off'].includes(resolved.profile.language.provider) ? {
          connectionGeneration,shadowGeneration:randomUUID(),provider:resolved.profile.language.provider as 'builtin'|'off',
          features:resolved.profile.language.provider==='builtin' ? clone(resolved.config.languageFeatures) : {completion:false,diagnostics:false}} : null;
      },mutations,clients,saves,runs,network,track,activate(){active=true;coach=boundCoach;execution=boundExecution;reports=boundReports;runtimeExecution=boundRuntime;},dispose};
    } catch(error) {await dispose();throw error;}
  }
  let binding:Awaited<ReturnType<typeof prepareBinding>>|undefined;
  // Catch immediately to avoid an unhandled rejection if the caller has not called listen yet.
  const initialized = constructStartup(options.rootPath,options.rootPath===undefined).then(async value => {
    startup=value;
    try {
      if(closing) {value.close();return {error:new TransportError(503,'SESSION_CLOSED','Server closed during recovery.')};}
      if(value.core) {
        ({workspace,session,gate}=value.core);
        binding=await prepareBinding(value.core,value);binding.activate();
      }
      telemetry?.recover();
      return {error:null};
    } catch(error) { value.close();return {error}; }
  }, error => ({error}));
  async function ready() { const result=await initialized; if(result.error) throw result.error; }
  function reportGenerator(reportPort: CoachProvider):((facts:FrozenFacts,signal:AbortSignal,retry:boolean)=>Promise<string>)|undefined {
    const configured=options.reportGenerate;
    const injected = options.coachProvider?.generateReport?.bind(options.coachProvider);
    const allowEnvironment = options.enableCoach !== false && !options.coachProvider && !options.coachFactory;
    const generate = allowEnvironment && !configured ? reportPort.generateReport : undefined;
    if (!configured && !injected && !generate) return undefined;

    return async (frozen,signal,retry)=>{
      const reportLocale=locale;
      if(frozen.aiConsent!==true) throw new Error('AI_CONSENT_REQUIRED');
      const settings=frozen.settings as Settings;
      const allowed=(p:string)=>isContextPathAllowed(p) && settings.contextPatterns.some(pattern=>matchesContextPattern(p,pattern));
      const material=frozen.finalMaterial as ReturnType<WorkspaceService['readSnapshot']>;
      let bytes=0;
      const omittedPaths:string[]=[];
      const documents: {path:string;content:string}[]=[];
      for(const file of material.files) {
        if(file.rawBase64===null || !allowed(file.path)) continue;
        const content=Buffer.from(file.rawBase64,'base64').toString('utf8').replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
        const safe=redactSecrets(content,sensitiveValues);
        if(bytes+Buffer.byteLength(safe)>262144) {omittedPaths.push(file.path);continue;}
        bytes+=Buffer.byteLength(safe);documents.push({path:file.path,content:safe});
      }
      const events=(frozen.events as {type?:string;payload?:any}[]).flatMap(e=>{
        if(e.type==='VETO_EXECUTED') return [e];
        if(e.type==='COACH_STEP_EDIT' && allowed(e.payload?.path||'')) return [{type:e.type,payload:{
          path:e.payload.path,interventionId:e.payload.interventionId,range:e.payload.range,
          version:e.payload.version,workspaceVersion:e.payload.workspaceVersion}}];
        return [];
      });
      const safe:ReportAIFacts={...(frozen.sprint ? {sprint:clone(frozen.sprint)} : {}),session:clone(frozen.session),snapshot:{...clone(frozen.snapshot),paths:frozen.snapshot.paths.filter(allowed)},
        runs:frozen.runs.map(projectRunFacts),
        chat:clone(frozen.chat.slice(-24)),events,aiConsent:true,
        taskMode:settings.taskMode,documents,omittedPaths,locale:reportLocale,
        ...(configured ? {systemPrompt:REPORT_SYSTEM_PROMPT+coachLocaleInstruction(reportLocale)} : {})};
      // Metadata and pasted chat can contain the API token too. Raw process output is never projected.
      const projected=fitReportPayload(JSON.parse(JSON.stringify(safe,(_key,value)=>typeof value==='string'?redactSecrets(value,sensitiveValues):value)) as ReportAIFacts);
      signal.throwIfAborted();
      if(configured) return configured(projected,signal);
      if(injected) return injected(projected,REPORT_SYSTEM_PROMPT,signal,reportLocale);
      const measurementId = typeof frozen.tokenMeasurementId === 'string' ? frozen.tokenMeasurementId : frozen.session.sessionId;
      const reason = retry ? 'REPORT_RETRY' : 'REPORT';
      return generate!(projected, REPORT_SYSTEM_PROMPT, signal, reportLocale,
        reason, measurementId, session.state.coachModelTier);
    };
  }
  function sameToken(candidate:string) {
    const a=Buffer.from(candidate),b=Buffer.from(token); return a.length===b.length && timingSafeEqual(a,b);
  }
  function currentPort() { const addr=server.address(); return typeof addr==='object' && addr ? addr.port : port; }
  function trust(req:IncomingMessage) {
    const host=req.headers.host;
    const hosts=[`127.0.0.1:${currentPort()}`,`localhost:${currentPort()}`];
    if (!host || !hosts.includes(host)) fail(403,'HOST_FORBIDDEN','Niedozwolony Host.');
    const origin=req.headers.origin;
    const origins=hosts.map(h=>`http://${h}`);
    if (devBootstrap) origins.push('http://127.0.0.1:3000','http://localhost:3000');
    if (origin && !origins.includes(origin)) fail(403,'ORIGIN_FORBIDDEN','Niedozwolony Origin.');
  }
  function authorize(req:IncomingMessage) {
    const header=req.headers.authorization || '';
    if (!header.startsWith('Bearer ') || !sameToken(header.slice(7))) fail(401,'UNAUTHORIZED','Brak lub niepoprawny token lokalnej sesji.');
  }
  function respond(res:ServerResponse,status:number,value:unknown) {
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}); res.end(JSON.stringify(value));
  }
  async function readBody(req:IncomingMessage) {
    if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) fail(400,'CONTENT_TYPE','Wymagany JSON.');
    let size=0; const chunks:Buffer[]=[];
    for await(const chunk of req) {
      size+=chunk.length;
      if(size>6*1024*1024) fail(413,'BODY_TOO_LARGE','Przekroczono limit żądania.');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail(400,'INVALID_JSON','Niepoprawny JSON.'); }
  }
  function authInput(clientId:string,sessionId:string,controlEpoch:number,actor:'STUDENT'|'COACH'='STUDENT') { return {clientId,sessionId,controlEpoch,actor}; }
  function assertVersion(value:number) { if(value!==workspace.workspaceVersion) fail(409,'WORKSPACE_VERSION_CONFLICT','Projekt zmienił się; zsynchronizuj stan.'); }
  function vetoKey(id:string) { return `${session.state.sessionId}:VETO:${id}`; }
  async function veto(id:string,clientId:string,sessionId:string,payload:any) {
    session.assertClient(clientId,sessionId);
    return ledger.run(vetoKey(id),{clientId,sessionId,...payload},()=>{
      session.assertClient(clientId,sessionId);
      // The cutoff is synchronous, before any provider abort await.
      const previousEpoch=session.state.controlEpoch;
      const result=session.veto();
      if(result.controlEpoch!==previousEpoch) facts.push({type:'VETO_EXECUTED',at:new Date().toISOString(),epoch:result.controlEpoch});
      coach?.abort(); return clone(result);
    });
  }
  async function stopRuntimeForTransition(requireNoPendingAdmission=true) {
    if(!startup) {
      if(options.enableExecution && !options.executionFactory)
        fail(409,'RUN_RECOVERY_REQUIRED','Runtime ownership could not be recovered; finish/project replacement cannot forget retained Runs. Editing remains available.');
      return;
    }
    if(!startup.core)return;
    if(options.enableExecution && !options.executionFactory && (!runtimeExecution || binding?.runtimeError))
      fail(409,'RUN_RECOVERY_REQUIRED','Runtime ownership could not be recovered; finish/project replacement cannot forget retained Runs. Editing remains available.');
    await runtimeExecution?.stopAll();
    if(requireNoPendingAdmission && options.enableExecution && !options.executionFactory)binding?.mutations.assertNoPendingRuns();
  }
  async function finish(reason:Report['reason'], expectedWorkspaceVersion: number) {
    if(transitioning) fail(409,'SESSION_TRANSITION','Poczekaj na utrwalenie bieżącej operacji; lokalny draft pozostaje niezapisany.');
    if (!reports) fail(503,'REPORTS_NOT_ENABLED','Reports are not enabled.');
    if(session.state.lifecycle==='FINISHED') return reports.get(session.state.sessionId);
    transitioning=true;
    try {
      coach?.abort(); session.releaseCoach();
      await execution?.runner.stopAll();
      await stopRuntimeForTransition();
      const finalSnapshot=await workspace.createSnapshotAsync('Stan końcowy próby', undefined, expectedWorkspaceVersion);
      const finalMaterial=workspace.readSnapshot(finalSnapshot.snapshotId);
      const finalSession=session.getSession();
      // Persist the prospective closed state first; a storage error must not announce FINISHED.
      finalSession.lifecycle='FINISHED';finalSession.controlEpoch++;finalSession.writeOwner='STUDENT';
      finalSession.interventionId=null;finalSession.coachMode='UNAVAILABLE';finalSession.timer.status='STOPPED';
      let frozenSprint;
      const sprint=durable?.snapshot().sprint;
      if(sprint && sprintOwnsCurrent(sprint)){closeAttempt(currentAttempt(sprint),workspace.workspaceVersion,'next');sprint.elapsedMs=finalSession.timer.elapsedMs;sprint.status='FINISHED';durable!.update(s=>{s.sprint=sprint;});frozenSprint=sprintReportFacts(learningPack(),sprint);}
      const frozen:FrozenFacts={session:finalSession,snapshot:clone(finalSnapshot),finalMaterial:clone(finalMaterial),tokenMeasurementId:binding!.measurementId,
        ...(frozenSprint?{sprint:frozenSprint}:{}),settings:clone(workspace.settings),aiConsent:workspace.settings.aiConsent,locale,
        runs:clone(execution?.runner.list() ?? runtimeExecution?.runner.list(session.state.sessionId) ?? []),chat:clone(chat),events:clone(facts)};
      persistingFinish=true;
      try { report=reports.finish(reason,frozen); } finally {persistingFinish=false;}
      session.finish();emit('SESSION_REPORT',report);return clone(report);
    } finally { transitioning=false; }
  }
  const pendingProjectObservations:{kind:string;path:string|null;workspaceVersion:number|null;at:string}[]=[];
  let projectSaveTimer:ReturnType<typeof setTimeout>|undefined;
  const durableState = ():DurableProjectState => {
    const durableProject = durable?.view() ?? null;
    const configuredTier = durableProject?.coachModelTier ?? (startup?.core ? session.state.coachModelTier : undefined);
    const coachModelTier = configuredTier ?? modelCatalog?.defaultProfile ?? 'auto';
    return { durableProject, locale, projectError, ...(modelOptions && {coachModelOptions:modelOptions}),
      ...(durableProject && {coachModelTier}), ...(selectableConnector && {coachConnectors:connectors.view()}) };
  };
  function persistProject():void {
    clearTimeout(projectSaveTimer);projectSaveTimer=undefined;
    if(!durable)return;
    try {durable.capture(chat,startup?.core ? session.getSession() : null,pendingProjectObservations,binding?.measurementId,lastCoachRun);pendingProjectObservations.length=0;projectError=null;}
    catch(error){projectError='PROJECT_SAVE_FAILED: '+((error as {code?:string}).code??'STORAGE_UNAVAILABLE');throw error;}
  }
  function saveProjectVisible():void {try {persistProject();} catch {if(startup?.core)emit('ERROR',{code:'PROJECT_SAVE_FAILED',message:locale==='en'?'Project autosave failed. Keep the application open and preserve your work.':'Nie udało się zapisać projektu. Nie zamykaj aplikacji; zachowaj pracę.',retryable:true,requestId:null,currentVersion:null});}}
  function scheduleProjectSave():void {if(durable && !projectSaveTimer)projectSaveTimer=setTimeout(saveProjectVisible,250);}
  function observeProject(kind:string,p:string|null):void {
    if(!durable)return;
    pendingProjectObservations.push({kind,path:p,workspaceVersion:startup?.core?.workspace.workspaceVersion??null,at:new Date().toISOString()});
    if(pendingProjectObservations.length>1000)pendingProjectObservations.shift();
    scheduleProjectSave();
  }
  function transitionAdmission(clientId:string, scope: 'project'|'exercise'='project'):void {
    if(transitioning || closing)fail(409,'SESSION_TRANSITION','Another project operation is in progress.');
    if(!startup.core)return;
    if(session.leaseClientId && session.leaseClientId!==clientId)fail(409,'LEASE_CONFLICT','Another browser owns this exercise.');
    binding!.mutations.assertNoPendingRuns();
    if(controlPreparing || session.state.writeOwner!=='STUDENT')fail(409,'CONTROL_UNAVAILABLE','Veto the coach before changing project.');
    const runs = [...(execution?.runner.list() ?? []), ...(runtimeExecution?.runner.list() ?? [])];
    if (scope === 'exercise' && runs.some(run => run.status === 'PROCESS_STOP_UNCONFIRMED'))
      fail(409,'RUN_RECOVERY_REQUIRED','Previous process stop is unconfirmed; recover retained Runs before changing project.');
    if (runs.some(r=>['QUEUED','RUNNING','STOPPING','PROCESS_STOP_UNCONFIRMED'].includes(r.status)))
      fail(409,'RUN_IN_PROGRESS','Stop and settle the current Run before changing project.');
    if(persistingFinish)fail(409,'SESSION_TRANSITION','Session finish is still pending.');
  }
  function closePeers():void {for(const [ws,p] of peers){p.authenticated=false;p.handshakeGeneration=null;ws.close(1012,'Project changed; reconnect');}}
  function clearProjectHandoff(): void {
    if (projectHandoff) clearTimeout(projectHandoff.timer);
    projectHandoff = undefined;
  }
  function awaitProjectHello(session: SessionController, clientId: string): void {
    clearProjectHandoff();
    if ([...peers.values()].some(peer => peer.leaseSession === session && peer.clientId === clientId && peer.handshakeGeneration !== null)) return;
    // HTTP open grants a short lease for the browser to attach to the published session.
    // If the caller disappears before HELLO, no socket close handler can revoke it.
    const timer = setTimeout(() => {
      projectHandoff = undefined;
      if (startup.core?.session === session) session.releaseLease(clientId);
    }, projectHandoffMs);
    timer.unref();
    projectHandoff = { session, timer };
  }
  async function clearExercise():Promise<void> {
    const empty=await constructStartup(undefined,true);
    const prior=binding,old=startup;
    if(prior)await prior.dispose();else old.close();
    startup=empty;binding=undefined;coach=undefined;execution=undefined;reports=undefined;runtimeExecution=undefined;
    ledger.retire();proposalOutcomes.retire();({ledger,proposalOutcomes}=makeLedgers());
    chat=[];proposals=[];report=null;lastCoachRun=undefined;facts.length=0;controlPreparing=false;clearProjectHandoff();closePeers();
  }
  const packPath=(desk=durable)=>projectPackPath(desk?.directory,options.learningPackPath);
  const learningPack=(desk=durable)=>readLearningPack(packPath(desk));
  function sprintView():SprintView {
    const pack=learningPack(),s=durable?.snapshot().sprint??null;
    const version=startup.core?.workspace.workspaceVersion??null;
    if(s && s.status==='ACTIVE' && sprintOwnsCurrent(s,pack)) {
      s.elapsedMs=Math.max(s.elapsedMs,session.getSession().timer.elapsedMs);
      // A read must not replace an explicit no-candidate result with a different action.
      // Runs/actions refresh the persisted recommendation; live candidates still recheck stale code/time.
      if(s.recommendation.taskId!==null)s.recommendation=selectTask(pack,s,'next',version);
    }
    return {pack,sprint:s,currentVersion:version};
  }
  function sprintOwnsCurrent(s:SprintState,pack=learningPack()):boolean {
    const a=currentAttempt(s),task=pack.tasks.find(t=>t.id===a.taskId);
    return s.packId===pack.id && s.packVersion===pack.version && !!task && !!durable &&
      startup.core?.workspace.rootPath===learningTaskPath(durable.directory,pack,task) && session.state.sessionId===a.sessionId;
  }
  function recordSprintRun(run:Run):void {
    if(run.mode!=='RUN_TESTS'||!run.finishedAt)return;
    const s=durable?.activeSprint();
    if(!s)return;
    const pack=learningPack();
    if(!sprintOwnsCurrent(s,pack))return;
    const a=currentAttempt(s);
    // Trusted Run timestamps and retained IDs exclude late results from a retired same-root session.
    if(!run.startedAt || Date.parse(run.startedAt)<Date.parse(a.startedAt) ||
      [...s.attempts.filter(x=>x.attemptId!==a.attemptId),...(s.previous??[]).flatMap(x=>x.attempts)].some(x=>x.runs.some(r=>r.runId===run.runId)))return;
    if(a.runs.some(r=>r.runId===run.runId))return;
    if(a.runs.length>=1000)fail(409,'SPRINT_HISTORY_LIMIT','Export this sprint before recording more Runs.');
    a.runs.push({runId:run.runId,inputVersion:run.workspaceVersionAtStart,
      outcome:!run.workspaceChangedDuringRun&&run.testCount!==null&&run.testCount>0&&['PASSED','FAILED'].includes(run.testOutcome)?
        run.testOutcome as 'PASSED'|'FAILED':'UNKNOWN',testCount:run.testCount});
    s.elapsedMs=Math.max(s.elapsedMs,session.getSession().timer.elapsedMs);
    s.recommendation=selectTask(pack,s,'next',workspace.workspaceVersion);
    durable!.update(state=>{state.sprint=s;});
  }

  function chooseSprintTarget(command: SprintCommand, pack: ReturnType<typeof learningPack>,
    sprint: SprintState, version: number): string | null {
    switch (command.action) {
      case 'extend':
        if (!Number.isInteger(command.budgetMinutes) || command.budgetMinutes! <= sprint.budgetMinutes ||
          command.budgetMinutes! > 1440)
          fail(400, 'INVALID_SPRINT_BUDGET', 'Explicitly choose a larger budget, up to1440 minutes.');
        sprint.budgetMinutes = command.budgetMinutes!;
        return null;
      case 'selfAssess': {
        const attempt = currentAttempt(sprint);
        if (!Number.isInteger(command.selfAssessment) || command.selfAssessment! < 1 || command.selfAssessment! > 5 ||
          !hasCurrentSprintPass(attempt, version))
          fail(409, 'SPRINT_FRESH_PASS_REQUIRED', 'Self assessment follows a fresh PASSED Run.');
        attempt.selfAssessment = command.selfAssessment!;
        return null;
      }
      case 'example':
        currentAttempt(sprint).help = true;
        return null;
      case 'resume':
        if (sprint.status !== 'SUSPENDED')
          fail(409, 'SPRINT_NOT_SUSPENDED', 'The current sprint is already open or finished.');
        return currentAttempt(sprint).taskId;
      case 'openTask': {
        const task = pack.tasks.find(t => t.id === command.taskId);
        if (!task?.ready || !sprint.topics.includes(task.topicId))
          fail(409, 'SPRINT_TASK_UNAVAILABLE', 'Choose an available task in the selected topics.');
        if (task.estimatedMinutes * 60000 > sprint.budgetMinutes * 60000 - sprint.elapsedMs)
          fail(409, 'SPRINT_TASK_BUDGET', 'Not enough time left in this sprint for this task.');
        sprint.recommendation = {taskId:task.id,reason:'SELECTED_TASK'};
        return task.id;
      }
      case 'topic': {
        const recommendation = selectTopicTask(pack, sprint, command.topicId);
        if (!recommendation) fail(400, 'INVALID_SPRINT_TOPIC', 'Choose a selected topic.');
        sprint.recommendation = recommendation;
        return recommendation.taskId;
      }
      default:
        sprint.recommendation = selectTask(pack, sprint, command.action, version);
        return sprint.recommendation.taskId;
    }
  }

  function startSprintState(command: SprintCommand, pack: ReturnType<typeof learningPack>, old: SprintState | undefined): SprintState {
    const { topics, level, budgetMinutes } = command;
    if (!Array.isArray(topics) || !topics.length || topics.length > pack.topics.length ||
      new Set(topics).size !== topics.length || topics.some(id => !pack.topics.some(topic => topic.id === id)) ||
      !Number.isInteger(level) || level! < 1 || level! > 5 ||
      !Number.isInteger(budgetMinutes) || budgetMinutes! < 1 || budgetMinutes! > 1440)
      fail(400, 'INVALID_SPRINT_OPTIONS', 'Select existing topics, level1–5 and minutes1–1440.');

    const previous = old ? [...(old.previous ?? []), clone(old)] : [];
    if (previous.length > 20) fail(409, 'SPRINT_HISTORY_LIMIT', 'Archive this training project before starting another sprint.');
    if (old) {
      const archived = previous.at(-1)!;
      delete archived.previous;
      if (archived.status === 'ACTIVE' && sprintOwnsCurrent(old, pack)) {
        closeAttempt(currentAttempt(archived), workspace.workspaceVersion, 'next');
        archived.elapsedMs = Math.max(old.elapsedMs, session.getSession().timer.elapsedMs);
      }
      archived.status = 'FINISHED';
    }

    return {
      sprintId: randomUUID(), packId: pack.id, packVersion: pack.version, topics: [...topics],
      startLevel: level!, budgetMinutes: budgetMinutes!, previous, elapsedMs: 0, status: 'ACTIVE',
      activeAttemptId: 'pending', attempts: [], requests: old?.requests ?? [],
      recommendation: { taskId: null, reason: 'START' },
    };
  }

  function requireCommandSession(clientId: string, sessionId: string | null) {
    if (!startup.core) {
      if (sessionId !== null) fail(409,'SESSION_MISMATCH','No exercise is open.');
      return;
    }
    session.assertClient(clientId, sessionId!);
    binding!.clients.assertBound(clientId, sessionId!);
  }

  function planSprint(b: SprintCommand, pack: ReturnType<typeof learningPack>, old?: SprintState) {
    if((old?.sprintId??null)!==b.expectedSprintId||(old?.activeAttemptId??null)!==b.expectedAttemptId)
      fail(409,'SPRINT_STATE_CHANGED','Read the current sprint; this action belongs to an old attempt.');
    if(b.action==='start'&&old)return null; // Explicit new required to reset history.
    let next:SprintState;
    if(b.action==='start'||b.action==='new') {
      next = startSprintState(b, pack, old);
    } else {
      if(!old)fail(409,'SPRINT_REQUIRED','Start a sprint first.');
      next=clone(old!);
      if(next.packId!==pack.id||next.packVersion!==pack.version)fail(409,'SPRINT_PACK_CHANGED','Restore the original pack version.');
      if(b.action!=='resume'&&!sprintOwnsCurrent(next,pack))fail(409,'SPRINT_SUSPENDED','Resume the sprint before using its actions.');
      if (b.action === 'openTask') {
        if (next.status !== 'ACTIVE') fail(409,'SPRINT_SUSPENDED','An active sprint is required.');
        if (b.taskId === currentAttempt(next).taskId) return null;
      }
      if(sprintOwnsCurrent(next,pack))next.elapsedMs=Math.max(next.elapsedMs,session.getSession().timer.elapsedMs);
    }
    return next;
  }

  async function openSprintTarget(desk: DurableProjectStore, b: SprintCommand, pack: ReturnType<typeof learningPack>,
    next: SprintState, old: SprintState | undefined, target: string, version: number) {
    const task=pack.tasks.find(t=>t.id===target&&t.ready&&next.topics.includes(t.topicId));
    if(!task)fail(409,'SPRINT_TASK_UNAVAILABLE','Task is unavailable.');
    if(next.attempts.length && b.action!=='resume')closeAttempt(currentAttempt(next),version,b.action);
    const root=installLearningTask(desk.directory,pack,task!,packPath(desk),[...next.attempts,...(old?.attempts??[]),...(old?.previous??[]).flatMap(s=>s.attempts)].some(a=>a.taskId===target));
    coach?.abort();proposals=[]; // Existing cancellation boundary, even when provider ignores abort.
    const attempt={attemptId:randomUUID(),taskId:target,sessionId:'pending',startedAt:new Date().toISOString(),
      outcome:'IN_PROGRESS' as const,runs:[],help:false,selfAssessment:null};
    next.attempts.push(attempt);next.activeAttemptId=attempt.attemptId;next.status='ACTIVE';
    await adoptExercise(root,b.clientId,desk,false,next);
  }

  async function applySprintCommand(b: SprintCommand, hash: string) {
    if (!durable || durable.view().id !== b.projectId) fail(409,'PROJECT_STATE_CHANGED','Training project changed.');
    requireCommandSession(b.clientId, b.sessionId);
    transitionAdmission(b.clientId);
    const pack = learningPack(), old = durable.snapshot().sprint;
    const next = planSprint(b, pack, old);
    if (!next) return sprintView();
    if(next.requests.length>=1000||next.attempts.length>=1000)fail(409,'SPRINT_HISTORY_LIMIT','Preserve this project; start a fresh project to continue.');
    next.requests.push({requestId:b.requestId,payloadHash:hash});
    const version=startup.core?.workspace.workspaceVersion??0;
    const target = chooseSprintTarget(b, pack, next, version);
    if(target) {
      await openSprintTarget(durable, b, pack, next, old, target, version);
    } else {
      if(!next.attempts.length)fail(409,'SPRINT_TASK_UNAVAILABLE','No verified task fits the selected topics and time.');
      if(['selfAssess','example','extend'].includes(b.action))next.recommendation=selectTask(pack,next,'next',version);
      durable.update(state=>{state.sprint=next;});if(b.action==='extend')session.state.timer.limitMs=next.budgetMinutes*60000;persistProject();respondState();
    }
    return sprintView();
  }

  async function sprintHttp(req:IncomingMessage,res:ServerResponse):Promise<void> {
    if(req.method==='GET'){respond(res,200,sprintView());return;}
    if(req.method!=='POST')fail(404,'NOT_FOUND','Unknown sprint method.');
    const b = await readBody(req) as SprintCommand;
    if (!validSprintCommandEnvelope(b)) fail(400, 'INVALID_SPRINT_COMMAND', 'Invalid sprint action/fields.');
    if(!durable||b.projectId!==durable.view().id)fail(409,'DURABLE_PROJECT_REQUIRED','Open the expected training project.');
    const hash=sha256(Buffer.from(JSON.stringify(b)));
    const duplicate=durable.snapshot().sprint?.requests.find(r=>r.requestId===b.requestId);
    if(duplicate){if(duplicate.payloadHash!==hash)fail(409,'REQUEST_ID_CONFLICT','RequestId was used for another sprint action.');respond(res,200,sprintView());return;}
    const op = openLedger.run('SPRINT:' + b.requestId, b, () => applySprintCommand(b, hash));
    respond(res, 200, await op.result);
  }

  function saveTabs(value: unknown) {
    if(!durable)fail(409,'DURABLE_PROJECT_REQUIRED','Create/open a project first.');
    if(!validProjectWorkspace(value))fail(400,'INVALID_PROJECT_WORKSPACE','Invalid tabs/active file.');
    const files = new Set(startup.core?.workspace.listFiles().filter(f=>f.kind==='FILE').map(f=>f.path));
    if(value.openTabs.some((p:string)=>!files.has(p)))fail(409,'PROJECT_STATE_CHANGED','A selected tab no longer exists.');
    durable.setWorkspace(value);persistProject();respondState();return durableState();
  }

  function selectCoachTier(tier: unknown) {
    if (!durable) fail(409,'DURABLE_PROJECT_REQUIRED','Create/open a project first.');
    if (!isCoachModelTier(tier) || (!isLegacyCoachModelTier(tier) && !modelOptions?.some(model => model.id === tier)))
      fail(400,'VALIDATION_ERROR','Choose a configured coach model.');
    durable!.setCoachModelTier(tier);
    if (startup.core) session.setCoachModelTier(tier);
    respondState();
    return durableState();
  }

  function changeLocale(value: unknown) {
    if(!isLocale(value))fail(400,'INVALID_LOCALE','Choose pl or en.');
    if (value === locale) return durableState();
    // Cut off stale answers BEFORE saving or awaiting anything, also when abort is ignored.
    coach?.abort();coach?.resetExerciseThread?.();if(startup.core)session.releaseCoach();proposals=[];reports?.cancelLocale?.();
    durable?.setLocale(value);locale=value;
    if(startup.core){emit('COACH_POINTER',{id:randomUUID(),path:session.state.activeFilePath??'unused',documentVersion:1,range:null,clear:true});emit('CONTROL_STATE',{writeOwner:session.state.writeOwner,controlEpoch:session.state.controlEpoch,coachMode:session.state.coachMode,cooldownAfterVeto:session.state.cooldownAfterVeto,interventionId:session.state.interventionId,purpose:null});}
    respondState();return durableState();
  }

  async function switchProject(action: string, b: Awaited<ReturnType<typeof readBody>>) {
    transitionAdmission(b.clientId);persistProject();
    if(action==='close') {
      transitioning=true;
      try {coach?.abort();await clearExercise();const old=durable;durable=null;old?.close();projectError=null;return durableState();}
      finally {transitioning=false;}
    }
    if(action==='open' && durable && b.projectFile===durable.projectFile)return durableState();
    let next:DurableProjectStore|undefined;
    try {
      if(action==='create' && b.locale!==undefined && !isLocale(b.locale))fail(400,'INVALID_LOCALE','Choose pl or en.');
      next=action==='create'?DurableProjectStore.create(b.directory,b.name,b.locale??locale):DurableProjectStore.open(b.projectFile);
      const saved=next.snapshot(),old=durable;
      if(startup.core && saved.exercisePath===startup.core.workspace.rootPath)fail(409,'CLOSE_PROJECT_FIRST','Close the current project before opening another project with the same exercise.');
      if(saved.exercisePath)await adoptExercise(saved.exercisePath,b.clientId,next,true);
      else {
        transitioning=true;
        try {coach?.abort();await clearExercise();durable=next;locale=saved.locale;chat=saved.chat;}
        finally {transitioning=false;}
      }
      old?.close();next=undefined;projectError=null;return durableState();
    } finally {next?.close();}
  }

  function applyProjectCommand(action: string, body: Awaited<ReturnType<typeof readBody>>) {
    if (body.projectId !== (durable?.view().id ?? null))
      fail(409,'PROJECT_STATE_CHANGED','Training project changed. Synchronize before applying this command.');
    requireCommandSession(body.clientId, body.sessionId);
    if (transitioning || closing) fail(409,'SESSION_TRANSITION','Project transition in progress.');
    switch (action) {
      case 'workspace': return saveTabs(body.workspace);
      case 'coach-model-tier': return selectCoachTier(body.tier);
      case 'locale': return changeLocale(body.locale);
      default: return switchProject(action, body);
    }
  }

  async function durableHttp(req:IncomingMessage,res:ServerResponse,url:URL):Promise<void> {
    if(url.pathname==='/api/durable-project/sprint'){await sprintHttp(req,res);return;}
    if(req.method==='GET' && url.pathname==='/api/durable-project'){respond(res,200,durableState());return;}
    if(req.method!=='POST')fail(404,'NOT_FOUND','Unknown project command.');
    const b=await readBody(req),action=url.pathname.slice('/api/durable-project/'.length);
    if(!validId(b?.clientId) || !validId(b?.requestId))fail(400,'VALIDATION_ERROR','Valid requestId and clientId required.');
    if(!['create','open','close','workspace','locale','coach-model-tier'].includes(action))fail(404,'NOT_FOUND','Unknown project command.');
    const allowed=['clientId','requestId','projectId','sessionId',...({create:['directory','name','locale'],open:['projectFile'],close:[],workspace:['workspace'],locale:['locale'],'coach-model-tier':['tier']}[action]??[])];
    if(Object.keys(b).some(k=>!allowed.includes(k)))fail(400,'VALIDATION_ERROR','Unknown project command fields.');
    const operation = openLedger.run('DURABLE:' + b.requestId, { action, body: b }, () => applyProjectCommand(action, b));
    respond(res, 200, await operation.result);
  }
  function respondState():void {if(startup?.core)emit('DURABLE_PROJECT_STATE',durableState());}
  function reopenExercise(clientId: string, desk: DurableProjectStore | null, sprint?: SprintState) {
    session.claimLease(clientId); awaitProjectHello(session, clientId);
    binding!.clients.bind(clientId,session.state.sessionId);
    if(sprint){
      const prospective=session.getSession();
      prospective.sessionId=randomUUID();prospective.lifecycle='RUNNING';prospective.controlEpoch++;
      prospective.writeOwner='STUDENT';prospective.interventionId=null;prospective.aiStatus='OFF';
      prospective.timer={...prospective.timer,elapsedMs:sprint.elapsedMs,limitMs:sprint.budgetMinutes*60000};
      if(sprint.attempts.length===1)prospective.timer.manualPaused=false;
      currentAttempt(sprint).sessionId=prospective.sessionId;
      // Durable client linkage alone does not grant a current session/lease.
      binding!.clients.bind(clientId,prospective.sessionId);
      const nextLedgers=makeLedgers();
      desk?.commitExercise(workspace.rootPath,chat,prospective,sprint,prospective.sessionId);
      binding!.setMeasurementId(prospective.sessionId);
      session.adoptProgress(prospective);ledger.retire();proposalOutcomes.retire();
      ({ledger,proposalOutcomes}=nextLedgers);coach?.resetAttempt?.();
      lastCoachRun=undefined;report=null;facts.length=0;proposals=[];closePeers();awaitProjectHello(session, clientId);
    }
  }

  function restoreExerciseProgress(nextCore: Core, saved: ReturnType<DurableProjectStore['snapshot']> | undefined,
    restore: boolean, sprint?: SprintState) {
    let suspended:SprintState|undefined;
    if(!sprint && !restore && saved?.sprint?.status==='ACTIVE' && startup.core && sprintOwnsCurrent(saved.sprint)){
      suspended=clone(saved.sprint);closeAttempt(currentAttempt(suspended),workspace.workspaceVersion,'next');suspended.status='SUSPENDED';
    }
    if(sprint){
      const timer=startup.core?session.getSession().timer:nextCore.session.getSession().timer;
      nextCore.session.restoreProgress({lifecycle:'RUNNING',timer:{...timer,elapsedMs:sprint.elapsedMs,limitMs:sprint.budgetMinutes*60000},activeFilePath:null});
      currentAttempt(sprint).sessionId=nextCore.session.state.sessionId;
    }
    else if(restore && saved?.session){
      nextCore.session.restoreProgress({...saved.session,activeFilePath:saved.workspace.activePath});
      if(saved.sprint && saved.sprint.status==='ACTIVE'){
        sprint=clone(saved.sprint);currentAttempt(sprint).sessionId=nextCore.session.state.sessionId;
      }
    }
    else if(saved?.workspace.activePath && saved.exercisePath===nextCore.workspace.rootPath)nextCore.session.state.activeFilePath=saved.workspace.activePath;
    return sprint ?? suspended;
  }

  async function adoptExercise(rootPath:string,clientId:string,desk:DurableProjectStore|null=durable,restore=false,sprint?:SprintState):Promise<ProjectV2> {
    if (typeof rootPath !== 'string' || path.resolve(rootPath).split(path.sep).some(p => /^\.pair(?:coding|coach)$/i.test(p)))
      fail(403,'PROTECTED_PROJECT_PATH','Project metadata cannot be opened as an exercise.');
    transitionAdmission(clientId, 'exercise');
    persistProject();
    transitioning=true;
    let next:RuntimeStartup|undefined, prepared:Awaited<ReturnType<typeof prepareBinding>>|undefined, adopted=false;
    try {
      // Reserve transition BEFORE awaiting construction/recovery. GET/snapshot refuses mixed bindings.
      if(startup.core && path.resolve(rootPath)===startup.core.workspace.rootPath) {
        reopenExercise(clientId, desk, sprint);
        transitioning=false; return await getProject(false);
      }
      next=await makeCore(rootPath);
      const nextCore=requireRuntimeWorkspace(next);
      const saved=desk?.snapshot();
      const progress = restoreExerciseProgress(nextCore, saved, restore, sprint);
      // Open is NOT a settings SAVE. Its opening form is never authority or persisted.
      nextCore.session.claimLease(clientId);
      // Reject an unsafe/unaccounted old owner before the next binding can
      // create runtime state (its config parent may be the old workspace).
      await execution?.runner.stopAll();
      await stopRuntimeForTransition();
      prepared=await prepareBinding(nextCore,next,desk,restore ? saved?.session?.tokenMeasurementId : undefined);
      prepared.clients.bind(clientId,nextCore.session.state.sessionId);
      if(closing) fail(503,'SESSION_CLOSED','Server is closing; project was not adopted.');
      const nextChat=desk?.snapshot().chat??[];
      // Commit durable metadata BEFORE adopting the prepared core. No await or fallible
      // IO between this commit and swapping the authority references below.
      desk?.commitExercise(nextCore.workspace.rootPath,nextChat,nextCore.session.getSession(),progress,prepared.measurementId);
      const previous=binding, previousStartup=startup, previousLedger=ledger, previousProposals=proposalOutcomes;
      startup=next;({workspace,session,gate}=nextCore);binding=prepared;controlPreparing=false;
      ({ledger,proposalOutcomes}=makeLedgers());adopted=true;
      previousLedger.retire();previousProposals.retire();
      chat=nextChat;proposals=[];report=null;lastCoachRun=undefined;facts.length=0;
      if(desk){durable=desk;locale=desk.view().locale;}
      // ONE global sequence, including project changes; never reuse old sequence numbers.
      try {if(previous)await previous.dispose();else previousStartup.close();} catch { /* adopted authority is not rolled back */ }
      binding.activate();
      closePeers();
      awaitProjectHello(session, clientId);
      transitioning=false;
      return await getProject(false);
    } finally {
      try {if(!adopted && next){if(prepared){await prepared.execution?.runner.stopAll();await prepared.runtime?.stopAll();await prepared.dispose();}else next.close();}}
      finally {transitioning=false;}
    }
  }

  function respondProject(res: ServerResponse, project: ProjectV2) {
    respond(res, 200, project);
    if (project.capabilities.execution.runtime.problem?.code === 'RUNTIME_READINESS_PENDING') refreshConnectedReadiness();
  }
  async function readProjectHttp(url: URL, res: ServerResponse) {
    // Explicit measured read for operators/manual refresh; editor bootstrap is cheap.
    const actual = url.searchParams.get('readiness') === 'actual';
    if (url.search && (url.searchParams.size !== 1 || !actual))
      fail(400, 'VALIDATION_ERROR', 'Use no query for editor state or readiness=actual for a measured runtime read.');
    const project = await getProject(actual);
    if (project.sessionId !== session.state.sessionId)
      fail(409, 'PROJECT_STATE_CHANGED', 'Session changed before publishing the project read.');
    respondProject(res, project);
  }
  function readFolderListing(url: URL) {
    if (url.searchParams.size > 1 || (url.searchParams.size === 1 && !url.searchParams.has('path')))
      fail(400, 'VALIDATION_ERROR', 'Użyj wyłącznie parametru path albo katalogu startowego.');
    return listFolders(url.searchParams.get('path') ??
      (startup.core ? path.dirname(workspace.rootPath) : durable?.directory ?? homedir()));
  }
  function readSessionReport(requestedId: string | null) {
    if (!validId(requestedId)) fail(400, 'INVALID_ID', 'Niepoprawny identyfikator sesji.');
    const current = reports ? reports.get(requestedId) : requestedId === session.state.sessionId ? report : null;
    if (!current) fail(404, 'REPORT_NOT_FOUND', 'Brak raportu tej sesji.');
    return current;
  }
  async function readHttpApi(url: URL, res: ServerResponse) {
    switch (url.pathname) {
      case '/api/project': return readProjectHttp(url, res);
      case '/api/folders': return respond(res, 200, await readFolderListing(url));
      case '/api/session': return respond(res, 200, session.getSession());
      case '/api/session/chat': return respond(res, 200, clone(chat));
      case '/api/file': return respond(res, 200, workspace.getDocument(url.searchParams.get('path') || ''));
      case '/api/file-history': return respond(res, 200, gate.historyStatus(url.searchParams.get('path') || ''));
      case '/api/snapshots': return respond(res, 200, workspace.listSnapshots());
      case '/api/session/report': return respond(res, 200, readSessionReport(url.searchParams.get('sessionId')));
      case '/api/session/reports':
        if (!reports?.list) fail(503, 'GATE003_NOT_ENABLED', 'Historia raportów nie jest jeszcze włączona.');
        return respond(res, 200, { reports: reports.list() });
    }
    const runId = /^\/api\/run\/([A-Za-z0-9._:-]+)$/.exec(url.pathname)?.[1];
    if (!runId) fail(404, 'NOT_FOUND', 'Nieznany endpoint.');
    return respond(res, 200, requireRunner().get(runId));
  }

  function requireRunner() {
    const runner = execution?.runner ?? runtimeExecution?.runner;
    if (!runner) fail(503, 'GATE003_NOT_ENABLED', 'Runner nie jest jeszcze włączony.');
    return runner;
  }

  function applyStudentHistory(body: Awaited<ReturnType<typeof readBody>>) {
    const current = currentCore();
    return current.gate.changeHistory({ ...body, baseVersion: body.documentVersion, actor: 'STUDENT' }, () => {
      if (transitioning || currentCore() !== current) fail(409, 'SESSION_TRANSITION', 'The active file history changed.');
    }, document => {
      coach?.abort();
      emit('EXTERNAL_FILE_SYNC', { operation: 'UPDATED', historyAction: body.action, path: document.path,
        version: document.version, workspaceVersion: workspace.workspaceVersion, document });
    });
  }

  async function applyHttpCommand(url: URL, body: Awaited<ReturnType<typeof readBody>>, stopRunId: string | null) {
    if (closing) fail(503, 'SESSION_CLOSED', 'Serwer zamyka sesję.');
    if (url.pathname !== '/api/project/open') session.assertClient(body.clientId, body.sessionId);
    if (transitioning && !stopRunId) fail(409, 'SESSION_TRANSITION', 'Trwa bezpieczna zmiana sesji; zachowaj draft.');
    if (stopRunId) return requireRunner().stop(stopRunId);

    switch (url.pathname) {
      case '/api/project/open':
        if (!durable && options.rootPath === undefined)
          fail(409, 'DURABLE_PROJECT_REQUIRED', 'Create or open a training project before selecting an exercise.');
        return adoptExercise(body.rootPath, body.clientId);
      case '/api/file':
        await gate.mutateAsync({ ...body, actor: 'STUDENT' });
        await snapshot();
        return getProject(false);
      case '/api/file-history':
        return applyStudentHistory(body);
      case '/api/session/start': {
        const state = session.start(body.limitMs, body.pauseOnHidden);
        coach?.trigger('START');
        return clone(state);
      }
      case '/api/session/finish':
        assertVersion(body.expectedWorkspaceVersion);
        return finish(body.reason, body.expectedWorkspaceVersion);
      case '/api/session/report/retry':
        if (!reports) fail(503, 'REPORTS_NOT_ENABLED', 'Raport nie jest jeszcze włączony.');
        report = reports.retry(body.sessionId);
        return clone(report);
      default:
        return fail(404, 'NOT_FOUND', 'Nieznana komenda.');
    }
  }

  async function handleMutation(req: IncomingMessage, res: ServerResponse, url: URL, context: {requestId: string | null}) {
    const key=`${req.method} ${url.pathname}`;
    const stopRunId = req.method === 'POST' ? /^\/api\/run\/([A-Za-z0-9._:-]+)\/stop$/.exec(url.pathname)?.[1] ?? null : null;
    const route = stopRunId ? httpStopRun : httpMutationRoutes.get(key);
    if(!route) fail(404,'NOT_FOUND','Nieznana komenda.');
    const body=await readBody(req); context.requestId=validId(body?.requestId) ? body.requestId : null;
    if (!route.validate(body)) fail(400,'VALIDATION_ERROR','Komenda niezgodna z kontraktem.');
    if(url.pathname==='/api/session/veto') {
      const op=await veto(body.requestId,body.clientId,body.sessionId,{controlEpoch:body.controlEpoch,activeInterventionId:body.activeInterventionId,lastAppliedSeq:body.lastAppliedSeq});
      respond(res,route.status,await op.result);return;
    }
    if(url.pathname!=='/api/project/open') session.assertClient(body.clientId,body.sessionId);
    if(url.pathname==='/api/project/settings') {
      // Durable result authority, not an expiring in-memory HTTP receipt.
      const project=await saveSettings(body as UpdateSettingsRequestV2);
      respondProject(res, project);
      return;
    }
    if(url.pathname==='/api/run') {
      // SAME durable journal, not the expiring HTTP command ledger.
      respond(res,202,await startRun(body as RunRequestV2));return;
    }
    const commandLedger=url.pathname==='/api/project/open' ? openLedger : ledger;
    const operation=commandLedger.run(`HTTP:${body.requestId}`,{route:key,body},()=>applyHttpCommand(url,body,stopRunId));
    respond(res,route.status,await operation.result);

  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, context: {requestId: string | null}) {
    authorize(req);
    if (url.pathname === '/api/coach/connectors') {
      if (!selectableConnector) fail(404,'NOT_FOUND','Connector selection is unavailable.');
      if (req.method === 'GET') return respond(res,200,connectors.view());
      if (req.method !== 'POST') fail(405,'METHOD_NOT_ALLOWED','Only GET and POST are supported.');
      const body = await readBody(req) as {id?:unknown} | null;
      if (!body || Object.keys(body).length !== 1 || typeof body.id !== 'string')
        fail(400,'VALIDATION_ERROR','Choose a configured connection.');
      const selected = await connectors.select(body.id,respondState,() => {
        coach?.abort();
        coach?.resetExerciseThread?.();
      });
      if (selected === 'changed') coach?.connectorChanged?.();
      respondState();
      if (selected === 'unknown') fail(400,'VALIDATION_ERROR','Choose a configured connection.');
      if (selected === 'busy') fail(409,'COACH_CONNECTOR_SWITCHING','A connection is being prepared.');
      if (selected === 'failed') fail(503,'COACH_CONNECTOR_UNAVAILABLE','Could not prepare the selected connection.');
      return respond(res,200,connectors.view());
    }
    // UNBOUND keeps auth/static/bootstrap available, but never publishes a fictitious project/session.
    if(url.pathname.startsWith('/api/durable-project')) {await durableHttp(req,res,url);return;}
    if(url.pathname!=='/api/project/open' && url.pathname!=='/api/folders') currentCore();
    if(req.method==='GET') { await readHttpApi(url,res); return; }
    if(req.method==='POST' && url.pathname==='/api/runtime/service-network/prepare') {
      const body:unknown=await readBody(req);
      if(!validateRuntimeNetworkPrepareRequest(body))fail(400,'VALIDATION_ERROR','Maintenance requires only the exact original request/client/session/version/configuration/epoch.');
      context.requestId=body.requestId;
      respond(res,200,await prepareServiceNetwork(body));return;
    }
    if(req.method==='POST' && url.pathname==='/api/runtime/mutation/reconcile') {
      const body:unknown=await readBody(req);
      if(!validateReconcileMutationRequestV2(body)) fail(400,'VALIDATION_ERROR','Reconcile requires the exact original immutable request.');
      context.requestId=body.mutation.request.requestId;
      respond(res,200,await reconcileMutation(body));return;
    }
    await handleMutation(req, res, url, context);
  }

  function readObservability(req: IncomingMessage, res: ServerResponse, url: URL) {
    authorize(req);
    if (req.method !== 'GET') return fail(405,'METHOD_NOT_ALLOWED','Only GET is supported.');
    const rows = telemetry?.calls() ?? [];
    const health = telemetry?.health() ?? {storageError:false,dropped:0,exportEnabled:false,exportError:false,exportQueued:0,export:null};
    if (url.pathname === '/metrics') {
      res.writeHead(200,{'Content-Type':'text/plain; version=0.0.4; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(coachMetrics(rows,health));
      return;
    }
    const session = url.searchParams.get('session');
    const before = url.searchParams.get('before');
    const limit = url.searchParams.get('limit') ?? '100';
    if (!/^(?:[1-9][0-9]?|100|1[0-9]{2}|200)$/.test(limit) ||
        before !== null && (!/^[1-9][0-9]*$/.test(before) || !Number.isSafeInteger(Number(before))))
      return fail(400,'VALIDATION_ERROR','Invalid page parameters.');
    if (url.pathname === '/api/observability/sessions') {
      const sessions = sessionSummaries(rows);
      return respond(res,200,{schemaVersion:1,sessions:sessions.slice(0,Number(limit)),total:sessions.length,health});
    }
    if (url.pathname === '/api/observability/calls') {
      if (!session || !/^[0-9a-f]{12}$/.test(session)) return fail(400,'INVALID_ID','Expected a session hash.');
      const matching = rows.filter(row => row.sessionHash12 === session && (!before || row.ordinal < Number(before))).reverse();
      const calls = matching.slice(0,Number(limit)).map(call=>({...call,traceId:coachTraceId(call)}));
      return respond(res,200,{schemaVersion:1,calls,nextBefore:matching.length>calls.length ? calls.at(-1)?.ordinal : null,health});
    }
    return fail(404,'NOT_FOUND','Unknown observability resource.');
  }
  async function handleHttp(req:IncomingMessage,res:ServerResponse) {
    const context = { requestId: null };
    try {
      await ready();
      trust(req);
      if(req.headers.origin) res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
      res.setHeader('Vary','Origin');
      const url=new URL(req.url || '/','http://127.0.0.1');
      if(req.method==='OPTIONS') {
        res.writeHead(204,{'Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Max-Age':'600'});res.end();return;
      }
      if(url.pathname==='/dev/bootstrap' && req.method==='GET') {
        if (!devBootstrap) fail(404,'NOT_FOUND','Bootstrap developerski jest wyłączony.');
        respond(res,200,{token}); return;
      }
      if(url.pathname==='/metrics' || url.pathname.startsWith('/api/observability/')) {
        readObservability(req,res,url);return;
      }
      if (!url.pathname.startsWith('/api/')) { serveStatic(url,res,req.method);return; }
      await handleApi(req, res, url, context);
    } catch(error) {
      if(!res.headersSent) {const problem=apiError(error,context.requestId);problem.message=localizeDiagnostic(problem.code+': '+problem.message,locale).replace(problem.code+': ','');respond(res,(error as any)?.status || 500,problem);} else res.end();
    }
  }
  function serveStatic(url:URL,res:ServerResponse,method?:string) {
    if(method!=='GET' && method!=='HEAD') fail(404,'NOT_FOUND','Nieznany zasób.');
    const root=path.resolve(options.staticDir || path.join(process.cwd(),'dist'));
    let relative:string;
    try { relative=decodeURIComponent(url.pathname); } catch { return fail(400,'INVALID_PATH','Niepoprawny URL.'); }
    if(relative.includes('\0') || relative.includes('\\') || relative.split('/').includes('..')) fail(403,'PATH_FORBIDDEN','Niedozwolona ścieżka.');
    const file=path.resolve(root,relative==='/' ? 'index.html':relative.slice(1));
    if(!file.startsWith(root+path.sep)) fail(403,'PATH_FORBIDDEN','Niedozwolona ścieżka.');
    if(!fs.existsSync(file) || !fs.statSync(file).isFile()) fail(404,'NOT_FOUND','Zbuduj UI: npm run build.');
    const real=fs.realpathSync(file),rootReal=fs.realpathSync(root);
    if(!real.startsWith(rootReal+path.sep)) fail(403,'PATH_FORBIDDEN','Niedozwolony zasób.');
    const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.woff2':'font/woff2','.ttf':'font/ttf'};
    // Keep headers uncommitted until data arrives so an open/early read error can be a 500.
    res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cache-Control','no-cache');
    res.setHeader('Referrer-Policy','no-referrer');
    if(method==='HEAD') {res.end();return;}
    const source=fs.createReadStream(file);
    const stop=()=>{source.destroy();};
    res.once('close',stop);
    res.once('error',stop);
    source.on('error',error=>{
      source.unpipe(res);
      source.destroy();
      if(res.destroyed || res.writableEnded) return;
      if(res.headersSent) res.destroy();
      else respond(res,500,apiError(error));
    });
    source.once('close',()=>{
      res.off('close',stop);
      res.off('error',stop);
    });
    source.pipe(res);
  }
  server.on('upgrade',(req,socket,head)=>{
    try { trust(req); if(req.url!=='/ws/session') fail(404,'NOT_FOUND','Nieznany WS.');
      if(peers.size>=16) fail(429,'CONNECTION_LIMIT','Zbyt wiele połączeń.');
      wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
    } catch(error) { socket.write(`HTTP/1.1 ${(error as any)?.status||403} Forbidden\r\nConnection: close\r\n\r\n`);socket.destroy(); }
  });
  wss.on('connection',(ws)=>{
    const peer={id:randomUUID(),clientId:null as string|null,authenticated:false,refreshing:false,readinessDeferred:false,alive:true,count:0,since:Date.now(),queued:0,queue:Promise.resolve(),handshakeGeneration:null,leaseSession:null as SessionController|null};peers.set(ws,peer);
    const helloDeadline=setTimeout(()=>{if(!peer.authenticated) ws.close(1008,'HELLO required');},3000);
    ws.on('pong',()=>{peer.alive=true;});
    ws.on('message',(data)=>{
      if(++peer.queued>64){peer.queued--;ws.close(1008,'Admission queue limit');return;}
      const raw=data.toString();
      // Controls must remain responsive during a pending source transaction.
      // receive still validates the complete envelope, authentication and current scope.
      let immediateControl=false;
      try {
        const type=JSON.parse(raw)?.type;
        immediateControl=['VETO_ESCAPE','PING','WINDOW_STATE','TIMER_ACTION'].includes(type) || (transitioning && type!=='HELLO');
      } catch { /* normal validator closes */ }
      const operation=()=>receive(ws,raw).finally(()=>{peer.queued--;});
      if(immediateControl) void operation();
      else peer.queue=peer.queue.then(operation,operation);
    });
    ws.on('error',()=>{ /* close handler revokes this connection; no token-bearing errors logged */ });
    ws.on('close',()=>{
      clearTimeout(helloDeadline);peers.delete(ws);
      if(peer.handshakeGeneration && peer.leaseSession && peer.clientId && ![...peers.values()].some(p=>(p.authenticated || p.handshakeGeneration!==null) && p.clientId===peer.clientId && p.leaseSession===peer.leaseSession)) {
        coach?.abort();peer.leaseSession.releaseLease(peer.clientId);
      }
    });
  });
  function ack(message:ClientMessage,status:'OK'|'DUPLICATE'|'REJECTED',documentVersion:number|null=null,error:unknown=null) {
    emit('ACK',{replyTo:message.messageId,status,documentVersion,workspaceVersion:workspace.workspaceVersion,controlEpoch:session.state.controlEpoch,error:error ? apiError(error,message.messageId):null});
  }

  async function acceptHello(ws: WebSocket, peer: Peer, message: ClientMessage): Promise<void> {
    if (!sameToken(message.payload.token)) { ws.close(1008, 'Unauthorized'); return; }
    if (message.sessionId !== session.state.sessionId) fail(409, 'SESSION_CONFLICT', 'Sesja uległa zmianie.');
    if (!session.claimLease(message.clientId)) {
      if (projectHandoff?.session === session) ws.close(1013, 'Project handoff pending');
      else ws.close(1008, 'Lease conflict');
      return;
    }
    if (projectHandoff?.session === session) clearProjectHandoff();
    try { binding!.clients.bind(message.clientId, message.sessionId); }
    catch (error) { session.releaseLease(message.clientId); throw error; }

    const helloGeneration = randomUUID(), helloBinding = startup;
    peer.clientId = message.clientId;
    peer.handshakeGeneration = helloGeneration;
    peer.leaseSession = session;
    // Revoke the prior peer before publishing any snapshot or controls.
    for (const [old, previous] of peers) {
      if (old === ws || previous.clientId !== message.clientId) continue;
      previous.authenticated = false;
      previous.handshakeGeneration = null;
      old.close(1012, 'Replaced by reconnect');
    }
    coach?.abort();
    session.releaseCoach();
    controlPreparing = false;
    session.clearEditorView();

    // Join the root FIFO before reading a snapshot. Recheck the authority
    // after each asynchronous operation so a closed peer cannot publish it.
    const helloCurrent = () => peers.get(ws) === peer && ws.readyState === WebSocket.OPEN &&
      peer.handshakeGeneration === helloGeneration && startup === helloBinding && !closing;
    await helloBinding.core!.workspace._withQueuedRead(() => undefined);
    if (!helloCurrent()) return;
    binding?.connectLocal(helloGeneration);
    const bundle = await getBundle();
    if (!helloCurrent()) return;
    peer.authenticated = true;
    emit('SESSION_SNAPSHOT', bundle);
    if (bundle.project.capabilities.execution.runtime.problem?.code === 'RUNTIME_READINESS_PENDING') refreshReadiness(ws);
  }

  function coachChatRefusal(): string | null {
    const state = session.getSession(), english = locale === 'en';
    if (!workspace.settings.aiConsent) return english
      ? 'AI consent is missing in this folder. Open AI consent settings; your question was not sent to the model.'
      : 'Brak zgody AI w tym folderze. Otwórz ustawienia zgody AI; nie wysłano pytania do modelu.';
    if (state.lifecycle === 'FINISHED') return english
      ? 'Open a new exercise to ask the coach.'
      : 'Otwórz nowe ćwiczenie, aby zadać pytanie trenerowi.';
    if (state.coachMode === 'MUTED_MANUAL') return english
      ? 'Unmute the coach and send your question again.'
      : 'Włącz trenera i ponownie wyślij pytanie.';
    if (state.presence === 'HIDDEN') return english
      ? 'Return to the visible training window and send your question again.'
      : 'Wróć do widocznego okna treningu i ponownie wyślij pytanie.';
    if (!coach) return english
      ? 'AI coach unavailable. Check provider configuration; no model was called.'
      : 'Trener AI niedostępny. Sprawdź konfigurację dostawcy; nie wywołano modelu.';
    return null;
  }

  function acceptChatMessage(command: ClientMessage): null {
    if (connectors.switching) fail(409,'COACH_CONNECTOR_SWITCHING','Wait for the connection and send the question again.');
    const entry: ChatEntry = {
      messageId: command.messageId,
      author: 'STUDENT',
      text: redactChatText(command.payload.text, sensitiveValues),
      createdAt: new Date().toISOString(),
      locale,
    };
    const nextChat = [...chat, entry];
    durable?.capture(nextChat, session.getSession(), [], binding?.measurementId);
    chat = durable ? nextChat : nextChat.slice(-100);
    session.noteNewFact('CHAT');
    if (!options.enableCoach) return null;
    const refusal = coachChatRefusal();
    if (refusal) emit('CHAT_REPLY', { replyTo: command.messageId, text: refusal });
    else coach?.trigger('CHAT', entry);
    return null;
  }

  async function applyAcceptedProposal(proposal: Proposal, command: ClientMessage): Promise<void> {
    if (Date.parse(proposal.expiresAt) <= Date.now() ||
        proposal.basedOnWorkspaceVersion !== command.payload.basedOnWorkspaceVersion ||
        proposal.basedOnWorkspaceVersion !== workspace.workspaceVersion)
      fail(409, 'STALE_PROPOSAL', 'Projekt zmienił się lub propozycja wygasła.');
    if (proposal.kind === 'FINISH_EXERCISE') {
      await finish('COMPLETED', proposal.basedOnWorkspaceVersion);
      return;
    }
    if (proposal.kind !== 'RESTORE_SNAPSHOT' && proposal.kind !== 'RETRY_FROM_SNAPSHOT')
      fail(503, 'GENERATION_UNAVAILABLE', 'Generowanie testów wymaga aktualnego, zwalidowanego planu AI; istniejące asercje pozostają chronione.');

    await restoreProposal(proposal, command);
  }

  async function restoreProposal(proposal: Proposal, command: ClientMessage): Promise<void> {
    transitioning = true;
    try {
      coach?.abort();
      session.releaseCoach();
      await gate.restoreSnapshot({
        ...authInput(command.clientId, command.sessionId, session.state.controlEpoch),
        snapshotId: proposal.snapshotId!,
        paths: proposal.paths,
        expectedWorkspaceVersion: proposal.basedOnWorkspaceVersion,
      });
      coach?.resetExerciseThread?.();
    } catch (error) {
      // Only documented pre-effect failures map to stale. Ambiguous recovery stays visible.
      if (['SNAPSHOT_BACKUP_FAILED', 'DISK_CONFLICT', 'WORKSPACE_VERSION_CONFLICT'].includes((error as { code?: string } | null)?.code ?? ''))
        fail(409, 'STALE_PROPOSAL', 'Nie można bezpiecznie wykonać kopii lub projekt zmienił się. Pliki nie zostały przywrócone.');
      throw error;
    } finally { transitioning = false; }
  }

  async function settleProposalResponse(command: ClientMessage): Promise<{ proposalDuplicate: boolean }> {
    const { proposalId, accepted, basedOnWorkspaceVersion } = command.payload;
    const outcome = proposalOutcomes.run(`${command.sessionId}:${proposalId}`,
      { clientId: command.clientId, accepted, basedOnWorkspaceVersion }, async () => {
        if (transitioning) fail(409, 'SESSION_TRANSITION', 'Trwa utrwalanie sesji; zachowaj lokalny draft.');
        const proposal = proposals.find(item => item.proposalId === proposalId);
        if (!proposal) fail(409, 'STALE_PROPOSAL', 'Propozycja została już rozliczona albo wygasła.');
        try {
          if (accepted) await applyAcceptedProposal(proposal, command);
          return null;
        } finally {
          proposals = proposals.filter(item => item.proposalId !== proposalId);
          await snapshot();
        }
      });
    await outcome.result;
    return { proposalDuplicate: outcome.duplicate };
  }

  function observeCommittedEdit(command: ClientMessage, document: Readonly<Document>, previousContent: string): void {
    // A coach observer may fail after commit. Its error belongs to the observer;
    // the write and its original acknowledgment have already succeeded.
    try {
      if (session.noteCommittedEditorPath(document.path)) emit('SESSION_STATE', session.getSession());
      const { editKind } = command.payload;
      if (coach?.savedEdit) {
        coach.savedEdit(document, previousContent, editKind);
        return;
      }
      if (!coach || !canRequestCoachFromEdit(editKind)) return;
      if (workspace.settings.aiConsent && session.state.aiStatus === 'READY' && session.state.lifecycle === 'READY')
        session.start(session.state.timer.limitMs, session.state.timer.pauseOnHidden);
      coach.trigger('EDIT');
    } catch (error) {
      emit('ERROR', apiError(error, command.messageId));
    }
  }

  async function dispatchMessage(ws: WebSocket, peer: Peer, message: ClientMessage) {
    const admitted=startup, admittedGate=gate,admittedOwner=binding!;
    const transitionControl=['PING','VETO_ESCAPE','WINDOW_STATE','TIMER_ACTION','PROPOSAL_RESPONSE'].includes(message.type);
    const assertPeerCurrent=()=>{
      if(startup!==admitted || closing || peers.get(ws)!==peer || !peer.authenticated ||
        peer.clientId!==message.clientId || ws.readyState!==WebSocket.OPEN) fail(409,'PEER_REVOKED','Connection authority is no longer current.');
      session.assertClient(message.clientId,message.sessionId);
      if(transitioning&&!transitionControl) fail(409,'SESSION_TRANSITION','Trwa utrwalanie sesji; zachowaj lokalny draft.');
    };
    assertPeerCurrent();
    if(validateLanguageClientMessage(message))
      fail(400,'REMOTE_LANGUAGE_DISABLED','Remote language messages are retired. Use local editor features; manual editing remains available.');
    const p=message.payload;
    if(message.type==='VETO_ESCAPE') {
      const op=await veto(message.messageId,message.clientId,message.sessionId,p);await op.result;ack(message,op.duplicate?'DUPLICATE':'OK');return;
    }
    // Heartbeat is effect-free. Keep validation/auth/session checks above, but no history.
    if(message.type==='PING') {ack(message,'OK');return;}
    const command=message;
    const commandLedger=ledger;
    if(command.type==='CODE_CHANGED') {
      // Only the envelope identity is reserved ahead of commit. A sequence is allocated by
      // emit at the ORIGINAL broadcast, never before an asynchronous held preparation.
      // The ledger retains this original payload/identity, not latest workspace state or
      // a guessed baseVersion+1; replay cannot mint a different language receipt.
      const operation=commandLedger.run(`WS:${command.messageId}`,command,async()=>{
        assertPeerCurrent();
        const receiptId=randomUUID();
        let receipt: {messageId:string;payload:{replyTo:string;status:'OK';documentVersion:number;
          workspaceVersion:number;controlEpoch:number;error:null}} | undefined;
        const input={...authInput(command.clientId,command.sessionId,p.controlEpoch),path:p.path,baseVersion:p.baseVersion,content:p.content,editKind:p.editKind};
        await admittedGate.writeAsync(input,assertPeerCurrent,(document,previousContent)=>{
          receipt={messageId:receiptId,payload:{replyTo:command.messageId,status:'OK',documentVersion:document.version,
            workspaceVersion:workspace.workspaceVersion,controlEpoch:session.state.controlEpoch,error:null}};
          // ACK and the request observer share the original ledger transaction.
          // A duplicate or rejected write can never deliver an editor request.
          if(startup===admitted&&!closing)emit('ACK',receipt.payload,receipt.messageId);
          if(startup!==admitted||closing||transitioning||!peer.authenticated||
              peers.get(ws)!==peer||session.state.controlEpoch!==input.controlEpoch)return;
          observeCommittedEdit(command, document, previousContent);
        });
        if(!receipt)throw Error('Missing original committed CODE_CHANGED receipt');
        return receipt;
      });
      const receipt=await admittedOwner.track(operation.result);
      assertPeerCurrent();
      if(operation.duplicate)emit('ACK',{...receipt.payload,status:'DUPLICATE'},receipt.messageId);
      return;
    }
    const op=commandLedger.run(`WS:${message.messageId}`,message,async()=>{
      if(closing) fail(503,'SESSION_CLOSED','Serwer zamyka sesję.');
      assertPeerCurrent();
      switch(command.type) {
        case 'VIEW_CHANGED': {
          // A view is a guarded document read, not Run admission. Join the SAME
          // FIFO as immutable capture instead of rejecting a concurrent view
          // with WORKSPACE_BUSY after the original Run was already reserved.
          return admitted.core!.workspace._withQueuedRead(()=>{
            assertPeerCurrent();
            const viewVersion=admitted.core!.session.setEditorView(command.clientId,command.sessionId,{path:p.path,documentVersion:p.documentVersion,cursor:p.cursor,selection:p.selection});
            emit('SESSION_STATE',admitted.core!.session.getSession());return viewVersion;
          });
        }
        case 'CONTROL_READY': coach?.controlReady(p);return null;
        case 'STEP_RENDERED': coach?.stepRendered(p);return null;
        case 'WINDOW_STATE':
          session.setPresence(p.presence);
          if (options.coachFactory && coach) {
            if (coach.presenceChanged) coach.presenceChanged();
            else if (p.presence==='HIDDEN') coach.abort();
          }
          return null;
        case 'TIMER_ACTION': session.timerAction(p.action,p.pauseOnHidden);return null;
        case 'COACH_UNMUTE': session.unmute();return null;
        case 'CHAT_MESSAGE': return acceptChatMessage(command);
        case 'PROPOSAL_REQUEST': {
          const stored=workspace.listSnapshots().find(s=>s.snapshotId===p.snapshotId);
          if(!stored) fail(404,'SNAPSHOT_NOT_FOUND','Nie znaleziono kopii.');
          postProposal({kind:'PROPOSE',proposalKind:'RESTORE_SNAPSHOT',questionText:'Przywrócić wskazaną kopię? Bieżące pliki zostaną zabezpieczone.',snapshotId:p.snapshotId,paths:stored.paths,resetTimer:false});return null;
        }
        case 'PROPOSAL_RESPONSE': return settleProposalResponse(command);
        default: return fail(400,'UNKNOWN_MESSAGE','Nieobsługiwany komunikat.');
      }
    });
    const version=await op.result;assertPeerCurrent();ack(message,op.duplicate || (version as {proposalDuplicate?:boolean}|null)?.proposalDuplicate?'DUPLICATE':'OK',typeof version==='number'?version:null);

  }

  async function receive(ws:WebSocket,raw:string) {
    const peer=peers.get(ws);if(!peer) return;
    let message:ClientMessage|undefined;
    try {
      const now=Date.now();if(now-peer.since>=1000) {peer.since=now;peer.count=0;}
      if(++peer.count>1000) {ws.close(1008,'Rate limit');return;}
      const parsed:unknown=JSON.parse(raw);
      if(!validateRuntimeClientMessage(parsed)) fail(400,'VALIDATION_ERROR','Wiadomość niezgodna z protokołem.');message=clone(parsed);
      await ready(); currentCore();
      if(message.type==='HELLO') {
        await acceptHello(ws, peer, message);
        return;
      }
      if(!peer.authenticated || message.clientId!==peer.clientId) {ws.close(1008,'HELLO required');return;}
      await dispatchMessage(ws, peer, message);
    } catch(error) {
      if(message && peer.authenticated) ack(message,'REJECTED',null,error);
      else { if(ws.readyState===WebSocket.OPEN) ws.close(1008,'Invalid or unauthorized message'); }
    }
  }
  const heartbeat=setInterval(()=>{
    if(durable)saveProjectVisible();
    for(const [ws,p] of peers) {if(!p.alive) {ws.terminate();continue;}p.alive=false;ws.ping();}
  },5000);heartbeat.unref();
  let listenPromise:Promise<number>|undefined, closePromise:Promise<void>|undefined, socketAttempt:Promise<void>|undefined;
  const listen=():Promise<number> => {
    if(closing) return Promise.reject(new TransportError(503,'SESSION_CLOSED','Server is closed.'));
    return listenPromise ??= (async()=>{
      await ready();
      if(closing) fail(503,'SESSION_CLOSED','Server is closed.');
      await (socketAttempt=new Promise<void>((resolve,reject)=>{
        const failed=(error:Error)=>{server.off('listening',listening);reject(error);};
        const listening=()=>{server.off('error',failed);resolve();};
        server.once('error',failed);server.once('listening',listening);
        server.listen(port,'127.0.0.1');
      }));
      if(closing) fail(503,'SESSION_CLOSED','Server closed while listening.');
      return currentPort();
    })().catch(async error=>{
      try { await close(); }
      catch(cleanupError) {
        const failure=new AggregateError([error,cleanupError],
          `Server startup failed: ${error instanceof Error?error.message:String(error)}; cleanup also failed`,{cause:error});
        // Preserve the original transport classification, alongside both failures.
        if(error && typeof error==='object') for(const key of ['code','status'] as const)
          if(key in error) Object.assign(failure,{[key]:error[key]});
        throw failure;
      }
      throw error;
    });
  };
  const close=():Promise<void> => {
    if(closePromise)return closePromise;
    saveProjectVisible();closing=true;connectors.close();clearInterval(heartbeat);clearTimeout(projectSaveTimer);clearProjectHandoff();
    return closePromise=(async()=>{
      const result=await initialized;
      await socketAttempt?.catch(()=>{});
      ledger.close();proposalOutcomes.close();openLedger.close();
      try {
        await execution?.runner.stopAll();await stopRuntimeForTransition(false);
      } finally {
        try {if(binding)await binding.dispose();else if(!result.error)startup.close();} finally {
          await telemetry?.close();
          durable?.close();for(const [ws,p] of peers){p.authenticated=false;ws.terminate();}wss.close();
          if(server.listening)await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
        }
      }
    })();
  };
  return {
    server, get workspace(){return currentCore().workspace;},get session(){return currentCore().session;},get gate(){return currentCore().gate;},
    listen, close,
  };
}
