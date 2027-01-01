import { isCoachConnectorsView } from '../shared/coach-connectors';
import { t } from '../i18n';
import { CHAT_MESSAGE_MAX_CHARACTERS, CHAT_TEXT_TOO_LONG, fitsChatText } from '../shared/chatText';
import {isLocale,validProjectWorkspace,type DurableProject,type DurableProjectState,type Locale,type ProjectWorkspace} from '../shared/durable-project';
import { ServicePreparationV2 } from './ServicePreparationV2';
import { isCurrentLocalFailure, testFailureHint } from './testFailureHint';
import { DEFAULT_EXERCISE_AI_CONSENT, DEFAULT_EXERCISE_CONTEXT_PATTERNS, type ProjectV2, type RunV2, type SettingsV2, type RunRequestV2, type UpdateSettingsRequestV2 } from '../shared/runtime-v2';
import type { MutationIdentity } from '../shared/runtime-mutation-v2';
import type { LanguageAuthorityV2, AutosaveAckEnvelope } from './runtimeWiringV2';
import { validateDurableProjectState, validateMutationOutcomeV2, validateReconcileMutationRequestV2, validateLanguageView, validateExecutionView, validateRunV2, validateV2WireShape, validateLanguageServerMessage } from '../shared/validation-v2';
import { RuntimeWiringV2, type WiringControllerV2 } from './runtimeWiringV2';
import type { SettingsSaveResultV2, RuntimeUnconfirmedMutationV2 } from './RuntimeClientV2';
import type { EditorLanguageBinding } from './monacoLspBridge';
import { contentSha256 } from '../language/uriCodec';
import type * as Wire from '../shared/protocol';
import { EditorViewThrottleP2, sameEditorViewP2, type EditorViewObservationP2 } from './editorViewP2';
import type { ReportSummary } from './reportHistory';
import type { ChatEntry, CoachEditStep, EndReason, ProjectSettings, WindowPresence } from '../types/paircoach';
import type { ClientState, ServerMessage, ServerPayloads, UpdatedFile, ProjectSnapshot, BundleSnapshot } from './liveTypes';
import type { EditHistoryAction, EditHistoryRequest, EditHistoryStatus } from '../shared/editHistory';
import type {FolderListing} from '../shared/folders';
import type { SprintAction, SprintView } from '../shared/sprint';
import { tokenUsageSocketProtocol } from '../shared/token-usage';
import { coachFailureCodes } from '../shared/coachFailure';
import { emptyLiveState, mapDocument, mapProposal, mapReport, mapRun, mapSettings } from './liveMapper';

// Keep the set in step with the server's locale-stamped coach output. Control state
// and ACKs are authoritative even while presentation for an old locale is fenced.
const localizedCoachOutput: ReadonlySet<ServerMessage['type']> = new Set([
  'CHAT_REPLY', 'COACH_HINT_BUBBLE', 'COACH_POINTER', 'ACTION_PROPOSAL', 'COACH_STEP_EDIT', 'CONTROL_PREPARE',
]);
const transientCoachErrors = new Set<string>([...coachFailureCodes, 'COACH_ANALYSIS_TIMEOUT',
  'COACH_EMPTY_RESPONSE', 'COACH_FILE_EXCLUDED', 'COACH_EDITOR_ANCHOR_LOST', 'COACH_READY_TIMEOUT', 'COACH_RENDER_TIMEOUT', 'COACH_CHAT_TIMEOUT']);
const durableProjectOpenTimeoutMs = 20_000;
// Authenticated reads that return measured execution readiness can spend up to
// 120s each on execution, Main and Tests, plus the normal HTTP response margin.
const measuredProjectReadTimeoutMs = 3 * 120_000 + 5_000;
const reconnectDelays = [500, 1000, 2000];
const localReconnectDelays = [...reconnectDelays, 4000, 8000];

function classifyServerSequence(message: ServerMessage, session: Pick<Wire.Session, 'sessionId'> | null, lastSeq: number) {
  if (message.protocolVersion !== '3.0' || !Number.isSafeInteger(message.seq) || message.seq < 1 ||
      (session && message.sessionId !== session.sessionId)) throw new Error('Niepoprawna koperta protokołu.');
  if (message.seq <= lastSeq) return 'REPLAY';
  // A fresh snapshot can bridge a gap. Only snapshot installation commits its sequence.
  return message.type === 'SESSION_SNAPSHOT' || message.seq === lastSeq + 1 ? 'ACCEPT' : 'GAP';
}

function canPresentCoachOutput(message: ServerMessage, locale: Locale, switching: boolean): boolean {
  if (!localizedCoachOutput.has(message.type)) return true;
  // Some legacy payload types omit this server-stamped field; absence remains valid.
  const { locale: outputLocale } = message.payload as { locale?: Locale };
  return !switching && (!outputLocale || outputLocale === locale);
}

function isDocumentReadForPath(document: Wire.Document | null, path: string): document is Wire.Document {
  return !!document && document.path === path && Number.isSafeInteger(document.version) &&
    document.version >= 1 && typeof document.content === 'string' && typeof document.readOnly === 'boolean';
}

function matchesSettingsProject(value: ProjectV2, before: ProjectSnapshot, expectedVersion: number): boolean {
  return value.projectId === before.projectId && value.sessionId === before.sessionId &&
    value.rootPath === before.rootPath && value.workspaceVersion === expectedVersion &&
    sameJSON(value.settings, before.settings);
}

function matchesSettingsRuntime(value: ProjectV2, before: ProjectSnapshot): boolean {
  const capabilities = before.capabilities;
  if (!('execution' in capabilities) || !('language' in capabilities)) return false;
  const runtime = value.capabilities.execution.runtime;
  return runtime.configurationGeneration === capabilities.execution.runtime.configurationGeneration &&
    runtime.profileId === capabilities.execution.runtime.profileId &&
    value.capabilities.language.providerGeneration === capabilities.language.providerGeneration;
}

type Socket = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'onopen' | 'onmessage' | 'onerror' | 'onclose'>;
type HelloSnapshot = { ws: Socket; sessionId: string; clientId: string };
export interface LiveOptions {
  baseUrl?: string;
  token?: string | null;
  fetch?: typeof fetch;
  socket?: (url: string) => Socket;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  clientId?: string;
  /** Private caller seam: a browser tab must retain its OWN client identity, not adopt another tab from localStorage. */
  maintenanceIdentityError?: string;
}

export function normalizeLiveBaseUrl(baseUrl?: string): string {
  return (baseUrl ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
}

type Draft = { content: string; baseVersion: number };
type SaveScope = { projectId: string; sessionId: string; generation: number; controlEpoch: number };
type ProjectCommand = 'create' | 'open' | 'close';
type Flight = { messageId: string; content: string; scope: SaveScope; baseVersion: number; baseWorkspaceVersion: number;
  timer: ReturnType<typeof setTimeout> };
type Save = { draft: Draft; flight?: Flight; timer?: ReturnType<typeof setTimeout>; conflict: boolean; pasted?: boolean; recovering?: boolean; readAfterVeto?: boolean };

type SaveAckDecision = { kind: 'PRESERVE' } | { kind: 'READ_BACK' } |
  { kind: 'RECOVER_EPOCH'; scope: SaveScope; previous: Wire.Document } |
  { kind: 'COMMIT'; document: Wire.Document; keepDraft: boolean };

/** A matched reply is not yet a commit. Compare against what was sent and what is still current. */
function decideSaveAck(flight: Flight, save: Save, doc: Wire.Document | undefined, scope: SaveScope | null,
  ack: AutosaveAckEnvelope, verified: boolean): SaveAckDecision {
  if (!doc || !scope || save.conflict || flight.baseVersion !== doc.version) return { kind: 'PRESERVE' };
  if (flight.scope.projectId !== scope.projectId || flight.scope.sessionId !== scope.sessionId ||
      flight.scope.generation !== scope.generation || ack.sessionId !== scope.sessionId) return { kind: 'PRESERVE' };
  if (flight.scope.controlEpoch < scope.controlEpoch) return { kind: 'RECOVER_EPOCH', scope, previous: doc };
  if (flight.scope.controlEpoch !== scope.controlEpoch || ack.controlEpoch !== scope.controlEpoch) return { kind: 'PRESERVE' };
  // An exact DUPLICATE can be the first delivery of the ledger's original receipt;
  // an already settled replay cannot match a live flight.
  if (!verified || ack.status === 'REJECTED' || ack.documentVersion === null ||
      ack.documentVersion <= flight.baseVersion || ack.workspaceVersion <= flight.baseWorkspaceVersion) return { kind: 'READ_BACK' };
  return { kind: 'COMMIT', document: { ...doc, content: flight.content, version: ack.documentVersion },
    keepDraft: save.draft.content !== flight.content };
}
type ProposalDecision = {
  messageId: string; sessionId: string; clientId: string; proposalId: string; accepted: boolean;
  raw: string; wait: Promise<void>; done: () => void; timer?: ReturnType<typeof setTimeout>;
  notice: string | null; disconnected: boolean; replayed: boolean;
};
type FinishAttempt = {
  requestId: string; clientId: string; sessionId: string; expectedWorkspaceVersion: number; reason: EndReason;
  unknown: boolean; replaced: boolean; notice: string | null; previousError: string | null;
  observedReport: Wire.Report | null; reading: boolean; readAgain: boolean;
};
class HttpDeadlineError extends Error {}
// A received rejection status is authoritative except for the server's explicit
// ambiguous ledger503 codes. Those are not proof that the effect was rejected.
// Fetch failures and successful responses with unreadable bodies are NOT rejections.
class HttpRejectedError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly bodyUnreadable = false) { super(message); }
  get ambiguous() {
    return this.status === 503 && (this.bodyUnreadable || this.code === 'COMMAND_RESULT_UNAVAILABLE' || this.code === 'COMMAND_STORAGE_UNAVAILABLE');
  }
}
const id = () => globalThis.crypto.randomUUID();
const sameJSON=(a:unknown,b:unknown):boolean=>{
  if(a===b)return true;if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;
  const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&sameJSON((a as Record<string,unknown>)[k],(b as Record<string,unknown>)[k]));
};
const sameSprintTransition = (a: SprintView['sprint'] | undefined, b: SprintView['sprint'] | undefined): boolean =>
  a?.sprintId === b?.sprintId && a?.activeAttemptId === b?.activeAttemptId && a?.status === b?.status &&
  a?.requests?.at(-1)?.requestId === b?.requests?.at(-1)?.requestId;

// UTF-16 positions, exactly as Monaco and the wire contract. Reject clamped/invalid ranges.
export function applyWireEdit(content: string, range: Wire.Range, text: string): string {
  const lines = content.split('\n');
  const offset = (line: number, column: number) => {
    if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || line > lines.length || column < 1 || column > lines[line - 1].length + 1) throw new Error('Niepoprawny zakres kroku trenera.');
    return lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0) + column - 1;
  };
  const start = offset(range.startLine, range.startColumn), end = offset(range.endLine, range.endColumn);
  if (end < start || (start === end && !text)) throw new Error('Niepoprawny zakres kroku trenera.');
  return content.slice(0, start) + text + content.slice(end);
}

export class LiveBackend {
  private state: ClientState = emptyLiveState();
  private listeners = new Map<string, Set<(value: any) => void>>();
  private documents = new Map<string, Wire.Document>();
  private readonly unrenderedVersions = new WeakMap<Wire.Document, number>();
  private loadErrors = new Map<string, string>();
  private saves = new Map<string, Save>();
  private readonly inactiveDrafts = new Map<string, Map<string, Save>>();
  private pendingSteps = new Map<string, { step: ServerPayloads['COACH_STEP_EDIT']; content: string }>();
  private invalidInterventions = new Set<string>();
  private proposals = new Map<string, Wire.Proposal>();
  private outputSeq = new Map<string, number>();
  private project: ProjectSnapshot | null = null;
  private session: Wire.Session | null = null;
  private ws: Socket | null = null;
  private token: string | null;
  private readonly bootstrapsLocalAuth: boolean;
  private baseUrl: string;
  private fetcher: typeof fetch;
  private socketFactory: (url: string) => Socket;
  private storage?: LiveOptions['storage'];
  private clientId: string;
  private lastSeq = 0;
  // Every message advances lastSeq. Only events affecting the runtime can invalidate a readback.
  private lastRuntimeEventSeq = 0;
  private synced = false;
  private latestPresence: WindowPresence | null = null;
  private connecting = false;
  private openingProject = false;
  private shellAuthenticated=false;
  private localeSwitching=false;
  private localeRequestPending=false;
  private localeGeneration=0;
  private observedLocaleRevision=0;
  private projectCommandPending=false;
  private workspaceSaveGeneration=0;
  private stopped = false;
  private retries = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private connectionTimer?: ReturnType<typeof setTimeout>;
  private tick?: ReturnType<typeof setInterval>;
  private preparing: string | null = null;
  private prepareLoaded = false;
  private readySent = false;
  private vetoPending: string | null = null;
  private vetoCutoff: { sessionId: string; epoch: number } | null = null;
  private vetoTimer?: ReturnType<typeof setTimeout>;
  // One unresolved user decision, including its ORIGINAL immutable wire bytes.
  // A deadline stops waiting, not the remote effect or ACK correlation.
  private proposalDecision: ProposalDecision | null = null;
  private decisionResultError: string | null = null;
  private helloSnapshot: HelloSnapshot | null = null;
  private finishAttempt: FinishAttempt | null = null;
  private finishStarting = false;
  private recoveryKey = '';
  private generation = 0;
  // A document-cache generation is not a navigation intent. Same-session
  // snapshots may describe the server view BEFORE an already requested tab.
  private selectedView: { path: string; projectId: string; sessionId: string } | null = null;
  private selectionRequest = 0;
  private snapshotsRequest = 0;
  private editorView: EditorViewObservationP2 | null = null;
  private editorViewAck: { view: EditorViewObservationP2; version: number } | null = null;
  private pathViewTimer?: ReturnType<typeof setTimeout>;
  private viewFlight: { messageId: string; scope: string; view: EditorViewObservationP2; version: number;
    wait: Promise<boolean>; done: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private viewThrottle = new EditorViewThrottleP2(() => { this.sendEditorView(); });
  private chatSending = false;
  private chatStartTimer?: ReturnType<typeof setTimeout>;

  // Exact immutable original requests retained BEFORE dispatch for the frozen reconciliation seam.
  // Metadata from RuntimeClient alone cannot reconstruct lost mode/settings. No guessed read is called.
  private runtimeMutations=new Map<string,MutationIdentity>();
  private languageScope:LanguageAuthorityV2|null=null;
  private localLanguageStatusScope='';
  private matchesRetained(original: MutationIdentity, metadata: Readonly<RuntimeUnconfirmedMutationV2>) {
    const { request } = original;
    return original.projectId === metadata.projectId && original.kind === metadata.kind &&
      request.sessionId === metadata.sessionId && request.clientId === metadata.clientId &&
      request.requestId === metadata.requestId && request.expectedWorkspaceVersion === metadata.expectedWorkspaceVersion;
  }
  private releaseConfirmedRuntimeMutation(metadata:Readonly<RuntimeUnconfirmedMutationV2>) {
    const key=JSON.stringify([metadata.projectId,metadata.sessionId,metadata.clientId,metadata.requestId]);
    const original=this.runtimeMutations.get(key);
    if (original && this.matchesRetained(original, metadata)) this.runtimeMutations.delete(key);
  }
  private retainRuntimeMutation(kind:'RUN'|'SAVE',request:RunRequestV2|UpdateSettingsRequestV2) {
    if(!this.project)throw new Error('Brak bieżącego projektu.');
    const key=JSON.stringify([this.project.projectId,request.sessionId,request.clientId,request.requestId]);
    const body={mutation:{projectId:this.project.projectId,kind,request}};
    if(!validateReconcileMutationRequestV2(body))throw new Error('Niepoprawna tożsamość operacji.');
    const existing=this.runtimeMutations.get(key);
    if (!existing) this.runtimeMutations.set(key, structuredClone(body.mutation));
    else if (!sameJSON(existing, body.mutation)) throw new Error('Identyfikator użyty dla innej operacji.');
  }
  private latestRuntimeRun: {run:RunV2;seq:number;projectId:string;sessionId:string}|null=null;
  private lastTestHint?: {sessionId: string; workspaceVersion: number; text: string};
  private deferredTestHint?: {generation: number; path: string; version: number};
  private connectionGeneration = id();
  private maintenanceSourceRevision = 0;
  private sourceRequests = 0;
  private settingsMetadataReads = 0;
  private maintenanceRevision = 0;
  private maintenanceVector: unknown;
  private get observingMaintenance(): boolean {
    return this.servicePreparation.inFlight || this.settingsMetadataReads > 0;
  }
  private noteMaintenanceChange(): void {
    if (this.observingMaintenance) this.maintenanceStamp();
  }
  /** Maintenance authority, not the editor cache/WS publication generation. Observe at
   * semantic transitions, BEFORE snapshot handlers can clear hard guards. The monotonic
   * revision retains real change-and-return (ABA); READY/PENDING, presence and seq do not.
   */
  private maintenanceStamp(): string {
    const p=this.project,s=this.session,r=this.wiring.runtime.operationStatus();
    const e=p&&'execution' in p.capabilities?p.capabilities.execution:null;
    const vector=[this.connectionGeneration,this.stopped,this.ws?.readyState,this.clientId,
      this.maintenanceSourceRevision,this.sourceRequests,this.state.workspaceVersion,
      p&&[p.projectId,p.sessionId,p.rootPath,p.workspaceVersion,p.settings,
        [...p.files].sort((a,b)=>a.path.localeCompare(b.path)),e?.runtime.profileId,e?.runtime.configurationGeneration],
      s&&[s.projectId,s.sessionId,s.workspaceVersion,s.lifecycle,s.controlEpoch,s.writeOwner,s.interventionId,s.cooldownAfterVeto],
      this.preparing,this.vetoPending,this.vetoCutoff,[...this.pendingSteps].sort(([a],[b])=>a.localeCompare(b)),
      [...this.saves].map(([path,save])=>[path,save.draft,save.conflict]).sort(),this.state.fileConflict,
      !!this.finishAttempt,this.finishStarting,!!this.proposalDecision,
      r.pending,r.reconciliationRequired,r.run&&[r.run.runId,r.run.status]];
    if(!sameJSON(vector,this.maintenanceVector)) {
      this.maintenanceVector=structuredClone(vector);this.maintenanceRevision++;
    }
    return String(this.maintenanceRevision);
  }
  private readonly servicePreparation = new ServicePreparationV2({
    current: captureStamp => this.servicePreparationAuthority(captureStamp),requestId:id,publish:()=>this.publish(),
    // Explicit maintenance is not a 5s editor read. PreparedRuntimeResolver permits
    // 16 output roots: one engine read plus up to three Docker reads/root at3s.
    // RuntimeServiceNetwork needs at most ten sequential 10s commands (fresh create
    // or original read-first recovery). Add 5s for response delivery, only here.
    // Local work/queue delays can still exceed this finite wait: abort remains UNKNOWN,
    // never cancellation, release, automatic resend or permission to mint a new ID.
    post:body=>this.http('/api/runtime/service-network/prepare','POST',body,true,undefined,(1+3*16)*3000+10*10000+5000),
    isAbsence:error=>error instanceof HttpRejectedError&&error.status===409&&!error.bodyUnreadable&&
      (error.code==='SERVICE_NETWORK_NOT_DISPATCHED'||error.code==='SERVICE_NETWORK_ABSENCE_CONFIRMED'),
    refresh:async authority=>{
      // Same semantic authority as the POST lifecycle, with the original hard guards.
      const current=()=>this.servicePreparationAuthorityMatches(authority);
      // Only a confirmed original PREPARED reaches this refresh. Bootstrap/HELLO stay cheap;
      // PREPARED itself is not runtime readiness.
      const value=await this.http<import('../shared/runtime-v2').ProjectV2>('/api/project?readiness=actual','GET',undefined,true,undefined,measuredProjectReadTimeoutMs);
      if(!current()||!validateV2WireShape('Project',value)||
        value.projectId!==authority.projectId||value.sessionId!==authority.sessionId||value.workspaceVersion!==authority.workspaceVersion||
        value.capabilities.execution.runtime.configurationGeneration!==authority.configurationGeneration||
        !sameJSON(value.settings,this.project?.settings)||!sameJSON([...value.files].sort((a,b)=>a.path.localeCompare(b.path)),[...this.project!.files].sort((a,b)=>a.path.localeCompare(b.path)))||
        value.rootPath!==this.project?.rootPath||!this.project||!('execution' in this.project.capabilities)||value.capabilities.execution.runtime.profileId!==this.project.capabilities.execution.runtime.profileId)return false;
      // Shared RuntimeClient validates Settings/language/execution consistency BEFORE installation.
      if(!this.wiring.runtime.applyProject(value,this.wiring.runtime.snapshot().run)||!current())return false;
      this.projectState(value);this.publish();return current();
    },
  });

  private preparationSessionProblem(project: ProjectSnapshot, session: Wire.Session): string | undefined {
    if (!this.synced || this.stopped || this.ws?.readyState !== 1 ||
        project.projectId !== session.projectId || project.sessionId !== session.sessionId)
      return 'Połącz i zsynchronizuj bieżący projekt przed przygotowaniem.';
    if (session.lifecycle === 'FINISHED') return 'Sesja zakończona; przygotowanie niedostępne.';
    if (session.writeOwner !== 'STUDENT' || this.preparing || this.vetoPending)
      return 'Poczekaj na rozliczenie sterowania i Veto.';
    if (this.finishAttempt || this.finishStarting || this.proposalDecision || this.pendingSteps.size)
      return 'Najpierw rozstrzygnij bieżącą operację sesji.';
  }
  private servicePreparationAuthority(captureStamp = true) {
    const p=this.project,s=this.session,e=p&&'execution' in p.capabilities?p.capabilities.execution:null;
    if(!p||!s||!e)return null;
    const r=this.wiring.runtime.operationStatus();
    const reason=this.preparationSessionProblem(p,s) ?? (
      this.saves.size||this.state.fileConflict||this.sourceRequests?'Poczekaj na potwierdzenie zapisu i rozstrzygnij konflikt pliku.':
      r.pending||r.reconciliationRequired?'Najpierw rozstrzygnij bieżący Run lub zapis ustawień.':
      r.activeRun?'Zatrzymaj i rozlicz bieżące wykonanie przed przygotowaniem.':undefined);
    return {projectId:p.projectId,clientId:this.clientId,sessionId:s.sessionId,workspaceVersion:this.state.workspaceVersion,
      configurationGeneration:e.runtime.configurationGeneration,controlEpoch:s.controlEpoch,
      stamp:captureStamp || this.observingMaintenance ? this.maintenanceStamp() : '',
      allowed:reason===undefined,reason};
  }
  private servicePreparationAuthorityMatches(a: Omit<NonNullable<ReturnType<LiveBackend['servicePreparationAuthority']>>,'reason'> & {reason?:string}): boolean {
    const current=this.servicePreparationAuthority();
    return !!current?.allowed&&sameJSON(current,a);
  }

  private readonly wiring = new RuntimeWiringV2({
    current: () => this.wiringController(), messageId: id,
    send: message => { this.send(message.type, message.payload, message.messageId); },
    problem: message => { this.state.languageProblem = message; },
    localStatus: (completion,diagnostics,problem) => {
      const view=this.project&&'language' in this.project.capabilities?this.project.capabilities.language:null;
      if (!view) return;
      this.state.language={...view,state:diagnostics==='N/A'?'OFF':diagnostics,autocomplete:completion,problem:null};
      this.state.languageDiagnostics=diagnostics;this.state.languageProblem=problem;this.publish();
    },
    runtime: {
      current: () => {
        const p = this.project, execution = p && 'execution' in p.capabilities ? p.capabilities.execution : null;
        return p && this.session && execution ? { projectId:p.projectId,sessionId:this.session.sessionId,clientId:this.clientId,
          connectionGeneration:this.connectionGeneration,workspaceVersion:this.state.workspaceVersion,controlEpoch:this.session.controlEpoch,
          configurationGeneration:execution.runtime.configurationGeneration,connected:this.synced && !this.stopped,
          canExecute:this.synced && !this.stopped,
          canSaveSettings:this.synced && !this.stopped && !this.preparing && !this.vetoPending && this.session.writeOwner==='STUDENT' && !this.savesHasConflict() } : null;
      }, requestId:id, maintenanceBlocked:()=>this.servicePreparation.snapshot().blocked, confirmedMutation:metadata=>this.releaseConfirmedRuntimeMutation(metadata), http: {
        run:(body,signal)=>{
          this.retainRuntimeMutation('RUN',body);
          // Admission includes fresh readiness/capture and process dispatch, not an ordinary
          // editor read. Use the explicitly selected task budget, with a readiness-sized floor.
          const timeoutMs=this.wiring.runtime.snapshot().project?.settings.runProfiles.find(p=>p.kind===body.mode)?.timeoutMs ?? 30000;
          return this.http('/api/run','POST',body,true,signal,Math.max(30000,timeoutMs));
        },
        stop:(runId,body,signal)=>{
          // Response includes physical exit, collection, durable result and cleanup.
          // Existing executor CLI bounds: Stop 5 calls (2x info+inspect, stop),
          // collect 3 (info+inspect, logs), cleanup up to 7 (info+inspect, rm,
          // 2x info+inspect for lost-rm reconciliation/absence), each 10s;
          // add the 500ms endpoint probe. Not the task Run/readiness budget.
          // IO/queue delays may still exceed this: UNKNOWN stays UNKNOWN, no resend.
          const stopResponseTimeoutMs=15*10000+500;
          return this.http(`/api/run/${encodeURIComponent(runId)}/stop`,'POST',body,true,signal,stopResponseTimeoutMs);
        },
        saveSettings:(body,signal)=>{this.retainRuntimeMutation('SAVE',body);return this.http('/api/project/settings','PUT',body,true,signal);},
      },
    },
  });
  private wiringController(): WiringControllerV2 | null {
    if (!this.project || !this.session) return null;
    return { projectId:this.project.projectId,sessionId:this.session.sessionId,clientId:this.clientId,connectionGeneration:this.connectionGeneration,
      connected:this.ws?.readyState===1 && !this.stopped,synced:this.synced,writeOwner:this.session.writeOwner,
      controlEpoch:this.session.controlEpoch,preparing:!!this.preparing,vetoPending:!!this.vetoPending,
      language:this.currentLanguageScope(),
      workspaceVersion:this.project.workspaceVersion,
      sourceVector:JSON.stringify([this.project.workspaceVersion,this.project.files]),
      drafts:[...this.saves].map(([path,s])=>({path,content:s.draft.content,baseVersion:s.draft.baseVersion,conflict:s.conflict})).sort((a,b)=>a.path.localeCompare(b.path)),
      document:path=>{const d=this.documents.get(path);return d?{content:d.content,version:d.version,readOnly:d.readOnly,conflict:!!this.saves.get(path)?.conflict}:null;},
    };
  }
  private currentLanguageScope():LanguageAuthorityV2|null {
    const scope=this.languageScope,p=this.project,s=this.session,v=p&&'language' in p.capabilities?p.capabilities.language:null;
    const execution=p&&'execution' in p.capabilities?p.capabilities.execution:null;
    return scope&&p&&s&&v&&execution&&p.projectId===s.projectId&&p.sessionId===s.sessionId&&scope.projectId===p.projectId&&scope.sessionId===s.sessionId&&
      scope.profileId===v.profileId&&scope.profileId===execution.runtime.profileId&&scope.configurationGeneration===v.configurationGeneration&&
      scope.configurationGeneration===execution.runtime.configurationGeneration&&scope.providerGeneration===v.providerGeneration ? scope : null;
  }
  private installLanguageBootstrap(bundle:BundleSnapshot) {
    this.languageScope=null;
    if(!validateV2WireShape('SessionBundle',bundle)||!('languageBootstrap' in bundle)||!bundle.languageBootstrap)return;
    const p=bundle.project,v=p.capabilities.language,e=p.capabilities.execution;
    if(!validateLanguageView(v)||!validateExecutionView(e)||p.projectId!==bundle.session.projectId||p.sessionId!==bundle.session.sessionId||v.projectId!==p.projectId||
      v.profileId!==e.runtime.profileId||v.configurationGeneration!==e.runtime.configurationGeneration)return;
    this.languageScope={...structuredClone(bundle.languageBootstrap),projectId:p.projectId,sessionId:bundle.session.sessionId,
      profileId:v.profileId,configurationGeneration:v.configurationGeneration,providerGeneration:v.providerGeneration};
  }
  private languagePresentation() {
    const scope=this.currentLanguageScope(),view=this.project&&'language' in this.project.capabilities?this.project.capabilities.language:null;
    const enabled=!!scope&&scope.provider==='builtin'&&!!scope.features;
    // Only browser-local readiness can turn features ON. Preserve it within this exact local scope.
    const prior=this.state.language;
    const key=enabled?JSON.stringify(scope):'';
    const same=key!==''&&key===this.localLanguageStatusScope&&prior&&view&&prior.projectId===view.projectId&&prior.profileId===view.profileId&&prior.configurationGeneration===view.configurationGeneration&&prior.providerGeneration===view.providerGeneration;
    this.state.language=view?{...view,state:same?prior.state:'OFF',autocomplete:same?prior.autocomplete:'OFF',problem:null}:null;
    this.localLanguageStatusScope=key;
    if(!same)this.state.languageDiagnostics='N/A';
    if(!enabled)this.state.languageProblem='Podpowiedzi OFF: brak lokalnego providera lub konfiguracji. Ręczna edycja dostępna.';
  }

  getEditorLanguageBinding(): EditorLanguageBinding | undefined { return this.project ? this.wiring.getBinding(this.project.projectId) : undefined; }
  retainModelTombstone(path:string,content:string):boolean {
    try {if(!this.storage)throw new Error('localStorage niedostępne');
      this.storage.setItem(`${this.key()}:model-tombstone:${encodeURIComponent(path)}:${Date.now()}`,JSON.stringify({path,content,projectId:this.project?.projectId}));return true;
    } catch {this.state.storageError='Nie można zachować starego modelu. Skopiuj jego tekst przed ponownym użyciem tej samej ścieżki.';this.publish();return false;}
  }
  setBuiltinLanguageProvider(provider: EditorLanguageBinding['builtin']) { this.wiring.setBuiltin(provider); }
  private applyRuntimeProject(run: unknown = this.wiring.runtime.snapshot().run) {
    if(!this.project || !this.synced)return;
    if(validateV2WireShape('Project',this.project))this.wiring.runtime.applyProject(this.project,run);
    else if('execution' in this.project.capabilities && validateExecutionView(this.project.capabilities.execution))this.wiring.runtime.applyExecution(this.project.capabilities.execution);
  }
  constructor(options: LiveOptions = {}) {
    this.baseUrl = normalizeLiveBaseUrl(options.baseUrl);
    this.token = options.token ?? null;
    this.bootstrapsLocalAuth = !this.token;
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.socketFactory = options.socket ?? (url => new WebSocket(url, tokenUsageSocketProtocol));
    this.storage = options.storage;
    try {const saved=this.storage?.getItem('paircoach:locale');if(isLocale(saved))this.state.locale=saved;}catch { /* browser preference is not durable project state */ }
    const maintenanceKey=`paircoach:service-prepare:v1:${this.baseUrl}`;
    this.clientId = options.clientId ?? id();
    this.servicePreparation.initialize(this.storage,maintenanceKey,this.clientId,options.maintenanceIdentityError);
    this.wiring.runtime.subscribe(()=>{
      const runtime=this.wiring.runtime.snapshot();
      if(runtime.run) this.state.activeRun=mapRun(runtime.run,this.state.activeRun);
      this.publish(runtime);
    });
    if (!this.storage && typeof window !== 'undefined') this.state.storageError = 'localStorage niedostępne. Skopiuj niezapisany draft przed zamknięciem strony.';
  }
  getState() { return this.state; }
  getAuthToken() { return this.token; }
  subscribe(event: string, fn: (value: any) => void) {
    const set = this.listeners.get(event) ?? new Set(); set.add(fn); this.listeners.set(event, set);
    return () => { set.delete(fn); };
  }
  private emit(event: string, value: any) { this.listeners.get(event)?.forEach(fn => fn(value)); }
  private publish(runtime=this.wiring.runtime.snapshot()) {
    this.state.runtime={...runtime,maintenance:this.servicePreparation.snapshot()};
    this.state = { ...this.state, pendingPaths: [...this.saves.keys()], isOffline: this.project ? !this.synced : !this.shellAuthenticated,
      writeOwner: !this.synced ? 'SYNCING' : this.vetoPending ? 'STUDENT' : this.preparing ? 'SYNCING' : this.session?.writeOwner ?? 'SYNCING' };
    this.emit('state', this.state);
  }
  private fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (this.finishAttempt && message !== this.finishAttempt.notice && message !== this.proposalDecision?.notice) this.finishAttempt.previousError = message;
    this.state.connectionError = message; this.publish();
  }
  private key(project?: ProjectSnapshot) {
    if (!project && this.recoveryKey) return this.recoveryKey;
    return `paircoach:draft:v3:${this.baseUrl}:${this.state.durableProject?.id??'legacy'}:${(project ?? this.project)?.rootPath}`;
  }
  private persist() {
    if (!this.recoveryKey || !this.storage) return;
    try {
      const drafts = Object.fromEntries([...this.saves].map(([path, save]) => [path, save.draft]));
      if (this.saves.size) this.storage.setItem(this.key(), JSON.stringify(drafts));
      else this.storage.removeItem(this.key());
      this.state.storageError = null;
    } catch { this.state.storageError = 'Nie można zachować draftu w localStorage. Skopiuj niezapisany tekst przed zamknięciem strony.'; }
  }
  private bindDraftScope(project: ProjectSnapshot | null) {
    const key = project ? this.key(project) : '';
    if (key === this.recoveryKey) return;
    if (this.recoveryKey && this.saves.size) {
      for (const save of this.saves.values()) {
        clearTimeout(save.timer); clearTimeout(save.flight?.timer);
        save.timer = undefined; save.flight = undefined; save.recovering = true;
      }
      this.persist();
      this.inactiveDrafts.set(this.recoveryKey, this.saves);
    }
    this.recoveryKey = key;
    this.saves = this.inactiveDrafts.get(key) ?? new Map();
    this.inactiveDrafts.delete(key);
    this.state.fileConflict = null;
    if (!key || !this.storage) return;
    try {
      const stored = this.storage.getItem(key);
      if (!stored) return;
      for (const [path, value] of Object.entries(JSON.parse(stored) as Record<string, Draft>)) {
        if (!this.saves.has(path) && value && typeof value.content === 'string' && Number.isInteger(value.baseVersion) && value.baseVersion >= 1)
          this.saves.set(path, { draft: value, conflict: false, recovering: true });
      }
    } catch { this.state.storageError = 'Nie można odczytać zapisanego draftu. Magazyn przeglądarki wymaga sprawdzenia.'; }
  }
  private async http<T>(path: string, method = 'GET', body?: unknown, authenticate = true, signal?: AbortSignal, timeoutMs = 5000): Promise<T> {
    const sourceMutation=method!=='GET'&&['/api/file','/api/project/open','/api/project/settings'].includes(path);
    if(sourceMutation){this.sourceRequests++;this.maintenanceSourceRevision++;}
    const controller = new AbortController();
    const abort=()=>controller.abort(); signal?.addEventListener('abort',abort,{once:true}); if(signal?.aborted)controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetcher(`${this.baseUrl}${path}`, { method, signal: controller.signal, headers: {
        ...(authenticate ? { Authorization: `Bearer ${this.token ?? ''}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {})
      }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!response.ok) {
        let data: { code?: string; message?: string } | null = null;
        let bodyUnreadable = false;
        try { data = await response.json(); } catch { bodyUnreadable = true; }
        // Lost503 bodies can hide an effect-ambiguous ledger receipt. The status
        // alone cannot release a finish attempt; readable ordinary rejections can.
        const fallback = response.status === 503 && bodyUnreadable ? 'Nie odczytano odpowiedzi błędu serwera.' : 'Żądanie odrzucone';
        throw new HttpRejectedError(`${data?.code ?? response.status}: ${data?.message ?? fallback}`, response.status, data?.code, bodyUnreadable);
      }
      return await response.json() as T;
    } catch (error) {
      if (error instanceof HttpRejectedError) throw error;
      if (controller.signal.aborted) throw new HttpDeadlineError(`Brak odpowiedzi serwera (${timeoutMs/1000} s). Wynik operacji jest nieznany; nie ponawiaj mutacji bez sprawdzenia stanu.`);
      throw error;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort',abort);if(sourceMutation){this.sourceRequests--;this.maintenanceSourceRevision++;} }
  }
  private commandBody(extra: object = {}, requestId = id()) {
    if (!this.session) throw new Error('Sesja nie jest jeszcze zsynchronizowana. Połącz ponownie.');
    return { requestId, clientId: this.clientId, sessionId: this.session.sessionId, ...extra };
  }
  private requiresCoachLocale(type: string, payload: object) {
    return type === 'CHAT_MESSAGE' || type === 'PROPOSAL_RESPONSE' ||
      (type === 'TIMER_ACTION' && 'action' in payload && payload.action === 'RESUME');
  }
  private send(type: string, payload: object, messageId: string = id()) {
    if (this.localeSwitching && this.requiresCoachLocale(type, payload))
      throw Error('LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.');
    if (!this.session || this.ws?.readyState !== 1) throw new Error('Brak połączenia WebSocket. Draft pozostaje lokalny.');
    this.ws.send(JSON.stringify({ protocolVersion: '3.0', messageId, sessionId: this.session.sessionId, clientId: this.clientId, type, payload }));
    return messageId;
  }
  private async bootstrapLocalToken(): Promise<void> {
    this.token = null;
    const { token } = await this.http<{ token: string }>('/dev/bootstrap', 'GET', undefined, false);
    if (!token) throw new Error('Brak tokenu lokalnego serwera. Otwórz URL launchera lub uruchom backend.');
    this.token = token;
  }

  private async readConnectionMetadata(): Promise<DurableProjectState> {
    const hadToken = this.token !== null;
    if (!this.token) await this.bootstrapLocalToken();
    try { return await this.http<DurableProjectState>('/api/durable-project'); }
    catch (error) {
      if (!hadToken || !this.bootstrapsLocalAuth || !(error instanceof HttpRejectedError) || error.status !== 401) throw error;
      // Only a token obtained from this server's bootstrap may be replaced automatically.
      await this.bootstrapLocalToken();
      return this.http<DurableProjectState>('/api/durable-project');
    }
  }

  async connect() {
    if (this.connecting || this.stopped) return;
    this.connecting = true;
    try {
      const metadata = await this.readConnectionMetadata();
      if (this.stopped) return;
      if(!isLocale(metadata.locale))throw Error('INVALID_LOCALE');
      this.shellAuthenticated=true;
      if(this.localeSwitching && !this.localeRequestPending) {this.acceptDurableState(metadata);this.localeSwitching=false;}
      else if(metadata.durableProject)this.acceptDurableState(metadata);
      else {const selected=this.state.locale;this.acceptDurableState({...metadata,locale:selected});
        if(metadata.locale!==selected)await this.http('/api/durable-project/locale','POST',{requestId:id(),clientId:this.clientId,sessionId:null,projectId:null,locale:selected});}
      if (this.stopped) return;
      const [project, session] = await Promise.all([this.http<ProjectSnapshot>('/api/project'), this.http<Wire.Session>('/api/session')]);
      if (this.stopped) return;
      if (this.session && this.session.sessionId !== session.sessionId) {
        this.lastSeq = 0; this.invalidInterventions.clear();
        const decision = this.proposalDecision;
        if (decision) {
          clearTimeout(decision.timer); decision.done(); this.proposalDecision = null;
          this.decisionResultError = 'SESSION_REPLACED: Sesja uległa zmianie lub serwer został uruchomiony ponownie; wynik nieznany dla poprzedniej decyzji. Nie ponowiono operacji. Sprawdź pliki i kopie odzyskiwania.';
          this.fail(new Error(this.decisionResultError));
        }
      }
      this.replaceFinishSession(session.sessionId);
      this.clearForeignSnapshots(project.projectId); this.project = project; this.session = session;
      const ws = this.socketFactory(`${this.baseUrl.replace(/^http/, 'ws')}/ws/session`);
      this.connectionGeneration=id(); this.wiring.invalidate('SCOPE'); this.ws = ws;
      this.connectionTimer = setTimeout(() => { if (!this.synced) ws.close(); }, 5000);
      ws.onopen = () => { if (ws === this.ws) { try {
        this.helloSnapshot = { ws, sessionId: this.session!.sessionId, clientId: this.clientId };
        this.send('HELLO', { token: this.token!, lastServerSeq: this.lastSeq });
      } catch (error) { this.helloSnapshot = null; this.fail(error); ws.close(); } } };
      ws.onmessage = event => {
        if (ws !== this.ws) return;
        try { this.receive(JSON.parse(String(event.data))); } catch (error) { this.fail(error); this.resync(); }
      };
      ws.onerror = () => { if (ws === this.ws) { this.fail(new Error('Błąd połączenia z backendem.')); ws.close(); } };
      ws.onclose = event => { if (ws === this.ws) {
        this.ws = null;
        const problem=event?.code===1008 && event.reason==='Lease conflict'
          ? 'LEASE_CONFLICT: Inna karta lub okno PairCoach nadal używa tej sesji. Wróć do tamtej karty albo zamknij pozostałe karty tej aplikacji i kliknij „Połącz ponownie”. Pliki projektu pozostają na dysku.'
          : undefined;
        this.disconnected(problem);
      } };
    } catch (error) {
      if (this.stopped) return;
      if(error instanceof HttpRejectedError && error.code==='PROJECT_OPEN_REQUIRED'){this.installEmptyShell();this.state.connectionError=null;this.publish();}
      else {this.shellAuthenticated=false;this.fail(error);this.disconnected();}
    }
    finally { this.connecting = false; }
  }
  reconnect() { this.retries = 0; this.stopped = false; clearTimeout(this.reconnectTimer); this.resync(); }
  private disconnected(connectionProblem?: string) {
    clearTimeout(this.chatStartTimer);
    this.maintenanceRevision++;
    this.languageScope=null;this.languagePresentation();
    this.wiring.invalidate('DISCONNECTED');
    if (this.stopped) return;
    this.invalidateEditorView();
    this.synced = false; this.preparing = null; this.pendingSteps.clear(); this.generation++;
    clearTimeout(this.connectionTimer); clearInterval(this.tick);
    for (const save of this.saves.values()) { clearTimeout(save.timer); clearTimeout(save.flight?.timer); save.flight = undefined; }
    this.helloSnapshot = null;
    if (this.proposalDecision) {
      this.proposalDecision.disconnected = true;
      this.unknownDecision(this.proposalDecision, 'Połączenie utracone; wynik nieznany dla decyzji. Połącz ponownie, aby odczytać wcześniejszy wynik.');
    }
    this.persist();
    if(connectionProblem) {
      clearTimeout(this.reconnectTimer);
      this.state.connectionError=[this.proposalDecision?.notice ?? this.finishAttempt?.notice ?? this.decisionResultError,connectionProblem]
        .filter(Boolean).join('\n');
    }
    this.publish();
    // Another live tab owns the session. Retrying cannot authorize this tab;
    // retain drafts and unknown outcomes until the user explicitly reconnects.
    if(connectionProblem)return;
    // A bootstrapped local server can take several seconds to return from a restart.
    const retryDelay = (this.bootstrapsLocalAuth ? localReconnectDelays : reconnectDelays)[this.retries];
    if (retryDelay !== undefined) {
      this.retries++;
      clearTimeout(this.reconnectTimer); this.reconnectTimer = setTimeout(() => void this.connect(), retryDelay);
    } else {
      this.state.connectionError = this.proposalDecision?.notice ?? this.finishAttempt?.notice ?? this.decisionResultError
        ?? 'Offline. Draft jest lokalny, nie na dysku. Wybierz „Połącz ponownie”.'; this.publish();
    }
  }
  private resync() {
    this.maintenanceRevision++;
    this.languageScope=null;this.languagePresentation();
    this.wiring.invalidate('DISCONNECTED');
    this.invalidateEditorView();
    this.synced = false; this.pendingSteps.clear(); this.publish();
    if (this.ws) this.ws.close(); else this.disconnected();
  }
  close() {
    clearTimeout(this.chatStartTimer);
    this.maintenanceRevision++;
    this.languageScope=null;this.languagePresentation();
    this.wiring.invalidate('DISCONNECTED');
    this.invalidateEditorView();
    this.stopped = true; this.generation++;
    clearTimeout(this.reconnectTimer); clearTimeout(this.connectionTimer); clearTimeout(this.vetoTimer); clearInterval(this.tick);
    this.saves.forEach(s => { clearTimeout(s.timer); clearTimeout(s.flight?.timer); });
    if (this.proposalDecision) { clearTimeout(this.proposalDecision.timer); this.proposalDecision.done(); }
    this.proposalDecision = null; this.helloSnapshot = null; this.decisionResultError = null;
    this.finishAttempt = null;
    this.persist(); this.ws?.close(); this.ws = null;
  }
  private clearForeignSnapshots(projectId: string) {
    if (this.project?.projectId !== projectId) {
      // Never display recovery copies (or their read error) from another root
      // while its replacement list is still loading.
      this.snapshotsRequest++;
      this.state.snapshots = []; this.state.snapshotsError = null;
    }
  }
  private projectState(project: ProjectSnapshot) {
    this.bindDraftScope(project);
    this.noteMaintenanceChange();
    this.clearForeignSnapshots(project.projectId);
    const previous=this.project;
    if (previous && previous.projectId!==project.projectId) {
      this.state.tokenUsage=undefined;this.state.tokenUsageReceivedAt=undefined;this.state.tokenUsageAtOpen=undefined;
    }
    if(previous && previous!==project && (previous.projectId!==project.projectId || JSON.stringify(previous.files)!==JSON.stringify(project.files))) this.wiring.sourceChanged();
    this.project = project;
    this.noteMaintenanceChange();
    this.languagePresentation();
    // A same-cache file projection must not undo a newer global SESSION_STATE.
    this.state.workspaceVersion = previous === project
      ? Math.max(this.state.workspaceVersion, project.workspaceVersion) : project.workspaceVersion;
    this.state.projectSettings = mapSettings(project.settings);
    const c = project.capabilities;
    const execution='execution' in c ? c.execution : null;
    this.state.capabilities = { canRunMain:!!execution?.modes.RUN_MAIN.canRun,canRunTests:!!execution?.modes.RUN_TESTS.canRun,
      docsPlugin:'NOT_INSTALLED',autocompletePlugin:'OFF',
      runMainReason:execution?.modes.RUN_MAIN.problem?.message ?? 'Wymagany profil wykonania V2. Otwórz ustawienia wykonania.',
      runTestsReason:execution?.modes.RUN_TESTS.problem?.message ?? 'Wymagany profil wykonania V2. Otwórz ustawienia wykonania.' };
    this.state.scenario = { ...this.state.scenario, id: project.projectId, title: project.rootPath, taskMode: this.state.projectSettings.taskMode,
      taskFilePath: this.state.projectSettings.taskFilePath, reviewNotesPath: this.state.projectSettings.reviewNotesPath, capabilities: this.state.capabilities };
    const taskPath = this.state.projectSettings.taskFilePath;
    const taskError = taskPath ? this.loadErrors.get(taskPath) : undefined;
    this.state.taskReadError = taskPath && taskError ? { path: taskPath, message: taskError } : null;
    const visible = [...project.files];
    const visiblePaths = new Set(visible.map(file => file.path));
    this.saves.forEach((save, path) => {
      if (!visiblePaths.has(path)) visible.push({ path, kind: 'FILE', version: save.draft.baseVersion });
    });
    this.state.files = visible.map(f => ({ path: f.path, kind: f.kind, version: f.version ?? 0,
      content: this.saves.get(f.path)?.draft.content ?? this.documents.get(f.path)?.content ?? '', loaded: this.documents.has(f.path) || this.saves.has(f.path), loadError: this.loadErrors.get(f.path), readOnly: this.documents.get(f.path)?.readOnly }));
  }
  private sessionState(session: Wire.Session) {
    this.noteMaintenanceChange();
    this.replaceFinishSession(session.sessionId);
    if (this.session && session.controlEpoch < this.session.controlEpoch) return;
    const authorityChanged=!this.session || session.sessionId!==this.session.sessionId ||
      session.controlEpoch!==this.session.controlEpoch || session.writeOwner!==this.session.writeOwner;
    if(this.session && authorityChanged) this.wiring.sourceChanged();
    this.session = session;
    this.noteMaintenanceChange();
    // VIEW_CHANGED/timer/presence publications do not change editor authority. Clearing a
    // current completion here races its keyboard acceptance with our own view ACK.
    // Real ownership/epoch changes still invalidate synchronously; same-epoch PREPARE
    // cannot acquire a new grant from an unrelated session-state publication.
    if(authorityChanged) this.wiring.authoritativeState(session.controlEpoch);
    this.state.controlEpoch = session.controlEpoch; this.state.workspaceVersion = session.workspaceVersion;
    if (session.aiStatus === 'THINKING' || session.aiStatus === 'FAILED') clearTimeout(this.chatStartTimer);
    if (session.aiStatus === 'THINKING' && this.state.aiStatus !== 'THINKING' ||
        session.aiStatus === 'READY' && this.state.aiStatus === 'FAILED') {
      const code = this.state.connectionError?.split(':', 1)[0] ?? '';
      if (transientCoachErrors.has(code)) this.state.connectionError = null;
    }
    this.state.coachMode = session.coachMode; this.state.aiStatus = session.aiStatus;
    this.state.aiStatusReason = session.aiStatusReason; this.state.coachFailure = session.coachFailure;
    this.state.coachSessionLifecycle = session.lifecycle;
    this.state.coachModelTier = session.coachModelTier ?? this.state.coachModelTier;
    this.state.sessionStatus = session.timer.status; this.state.pauseOnHidden = session.timer.pauseOnHidden;
    this.state.windowPresence = session.presence; this.state.elapsedMs = session.timer.elapsedMs; this.state.limitMs = session.timer.limitMs ?? 0;
    this.resumeTestHint(session);
    clearInterval(this.tick);
    const at = Date.now();
    if (session.timer.status === 'RUNNING' || session.timer.status === 'OVERTIME') this.tick = setInterval(() => {
      this.state.elapsedMs = session.timer.elapsedMs + Math.max(0, Date.now() - at);
      if (session.timer.limitMs !== null && this.state.elapsedMs >= session.timer.limitMs) this.state.sessionStatus = 'OVERTIME';
      this.publish();
    }, 250);
  }
  private installDocument(doc: Wire.Document, external = true, requireConflict = false, historyAction?: EditHistoryAction) {
    const previous = this.documents.get(doc.path);
    if (this.editorView?.path === doc.path && (external || previous?.content !== doc.content || previous?.version !== doc.version)) this.invalidateEditorView();
    this.loadErrors.delete(doc.path);
    const save = this.saves.get(doc.path);
    this.documents.set(doc.path, doc);
    if (save) {
      if (!requireConflict && save.draft.content === doc.content && !save.flight) {
        clearTimeout(save.timer);
        this.saves.delete(doc.path);
        if (this.state.fileConflict?.path === doc.path) this.state.fileConflict = null;
      }
      else if (save.conflict || requireConflict || save.draft.baseVersion !== doc.version || external) {
        save.conflict = true;
        this.state.fileConflict = { path: doc.path, localDraftContent: save.draft.content, diskContent: doc.content };
      }
    }
    this.projectState(this.project!);
    const file = this.state.files.find(f => f.path === doc.path);
    if (file) this.emit('file', { ...file, isExternalOrSnapshot: !this.saves.has(doc.path), ...(historyAction && { historyAction }) });
    this.persist();
  }
  private async verifyDraftSource(doc: Wire.Document, generation: number, expected: { version: number; current: () => boolean }) {
    if (!expected.current() || doc.version !== expected.version)
      throw new Error('Dokument zmienił się podczas odczytu. Zachowano lokalną pracę.');
    const bytes = new TextEncoder().encode(doc.content);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const digest = [...hash].map(n => n.toString(16).padStart(2, '0')).join('');
    if (!expected.current() || generation !== this.generation || this.stopped || digest !== doc.contentHash)
      throw new Error('Nie potwierdzono bieżącej treści dokumentu. Zachowano lokalną pracę.');
  }
  private async loadFile(path: string, external = false, expected?: { version: number; current: () => boolean }) {
    const generation = this.generation;
    let doc: Wire.Document;
    try {
      doc = await this.http<Wire.Document>(`/api/file?path=${encodeURIComponent(path)}`);
      if (!isDocumentReadForPath(doc, path)) {
        throw new Error('Dokument zmienił się podczas odczytu. Zachowano lokalną pracę.');
      }
    }
    catch (error) {
      if (generation !== this.generation || this.stopped || expected && !expected.current()) return;
      this.loadErrors.set(path, error instanceof Error ? error.message : String(error));
      if (this.project) this.projectState(this.project); this.publish(); throw error;
    }
    if (generation !== this.generation || this.stopped) return;
    if (expected) {
      await this.verifyDraftSource(doc, generation, expected);
      if (generation !== this.generation || this.stopped || !expected.current()) return;
    }
    this.loadErrors.delete(path);
    const existing = this.documents.get(path);
    if (existing && existing.version > doc.version) return;
    this.installDocument(doc, external); this.publish();
  }
  private sameSnapshotProject(current: ProjectSnapshot, next: ProjectSnapshot): boolean {
    const currentCaps = current.capabilities, nextCaps = next.capabilities;
    return current.projectId === next.projectId && current.sessionId === next.sessionId && current.rootPath === next.rootPath &&
      current.workspaceVersion === next.workspaceVersion && sameJSON(current.settings, next.settings) &&
      sameJSON(current.files, next.files) && 'language' in currentCaps && 'language' in nextCaps &&
      sameJSON(currentCaps.language, nextCaps.language) && 'execution' in currentCaps && 'execution' in nextCaps &&
      currentCaps.execution.runtime.profileId === nextCaps.execution.runtime.profileId &&
      currentCaps.execution.runtime.configurationGeneration === nextCaps.execution.runtime.configurationGeneration;
  }

  private sameSnapshotAuthority(current: Wire.Session, next: Wire.Session): boolean {
    return this.state.workspaceVersion === next.workspaceVersion && current.projectId === next.projectId &&
      current.sessionId === next.sessionId && current.lifecycle === next.lifecycle && current.writeOwner === next.writeOwner &&
      current.controlEpoch === next.controlEpoch && current.interventionId === next.interventionId &&
      current.cooldownAfterVeto === next.cooldownAfterVeto && current.coachMode === next.coachMode &&
      current.activeFilePath === next.activeFilePath;
  }

  private sameSnapshotDocument(next: Wire.Document | null): boolean {
    if (!next || next.path !== this.state.activePath) return false;
    const current = this.documents.get(next.path);
    return !!current && current.version === next.version && current.content === next.content &&
      current.readOnly === next.readOnly && current.languageId === next.languageId &&
      current.eol === next.eol && current.utf8Bom === next.utf8Bom;
  }

  private hasPendingEditorDecision() {
    return !!(this.preparing || this.vetoPending || this.vetoCutoff || this.pendingSteps.size || this.savesHasConflict() ||
      this.state.fileConflict || this.proposalDecision || this.finishAttempt || this.finishStarting);
  }
  /** Keep original save flights and local intent only on a broadcast of the same
   * confirmed source and authority. The corresponding ACK owns save renewal.
   */
  private neutralEditorSnapshot(bundle: BundleSnapshot): boolean {
    const project = this.project, session = this.session, language = this.currentLanguageScope();
    if (!project || !session || language?.provider !== 'builtin' || !this.synced ||
      this.stopped || this.ws?.readyState !== 1 || this.helloSnapshot) return false;
    if (this.hasPendingEditorDecision()) return false;
    const { connectionGeneration, shadowGeneration, provider, features } = language;
    return this.sameSnapshotProject(project, bundle.project) && 'languageBootstrap' in bundle &&
      sameJSON(bundle.languageBootstrap, { connectionGeneration, shadowGeneration, provider, features }) &&
      this.sameSnapshotAuthority(session, bundle.session) && this.sameSnapshotDocument(bundle.activeDocument);
  }

  private showSnapshotPanels(bundle: BundleSnapshot) {
    this.proposals = new Map(bundle.proposals.map(proposal => [proposal.proposalId, proposal]));
    this.state.activeProposal = bundle.proposals[0] ? mapProposal(bundle.proposals[0]) : null;
    this.state.chatEntries = bundle.chat.map(entry => ({
      id: entry.messageId, sender: entry.author, message: entry.text, timestamp: Date.parse(entry.createdAt), locale: entry.locale,
    }));
    this.state.activeRun = bundle.lastRun ? mapRun(bundle.lastRun, null) : null;
    this.state.report = bundle.report ? mapReport(bundle.report) : null;
  }

  private selectSnapshotFile(bundle: BundleSnapshot) {
    const selectable = (path: string | null | undefined): path is string => !!path &&
      (bundle.project.files.some(file => file.path === path && file.kind === 'FILE') || this.saves.has(path));
    const selected = this.selectedView;
    if (selected && (selected.projectId !== bundle.project.projectId || selected.sessionId !== bundle.session.sessionId ||
      bundle.session.writeOwner === 'COACH' || !selectable(selected.path))) this.selectedView = null;
    this.state.activePath = this.selectedView?.path ?? (selectable(bundle.activeDocument?.path) ? bundle.activeDocument!.path
      : selectable(bundle.session.activeFilePath) ? bundle.session.activeFilePath
      : bundle.project.files.find(file => file.kind === 'FILE')?.path ?? '');
    // Load the retained local selection in preference to an older server view.
    if (bundle.activeDocument?.path === this.state.activePath) this.installDocument(bundle.activeDocument, false);
  }

  private snapshotFilePaths(bundle: BundleSnapshot): Set<string> {
    const paths = new Set([this.state.activePath, this.state.projectSettings.taskFilePath, ...this.saves.keys()]
      .filter((path): path is string => !!path));
    for (const [path, save] of this.saves) {
      if (!bundle.project.files.some(file => file.path === path && file.kind === 'FILE')) {
        save.conflict = true;
        this.state.fileConflict = { path, localDraftContent: save.draft.content, diskContent: '', diskDeleted: true };
        paths.delete(path);
      }
    }
    this.projectState(this.project!);
    return paths;
  }

  private applySnapshotTokenUsage(bundle: BundleSnapshot) {
    this.state.tokenUsage = 'tokenUsage' in bundle ? bundle.tokenUsage : undefined;
    const usage = this.state.tokenUsage;
    // A resumed exercise can already contain months of usage. Keep the first
    // reading through resyncs of this measurement, not across project switches.
    if (usage && usage.measurementId !== this.state.tokenUsageAtOpen?.measurementId) {
      const { measurementId, session, storageError } = usage;
      this.state.tokenUsageAtOpen = { measurementId, session, storageError };
    }
    this.state.tokenUsageReceivedAt = this.state.tokenUsage ? Date.now() : undefined;
  }

  private installSnapshot(bundle: BundleSnapshot, seq: number) {
    // Never let synchronous cache replacement erase an observed PREPARE/Veto/write
    // or operation guard before maintenance has recorded its invalidation.
    this.noteMaintenanceChange();
    const incoming=bundle.activeDocument,prior=incoming&&this.documents.get(incoming.path);
    if(prior&&incoming&&(prior.version!==incoming.version||prior.content!==incoming.content||prior.readOnly!==incoming.readOnly))this.maintenanceSourceRevision++;
    this.wiring.invalidate('SCOPE');
    this.invalidateEditorView();
    const generation = ++this.generation;
    const hello = this.helloSnapshot;
    this.synced = false; this.lastSeq = seq;
    this.saves.forEach(save => {
      clearTimeout(save.timer);
      clearTimeout(save.flight?.timer);
      save.flight = undefined;
      save.timer = undefined;
      save.readAfterVeto = false;
      // Replaying a draft on a new connection restores the file, not its earlier coach request.
      if (hello) save.recovering = true;
    });
    this.documents.clear(); this.loadErrors.clear(); this.projectState(bundle.project);
    this.sessionState(bundle.session);
    this.applySnapshotTokenUsage(bundle);
    this.installLanguageBootstrap(bundle);this.languagePresentation();
    if (this.vetoPending && this.vetoCutoff && bundle.session.writeOwner === 'STUDENT'
      && (bundle.session.sessionId !== this.vetoCutoff.sessionId || bundle.session.controlEpoch > this.vetoCutoff.epoch)) {
      // Lost ACK is not success; this authoritative new epoch is the proof of cutoff.
      this.vetoPending = null; this.vetoCutoff = null; clearTimeout(this.vetoTimer);
    }
    this.selectSnapshotFile(bundle);
    this.showSnapshotPanels(bundle);
    this.pendingSteps.clear(); this.preparing = null; this.readySent = false;
    this.publish();
    return { generation, hello };
  }

  private settleSnapshotHello(bundle: BundleSnapshot, hello: HelloSnapshot | null): boolean {
    if (!hello || hello !== this.helloSnapshot || hello.ws !== this.ws ||
        hello.sessionId !== bundle.session.sessionId || hello.clientId !== this.clientId) return false;
    this.helloSnapshot = null;
    this.reconcileDecision(bundle);
    return true;
  }

  private publishSnapshotSelection(generation: number, settledHello: boolean): void {
    const path = this.state.activePath;
    if (generation !== this.generation || this.stopped || this.session?.writeOwner !== 'STUDENT' ||
        this.preparing || this.vetoPending || this.selectedView?.path !== path || !this.documents.has(path)) return;
    // A new HELLO creates a fresh ACK scope even when the path is unchanged.
    if (settledHello || this.session.activeFilePath !== path) this.observePathOnly(true);
  }

  private completeSnapshot(bundle: BundleSnapshot, seq: number, generation: number,
    hello: HelloSnapshot | null, readError: string | null) {
    // Keep decision/finish recovery visible when a background task-file read fails.
    if (this.proposalDecision && readError) this.decisionResultError ??= readError;
    this.synced = true;
    const observed = this.latestRuntimeRun;
    const newerRun = observed && observed.seq > seq && observed.projectId === bundle.project.projectId &&
      observed.sessionId === bundle.session.sessionId;
    this.applyRuntimeProject(newerRun ? observed.run : bundle.lastRun);
    this.wiring.authoritativeState(bundle.session.controlEpoch);
    this.retries = 0;
    clearTimeout(this.connectionTimer);
    if (this.finishAttempt && readError) this.finishAttempt.previousError = readError;
    this.state.connectionError = this.proposalDecision?.notice ?? this.decisionResultError
      ?? this.finishAttempt?.previousError ?? this.finishAttempt?.notice ?? readError ?? null;

    // Only the latest successfully installed generation consumes HELLO. An
    // overlapping broadcast can supersede an earlier async task-file read.
    if (generation !== this.generation || this.stopped) return;
    const settledHello = this.settleSnapshotHello(bundle, hello);
    if (bundle.report) this.observeFinishReport(bundle.report);
    else void this.reconcileFinish();

    this.publishSnapshotSelection(generation, settledHello);
    this.replayWindowPresence();
    this.saves.forEach((_, path) => this.schedule(path));
    this.publish();
    void this.refreshSnapshots();
  }

  private async snapshot(bundle: BundleSnapshot, seq: number) {
    if (this.neutralEditorSnapshot(bundle)) {
      // Matching editor authority keeps the current document generation and pending saves.
      this.lastSeq = seq;
      this.projectState(bundle.project);
      this.sessionState(bundle.session);
      this.applySnapshotTokenUsage(bundle);
      this.showSnapshotPanels(bundle);
      this.applyRuntimeProject(bundle.lastRun);
      this.publish();
      return;
    }

    const { generation, hello } = this.installSnapshot(bundle, seq);
    try {
      const readErrors: string[] = [];
      for (const path of this.snapshotFilePaths(bundle)) {
        if (generation !== this.generation || this.stopped) return;
        if (this.documents.has(path)) continue;
        try { await this.loadFile(path); }
        catch (error) {
          const save = this.saves.get(path);
          if (save) save.conflict = true;
          readErrors.push(`Nie można odczytać ${path}: ${error instanceof Error ? error.message : String(error)}. Wybierz inny plik lub popraw ścieżkę zadania w ustawieniach; drafty zachowano.`);
        }
      }
      if (generation !== this.generation || this.stopped) return;
      this.completeSnapshot(bundle, seq, generation, hello, readErrors.length ? readErrors.join('\n') : null);
    } catch (error) { this.fail(error); this.resync(); }
  }
  private affectsRuntimeReadback(message: ServerMessage): boolean {
    if (message.type === 'TOKEN_USAGE_UPDATED') return false;
    if (message.type !== 'DURABLE_PROJECT_STATE') return true;
    // Saving sidebar, tab or cursor position does not change the exercise being reconciled.
    const before = this.state.durableProject, after = message.payload.durableProject;
    return message.payload.projectError !== this.state.projectError ||
      before?.id !== after?.id || before?.projectFile !== after?.projectFile ||
      before?.directory !== after?.directory || before?.exercisePath !== after?.exercisePath;
  }
  receive(message: ServerMessage) {
    const sequence = classifyServerSequence(message, this.session, this.lastSeq);
    if (sequence === 'REPLAY') return;
    if (sequence === 'GAP') {
      this.fail(new Error('Luka w sekwencji serwera. Wymagana synchronizacja.'));
      this.resync();
      return;
    }
    if (this.affectsRuntimeReadback(message)) this.lastRuntimeEventSeq = message.seq;
    if (message.type === 'SESSION_SNAPSHOT') return this.receiveSnapshot(message.payload, message.seq);
    // Filtered presentation still consumes its wire sequence; the next ACK is not a gap.
    this.lastSeq = message.seq;
    if (!canPresentCoachOutput(message, this.state.locale, this.localeSwitching)) return;
    if(message.type==='COMPLETE_RESULT'||message.type==='DIAGNOSTICS'||message.type==='LANGUAGE_STATUS') {
      if(!validateLanguageServerMessage(message)) throw new Error('Niepoprawna odpowiedź językowa V2.');
      this.wiring.receive(message); return;
    }
    this.applySessionEvent(message);
    this.publish();
  }

  private applySessionEvent(message: ServerMessage) {
    switch (message.type) {
      case 'TOKEN_USAGE_UPDATED': this.applyTokenUsage(message); break;
      case 'ACK':
        this.ack(message.payload,message.messageId,message.sessionId,validateV2WireShape('ServerMessage',message));break;
      case 'CONTROL_PREPARE': this.prepareControl(message.payload); break;
      case 'CONTROL_STATE': this.applyControlState(message.payload); break;
      case 'COACH_STEP_EDIT': void this.coachStep(message.payload); break;
      case 'SESSION_STATE': this.sessionState(message.payload); void this.reconcileFinish(); break;
      case 'EXTERNAL_FILE_SYNC': this.applyExternalFileSync(message.payload); break;
      case 'COACH_POINTER': this.applyCoachPointer(message.payload); break;
      case 'COACH_HINT_BUBBLE': this.applyCoachHint(message.payload); break;
      case 'ACTION_PROPOSAL': this.applyCoachProposal(message.payload); break;
      case 'DURABLE_PROJECT_STATE': this.acceptDurableState(message.payload);break;
      case 'CHAT_REPLY': this.appendCoachText(message.messageId, message.payload); break;
      case 'RUN_STATE': this.applyRunState(message.payload, message.seq); break;
      case 'RUN_OUTPUT': this.applyRunOutput(message.payload); break;
      case 'SESSION_REPORT': this.applySessionReport(message.payload); break;
      case 'ERROR': this.applyServerError(message.payload); break;
    }
  }

  private receiveSnapshot(bundle: BundleSnapshot, seq: number) {
    // V2 projects require a valid bootstrap. Mixed raw settings keep their manual migration path.
    if (validateV2WireShape('Project', bundle.project) && !validateV2WireShape('SessionBundle', bundle)) {
      this.maintenanceRevision++;
      this.wiring.invalidate('SCOPE');
      this.languageScope = null;
      this.synced = false;
      this.languagePresentation();
      throw new Error('Niepoprawny SESSION_SNAPSHOT V2: wymagany ścisły languageBootstrap.');
    }
    void this.snapshot(bundle, seq);
  }

  private applyTokenUsage(message: Extract<ServerMessage, { type: 'TOKEN_USAGE_UPDATED' }>) {
    if (!validateV2WireShape('ServerMessage', message)) throw Error('Invalid token usage update.');
    const update = message.payload;
    const shown = this.state.tokenUsage;
    if (!shown || (shown.measurementId === update.measurementId && shown.revision <= update.revision)) {
      this.state.tokenUsage = update;
      this.state.tokenUsageReceivedAt = Date.now();
    }
  }

  private applySessionReport(report: Wire.Report) {
    if (report.sessionId !== this.session?.sessionId) return;
    this.state.report = mapReport(report);
    this.observeFinishReport(report);
  }

  private applyServerError({ code, message, requestId }: Wire.ApiError) {
    if (code === 'PROJECT_SAVE_FAILED') this.state.projectError = message;
    const detail = `${code}: ${message}`;
    if (requestId && code.startsWith('COACH_')) this.markChatFailure(requestId, 'analysisError', detail);
    this.fail(new Error(detail));
  }

  private applyRunState(payload: unknown, seq: number) {
    if (!validateRunV2(payload)) {
      this.state.connectionError = 'Odrzucono wykonanie spoza kontraktu V2; bez uruchamiania na hoście.';
      return;
    }
    if (!this.project || !this.session) return;
    this.latestRuntimeRun = {
      run: structuredClone(payload), seq, projectId: this.project.projectId, sessionId: this.session.sessionId,
    };
    if (this.synced) {
      // Saves can advance the workspace via ACK before another SESSION_STATE arrives.
      this.updateTestHint(payload, { ...this.session, workspaceVersion: this.state.workspaceVersion });
      this.applyRuntimeProject(payload);
    } else {
      // RUN_OUTPUT can arrive before snapshot file reads finish. The console can
      // receive it while runtime commands still wait for synchronization.
      this.state.activeRun = mapRun(payload, this.state.activeRun);
    }
  }

  private resumeTestHint(session: Wire.Session) {
    const pending = this.deferredTestHint;
    if (!pending) return;
    const latest = this.latestRuntimeRun;
    this.deferredTestHint = undefined;
    if (!this.synced || !latest || latest.sessionId !== session.sessionId || pending.generation !== this.generation ||
        pending.path !== this.state.activePath || pending.version !== this.documents.get(pending.path)?.version ||
        !isCurrentLocalFailure(latest.run, session)) return;
    this.updateTestHint(latest.run, session);
  }

  private canOfferTestHint() {
    return this.state.projectSettings.aiConsent && !this.preparing && !this.vetoPending &&
      !this.saves.size && !this.state.activeHintBubble;
  }

  private updateTestHint(run: RunV2, session: Wire.Session) {
    this.deferredTestHint = undefined;
    if (this.state.activeHintBubble?.id === 'test-' + run.runId && !run.workspaceChangedDuringRun) return;
    if (this.state.activeHintBubble?.id.startsWith('test-')) this.state.activeHintBubble = null;
    if (run.testOutcome === 'PASSED') this.lastTestHint = undefined;
    if (!this.canOfferTestHint() || !isCurrentLocalFailure(run, session)) return;
    const file = this.documents.get(this.state.activePath);
    if (!file) return;
    // Let an in-flight reply take priority. Recheck the live editor scope when
    // the provider becomes ready or the learner returns from the terminal.
    if (session.presence !== 'FOCUSED' || session.aiStatus === 'THINKING') {
      this.deferredTestHint = {generation: this.generation, path: file.path, version: file.version};
      return;
    }
    const hint = testFailureHint(run, session, file, this.state.locale);
    if (!hint) return;
    const previous = this.lastTestHint;
    if (previous?.sessionId === session.sessionId && previous.workspaceVersion === session.workspaceVersion && previous.text === hint.text) return;
    this.lastTestHint = {sessionId: session.sessionId, workspaceVersion: session.workspaceVersion, text: hint.text};
    this.state.activeHintBubble = hint;
  }

  private applyRunOutput(output: ServerPayloads['RUN_OUTPUT']) {
    const { runId, outputSeq } = output;
    if (outputSeq <= (this.outputSeq.get(runId) ?? 0)) return;
    this.outputSeq.set(runId, outputSeq);
    const run = this.state.activeRun;
    if (run?.runId === runId) this.state.activeRun = { ...run, logs: this.appendLogs(output) };
  }

  private prepareControl({ requestId, path }: ServerPayloads['CONTROL_PREPARE']) {
    this.wiring.invalidate('CONTROL_PREPARE');
    if (!this.synced || this.vetoPending || this.savesHasConflict()) {
      this.send('CONTROL_READY', { requestId, workspaceVersion: this.state.workspaceVersion, ready: false });
      return;
    }

    this.preparing = requestId;
    this.prepareLoaded = false;
    this.readySent = false;
    this.saves.forEach((_, savePath) => this.flushFile(savePath));
    if (this.documents.has(path)) {
      this.prepareLoaded = true;
      this.ready();
      return;
    }

    void this.loadFile(path).then(() => {
      if (this.preparing !== requestId) return;
      this.prepareLoaded = true;
      this.ready();
    }).catch(error => {
      this.fail(error);
      if (this.preparing !== requestId) return;
      this.send('CONTROL_READY', { requestId, workspaceVersion: this.state.workspaceVersion, ready: false });
      this.preparing = null;
      this.publish();
    });
  }

  private applyControlState(state: ServerPayloads['CONTROL_STATE']) {
    const session = this.session;
    if (!session || state.controlEpoch < session.controlEpoch) return;

    const changed = this.preparing !== null || this.vetoPending !== null || this.vetoCutoff !== null ||
      this.pendingSteps.size > 0 || session.controlEpoch !== state.controlEpoch ||
      session.writeOwner !== state.writeOwner || session.coachMode !== state.coachMode ||
      session.interventionId !== state.interventionId || session.cooldownAfterVeto !== state.cooldownAfterVeto;
    if (changed) this.wiring.sourceChanged();
    this.session = { ...session, ...state };
    this.preparing = null;
    if (changed) this.wiring.authoritativeState(state.controlEpoch);
    this.state.controlEpoch = state.controlEpoch;
    this.state.coachMode = state.coachMode;

    // Resuming student authority acknowledges the cutoff while autosave still owns draft reconciliation.
    if (state.writeOwner === 'STUDENT') {
      this.pendingSteps.clear();
      this.saves.forEach((_, path) => this.schedule(path));
    }
  }

  private applyExternalFileSync(update: ServerPayloads['EXTERNAL_FILE_SYNC']) {
    const { path, operation, workspaceVersion, version, document, historyAction } = update;
    this.maintenanceSourceRevision++;
    this.wiring.sourceChanged();
    this.state.workspaceVersion = workspaceVersion;
    if (operation === 'DELETED' || operation === 'CREATED') {
      this.wiring.fileOperation(operation === 'DELETED' ? 'DELETE' : 'CREATE', path);
    }
    if (this.editorView?.path === path) this.invalidateEditorView();

    if (this.project) {
      this.project.workspaceVersion = workspaceVersion;
      this.project.files = this.project.files.filter(file => file.path !== path);
      if (operation !== 'DELETED') this.project.files.push({ path, kind: 'FILE', version });
      if (document) {
        this.installDocument(document, true, false, historyAction);
      } else {
        const save = this.saves.get(path);
        if (save) {
          save.conflict = true;
          this.state.fileConflict = { path, diskContent: '', localDraftContent: save.draft.content, diskDeleted: true };
        }
        this.documents.delete(path);
        this.projectState(this.project);
        if (operation === 'DELETED') this.clearDeletedFileSelection(path);
      }
    }
    this.state.activePointer = null;
    this.state.activeHintBubble = null;
  }

  private clearDeletedFileSelection(path: string) {
    if (this.saves.has(path)) return;
    if (this.selectedView?.path === path) this.selectedView = null;
    if (this.state.activePath !== path) return;
    this.state.activePath = '';
    const scope = this.getEditorViewScope();
    if (scope) this.clearEditorView(scope);
    else this.invalidateEditorView();
  }

  private hasLiveCoachAnchor(path: string, version: number | null): boolean {
    return this.documents.get(path)?.version === version && !this.saves.has(path);
  }
  private applyCoachPointer(p: ServerPayloads['COACH_POINTER']) {
    this.state.activePointer = !p.clear && p.range && this.hasLiveCoachAnchor(p.path, p.documentVersion)
      ? { path: p.path, documentVersion: p.documentVersion, ...p.range } : null;
  }
  private applyCoachHint(p: ServerPayloads['COACH_HINT_BUBBLE']) {
    const editor = p.source === 'EDITOR_REQUEST';
    if (editor ? p.path && p.path !== this.state.activePath : p.path && !this.hasLiveCoachAnchor(p.path, p.documentVersion)) return;
    const chatPointer = p.fullReplyInChat ? ' · ' + t('Pełna odpowiedź w czacie.', {}, this.state.locale) : '';
    const preview = Array.from(p.text).slice(0, 400 - chatPointer.length).join('').trimEnd();
    this.state.activeHintBubble = { id: p.id, path: p.path ?? this.state.activePath, documentVersion: p.documentVersion ?? 0,
      line: Math.max(1, p.range?.startLine ?? 1), text: preview + chatPointer,
      severity: p.severity, createdAt: Date.now() };
    if (!editor) this.appendCoachText(p.id, p);
  }
  private applyCoachProposal(p: ServerPayloads['ACTION_PROPOSAL']) {
    this.proposals.set(p.proposalId, p);
    const proposal = mapProposal(p);
    this.state.activeProposal = proposal;
    this.appendCoachEntry({ id: proposal.id, message: proposal.questionText, timestamp: Date.now(), proposal });
  }
  private appendCoachText(id: string, p: Pick<ServerPayloads['CHAT_REPLY'], 'text' | 'createdAt' | 'locale'>) {
    if (this.state.connectionError?.startsWith('COACH_CHAT_TIMEOUT:')) this.state.connectionError = null;
    this.appendCoachEntry({ id, message: p.text, timestamp: p.createdAt ? Date.parse(p.createdAt) : Date.now(), locale: p.locale });
  }
  private appendCoachEntry(entry: Omit<ChatEntry, 'sender'>) {
    this.state.chatEntries = [...this.state.chatEntries, { ...entry, sender: 'COACH' }];
  }
  private appendLogs(p: ServerPayloads['RUN_OUTPUT']) {
    let remaining = 65536;
    return [...(this.state.activeRun?.logs ?? []), { id: `${p.runId}-${p.outputSeq}`, type: p.stream, text: p.chunk, timestamp: Date.now() }].reverse().flatMap(log => {
      if (!remaining) return [];
      const text = log.text.slice(-remaining); remaining -= text.length; return [{ ...log, text }];
    }).reverse();
  }
  private savesHasConflict() { return [...this.saves.values()].some(s => s.conflict); }
  private schedule(path: string) {
    const save = this.saves.get(path);
    if (!save || save.timer || save.flight || save.conflict) return;
    // A throttle, NOT a debounce: continuous typing cannot postpone the first send.
    save.timer = setTimeout(() => { save.timer = undefined; this.flushFile(path); }, 150);
  }
  private saveScope(): SaveScope | null {
    const { project, session } = this;
    return project && session ? { projectId: project.projectId, sessionId: session.sessionId,
      controlEpoch: session.controlEpoch, generation: this.generation } : null;
  }
  private flushFile(path: string) {
    const save = this.saves.get(path), doc = this.documents.get(path), project = this.project;
    if (!save || !doc || !project || save.flight || save.conflict || !this.synced || this.vetoPending || this.session?.writeOwner !== 'STUDENT') return;
    clearTimeout(save.timer); save.timer = undefined;
    const messageId = id();
    const editKind = save.recovering ? 'RECOVERY' : save.pasted ? 'PASTE' : 'TYPING';
    save.flight = { messageId, content: save.draft.content, scope: this.saveScope()!, baseVersion: doc.version,
      baseWorkspaceVersion: project.workspaceVersion, timer: setTimeout(() => {
      this.fail(new Error('Brak ACK zapisu. Draft zachowany; sprawdzam stan serwera.')); this.resync();
    }, 5000) };
    try {
      this.send('CODE_CHANGED', { path, baseVersion: doc.version, controlEpoch: this.session.controlEpoch, content: save.flight.content, editKind }, messageId);
      save.pasted = false;
    }
    catch (error) { this.wiring.cancelAutosave(messageId);clearTimeout(save.flight?.timer); save.flight = undefined; this.fail(error); }
    this.publish();
  }
  private ready() {
    if (this.preparing && this.prepareLoaded && !this.readySent && this.synced && this.saves.size === 0) {
      const requestId = this.preparing; this.readySent = true;
      this.send('CONTROL_READY', { requestId, workspaceVersion: this.state.workspaceVersion, ready: true });
      // Stay locked until CONTROL_STATE, not just until send().
    }
  }
  private ack(p: ServerPayloads['ACK'],messageId:string,sessionId:string,verifiedEnvelope:boolean) {
    const envelope:AutosaveAckEnvelope={messageId,sessionId,replyTo:p.replyTo,status:p.status,documentVersion:p.documentVersion,workspaceVersion:p.workspaceVersion,controlEpoch:p.controlEpoch};
    // Must precede any local workspace/base/draft mutation. Receipt presence is never enough.
    if(verifiedEnvelope)this.wiring.prepareAutosaveAck(envelope);
    else this.wiring.cancelAutosave(p.replyTo); // Legacy negative VIEW handling is not language-ACK proof.
    if (this.settleSaveAck(envelope, verifiedEnvelope, p.error)) return;

    this.settleViewAck(p);
    this.state.workspaceVersion = Math.max(this.state.workspaceVersion, p.workspaceVersion);
    if (verifiedEnvelope && p.status === 'REJECTED') {
      this.markChatFailure(p.replyTo, 'deliveryError', p.error ? `${p.error.code}: ${p.error.message}` : '');
    }
    this.settleProposalAck(p);
    this.settleVetoAck(p);
  }

  private markChatFailure(replyTo: string, field: 'deliveryError' | 'analysisError', detail: string) {
    const index = this.state.chatEntries.findIndex(entry => entry.id === replyTo && entry.sender === 'STUDENT');
    const entry = this.state.chatEntries[index];
    if (!entry || entry[field] !== undefined) return;
    const chat = [...this.state.chatEntries];
    chat[index] = { ...entry, [field]: detail };
    this.state.chatEntries = chat;
  }

  private settleViewAck(ack: ServerPayloads['ACK']) {
    const viewFlight = this.viewFlight;
    if (viewFlight?.messageId !== ack.replyTo) return;
    clearTimeout(viewFlight.timer);
    this.viewFlight = null;
    const confirmed = ack.status !== 'REJECTED' && ack.documentVersion === viewFlight.version;
    const sameScope = viewFlight.scope === this.getEditorViewScope();
    if (sameScope) {
      if (confirmed) this.editorViewAck = { view: viewFlight.view, version: viewFlight.version };
      else {
        this.editorViewAck = null;
        this.fail(new Error(`${ack.error?.code ?? 'VIEW_REJECTED'}: ${ack.error?.message ?? 'Nie potwierdzono kontekstu edytora. Pytanie nie zostało wysłane.'}`));
      }
    }
    viewFlight.done(confirmed && sameScope);
    if ((confirmed || !sameScope) && this.editorView && this.editorView !== viewFlight.view) {
      // A file selection waits for the next transport tick. Cursor movement is throttled.
      if (!this.editorView.cursor && !this.editorView.selection) this.schedulePathOnlyView();
      else this.viewThrottle.schedule();
    }
  }

  private settleProposalAck(ack: ServerPayloads['ACK']) {
    const decision = this.proposalDecision;
    if (decision?.messageId !== ack.replyTo || decision.sessionId !== this.session?.sessionId ||
      decision.clientId !== this.clientId) return;
    clearTimeout(decision.timer);
    this.proposalDecision = null;
    decision.done();
    this.proposals.delete(decision.proposalId);
    if (this.state.activeProposal?.id === decision.proposalId) this.state.activeProposal = null;
    this.state.chatEntries = this.state.chatEntries.map(entry =>
      entry.proposal?.id === decision.proposalId ? { ...entry, proposal: undefined } : entry);
    if (ack.status === 'REJECTED') {
      // A replay can repeat a terminal rejection, including RECOVERY_REQUIRED.
      this.decisionResultError = `${ack.error?.code ?? 'PROPOSAL_REJECTED'}: ${ack.error?.message ?? 'Decyzja odrzucona.'}`;
      this.fail(new Error(this.decisionResultError));
      return;
    }
    if (decision.notice && this.state.connectionError === decision.notice) this.state.connectionError = this.decisionResultError;
    else if (this.state.connectionError) this.decisionResultError = this.state.connectionError;
    if (decision.accepted) this.resync();
  }

  private settleVetoAck(ack: ServerPayloads['ACK']) {
    if (ack.replyTo !== this.vetoPending || ack.status === 'REJECTED') return;
    this.vetoPending = null;
    this.vetoCutoff = null;
    clearTimeout(this.vetoTimer);
    if (this.session) {
      this.session.controlEpoch = ack.controlEpoch;
      this.session.writeOwner = 'STUDENT';
    }
    this.state.controlEpoch = ack.controlEpoch;
    this.wiring.authoritativeState(ack.controlEpoch);
    this.resumeVetoSaves();
  }
  private resumeVetoSaves() {
    this.saves.forEach((save, path) => {
      if (save.readAfterVeto) this.checkDraftVersion(path);
      this.schedule(path);
    });
  }
  private settleSaveAck(ack: AutosaveAckEnvelope, verified: boolean, error: Wire.ApiError | null): boolean {
    for (const [path, save] of this.saves) {
      const flight = save.flight;
      if (flight?.messageId !== ack.replyTo) continue;
      const decision = decideSaveAck(flight, save, this.documents.get(path), this.saveScope(), ack, verified);
      clearTimeout(flight.timer);
      save.flight = undefined;
      if (decision.kind === 'COMMIT') {
        const project = this.project!; // A COMMIT requires the current project scope.
        this.documents.set(path, decision.document);
        project.workspaceVersion = Math.max(project.workspaceVersion, ack.workspaceVersion);
        const entry = project.files.find(file => file.path === path);
        if (entry) entry.version = decision.document.version;
        save.draft.baseVersion = decision.document.version;
        // Only a verified commit makes older recovered comments part of the baseline.
        save.recovering = false;
        if (!decision.keepDraft) this.saves.delete(path);
        else if (this.preparing) this.flushFile(path);
        else this.schedule(path);
        this.projectState(project);
        this.wiring.ackTransition(ack);
        this.applyRuntimeProject();
        this.persist();
        this.ready();
        if (this.editorView) this.viewThrottle.schedule();
        else if (path === this.state.activePath) this.observePathOnly();
      } else {
        save.conflict = true;
        this.wiring.invalidate('CONFLICT');
        this.persist();
        if (decision.kind === 'READ_BACK') {
          const details = verified ? error : null;
          this.fail(new Error(`${details?.code ?? 'SAVE_REJECTED'}: ${details?.message ?? 'Zapis odrzucony. Draft zachowany.'}`));
          void this.loadFile(path, true).catch(e => this.fail(e));
        } else if (decision.kind === 'RECOVER_EPOCH') {
          void this.recoverEpochConflict(path, save, decision.scope, decision.previous);
        }
        if (this.preparing) {
          const requestId = this.preparing;
          this.preparing = null;
          this.send('CONTROL_READY', { requestId, workspaceVersion: this.state.workspaceVersion, ready: false });
        }
      }
      return true;
    }
    return false;
  }
  private async recoverEpochConflict(path: string, save: Save, scope: SaveScope, previous: Wire.Document) {
    const sameSource = () => this.synced && !this.stopped && this.generation === scope.generation &&
      this.project?.projectId === scope.projectId && this.session?.projectId === scope.projectId &&
      this.session.sessionId === scope.sessionId && this.saves.get(path) === save && save.conflict && !save.flight;
    const entry = () => this.project?.files.find(file => file.path === path && file.kind === 'FILE');
    const listed = entry();
    if (!sameSource() || this.session?.controlEpoch !== scope.controlEpoch || !listed || this.documents.get(path) !== previous) return;
    // A tab reselect must not turn the old-epoch cached bytes into a resolvable conflict.
    this.documents.delete(path);
    const pending = () => sameSource() && entry() === listed && !this.documents.has(path);
    try {
      const doc = await this.http<Wire.Document>(`/api/file?path=${encodeURIComponent(path)}`);
      if (!pending()) return; // Replacement, a fresh file publication, or deletion won the race.
      const known = listed.version;
      if (this.session?.controlEpoch !== scope.controlEpoch || !isDocumentReadForPath(doc, path) ||
          typeof known !== 'number' || doc.version < Math.max(known, previous.version) ||
          contentSha256(doc.content) !== doc.contentHash)
        throw new Error('Nie potwierdzono bieżącej treści dokumentu.');
      // Even identical bytes on disk are not proof of this old receipt or a choice to drop the draft.
      this.installDocument(doc, true, true); this.publish();
    } catch {
      if (pending()) this.fail(new Error('Nie potwierdzono bieżącej treści dokumentu po zmianie kontroli. Draft zachowany; połącz ponownie.'));
    }
  }
  saveFileContent(path: string, content: string) {
    this.maintenanceSourceRevision++;
    const doc = this.documents.get(path), current = this.saves.get(path);
    // A deleted-on-disk file may still have an editable protected draft. Preserve new typing
    // without manufacturing a disk version or clearing the explicit conflict barrier.
    if ((!doc && !current) || doc?.readOnly || this.preparing || (this.synced && this.session?.writeOwner === 'COACH' && !this.vetoPending)) return;
    if (!current && doc?.content === content) return;
    // Timer callbacks own this Save object. Replacing it would strand the copied
    // timer handle when the original callback expires behind a conflict/veto barrier.
    this.wiring.draftChanged(path,content);
    if (current) current.draft = { ...current.draft, content };
    else this.saves.set(path, { draft: { content, baseVersion: doc!.version }, conflict: false });
    this.state.activePointer = null; this.state.activeHintBubble = null;
    if (this.state.fileConflict?.path === path) this.state.fileConflict = { ...this.state.fileConflict, localDraftContent: content };
    if (!current) this.checkDraftVersion(path);
    this.projectState(this.project!); this.persist(); this.schedule(path); this.publish();
  }
  private checkDraftVersion(path: string) {
    const doc = this.documents.get(path), save = this.saves.get(path);
    // A post-Veto metadata read may expose a committed disk version whose step
    // was never rendered. Keep typing as a protected draft, not a silent rebase
    // of the old cached bytes. Only the existing explicit conflict choice may
    // authorize replacement after an authenticated document read.
    const diskVersion = doc && this.requiredDocumentVersion(doc);
    if (save && doc && diskVersion !== undefined && diskVersion > doc.version) {
      save.conflict = true;
      this.invalidateEditorView();
      save.readAfterVeto = !!this.vetoPending;
      if (save.readAfterVeto) return;
      const scope = this.getEditorViewScope(), epoch = this.session?.controlEpoch;
      const project = JSON.stringify(this.project);
      // Further typing may update this same protected draft. A different source,
      // connection, ownership or save object cannot borrow its document read.
      const accepts = () => !!scope && scope === this.getEditorViewScope() && epoch === this.session?.controlEpoch &&
        project === JSON.stringify(this.project) && this.documents.get(path) === doc && this.saves.get(path) === save &&
        this.session?.writeOwner === 'STUDENT' && !this.preparing && !this.vetoPending && !!save?.conflict && !save.flight;
      void this.loadFile(path, true, { version: diskVersion, current: accepts }).catch(error => this.fail(error));
    }
  }
  private requiredDocumentVersion(doc: Wire.Document) {
    const listed = this.project?.files.find(entry => entry.path === doc.path)?.version;
    return typeof listed === 'number' ? Math.max(listed, this.unrenderedVersions.get(doc) ?? 0) : undefined;
  }
  private currentConflictDocument(doc?: Wire.Document): doc is Wire.Document {
    return !!doc && doc.version >= (this.requiredDocumentVersion(doc) ?? Infinity);
  }
  private ownsCoachStep(p: ServerPayloads['COACH_STEP_EDIT']) {
    return this.synced && !this.vetoPending && !this.invalidInterventions.has(p.interventionId) &&
      this.session?.writeOwner === 'COACH' && this.session.controlEpoch === p.controlEpoch &&
      this.session.interventionId === p.interventionId;
  }
  private protectUnrenderedStep(step: ServerPayloads['COACH_STEP_EDIT']) {
    const doc = this.documents.get(step.path);
    if (!doc || doc.version >= step.version) return;
    // The disk write preceded Veto. Protect both an existing draft and typing
    // that starts after the step arrives, before the document GET completes.
    if (this.invalidInterventions.has(step.interventionId)) {
      this.unrenderedVersions.set(doc, Math.max(this.unrenderedVersions.get(doc) ?? 0, step.version));
    }
    const save = this.saves.get(step.path);
    if (!save) return;
    save.conflict = true;
    this.invalidateEditorView();
    void this.loadFile(step.path, true).catch(error => {
      this.fail(error);
      this.resync();
    });
  }
  private async coachStep(p: ServerPayloads['COACH_STEP_EDIT']) {
    if (!this.ownsCoachStep(p)) {
      this.protectUnrenderedStep(p);
      return;
    }
    const doc = this.documents.get(p.path);
    if (!doc || doc.version !== p.baseVersion || this.saves.has(p.path) || this.pendingSteps.size) { this.resync(); return; }
    try {
      const content = applyWireEdit(doc.content, p.range, p.textBlock);
      const generation = this.generation;
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)))].map(n => n.toString(16).padStart(2, '0')).join('');
      if (generation !== this.generation || this.stopped) return;
      if (!this.ownsCoachStep(p)) return this.protectUnrenderedStep(p);
      if (!this.hasLiveCoachAnchor(p.path, p.baseVersion) || this.pendingSteps.size) { this.resync(); return; }
      if (hash !== p.contentHash) throw new Error('Niezgodny hash kroku. Wymagana synchronizacja.');
      this.invalidateEditorView();
      this.selectedView = null; this.selectionRequest++;
      this.pendingSteps.set(p.stepId, { step: p, content }); this.state.activePath = p.path; this.publish();
      this.emit('step', { ...p, text: p.textBlock } satisfies CoachEditStep);
    } catch (error) { this.fail(error); this.resync(); }
  }
  stepRendered(step: CoachEditStep, actualContent: string) {
    const pending = step.stepId && this.pendingSteps.get(step.stepId);
    if (!pending) return;
    const p = pending.step;
    if (!this.ownsCoachStep(p) || p.interventionId !== step.interventionId || p.controlEpoch !== step.controlEpoch) return;
    if (!this.hasLiveCoachAnchor(p.path, p.baseVersion)) { this.resync(); return; }
    if (actualContent !== pending.content) { this.fail(new Error('Model edytora nie zgadza się z zapisanym krokiem.')); this.resync(); return; }
    this.invalidateEditorView();
    this.documents.set(p.path, { ...this.documents.get(p.path)!, content: pending.content, version: p.version, contentHash: p.contentHash });
    if (this.project) {
      this.project.workspaceVersion = Math.max(this.project.workspaceVersion, p.workspaceVersion);
      const file = this.project.files.find(file => file.path === p.path);
      if (file) file.version = p.version;
      this.projectState(this.project);
    }
    this.pendingSteps.delete(p.stepId);
    this.state.workspaceVersion = Math.max(this.state.workspaceVersion, p.workspaceVersion);
    this.send('STEP_RENDERED', { stepId: p.stepId, interventionId: p.interventionId, documentVersion: p.version }); this.publish();
  }
  triggerVeto() {
    if (this.stopped) return;
    this.wiring.invalidate('VETO');
    if (this.vetoPending || !this.session) return;
    if (this.session.interventionId) this.invalidInterventions.add(this.session.interventionId);
    for (const { step } of this.pendingSteps.values()) this.protectUnrenderedStep(step);
    this.pendingSteps.clear(); this.preparing = null;
    const messageId = id(), payload = { controlEpoch: this.session.controlEpoch, activeInterventionId: this.session.interventionId, lastAppliedSeq: this.lastSeq };
    const sessionId = this.session.sessionId;
    this.vetoCutoff = { sessionId, epoch: this.session.controlEpoch };
    this.vetoPending = messageId; this.emit('veto', payload); this.publish();
    const current = () => !this.stopped && this.vetoPending === messageId && this.session?.sessionId === sessionId;
    const fallback = async () => {
      if (!current()) return;
      try {
        const session = await this.http<Wire.Session>('/api/session/veto', 'POST', this.commandBody(payload, messageId));
        if (!current() || session.sessionId !== sessionId) return;
        // HTTP can overtake a committed WebSocket step. Reconcile the files
        // with that newer workspace before allowing autosave to resume.
        if (session.workspaceVersion > (this.project?.workspaceVersion ?? 0)) return this.resync();
        this.sessionState(session); this.vetoPending = null; this.vetoCutoff = null; this.resumeVetoSaves(); this.publish();
      } catch (error) { if (current()) this.fail(error); }
    };
    try { this.send('VETO_ESCAPE', payload, messageId); this.vetoTimer = setTimeout(() => void fallback(), 500); }
    catch { void fallback(); }
  }
  async selectFile(path: string) {
    if (this.stopped || !this.project || !this.session) return;
    // Invalidate old coordinates/chat, retaining only the wire singleflight
    // barrier. Its ACK releases transport, never acknowledges this new scope.
    this.invalidateEditorView(true);
    const request = ++this.selectionRequest, projectId = this.project?.projectId, sessionId = this.session?.sessionId;
    const current = () => !this.stopped && request === this.selectionRequest && projectId === this.project?.projectId && sessionId === this.session?.sessionId;
    if (this.session?.writeOwner === 'COACH' && path !== this.state.activePath) this.triggerVeto();
    try {
      // A valid same-project snapshot invalidates the cache/read, not this latest
      // user intent. Reload into its current generation, never install stale bytes.
      let generation: number;
      do {
        generation = this.generation;
        const save = this.saves.get(path);
        if (!this.documents.has(path) && !save?.conflict) await this.loadFile(path);
        if (!current()) return;
      } while (generation !== this.generation);
      const save = this.saves.get(path), deletedDraft = !!save?.conflict && !this.documents.has(path);
      this.selectedView = projectId && sessionId ? { path, projectId, sessionId } : null;
      this.state.activePath = path;
      if (save?.conflict) {
        const doc = this.documents.get(path), entry = this.project?.files.find(file => file.path === path);
        // A protected draft is not proof that this cached document is current.
        // Reselecting a tab must not turn a pending/failed read into authority.
        this.state.fileConflict = (deletedDraft && !entry) || this.currentConflictDocument(doc)
          ? { path, localDraftContent: save.draft.content, diskContent: doc?.content ?? '', diskDeleted: deletedDraft } : null;
      }
      if (this.synced && !deletedDraft) this.observePathOnly(true); this.publish();
    } catch (error) { if (current()) this.fail(error); }
  }
  async flushAll(stillCurrent: () => boolean = () => true) {
    this.saves.forEach((_, path) => this.flushFile(path));
    const end = Date.now() + 5000;
    while (this.saves.size) {
      if (!stillCurrent()) throw new Error('Projekt, sesja lub plik uległy zmianie. Operacja nie została wysłana.');
      if (!this.synced || this.savesHasConflict()) throw new Error('Nie można zakończyć: niezapisany draft lub konflikt. Zachowaj pracę i rozstrzygnij konflikt.');
      if (Date.now() >= end) throw new Error('Brak ACK zapisu. Nie zakończono sesji; draft zachowany.');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  async fileHistory(path: string, signal?: AbortSignal): Promise<EditHistoryStatus | null> {
    const scope = this.getEditorViewScope();
    if (!scope || path !== this.state.activePath || !this.documents.has(path)) return null;
    try {
      const status = await this.http<EditHistoryStatus>(`/api/file-history?path=${encodeURIComponent(path)}`, 'GET', undefined, true, signal);
      if (scope !== this.getEditorViewScope() || status.path !== path ||
          status.documentVersion !== this.documents.get(path)?.version) return null;
      return status;
    } catch (error) {
      if (scope !== this.getEditorViewScope()) return null;
      throw error;
    }
  }

  noteFilePaste(path: string) {
    const save = this.saves.get(path);
    if (save && (!save.flight || save.flight.content !== save.draft.content)) save.pasted = true;
  }

  async changeFileHistory(path: string, action: EditHistoryAction): Promise<EditHistoryStatus | null> {
    const scope = this.getEditorViewScope();
    if (!scope || !this.session) return null;
    const { sessionId, controlEpoch } = this.session;
    const current = () => scope === this.getEditorViewScope() && this.session?.controlEpoch === controlEpoch &&
      this.session?.writeOwner === 'STUDENT' && path === this.state.activePath && !this.preparing && !this.vetoPending;
    if (!current()) return null;
    try {
      await this.flushAll(current);
      const document = this.documents.get(path);
      if (!current() || !document || document.readOnly || this.saves.size) return null;
      const body: EditHistoryRequest = { requestId: id(), clientId: this.clientId, sessionId,
        controlEpoch, path, documentVersion: document.version, action };
      const result = await this.http<EditHistoryStatus>('/api/file-history', 'POST', body);
      if (!current() || result.path !== path) return null;
      // The WebSocket normally delivered the committed bytes. An HTTP response can win the race.
      if (this.documents.get(path)?.version === result.documentVersion) return result;
      return null;
    } catch (error) {
      if (current()) this.fail(error);
      return null;
    }
  }
  private acceptDurableState(value:DurableProjectState) {
    if (!validateDurableProjectState(value)) throw Error('Invalid durable project state.');
    if (this.localeSwitching && this.state.durableProject?.id !== value.durableProject?.id) {
      // The new project's locale is authoritative even while the old request settles.
      this.localeGeneration++;
      this.localeRequestPending = false;
      this.localeSwitching = false;
    }
    this.state.durableProject=value.durableProject;this.state.projectError=value.projectError;
    this.state.coachModelTier=value.coachModelTier??value.durableProject?.coachModelTier;
    this.state.coachModelOptions=value.coachModelOptions;
    if (isCoachConnectorsView(value.coachConnectors)) this.state.coachConnectors=value.coachConnectors;
    this.storeLocale(value.locale);
  }
  private storeLocale(locale: Locale) {
    if (this.state.locale !== locale) this.observedLocaleRevision++;
    this.state.locale = locale;
    try { this.storage?.setItem('paircoach:locale', locale); } catch { /* server project is authoritative */ }
  }
  private installEmptyShell() {
    const metadata:DurableProjectState={durableProject:this.state.durableProject,locale:this.state.locale,projectError:this.state.projectError,coachModelTier:this.state.coachModelTier,coachModelOptions:this.state.coachModelOptions,coachConnectors:this.state.coachConnectors};
    const ws=this.ws;this.ws=null;ws?.close();
    clearTimeout(this.reconnectTimer);clearTimeout(this.connectionTimer);clearInterval(this.tick);
    this.wiring.invalidate('SCOPE');this.invalidateEditorView();this.languageScope=null;
    this.bindDraftScope(null);
    this.project=null;this.session=null;this.synced=false;this.documents.clear();this.loadErrors.clear();this.selectedView=null;
    this.selectionRequest++;this.generation++;this.lastSeq=0;this.preparing=null;this.pendingSteps.clear();this.proposals.clear();
    this.helloSnapshot=null;this.state={...emptyLiveState(),...metadata,
      coachConnectorPending:this.state.coachConnectorPending,coachConnectorError:this.state.coachConnectorError};
    this.publish();
  }
  private durableBody(extra: object = {}) {
    return {
      ...extra,
      requestId: id(),
      clientId: this.clientId,
      projectId: this.state.durableProject?.id ?? null,
      sessionId: this.session?.sessionId ?? null,
    };
  }
  private installDurableSelection(metadata: DurableProjectState): void {
    this.acceptDurableState(metadata);
    this.installEmptyShell();
    this.state.connectionError = null;
    if (metadata.durableProject?.exercisePath) { this.retries = 0; void this.connect(); }
    this.publish();
  }
  private async confirmProjectCommand(receipt: DurableProjectState): Promise<boolean> {
    if (this.stopped) return false;
    if (!validateDurableProjectState(receipt)) throw Error('Invalid durable project state.');
    const priorSelection = this.state.durableProject;
    const priorLocale = this.state.locale;
    const current = () => !this.stopped && this.state.durableProject === priorSelection && this.state.locale === priorLocale;
    let latest: DurableProjectState;
    try {
      latest = await this.http<DurableProjectState>('/api/durable-project');
      if (!validateDurableProjectState(latest)) throw Error('Invalid durable project state.');
    } catch (error) {
      if (!current()) return false;
      throw error;
    }
    if (this.stopped) return false;
    const confirmedId = latest.durableProject?.id;
    const matchesReceipt = confirmedId === receipt.durableProject?.id;
    if (!current()) {
      // Reconnect or a live update already supplied newer state. Do not reinstall the shell.
      const selected = this.state.durableProject;
      return matchesReceipt && selected?.id === confirmedId && selected?.exercisePath === latest.durableProject?.exercisePath;
    }
    if (!matchesReceipt) {
      this.reconnect();
      throw Error('PROJECT_STATE_CHANGED: Projekt zmienił się przed potwierdzeniem operacji.');
    }
    this.installDurableSelection(latest);
    return true;
  }
  private async adoptAlreadyOpenProject(projectFile: string | undefined, stillEmpty: () => boolean): Promise<boolean> {
    const latest = await this.http<DurableProjectState>('/api/durable-project');
    const selected = latest.durableProject;
    if (!stillEmpty() || !isLocale(latest.locale) || !selected || selected.projectFile !== projectFile) return false;
    this.installDurableSelection(latest);
    return true;
  }
  private async recoverRejectedProjectOpen(projectFile: string | undefined, error: unknown, stillEmpty: () => boolean): Promise<boolean | null> {
    // Reconcile an explicit conflict only when there is no local project or draft to discard.
    if (!(error instanceof HttpRejectedError) || error.status !== 409 ||
        error.code !== 'PROJECT_STATE_CHANGED' || !stillEmpty()) return null;
    try {
      if (await this.adoptAlreadyOpenProject(projectFile, stillEmpty)) return true;
    } catch { /* Keep the original rejection when authoritative readback fails. */ }
    return stillEmpty() ? null : false;
  }
  private assertProjectCommandReady(): void {
    const problem = this.folderOpenProblem();
    if (problem) throw Error(problem);
    if (this.finishAttempt || this.finishStarting || this.proposalDecision || this.chatSending)
      throw Error('SESSION_TRANSITION: Settle the current operation first.');
  }

  private async requestProjectCommand(action: ProjectCommand, extra: object, current: () => boolean) {
    if (!this.token) await this.connect();
    this.assertProjectCommandReady();
    if (this.project) await this.flushAll(current);
    if (!current()) throw Error('PROJECT_STATE_CHANGED');
    this.assertProjectCommandReady();
    // Reopening an exercise can recover retained runtime runs before returning its receipt.
    return this.http<DurableProjectState>('/api/durable-project/' + action, 'POST', this.durableBody(extra),
      true, undefined, action === 'open' ? durableProjectOpenTimeoutMs : undefined);
  }

  private publishProjectError(error: unknown) {
    this.state.projectError = error instanceof Error ? error.message : String(error);
    this.publish();
  }

  private async projectCommand(action: ProjectCommand, extra: object = {}): Promise<boolean> {
    if (this.projectCommandPending || this.openingProject) return false;
    this.projectCommandPending = true;
    const priorId = this.state.durableProject?.id, priorSession = this.session?.sessionId;
    const current = () => !this.stopped && this.state.durableProject?.id === priorId && this.session?.sessionId === priorSession;
    const emptySelection = () => current() && !this.state.durableProject && !this.project && !this.session && this.saves.size === 0;
    try {
      const receipt = await this.requestProjectCommand(action, extra, current);
      return await this.confirmProjectCommand(receipt);
    } catch (error) {
      if (!current()) return false;
      if (action === 'open') {
        const recovered = await this.recoverRejectedProjectOpen((extra as { projectFile?: string }).projectFile, error, emptySelection);
        if (recovered !== null) return recovered;
      }
      if (current()) this.publishProjectError(error);
      return false;
    } finally {
      this.projectCommandPending = false;
    }
  }
  createDurableProject(directory:string,name:string) {return this.projectCommand('create',{directory,name,locale:this.state.locale});}
  openDurableProject(projectFile:string) {return this.projectCommand('open',{projectFile});}
  closeDurableProject() {return this.projectCommand('close');}

  private acceptProjectWorkspace(receipt: DurableProjectState, selected: DurableProject, before: ProjectWorkspace,
    expected?: ProjectWorkspace): boolean {
    if (!validateDurableProjectState(receipt) || receipt.durableProject?.id !== selected.id ||
        receipt.durableProject.exercisePath !== selected.exercisePath)
      throw new Error('Nie potwierdzono zapisu zakładek bieżącego projektu.');
    const saved = receipt.durableProject.workspace;
    // A newer WebSocket layout remains authoritative, even if it matches the original values again.
    if (selected.workspace !== before) return sameJSON(selected.workspace, expected ?? saved);
    if (expected && !sameJSON(saved, expected)) return false;
    this.state.durableProject = { ...selected, workspace: saved };
    this.publish();
    return true;
  }

  private async recoverWorkspaceSave(before: ProjectWorkspace, sent: ProjectWorkspace,
    current: () => DurableProject | null, error: unknown): Promise<boolean> {
    try {
      if (!(error instanceof HttpRejectedError) || error.ambiguous) {
        const selected = current();
        if (!selected) return false;
        if (selected.workspace !== before) return sameJSON(selected.workspace, sent);
        const receipt = await this.http<DurableProjectState>('/api/durable-project');
        const latest = current();
        if (latest && this.acceptProjectWorkspace(receipt, latest, before, sent)) return true;
      }
    } catch { /* Report the original failure if there is still no confirmation. */ }
    if (current()?.workspace === before) this.publishProjectError(error);
    return false;
  }

  async saveProjectWorkspace(workspace:ProjectWorkspace):Promise<boolean> {
    const before = this.state.durableProject;
    if (!before || this.projectCommandPending || this.openingProject || !validProjectWorkspace(workspace)) return false;
    const sent = structuredClone(workspace);
    const sessionId = this.session?.sessionId;
    const requestGeneration = ++this.workspaceSaveGeneration;
    const current = () => {
      const selected = this.state.durableProject;
      return !this.stopped && selected?.id === before.id && selected.exercisePath === before.exercisePath && this.session?.sessionId === sessionId &&
        requestGeneration === this.workspaceSaveGeneration ? selected : null;
    };
    try {
      const receipt = await this.http<DurableProjectState>('/api/durable-project/workspace', 'POST', this.durableBody({ workspace: sent }));
      const selected = current();
      return selected !== null && this.acceptProjectWorkspace(receipt, selected, before.workspace);
    } catch (error) {
      return this.recoverWorkspaceSave(before.workspace, sent, current, error);
    }
  }
  private acceptLocaleReadback(value: DurableProjectState): boolean {
    if (!validateDurableProjectState(value)) throw Error('INVALID_LOCALE');
    const project = this.state.durableProject;
    if (project?.id !== value.durableProject?.id) {
      this.reconnect();
      return false;
    }
    if (project) this.state.durableProject = { ...project, locale: value.locale };
    this.storeLocale(value.locale);
    return true;
  }
  private async reconcileLocale(current: () => boolean): Promise<Locale | undefined> {
    const observed = this.observedLocaleRevision;
    const value = await this.http<DurableProjectState>('/api/durable-project');
    if (!current()) return;
    if (!validateDurableProjectState(value)) throw Error('INVALID_LOCALE');
    // Even a switch away and back can supersede this read.
    if (this.observedLocaleRevision !== observed && this.state.durableProject?.id === value.durableProject?.id)
      return this.state.locale;
    return this.acceptLocaleReadback(value) ? value.locale : undefined;
  }

  private async confirmLocaleChange(locale: Locale, current: () => boolean): Promise<Locale | undefined> {
    if (!this.token) await this.connect();
    if (!current()) return;
    const value = await this.http<DurableProjectState>('/api/durable-project/locale', 'POST', this.durableBody({ locale }));
    if (!current()) return;
    if (!validateDurableProjectState(value) || value.locale !== locale) throw Error('INVALID_LOCALE');
    if (this.state.locale !== locale) return this.reconcileLocale(current);
    return this.acceptLocaleReadback(value) ? value.locale : undefined;
  }

  private async recoverLocaleChange(previous: Locale, error: unknown, current: () => boolean): Promise<boolean> {
    // A failed HTTP exchange may follow a committed change. Release the coach only after readback.
    try {
      const applied = await this.reconcileLocale(current);
      if (!current()) return false;
      if (applied !== undefined) this.state.projectError = error instanceof Error ? error.message : String(error);
      return true;
    } catch {
      if (current()) {
        this.state.locale = previous;
        this.state.projectError = 'LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.';
      }
      return false;
    }
  }

  async setLocale(locale: Locale): Promise<boolean> {
    if (!isLocale(locale) || this.localeSwitching) return false;
    const priorLocale = this.state.locale;
    const generation = ++this.localeGeneration;
    const current = () => generation === this.localeGeneration && !this.stopped;
    let synchronized = false;
    this.localeRequestPending = true;
    this.localeSwitching = true;
    this.state.locale = locale;
    this.state.activeHintBubble = null;
    this.state.activePointer = null;
    this.state.activeProposal = null;
    this.pendingSteps.clear();
    this.wiring.invalidate('SCOPE');
    this.publish();
    try {
      const applied = await this.confirmLocaleChange(locale, current);
      if (!current()) return false;
      synchronized = true;
      if (applied !== undefined) this.state.projectError = null;
      return applied === locale;
    } catch (error) {
      if (current()) synchronized = await this.recoverLocaleChange(priorLocale, error, current);
      return false;
    } finally {
      if (generation === this.localeGeneration) {
        this.localeRequestPending = false;
        this.localeSwitching = !synchronized;
        if (!this.stopped) this.publish();
      }
    }
  }
  folderOpenProblem(): string|null {
    if(this.localeSwitching)return 'LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.';
    if(!this.project && this.shellAuthenticated && !this.stopped)return null;
    if(!this.synced || this.stopped)return 'Połącz się z backendem przed zmianą folderu.';
    if(this.preparing || this.session?.writeOwner!=='STUDENT')return 'Przerwij pisanie trenera przed zmianą folderu.';
    const runtime=this.wiring.runtime.operationStatus();
    if(runtime.pending || runtime.reconciliationRequired || this.servicePreparation.snapshot().blocked)
      return 'Najpierw rozstrzygnij bieżącą operację środowiska; zachowaj draft.';
    if(runtime.activeRun || this.state.activeRun?.status==='RUNNING')return 'Zatrzymaj bieżące wykonanie przed zmianą folderu.';
    return null;
  }
  private folderListingScope(): string {
    // A project without an exercise still supplies the server's default folder.
    return JSON.stringify([this.generation, this.state.durableProject?.id, this.project?.projectId, this.session?.sessionId]);
  }
  async listFolders(path?:string,signal?:AbortSignal):Promise<FolderListing> {
    const changed = 'Projekt zmienił się podczas wyboru folderu. Otwórz wybór ponownie.';
    if (this.stopped) throw Error(changed);
    const scope = this.folderListingScope();
    const result=await this.http<FolderListing>('/api/folders'+(path===undefined?'':'?path='+encodeURIComponent(path)),'GET',undefined,true,signal);
    if (scope !== this.folderListingScope()) throw Error(changed);
    return result;
  }
  async readSprint(): Promise<SprintView> {
    return this.http('/api/durable-project/sprint');
  }

  private async confirmSprintTransition(view: SprintView, previous: {
    projectId: string | undefined; exercisePath: string | undefined; sessionId: string | undefined;
  }) {
    const sameProject = () => !this.stopped && this.state.durableProject?.id === previous.projectId;
    if (!sameProject()) throw Error('PROJECT_STATE_CHANGED');
    const beforeRead = this.state.durableProject;
    const metadata = await this.http<DurableProjectState>('/api/durable-project');
    if (!sameProject()) throw Error('PROJECT_STATE_CHANGED');
    if (!validateDurableProjectState(metadata)) throw Error('Invalid durable project state.');
    const saved = metadata.durableProject;
    if (saved?.id !== previous.projectId) throw Error('PROJECT_STATE_CHANGED');
    const current = this.state.durableProject;
    const alreadyCurrent = current?.exercisePath === saved?.exercisePath && sameSprintTransition(current?.sprint, saved?.sprint);
    if (!sameSprintTransition(view.sprint, saved?.sprint)) {
      if (!alreadyCurrent) this.reconnect();
      throw Error('PROJECT_STATE_CHANGED');
    }
    if (current === beforeRead) this.acceptDurableState(metadata);
    else if (!alreadyCurrent) throw Error('PROJECT_STATE_CHANGED');
    const sprint = view.sprint;
    const activeAttempt = sprint?.attempts.find(attempt => attempt.attemptId === sprint.activeAttemptId);
    const exercisePath = saved?.exercisePath ?? undefined;
    const sessionId = activeAttempt?.sessionId;
    const changed = exercisePath !== previous.exercisePath || sessionId !== previous.sessionId;
    if (changed && (this.project?.rootPath !== exercisePath || this.session?.sessionId !== sessionId)) {
      this.installEmptyShell();
      this.retries = 0;
      void this.connect();
    }
    this.publish();
  }

  private async requestSprintTransition(body: object): Promise<{ result: SprintView; error?: unknown }> {
    try { return { result: await this.http('/api/durable-project/sprint', 'POST', body) }; }
    catch (error) {
      // Unknown response may have committed. Read the authority without repeating the action.
      if (this.stopped) throw error;
      return { result: await this.readSprint(), error };
    }
  }

  private assertCanChangeSprint() {
    const problem = this.folderOpenProblem();
    if (problem) throw Error(problem);
    if (this.finishAttempt || this.finishStarting || this.proposalDecision || this.chatSending) throw Error('SESSION_TRANSITION');
  }
  async sprintAction(action: SprintAction, extra: object = {}): Promise<SprintView> {
    if(this.openingProject||this.projectCommandPending)throw Error('SESSION_TRANSITION');
    this.projectCommandPending=true;
    const previous = {
      projectId: this.state.durableProject?.id, exercisePath: this.project?.rootPath, sessionId: this.session?.sessionId,
    };
    const current = () => !this.stopped && previous.projectId === this.state.durableProject?.id && previous.sessionId === this.session?.sessionId;
    try {
      this.assertCanChangeSprint();
      if (this.project) await this.flushAll(current);
      if(!current())throw Error('PROJECT_STATE_CHANGED');
      this.assertCanChangeSprint();
      const sprint=this.state.durableProject?.sprint;
      const body = this.durableBody({
        ...extra, expectedSprintId: sprint?.sprintId ?? null, expectedAttemptId: sprint?.activeAttemptId ?? null, action,
      });
      const { result, error } = await this.requestSprintTransition(body);
      await this.confirmSprintTransition(result, previous);
      if(error)throw error; // Readback reconciles authority, but do not hide a failed request.
      return result;
    } finally {this.projectCommandPending=false;}
  }

  private async confirmExerciseOpen(project: ProjectSnapshot, durableProjectId: string): Promise<boolean> {
    if (this.stopped) return false;
    const priorExercise = this.state.durableProject?.exercisePath;
    const priorProjectId = this.project?.projectId, priorSessionId = this.session?.sessionId;
    const current = () => !this.stopped && this.state.durableProject?.id === durableProjectId &&
      this.state.durableProject.exercisePath === priorExercise && this.project?.projectId === priorProjectId &&
      this.session?.sessionId === priorSessionId;
    let metadata: DurableProjectState;
    try {
      metadata = await this.http<DurableProjectState>('/api/durable-project');
      if (!validateDurableProjectState(metadata)) throw Error('Invalid durable project state.');
    } catch (error) {
      if (!current()) return false;
      throw error;
    }
    if (this.stopped) return false;
    const confirmed = metadata.durableProject?.id === durableProjectId && metadata.durableProject.exercisePath === project.rootPath;
    if (!current()) {
      // Reconnect may already have adopted this exact exercise or a different one.
      return confirmed && this.state.durableProject?.id === durableProjectId &&
        this.state.durableProject.exercisePath === project.rootPath && this.project?.projectId === project.projectId &&
        this.session?.sessionId === project.sessionId;
    }
    if (!confirmed) {
      this.reconnect();
      throw Error('PROJECT_STATE_CHANGED: Ćwiczenie zmieniło się przed potwierdzeniem otwarcia.');
    }
    this.acceptDurableState(metadata);
    this.invalidateEditorView();
    this.selectedView = null; this.selectionRequest++;
    this.generation++; this.lastSeq = 0; this.documents.clear(); this.loadErrors.clear(); this.state.fileConflict = null; this.state.activePath = '';
    this.projectState(project); this.reconnect();
    return true;
  }

  async openProject(rootPath: string) {
    if(this.openingProject){this.fail(Error('Trwa otwieranie folderu. Poczekaj na wynik.'));return false;}
    this.openingProject=true;
    try {
      const durableProjectId = this.state.durableProject?.id;
      if (!durableProjectId) throw Error('DURABLE_PROJECT_REQUIRED: Create or open a project first.');
      const problem=this.folderOpenProblem();if(problem)throw Error(problem);
      const projectId=this.project?.projectId,sessionId=this.session?.sessionId;
      const current=()=>this.project?.projectId===projectId&&this.session?.sessionId===sessionId;
      if(this.project)await this.flushAll(current);
      if(!current())throw Error('Projekt zmienił się podczas zapisu. Nie otwarto innego folderu.');
      const afterSave=this.folderOpenProblem();if(afterSave)throw Error(afterSave);
      // The server owns stored settings and defaults for newly opened exercises.
      const settings: SettingsV2 = { schemaVersion:2, taskFilePath: 'challenge.md', taskMode: 'IMPLEMENTATION', reviewNotesPath: 'review.md', aiConsent: DEFAULT_EXERCISE_AI_CONSENT, contextPatterns: [...DEFAULT_EXERCISE_CONTEXT_PATTERNS], runProfiles: [] };
      const project = await this.http<ProjectSnapshot>('/api/project/open', 'POST', { requestId: id(), clientId: this.clientId, rootPath, settings });
      return await this.confirmExerciseOpen(project, durableProjectId);
    } catch (error) { if (!this.stopped) this.fail(error); return false; }
    finally {this.openingProject=false;}
  }
  private fileMutationRequest(operation: 'CREATE' | 'RENAME' | 'DELETE', path: string, newPath: string | null, content: string | null) {
    const baseVersion = operation === 'CREATE' ? null :
      this.documents.get(path)?.version ?? this.project?.files.find(file => file.path === path)?.version;
    return this.commandBody({ operation, path, newPath, content, baseVersion, controlEpoch: this.session?.controlEpoch });
  }
  async mutateFile(operation: 'CREATE' | 'RENAME' | 'DELETE', path: string, newPath: string | null = null, content: string | null = null) {
    const projectId = this.project?.projectId, sessionId = this.session?.sessionId, selection = this.selectionRequest;
    const current = () => !this.stopped && projectId === this.project?.projectId && sessionId === this.session?.sessionId;
    try {
      await this.flushAll(current);
      if (!current()) return;
      const project = await this.http<ProjectSnapshot>('/api/file', 'POST', this.fileMutationRequest(operation, path, newPath, content));
      if (!current()) return;
      if (project.projectId !== projectId || project.sessionId !== sessionId)
        throw new Error('Odpowiedź operacji na pliku dotyczy innej sesji.');
      if (project.workspaceVersion >= this.state.workspaceVersion) {
        this.wiring.fileOperation(operation, path, newPath ?? undefined);
        this.documents.delete(path);
        this.projectState(project);
        if (operation === 'DELETE') this.clearDeletedFileSelection(path);
        this.publish();
      }
      const target = newPath ?? path;
      if (operation !== 'DELETE' && selection === this.selectionRequest &&
        this.project?.files.some(file => file.path === target && file.kind === 'FILE')) await this.selectFile(target);
    } catch (error) { if (current()) this.fail(error); }
  }
  async startTimer() {
    if(this.localeSwitching){this.fail(Error('LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.'));return;}
    const scope = this.getReportHistoryScope();
    if (!scope) { this.fail(new Error('Połącz z sesją przed uruchomieniem zegara.')); return; }
    const current = () => scope === this.getReportHistoryScope();
    try {
      const session = await this.http<Wire.Session>('/api/session/start', 'POST', this.commandBody({
        limitMs: this.state.limitMs || null, pauseOnHidden: this.state.pauseOnHidden,
      }));
      if (!current()) return;
      if (session.sessionId !== this.session?.sessionId || session.projectId !== this.project?.projectId)
        throw new Error('Odpowiedź uruchomienia dotyczy innej sesji.');
      // The WebSocket may already have published a later Pause or session change.
      if (session.lastServerSeq < this.lastSeq) return;
      this.sessionState(session);
      this.publish();
    } catch (error) {
      if (current()) this.fail(error);
    }
  }
  private safeSend(type: string, payload: object) { try { this.send(type, payload); } catch (error) { this.fail(error); } }
  pauseTimer() { this.safeSend('TIMER_ACTION', { action: 'PAUSE', pauseOnHidden: null }); }
  resumeTimer() { this.safeSend('TIMER_ACTION', { action: 'RESUME', pauseOnHidden: null }); }
  unmuteCoach() { this.safeSend('COACH_UNMUTE', {}); }
  async setCoachConnector(id: string): Promise<boolean> {
    const current = this.state.coachConnectors;
    if (this.stopped || this.state.isOffline || this.settingCoachModelTier || this.state.coachConnectorPending || current?.pendingId ||
        !current?.options.some(option => option.id === id)) return false;
    if (current.activeId === id) return true;
    const endpoint = '/api/coach/connectors';
    this.state.coachConnectorPending = id;
    this.state.coachConnectorError = false;
    this.publish();
    try {
      let receipt: unknown;
      try { receipt = await this.http<unknown>(endpoint, 'POST', {id}, true, undefined, 26_000); }
      catch (error) {
        if (error instanceof HttpRejectedError && !error.ambiguous) throw error;
        receipt = await this.http<unknown>(endpoint);
      }
      if (!isCoachConnectorsView(receipt) || this.stopped) return false;
      this.state.coachConnectors = receipt;
      if (receipt.activeId !== id || receipt.pendingId) throw Error('COACH_CONNECTOR_UNAVAILABLE');
      return true;
    } catch {
      this.state.coachConnectorError = true;
      return false;
    } finally {
      this.state.coachConnectorPending = undefined;
      if (!this.stopped) this.publish();
    }
  }

  private settingCoachModelTier = false;
  private confirmCoachModel(value: DurableProjectState, projectId: string, tier: NonNullable<Wire.Session['coachModelTier']>): boolean {
    const current = this.state.durableProject;
    if (this.stopped || current?.id !== projectId) return false;
    if (!validateDurableProjectState(value) || value.durableProject?.id !== projectId ||
        (value.coachModelTier ?? value.durableProject.coachModelTier) !== tier)
      throw new Error('Nie potwierdzono wybranego modelu trenera.');
    // The confirmation is project-wide. Keep the exercise and UI state currently displayed.
    this.state.durableProject = { ...current, coachModelTier: value.durableProject.coachModelTier };
    this.state.coachModelTier = tier;
    this.state.coachModelOptions = value.coachModelOptions;
    return true;
  }

  private async requestCoachModel(tier: NonNullable<Wire.Session['coachModelTier']>, current: () => boolean): Promise<DurableProjectState> {
    let receipt: DurableProjectState;
    try {
      receipt = await this.http<DurableProjectState>('/api/durable-project/coach-model-tier', 'POST', this.durableBody({tier}));
    } catch (error) {
      if (!current() || (error instanceof HttpRejectedError && !error.ambiguous)) throw error;
      // The POST may have committed even when the response was lost.
      try { return await this.http<DurableProjectState>('/api/durable-project'); }
      catch { throw error; }
    }
    // A newer WebSocket update may already have replaced this successful receipt.
    if (current() && this.state.coachModelTier !== tier) return this.http<DurableProjectState>('/api/durable-project');
    return receipt;
  }

  async setCoachModelTier(tier: NonNullable<Wire.Session['coachModelTier']>): Promise<boolean> {
    const projectId=this.state.durableProject?.id;
    if (!projectId || this.projectCommandPending || this.openingProject || this.settingCoachModelTier ||
        this.state.coachConnectorPending || this.state.coachConnectors?.pendingId) return false;
    const current = () => !this.stopped && this.state.durableProject?.id === projectId;
    this.settingCoachModelTier = true;
    this.state.coachModelPending = true;
    this.publish();
    try {
      const value = await this.requestCoachModel(tier, current);
      return this.confirmCoachModel(value, projectId, tier);
    } catch (error) {
      if (current()) this.state.projectError = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      this.settingCoachModelTier = false;
      this.state.coachModelPending = false;
      this.publish();
    }
  }
  setPauseOnHidden(enabled: boolean) { this.safeSend('TIMER_ACTION', { action: 'SET_HIDDEN_POLICY', pauseOnHidden: enabled }); }
  sendWindowState(presence: WindowPresence) {
    // Presence belongs to this page, not the old session snapshot. Retain updates
    // before connect and while resyncing, but send only after an authorized sync.
    this.latestPresence = presence;
    this.replayWindowPresence();
  }
  private replayWindowPresence() {
    if (this.synced && !this.stopped && this.latestPresence !== null) this.safeSend('WINDOW_STATE', { presence: this.latestPresence });
  }
  /** Scope changes invalidate both Monaco callbacks and any awaiting chat submission. */
  getEditorViewScope(): string | null {
    return this.synced && !this.stopped && this.project && this.session && this.ws?.readyState === 1
      ? JSON.stringify([this.project.projectId, this.session.sessionId, this.generation, this.state.activePath, this.selectionRequest]) : null;
  }
  private invalidateEditorView(keepFlight = false) {
    clearTimeout(this.pathViewTimer); this.pathViewTimer = undefined;
    this.viewThrottle.cancel(); this.editorView = null; this.editorViewAck = null;
    if (this.viewFlight) {
      this.viewFlight.done(false);
      if (!keepFlight) { clearTimeout(this.viewFlight.timer); this.viewFlight = null; }
    }
  }
  clearEditorView(scope: string | null) {
    if (!scope || scope !== this.getEditorViewScope()) return;
    this.invalidateEditorView();
    this.safeSend('VIEW_CHANGED', { path: null, documentVersion: null, cursor: null, selection: null });
  }
  updateEditorView(view: EditorViewObservationP2) {
    if (!this.getEditorViewScope() || view.projectId !== this.project?.projectId || view.path !== this.state.activePath) return;
    const copy = { ...view, cursor: view.cursor ? { ...view.cursor } : null, selection: view.selection ? { ...view.selection } : null };
    if (!sameEditorViewP2(this.editorView, copy)) { this.editorView = copy; this.viewThrottle.schedule(); }
  }
  private observePathOnly(immediate = false) {
    const path = this.state.activePath, doc = this.documents.get(path);
    if (!doc || this.saves.has(path) || !this.project) return;
    this.updateEditorView({ projectId: this.project.projectId, path, content: doc.content, cursor: null, selection: null });
    // Selection settlement publishes only this fresh path-only observation, not
    // a pending Monaco sample. sendEditorView retains all content/scope/ACK guards.
    if (immediate) { this.viewThrottle.cancel(); this.sendEditorView(); }
  }
  private schedulePathOnlyView() {
    if (this.pathViewTimer) return;
    const scope = this.getEditorViewScope();
    this.pathViewTimer = setTimeout(() => {
      this.pathViewTimer = undefined;
      if (scope && scope === this.getEditorViewScope() && this.editorView
        && !this.editorView.cursor && !this.editorView.selection) this.sendEditorView();
    }, 0);
  }
  private hasAcknowledgedView(view: EditorViewObservationP2, version: number) {
    return this.editorViewAck?.view === view && this.editorViewAck.version === version;
  }
  private sendEditorView() {
    const view = this.editorView, scope = this.getEditorViewScope();
    if (!view || !scope || view.projectId !== this.project?.projectId || view.path !== this.state.activePath
      || this.saves.has(view.path) || this.state.fileConflict?.path === view.path || this.pendingSteps.size) return null;
    const doc = this.documents.get(view.path);
    if (!doc || doc.content !== view.content) return null;
    if (this.viewFlight) return this.viewFlight;
    if (this.hasAcknowledgedView(view, doc.version)) return null;
    const messageId = id();
    let done!: (ok: boolean) => void;
    const wait = new Promise<boolean>(resolve => { done = resolve; });
    const flight = { messageId, scope, view, version: doc.version, wait, done, timer: setTimeout(() => {
      if (this.viewFlight?.messageId !== messageId) return;
      this.viewFlight = null; this.editorViewAck = null; done(false);
      this.fail(new Error('Brak ACK widoku edytora. Pytanie nie zostało wysłane; połącz ponownie.'));
    }, 5000) };
    this.viewFlight = flight;
    try { this.send('VIEW_CHANGED', { path: view.path, documentVersion: doc.version, cursor: view.cursor, selection: view.selection }, messageId); }
    catch (error) { clearTimeout(flight.timer); this.viewFlight = null; done(false); this.fail(error); }
    return flight;
  }
  private requireChatView(path: string) {
    const view = this.editorView, doc = this.documents.get(path);
    if (!view || view.path !== path || !doc || view.content !== doc.content) {
      throw new Error('Edytor nie odpowiada potwierdzonemu zapisowi. Pytanie nie zostało wysłane.');
    }
    return { view, version: doc.version };
  }
  private isChatScopeCurrent(scope: string | null, localeGeneration: number) {
    return !!scope && scope === this.getEditorViewScope() && !this.localeSwitching && localeGeneration === this.localeGeneration;
  }

  private async confirmChatView(path: string, current: () => boolean) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 5000); });
    try {
      for (;;) {
        if (!current() || this.saves.size) throw new Error('Kontekst edytora zmienił się podczas wysyłania. Pytanie nie zostało wysłane.');
        const { view, version } = this.requireChatView(path);
        if (this.hasAcknowledgedView(view, version)) return;
        const flight = this.sendEditorView();
        if (!flight || !await Promise.race([flight.wait, deadline])) {
          throw new Error('Nie potwierdzono widoku edytora. Pytanie nie zostało wysłane.');
        }
        if (!current()) throw new Error('Projekt, sesja lub plik uległy zmianie. Pytanie nie zostało wysłane.');
        this.viewThrottle.cancel();
      }
    } finally { clearTimeout(timer); }
  }

  private async prepareChatView(path: string | null, current: () => boolean) {
    if (!current()) throw new Error('Brak zsynchronizowanego połączenia. Pytanie nie zostało wysłane.');
    await this.flushAll(current);
    if (!current()) throw new Error('Projekt, sesja lub plik uległy zmianie. Pytanie nie zostało wysłane.');
    if (this.savesHasConflict() || this.state.fileConflict || this.pendingSteps.size) throw new Error('Rozstrzygnij konflikt przed wysłaniem pytania.');
    // A fresh explicit path-only view is safe after external content invalidated coordinates.
    if (path && !this.editorView) this.observePathOnly();
    this.viewThrottle.cancel();
    if (path) await this.confirmChatView(path, current);
    else this.send('VIEW_CHANGED', { path: null, documentVersion: null, cursor: null, selection: null });
  }
  async sendChatMessage(text: string): Promise<boolean> {
    if (this.chatSending || !text.trim()) return false;
    if (!fitsChatText(text, CHAT_MESSAGE_MAX_CHARACTERS)) {
      this.fail(new Error(CHAT_TEXT_TOO_LONG));
      return false;
    }
    if(this.localeSwitching){this.fail(Error('LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.'));return false;}
    this.chatSending = true;
    const scope = this.getEditorViewScope(), path = this.state.activePath || null;
    const localeGeneration=this.localeGeneration;
    const current = () => this.isChatScopeCurrent(scope, localeGeneration);
    try {
      await this.prepareChatView(path, current);
      if (!current() || this.saves.size || this.state.fileConflict || this.pendingSteps.size) throw new Error('Kontekst uległ zmianie. Pytanie nie zostało wysłane.');
      const messageId = this.send('CHAT_MESSAGE', { text, path, documentVersion: path ? this.documents.get(path)!.version : null,
        selection: path ? this.editorView?.selection ?? null : null });
      clearTimeout(this.chatStartTimer);
      this.chatStartTimer = setTimeout(() => {
        const latest = this.state.chatEntries.at(-1);
        if (!current() || latest?.id !== messageId || latest.analysisError !== undefined || latest.deliveryError !== undefined ||
            this.state.aiStatus !== 'READY') return;
        this.fail(new Error('COACH_CHAT_TIMEOUT: ' + (this.state.locale === 'en'
          ? 'No coach activity after 10 s. Check the connection. The question was not resent.'
          : 'Brak reakcji trenera przez 10 s. Sprawdź połączenie. Nie ponowiono pytania.')));
      }, 10000);
      this.state.chatEntries = [...this.state.chatEntries, { id: messageId, sender: 'STUDENT', message: text, timestamp: Date.now(),locale:this.state.locale }]; this.publish();
      return true;
    } catch (error) { this.fail(error); return false; }
    finally { this.chatSending = false; }
  }
  async respondToProposal(proposalId: string, accepted: boolean) {
    if(accepted && this.localeSwitching){this.fail(Error('LOCALE_SYNC_REQUIRED: Reconnect to synchronize the coach language.'));return;}
    // Repeated/opposite clicks cannot replace an unresolved envelope or consent.
    if (this.proposalDecision) return this.proposalDecision.wait;
    const proposal = this.proposals.get(proposalId); if (!proposal) return;
    if (!this.synced || !this.session || this.ws?.readyState !== 1 || this.stopped) {
      this.fail(new Error('Brak zsynchronizowanej sesji. Nie wysłano decyzji.')); return;
    }
    const messageId = id(), sessionId = this.session.sessionId;
    const raw = JSON.stringify({ protocolVersion: '3.0', messageId, sessionId, clientId: this.clientId, type: 'PROPOSAL_RESPONSE',
      payload: { proposalId, accepted, basedOnWorkspaceVersion: proposal.basedOnWorkspaceVersion } });
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    const decision: ProposalDecision = { messageId, sessionId, clientId: this.clientId, proposalId, accepted, raw, wait, done,
      notice: null, disconnected: false, replayed: false };
    this.proposalDecision = decision; this.decisionDeadline(decision);
    try { this.ws.send(raw); }
    catch { this.unknownDecision(decision, 'Nie potwierdzono wysłania decyzji; wynik nieznany. Połącz ponownie, aby sprawdzić stan.'); }
    return wait;
  }
  private decisionDeadline(decision: ProposalDecision) {
    clearTimeout(decision.timer);
    decision.timer = setTimeout(() => this.unknownDecision(decision,
      'Brak ACK decyzji; wynik nieznany. Nie ponawiaj zgody. Połącz ponownie, aby odczytać wcześniejszy wynik.'), 5000);
  }
  private unknownDecision(decision: ProposalDecision, notice: string) {
    if (this.proposalDecision !== decision || this.stopped) return;
    clearTimeout(decision.timer); decision.timer = undefined;
    decision.notice = notice; decision.done(); this.fail(new Error(notice));
  }
  private reconcileDecision(bundle: BundleSnapshot) {
    const decision = this.proposalDecision;
    if (!decision?.disconnected || decision.replayed || decision.sessionId !== bundle.session.sessionId || decision.clientId !== this.clientId) return;
    // ONLY a fresh authorized snapshot after our new HELLO is eligible. A live
    // proposal might execute again after ledger loss: never replay while present.
    if (bundle.proposals.some(proposal => proposal.proposalId === decision.proposalId)) {
      this.unknownDecision(decision, 'Decyzja nadal ma widoczną propozycję; wynik nieznany. Nie ponowiono operacji. Sprawdź stan i kopie odzyskiwania.'); return;
    }
    // Absent proposal is NOT success. Identical bytes can only read the existing
    // outcome ledger (or fail STALE if missing); no new ID/version/approval.
    decision.replayed = true;
    this.decisionDeadline(decision);
    try { this.ws!.send(decision.raw); }
    catch { this.unknownDecision(decision, 'Nie odczytano wcześniejszego wyniku decyzji; wynik nieznany. Nie ponowiono zgody.'); }
  }
  dismissHintBubble() { this.state.activeHintBubble = null; this.publish(); }
  updateBubblePos(x: number, y: number) { if (this.state.activeHintBubble) this.state.activeHintBubble = { ...this.state.activeHintBubble, posX: x, posY: y }; this.publish(); }
  clearCoachPointer() { this.state.activePointer = null; this.publish(); }
  async run(isTest: boolean) {
    if(this.wiring.runtime.snapshot().pending||this.servicePreparation.snapshot().blocked) return;
    const scope=this.getReportHistoryScope();
    try { await this.flushAll(()=>scope===this.getReportHistoryScope());
      if(!scope || scope!==this.getReportHistoryScope()) throw new Error('Sesja zmieniła się przed uruchomieniem.');
      if(this.session?.writeOwner!=='STUDENT'||this.preparing||this.vetoPending)throw new Error('Uruchomienie oczekuje na rozliczenie bieżącego sterowania. Stop pozostaje dostępny.');
      this.applyRuntimeProject();
      if(!await this.wiring.runtime.run(isTest?'RUN_TESTS':'RUN_MAIN')) this.fail(new Error(this.wiring.runtime.snapshot().error ?? 'Wymagany serwer i profil wykonania V2. Bez wykonania na hoście.'));
    } catch(error) {this.fail(error);}
  }
  private runtimeReadbackGuard(project:ProjectSnapshot,session:Wire.Session,signal:AbortSignal) {
    const generation=this.generation, connection=this.connectionGeneration, seq=this.lastRuntimeEventSeq;
    return () => !signal.aborted && this.synced && !this.stopped && this.generation===generation &&
      this.connectionGeneration===connection && this.lastRuntimeEventSeq===seq &&
      this.project===project && this.session===session;
  }
  async reconcileRuntimeMutation():Promise<boolean> {
    // Select an exact already-retained identity, never rewrite current session authority.
    const [selected]=this.wiring.runtime.retainedMutations();if(!selected)return false;
    return this.resolveMutation(selected);
  }
  private async resolveMutation(selected: Readonly<RuntimeUnconfirmedMutationV2>, confirmSave?: SettingsV2): Promise<boolean> {
    let settledKey:string|undefined;
    let confirmed = false;
    const ok=await this.wiring.runtime.reconcileRetained(selected,async(metadata,signal)=>{
      const key=JSON.stringify([metadata.projectId,metadata.sessionId,metadata.clientId,metadata.requestId]);
      const retained=this.runtimeMutations.get(key),project=this.project,session=this.session;
      if (!retained || !project || !session || !this.matchesRetained(retained, metadata) ||
          project.projectId !== retained.projectId || this.clientId !== metadata.clientId)
        throw new Error('Brak oryginalnego żądania w bieżącym autoryzowanym zakresie. Blokada zachowana.');
      const mutation=structuredClone(retained), current=this.runtimeReadbackGuard(project,session,signal);
      // This read also returns a freshly measured current project. Never replay the original Run or Save.
      const value=await this.http<unknown>('/api/runtime/mutation/reconcile','POST',{mutation},true,signal,confirmSave ? 12000 : measuredProjectReadTimeoutMs);
      if(!current()||!validateMutationOutcomeV2(value)||!sameJSON(value.mutation,mutation)||value.state==='UNKNOWN'||
        value.current.project.projectId!==project.projectId||value.current.project.sessionId!==session.sessionId)
        throw new Error('Odczyt nie rozstrzygnął dokładnego żądania w aktualnej sesji. Blokada zachowana.');
      if (confirmSave && mutation.kind === 'SAVE' && value.state === 'COMMITTED' && value.mutation.kind === 'SAVE') {
        confirmed = mutation.request.sessionId === session.sessionId && sameJSON(mutation.request.settings,confirmSave) &&
          value.current.project.workspaceVersion === mutation.request.expectedWorkspaceVersion + 1 &&
          sameJSON(value.current.project.settings,confirmSave);
      }
      // A definitive authenticated outcome carries a separate coherent CURRENT snapshot, not the retained result.
      // Install only synchronously here; RuntimeClient then checks/applies this same authority before clearing its fence.
      this.wiring.sourceChanged();this.projectState(value.current.project);session.workspaceVersion=value.current.project.workspaceVersion;
      settledKey=key;
      return {project:value.current.project,run:value.current.run};
    });
    if(ok&&settledKey)this.runtimeMutations.delete(settledKey);
    this.publish();return ok && (!confirmSave || confirmed);
  }
  async prepareRuntimeEnvironment(reconcile=false):Promise<boolean> { return this.servicePreparation.perform(reconcile); }
  async stopExecution() { await this.wiring.runtime.stop(); }
  private canReadSettingsProject(before: ProjectSnapshot, expectedVersion: number): boolean {
    if (!this.synced || this.stopped || this.ws?.readyState !== 1) return false;
    const session = this.session;
    if (session?.writeOwner !== 'STUDENT' || !session.cooldownAfterVeto ||
      session.projectId !== before.projectId || session.sessionId !== before.sessionId ||
      session.workspaceVersion !== expectedVersion) return false;
    return !this.preparing && !this.vetoPending && !this.saves.size && !this.pendingSteps.size && !this.state.fileConflict;
  }

  private async refreshSettingsProject(before: ProjectSnapshot, expectedVersion: number) {
    // The session version can advance through a late committed coach step even
    // when the editor correctly dropped rendering after Veto.
    const runtime = this.wiring.runtime.snapshot();
    const allowed = () => this.canReadSettingsProject(before, expectedVersion);
    if (!allowed() || runtime.pending || runtime.reconciliationRequired || before.workspaceVersion >= expectedVersion ||
        expectedVersion !== this.state.workspaceVersion) throw new Error('Stan projektu wymaga synchronizacji. Zachowano formularz.');
    this.settingsMetadataReads++;
    try {
      const stamp = this.maintenanceStamp();
      const generation = this.generation;
      const current = () => allowed() && generation === this.generation && stamp === this.maintenanceStamp();
      const value = await this.http<ProjectV2>('/api/project');
      if (!current() || !validateV2WireShape('Project', value) ||
          !matchesSettingsProject(value, before, expectedVersion) || !matchesSettingsRuntime(value, before) ||
          !this.wiring.runtime.applyProject(value, runtime.run) || !current()) {
        throw new Error('Odczyt projektu nie potwierdził bieżącej sesji i wersji. Zachowano formularz.');
      }
      this.invalidateEditorView();
      if (sameJSON(value.files, before.files)) this.wiring.sourceChanged();
      this.projectState(value);
    } finally { this.settingsMetadataReads--; }
  }

  async saveRuntimeSettings(settings:SettingsV2,expectedWorkspaceVersion:number):Promise<SettingsSaveResultV2> {
    if(this.wiring.runtime.snapshot().pending||this.servicePreparation.snapshot().blocked)return {ok:false,message:'Operacja trwa lub przygotowanie wymaga uzgodnienia. Zachowano formularz.'};
    const scope=this.getReportHistoryScope();
    try {
      await this.flushAll(()=>scope===this.getReportHistoryScope());
      if(!scope || scope!==this.getReportHistoryScope()) throw new Error('Sesja zmieniła się. Zachowano formularz.');
      if(this.project && this.project.workspaceVersion!==this.state.workspaceVersion) {
        await this.refreshSettingsProject(this.project,expectedWorkspaceVersion);
        if(scope!==this.getReportHistoryScope()) throw new Error('Sesja zmieniła się. Zachowano formularz.');
      }
      this.applyRuntimeProject();
      const result=await this.wiring.runtime.saveSettings(settings,expectedWorkspaceVersion);
      if(result.ok) {this.wiring.sourceChanged();this.projectState(result.project);if(this.session)this.session.workspaceVersion=result.project.workspaceVersion;this.applyRuntimeProject();this.publish();}
      return result;
    } catch(error) {return {ok:false,message:error instanceof Error?error.message:String(error)};}
  }
  async finishSession(reason: EndReason) {
    // A second click is NOT permission to repeat an unresolved HTTP mutation.
    const finished = () => this.session?.lifecycle === 'FINISHED';
    if (this.finishStarting || this.finishAttempt || this.stopped || finished()) return;
    const scope = this.getReportHistoryScope();
    const current = () => scope !== null && scope === this.getReportHistoryScope();
    this.finishStarting = true;
    let attempt: FinishAttempt | null = null;
    try {
      if (!scope) throw new Error('Połącz z sesją przed zakończeniem ćwiczenia.');
      await this.flushAll(current);
      if (this.stopped) return;
      if (!current()) throw new Error('Sesja zmieniła się przed zakończeniem ćwiczenia.');
      if (finished()) return;
      const body = this.commandBody({ reason, expectedWorkspaceVersion: this.state.workspaceVersion });
      attempt = { ...body, reason, expectedWorkspaceVersion: this.state.workspaceVersion,
        unknown: false, replaced: false, notice: null,
        previousError: this.state.connectionError === this.proposalDecision?.notice ? null : this.state.connectionError,
        observedReport: null, reading: false, readAgain: false };
      this.finishAttempt = attempt;
      const report = await this.http<Wire.Report>('/api/session/finish', 'POST', body);
      if (this.finishAttempt !== attempt || this.stopped) return;
      if (attempt.replaced || !this.finishReportMatches(attempt, report)) { this.unknownFinish(attempt); return; }
      this.state.report = mapReport(this.latestFinishReport(attempt, report));
      this.publishFinishedSession();
    } catch (error) {
      this.handleFinishError(attempt, error);
    } finally { this.finishStarting = false; }
  }

  private publishFinishedSession() {
    this.finishAttempt = null;
    this.publish();
    void this.refreshSnapshots();
  }

  private handleFinishError(attempt: FinishAttempt | null, error: unknown) {
    if (this.stopped || (attempt && this.finishAttempt !== attempt)) return;
    if (attempt && (!(error instanceof HttpRejectedError) || error.ambiguous)) {
      const cause = error instanceof HttpRejectedError ? error.message
        : error instanceof HttpDeadlineError ? 'Brak odpowiedzi serwera (5 s).' : 'Nie odebrano poprawnej odpowiedzi serwera.';
      this.unknownFinish(attempt, cause);
      return;
    }
    if (attempt) this.finishAttempt = null;
    this.fail(error);
  }

  private unknownFinish(attempt: FinishAttempt, cause = 'Nie potwierdzono odpowiedzi serwera.') {
    attempt.unknown = true;
    attempt.notice = attempt.replaced
      ? `SESSION_REPLACED: Wynik zakończenia poprzedniej sesji ${attempt.sessionId} jest nieznany. Nie ponowiono operacji.`
      : `${cause} Wynik zakończenia jest nieznany; trwa sprawdzanie stanu, bez ponawiania operacji (${attempt.requestId}).`;
    if (!this.proposalDecision?.notice && !this.decisionResultError && this.state.connectionError === attempt.previousError) this.fail(new Error(attempt.notice));
    else this.publish();
    void this.reconcileFinish();
  }
  private replaceFinishSession(sessionId: string) {
    const attempt = this.finishAttempt;
    if (!attempt || attempt.sessionId === sessionId || attempt.replaced) return;
    attempt.replaced = true;
    if (attempt.unknown) {
      const ownNotice = this.state.connectionError === attempt.notice;
      attempt.notice = `SESSION_REPLACED: Wynik zakończenia poprzedniej sesji ${attempt.sessionId} jest nieznany. Nie ponowiono operacji.`;
      if (ownNotice) this.fail(new Error(attempt.notice));
    }
  }
  private finishReportMatches(attempt: FinishAttempt, report: Wire.Report) {
    return report.sessionId === attempt.sessionId && report.sourceWorkspaceVersion === attempt.expectedWorkspaceVersion
      && report.reason === attempt.reason && !!report.reportId && !!report.snapshotId;
  }
  private latestFinishReport(attempt: FinishAttempt, report: Wire.Report) {
    const observed = attempt.observedReport;
    // Generation can complete while an older PENDING HTTP response is in flight.
    return report.status === 'PENDING' && observed?.reportId === report.reportId
      && observed.snapshotId === report.snapshotId && observed.status !== 'PENDING' ? observed : report;
  }
  private observeFinishReport(report: Wire.Report) {
    const attempt = this.finishAttempt;
    if (!attempt || attempt.replaced || !this.finishReportMatches(attempt, report)) return;
    attempt.observedReport = report; void this.reconcileFinish();
  }

  private isCurrentFinishAttempt(attempt: FinishAttempt): boolean {
    return this.finishAttempt === attempt && !this.stopped && this.synced && !attempt.replaced &&
      this.session?.sessionId === attempt.sessionId;
  }

  private confirmsFinishedSession(attempt: FinishAttempt, report: Wire.Report, session: Wire.Session): boolean {
    const observed = attempt.observedReport;
    return this.isCurrentFinishAttempt(attempt) && session.sessionId === attempt.sessionId &&
      session.lifecycle === 'FINISHED' && session.workspaceVersion === report.sourceWorkspaceVersion &&
      observed !== null && this.finishReportMatches(attempt, report) &&
      report.reportId === observed.reportId && report.snapshotId === observed.snapshotId;
  }

  private async reconcileFinish() {
    const attempt = this.finishAttempt;
    if (!attempt?.unknown || !this.isCurrentFinishAttempt(attempt)) return;
    if (attempt.reading) { attempt.readAgain = true; return; }
    attempt.reading = true;
    try {
      // Read-only, authenticated reconciliation. 404 before durable capture is
      // absence of evidence, NOT proof of failure and never permission to POST.
      const report = await this.http<Wire.Report>(`/api/session/report?sessionId=${encodeURIComponent(attempt.sessionId)}`);
      const session = await this.http<Wire.Session>('/api/session');
      if (!this.confirmsFinishedSession(attempt, report, session)) return;
      this.state.report = mapReport(this.latestFinishReport(attempt, report));
      this.sessionState(session);
      if (this.decisionResultError === attempt.notice) this.decisionResultError = null;
      if (this.state.connectionError === attempt.notice) this.state.connectionError = this.proposalDecision?.notice ?? this.decisionResultError ?? attempt.previousError;
      this.publishFinishedSession();
    } catch { /* Keep UNKNOWN; a later report/state/authorized snapshot may retry GET only. */ }
    finally {
      attempt.reading = false;
      if (attempt.readAgain) { attempt.readAgain = false; void this.reconcileFinish(); }
    }
  }
  // Read-only history is deliberately outside state.report and finish reconciliation.
  getReportHistoryScope(): string | null {
    return this.synced && !this.stopped && this.project && this.session
      ? JSON.stringify([this.project.projectId, this.session.sessionId, this.generation]) : null;
  }
  private historyGuard() {
    const scope = this.getReportHistoryScope();
    if (!scope) throw new Error('Połącz z projektem, aby odczytać poprzednie raporty.');
    return () => {
      if (scope !== this.getReportHistoryScope()) throw new Error('Projekt lub sesja uległy zmianie. Odśwież listę raportów.');
    };
  }
  async listReports(): Promise<ReportSummary[]> {
    const guard = this.historyGuard();
    const result = await this.http<{ reports: ReportSummary[] }>('/api/session/reports');
    guard();
    return result.reports;
  }
  async readReport(sessionId: string) {
    const guard = this.historyGuard();
    if (!sessionId.trim()) throw new Error('Wybierz sesję raportu.');
    const report = await this.http<Wire.Report>(`/api/session/report?sessionId=${encodeURIComponent(sessionId)}`);
    guard();
    if (report.sessionId !== sessionId) throw new Error('Odpowiedź dotyczy innej sesji raportu.');
    return mapReport(report);
  }
  async retryReport() {
    const scope = this.getReportHistoryScope();
    if (!scope) { this.fail(new Error('Połącz z sesją przed ponowieniem generowania raportu.')); return; }
    const before = this.state.report;
    const current = () => scope === this.getReportHistoryScope();
    try {
      const report = await this.http<Wire.Report>('/api/session/report/retry', 'POST', this.commandBody());
      if (!current() || this.state.report !== before) return;
      if (report.sessionId !== this.session?.sessionId) throw new Error('Odpowiedź dotyczy innej sesji raportu.');
      this.state.report = mapReport(report);
      this.publish();
    } catch (error) {
      if (current()) this.fail(error);
    }
  }
  private updatedRuntimeSettings(settings: ProjectSettings): SettingsV2 {
    // Explicit V2 only. No legacy/mixed executable fields ever reach settings persistence.
    const base = this.state.projectSettings.runtimeSettings;
    if (!base) throw new Error('LEGACY_RUN_PROFILE_REQUIRES_MIGRATION. Zachowano oryginalne ustawienia; przygotuj jawny plik V2.');
    return { ...base, aiConsent: settings.aiConsent, taskMode: settings.taskMode,
      taskFilePath: settings.taskFilePath || null, reviewNotesPath: settings.reviewNotesPath,
      contextPatterns: settings.contextPatterns ?? base.contextPatterns };
  }
  async updateProjectSettings(settings: ProjectSettings) {
    const scope = this.getReportHistoryScope();
    if (!scope) return false;
    const current = () => scope === this.getReportHistoryScope();
    try {
      const wireSettings = this.updatedRuntimeSettings(settings);
      const version = this.state.workspaceVersion;
      const mayConfirm = !this.wiring.runtime.snapshot().reconciliationRequired;
      const result=await this.saveRuntimeSettings(wireSettings,version);
      if (!current()) return false;
      if (!result.ok) {
        // A dropped PUT response can follow a durable commit. Read that exact
        // request once, without resending the mutation or trusting an old snapshot.
        const pending = mayConfirm && this.wiring.runtime.retainedMutations().find(m =>
          m.kind === 'SAVE' && m.sessionId === this.session?.sessionId && m.expectedWorkspaceVersion === version);
        if (!pending || !await this.resolveMutation(pending,wireSettings) || !current()) {
          if (current()) this.fail(new Error('SETTINGS_UNCONFIRMED: ' + result.message));
          return false;
        }
      }
      const saved = wireSettings;
      if (this.state.connectionError?.startsWith('SETTINGS_UNCONFIRMED: ')) this.state.connectionError = null;
      const stillSaved = () => current() && sameJSON(this.state.projectSettings.runtimeSettings, saved);
      if (!stillSaved()) return false;
      if (saved.taskFilePath) {
        try { await this.loadFile(saved.taskFilePath); }
        catch (error) {
          if (!stillSaved()) return false;
          const activePath = this.state.activePath;
          const activeError = activePath !== saved.taskFilePath ? this.loadErrors.get(activePath) : undefined;
          this.fail(new Error(`${activeError ? `Nie można odczytać ${activePath}: ${activeError}\n` : ''}Ustawienia zapisano, ale plik zadania jest niedostępny: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
      return stillSaved();
    } catch (error) { if (current()) this.fail(error); return false; }
  }
  async refreshSnapshots() {
    if (!this.project || this.stopped) return;
    const projectId = this.project.projectId, generation = this.generation, request = ++this.snapshotsRequest;
    const current = () => !this.stopped && this.project?.projectId === projectId
      && this.generation === generation && this.snapshotsRequest === request;
    try {
      const snapshots = await this.http<Wire.Snapshot[]>('/api/snapshots');
      if (!current() || snapshots.some(s => s.projectId !== projectId)) return;
      this.state.snapshots = snapshots.map(s => ({ id: s.snapshotId, label: s.label, timestamp: Date.parse(s.createdAt), files: s.paths.map(path => ({ path, content: '' })) }));
      this.state.snapshotsError = null; this.publish();
    } catch (error) {
      if (!current()) return;
      this.state.snapshotsError = error instanceof Error ? error.message : String(error); this.publish();
    }
  }
  restoreSnapshotById(snapshotId: string) { this.safeSend('PROPOSAL_REQUEST', { kind: 'RESTORE_SNAPSHOT', snapshotId }); }

  private async recreateDeletedDraft(path: string, save: Save) {
    const scope = this.saveScope();
    if (!scope) return;
    const current = () => !this.stopped && sameJSON(scope, this.saveScope());
    try {
      const project = await this.http<ProjectSnapshot>('/api/file', 'POST', this.commandBody({
        operation: 'CREATE', path, newPath: null, content: save.draft.content, baseVersion: null, controlEpoch: scope.controlEpoch,
      }));
      if (!current()) return;
      if (project.projectId !== scope.projectId || project.sessionId !== scope.sessionId)
        throw new Error('Odpowiedź operacji na pliku dotyczy innej sesji.');
      if (project.workspaceVersion >= this.state.workspaceVersion) {
        this.projectState(project);
        this.publish();
      }
      await this.readRecreatedFile(path, current);
    } catch (error) {
      // The WebSocket may already have confirmed these bytes and released this draft.
      if (current() && this.saves.get(path) === save) this.fail(error);
    }
  }

  private async readRecreatedFile(path: string, current: () => boolean) {
    const listed = () => this.project?.files.find(file => file.path === path && file.kind === 'FILE');
    const entry = listed();
    if (!current() || typeof entry?.version !== 'number' || this.documents.has(path)) return;
    const stillListed = () => current() && listed() === entry;
    try { await this.loadFile(path, false, { version: entry.version, current: stillListed }); }
    catch (error) { if (stillListed()) throw error; }
  }

  async resolveConflict(choice: 'KEEP_LOCAL' | 'LOAD_DISK') {
    const conflict = this.state.fileConflict; if (!conflict) return;
    const save = this.saves.get(conflict.path), doc = this.documents.get(conflict.path); if (!save || (!doc && !conflict.diskDeleted)) return;
    if (save.flight) { this.fail(new Error('Najpierw poczekaj na ACK lub połącz ponownie.')); return; }
    const entry = this.project?.files.find(file => file.path === conflict.path);
    // An authenticated file GET can be newer than Project.files (e.g. a committed
    // late coach step). Metadata is a lower bound, never grounds to use older bytes.
    if (conflict.diskDeleted ? !!doc || !!entry : !this.currentConflictDocument(doc) || doc.content !== conflict.diskContent) {
      this.state.fileConflict = null;
      this.fail(new Error('Brak potwierdzonej bieżącej treści pliku. Draft zachowany; połącz ponownie, aby odczytać stan.')); return;
    }
    // Keep a separate recovery copy for either explicit resolution; local and disk versions remain inspectable.
    try { this.storage?.setItem(`${this.key()}:conflict:${conflict.path}:${Date.now()}`, JSON.stringify(conflict)); }
    catch { this.state.storageError = 'Nie można zachować kopii konfliktu. Skopiuj obie wersje przed rozstrzygnięciem.'; this.publish(); return; }
    if (conflict.diskDeleted) {
      if (choice === 'KEEP_LOCAL') return this.recreateDeletedDraft(conflict.path, save);
      clearTimeout(save.timer); this.saves.delete(conflict.path); this.state.activePath = '';
      this.state.fileConflict = null; this.projectState(this.project!); this.persist(); this.publish(); return;
    }
    if (choice === 'KEEP_LOCAL') { save.conflict = false; save.draft.baseVersion = doc!.version; this.schedule(conflict.path); }
    else { clearTimeout(save.timer); this.saves.delete(conflict.path); }
    this.state.fileConflict = null; this.projectState(this.project!); this.persist();
    const file = this.state.files.find(f => f.path === conflict.path); if (file) this.emit('file', { ...file, isExternalOrSnapshot: choice === 'LOAD_DISK' });
    this.publish();
  }
}
