import type { ServicePreparationState } from './ServicePreparationV2';
import type { ExecutionView, ProjectV2, RunKind, RunProfileV2, RunRequestV2, RunV2, SettingsV2, TaskEntry, TaskField, TaskFieldKey, UpdateSettingsRequestV2 } from '../shared/runtime-v2';
import { TASK_FIELD_KEYS } from '../shared/runtime-v2';
import { validateExecutionView, validateLanguageView, validateRunRequestV2, validateRunV2, validateSettingsV2, validateUpdateSettingsRequestV2, validateV2WireShape } from '../shared/validation-v2';

export interface RuntimeAuthorityV2 {
  projectId: string; sessionId: string; clientId: string; connectionGeneration: string;
  /** Production caller supplies the existing session epoch; local legacy callers may omit it. */
  controlEpoch?: number;
  workspaceVersion: number; configurationGeneration: string; connected: boolean; canExecute: boolean; canSaveSettings: boolean;
}
export interface RuntimeClientV2Dependencies {
  current(): Readonly<RuntimeAuthorityV2> | null;
  requestId(): string;
  maintenanceBlocked?(): boolean;
  /** Cleanup notification only, after validated acceptance and exact unresolved-entry removal.
   * Detached immutable metadata; never a new authority or HTTP-success shortcut. */
  confirmedMutation?(metadata: Readonly<RuntimeUnconfirmedMutationV2>): void;
  /** Existing authenticated HTTP caller wrappers. No alternate persistence/socket/host fallback. */
  http: {
    run(body: RunRequestV2, signal: AbortSignal): Promise<unknown>;
    stop(runId: string, body: { requestId: string; clientId: string; sessionId: string }, signal: AbortSignal): Promise<unknown>;
    saveSettings(body: UpdateSettingsRequestV2, signal: AbortSignal): Promise<unknown>; // returns ProjectV2
  };
}
/** Local authority contract, NOT a new wire DTO. The read wrapper must reconcile this exact
 * mutation to a definitive outcome on the authenticated server before returning its snapshot.
 * A cached Project/readiness event or a read while that request may still commit is insufficient. */
export interface RuntimeUnconfirmedMutationV2 {
  kind: 'RUN' | 'SAVE'; requestId: string; projectId: string; sessionId: string; clientId: string; expectedWorkspaceVersion: number;
}
export interface RuntimeClientV2State {
  maintenance?: ServicePreparationState;
  project: ProjectV2 | null; execution: ExecutionView | null; run: RunV2 | null; pending: 'RUN' | 'STOP' | 'SAVE' | null; error: string | null; reconciliationRequired: boolean;
}
export type SettingsSaveResultV2 = { ok: true; project: ProjectV2 } | { ok: false; message: string };
const clone = <T,>(v: T): T => structuredClone(v);
const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
// EXTERNAL_FILE_SYNC can append a changed file while the SAVE response is
// sorted by the server's locale. Path, kind and version must still match exactly.
function sameInventory(before: ProjectV2['files'], after: ProjectV2['files']): boolean {
  if (before.length !== after.length) return false;
  const remaining = new Map(before.map(file => [file.path, file]));
  return remaining.size === before.length &&
    after.every(file => equal(remaining.get(file.path), file) && remaining.delete(file.path));
}
const busyRun = (run: RunV2 | null) => run && ['QUEUED','RUNNING','STOPPING','PROCESS_STOP_UNCONFIRMED'].includes(run.status);
function validProject(value: unknown): value is ProjectV2 {
  if (!validateV2WireShape('Project', value)) return false;
  const project = value as ProjectV2;
  return validateSettingsV2(project.settings) && validateExecutionView(project.capabilities.execution) && validateLanguageView(project.capabilities.language) && project.capabilities.language.projectId === project.projectId &&
    project.capabilities.language.configurationGeneration === project.capabilities.execution.runtime.configurationGeneration &&
    (project.capabilities.execution.runtime.profileId === null || project.capabilities.language.profileId === project.capabilities.execution.runtime.profileId);
}
export class RuntimeClientV2 {
  private state: RuntimeClientV2State = { project: null, execution: null, run: null, pending: null, error: null, reconciliationRequired: false };
  private listeners = new Set<() => void>();
  private operation: AbortController | null = null;
  /** One dispatched RUN may observe its OWN newer states before the HTTP acceptance.
   * This is local correlation under existing singleflight, never wire/process authority. */
  private pendingRun: { operation: AbortController; request: RunRequestV2; authority: RuntimeAuthorityV2;
    project: ProjectV2; previousRunId: string | null; runId: string | null;
    valid: boolean; observedRevision: number } | null = null;
  /** Only the original HTTP promise can confirm this SAVE. A matching publication may
   * advance local currentness, but cannot settle UNKNOWN or authorize another mutation. */
  private pendingSave: { operation: AbortController; request: UpdateSettingsRequestV2; authority: RuntimeAuthorityV2;
    project: ProjectV2 | null; run: RunV2 | null; valid: boolean; observedRevision: number } | null = null;
  private revision = 0;
  private disposed = false;
  private bound: RuntimeAuthorityV2 | null = null;
  // Reconnect/invalidate is not evidence that a dispatched mutation did not happen.
  private unresolved = new Map<string, { mutation: RuntimeUnconfirmedMutationV2; inFlight: boolean }>();
  private scope(a: Pick<RuntimeAuthorityV2, 'projectId' | 'sessionId' | 'clientId'>): string { return JSON.stringify([a.projectId, a.sessionId, a.clientId]); }
  private requiresReconciliation(): boolean {
    const a = this.dependencies.current();
    return !!a && [...this.unresolved.values()].some(e=>e.mutation.projectId===a.projectId&&e.mutation.clientId===a.clientId);
  }
  constructor(private readonly dependencies: RuntimeClientV2Dependencies) {}
  snapshot(): RuntimeClientV2State { return { ...clone(this.state), reconciliationRequired: this.requiresReconciliation() }; }
  operationStatus() {
    const { pending, run } = this.state;
    return {
      pending,
      reconciliationRequired: this.requiresReconciliation(),
      activeRun: !!busyRun(run),
      run: run ? { runId: run.runId, status: run.status } : null,
    };
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private publish() { for (const listener of this.listeners) listener(); }
  /** Admission for legacy/mixed/unknown raw settings: read-only readiness is still available.
   * The caller supplies the authenticated project's shared ExecutionView, not guessed V2 settings.
   * Run stays disabled until a real V2 project arrives; explicit human migration uses saveSettings. */
  applyExecution(value: unknown): boolean {
    const a = this.dependencies.current();
    if (this.disposed || busyRun(this.state.run) || !a || !validateExecutionView(value) || value.runtime.configurationGeneration !== a.configurationGeneration) return false;
    if (this.pendingSave) this.pendingSave.valid = false;
    this.bound = clone(a); this.revision++;
    this.state = { ...this.state, project: null, execution: clone(value), run: null, error: null };
    this.publish(); return true;
  }
  private projectMatches(project: ProjectV2, authority: RuntimeAuthorityV2, run: unknown): run is RunV2 | null {
    const {runtime}=project.capabilities.execution;
    if (project.projectId !== authority.projectId || project.sessionId !== authority.sessionId ||
        project.workspaceVersion !== authority.workspaceVersion || runtime.configurationGeneration !== authority.configurationGeneration) return false;
    return run === null || (validateRunV2(run) && run.configurationGeneration === authority.configurationGeneration &&
      run.profileId === runtime.profileId && run.workspaceVersionAtStart <= project.workspaceVersion);
  }
  /** From the existing authoritative snapshot/event dispatcher, never unversioned completion replies. */
  applyProject(value: unknown, run: unknown = null): boolean {
    const a = this.dependencies.current();
    if (this.disposed || !a || !validProject(value) || !this.projectMatches(value,a,run)) return false;
    this.revision++;
    this.observePending(value,run,a);
    this.bound = clone(a);
    this.state = { ...this.state, project: clone(value), execution: clone(value.capabilities.execution), run: clone(run), error: null };
    this.publish(); return true;
  }
  private observePending(value: ProjectV2, run: RunV2 | null, a: RuntimeAuthorityV2) {
    const pending = this.pendingRun;
    if (pending && pending.operation === this.operation) {
      const own = this.matchesPendingRunProject(value, pending) && equal(a, pending.authority) && run !== null &&
        this.matchesPendingRun(run, pending);
      // A later matching event cannot erase an intervening unrelated observation.
      pending.valid &&= own;
      if (own) { pending.runId = run!.runId; pending.observedRevision = this.revision; }
    }
    const save = this.pendingSave;
    if (save && save.operation === this.operation) {
      // Poison permanently on an intervening unrelated observation, even if a later
      // snapshot resembles our saved settings. Readiness-only updates remain read-only.
      const own = this.matchesPendingSaveProject(value, save) && this.saveAuthorityCurrent(save, a) && equal(run, save.run);
      save.valid &&= own;
      if (own) save.observedRevision = this.revision;
    }
  }
  invalidate(): void {
    this.operation?.abort(); this.operation = null; this.pendingRun = null; this.pendingSave = null; this.bound = null; this.revision++;
    this.state = { project: null, execution: null, run: null, pending: null, error: null, reconciliationRequired: false }; this.publish();
  }
  private matchesPendingRun(run: RunV2, pending: NonNullable<RuntimeClientV2['pendingRun']>): boolean {
    return run.runId !== pending.previousRunId && (pending.runId === null || run.runId === pending.runId) &&
      run.mode === pending.request.mode && run.configurationGeneration === pending.request.configurationGeneration &&
      run.profileId === pending.project.capabilities.execution.runtime.profileId &&
      run.workspaceVersionAtStart === pending.request.expectedWorkspaceVersion;
  }
  private matchesPendingRunProject(value: ProjectV2 | null, pending: NonNullable<RuntimeClientV2['pendingRun']>): boolean {
    if (!value) return false;
    // TESTS readiness is a derived probe result: it can change while either own
    // MAIN or TESTS is being admitted. Both callers still require the exact own
    // Run and unchanged authority; this comparison never settles a dispatch.
    // MAIN readiness and every other field (including future fields) stay exact.
    const tests = pending.project.capabilities.execution.modes.RUN_TESTS;
    const current = value.capabilities.execution.modes.RUN_TESTS;
    if (!equal(current, tests)) {
      // Normalize only the derived states emitted by our probe. An unrelated
      // execution failure is a real intervening observation, even for this Run.
      const derived = (mode: typeof tests) => mode.canRun ? mode.problem === null :
        mode.problem?.retryable === true &&
        ['PREPARE_REQUIRED', 'RUNTIME_READINESS_PENDING'].includes(mode.problem.code);
      if (!derived(tests) || !derived(current)) return false;
    }
    const observed: ProjectV2 = { ...value, capabilities: { ...value.capabilities,
      execution: { ...value.capabilities.execution, modes: { ...value.capabilities.execution.modes,
        RUN_TESTS: { ...value.capabilities.execution.modes.RUN_TESTS,
          canRun: tests.canRun, problem: tests.problem } } } } };
    return equal(observed, pending.project);
  }
  private ownsPendingRunObservation(operation: AbortController): boolean {
    const pending = this.pendingRun;
    return !!pending && pending.operation === operation && pending.valid && pending.runId !== null &&
      pending.observedRevision === this.revision && equal(this.dependencies.current(), pending.authority) &&
      this.matchesPendingRunProject(this.state.project, pending) && !!this.state.run && this.matchesPendingRun(this.state.run, pending);
  }
  private saveAuthorityCurrent(pending: NonNullable<RuntimeClientV2['pendingSave']>, current: RuntimeAuthorityV2): boolean {
    return equal({...pending.authority,workspaceVersion:current.workspaceVersion},current) &&
      (current.workspaceVersion === pending.request.expectedWorkspaceVersion || current.workspaceVersion === pending.request.expectedWorkspaceVersion + 1);
  }
  private matchesPendingSaveProject(value: ProjectV2, pending: NonNullable<RuntimeClientV2['pendingSave']>): boolean {
    const before = pending.project;
    return value.projectId === pending.authority.projectId && value.sessionId === pending.authority.sessionId &&
      value.workspaceVersion === pending.request.expectedWorkspaceVersion + 1 && equal(value.settings, pending.request.settings) &&
      value.capabilities.execution.runtime.configurationGeneration === pending.authority.configurationGeneration &&
      (!before || value.rootPath === before.rootPath && sameInventory(before.files, value.files) &&
        value.capabilities.execution.runtime.profileId === before.capabilities.execution.runtime.profileId &&
        value.capabilities.language.providerGeneration === before.capabilities.language.providerGeneration);
  }
  private ownsPendingSaveResponse(operation: AbortController, value: unknown): boolean {
    const pending = this.pendingSave, current = this.dependencies.current();
    return !!pending && pending.operation === operation && pending.valid && !!current &&
      // Never introduce a version-currentness exception for a caller that cannot expose
      // the already-existing Veto/control epoch. Its original strict path stays intact.
      Number.isSafeInteger(pending.authority.controlEpoch) &&
      validProject(value) && this.matchesPendingSaveProject(value, pending) && this.saveAuthorityCurrent(pending, current) &&
      pending.observedRevision === this.revision && equal(this.state.run, pending.run) &&
      // No observation at all is allowed too: SESSION_STATE can publish only the new
      // version before HTTP. The exact original response proves the sole +1 commit.
      (equal(this.state.project, pending.project) || !!this.state.project && this.matchesPendingSaveProject(this.state.project, pending));
  }
  private authority(): RuntimeAuthorityV2 {
    const a = this.dependencies.current(), bound = this.bound;
    if (this.disposed || !a?.connected || !bound || !this.state.execution ||
      (['projectId','sessionId','clientId','connectionGeneration','workspaceVersion','configurationGeneration'] as const).some(k => a[k] !== bound[k]) ||
      a.configurationGeneration !== this.state.execution.runtime.configurationGeneration)
      throw new Error('Sesja nieaktualna lub offline. Odśwież połączenie; edycja ręczna pozostaje dostępna.');
    return clone(a);
  }
  /** Starts a NEW, authenticated authoritative read AFTER the mutation has settled locally.
   * The wrapper receives the exact request identity and must establish its definitive server
   * outcome (including no later commit) before returning ProjectV2 + current RunV2|null.
   * Never wrap a pre-existing Promise, cached snapshot, readiness or receipt-presence check.
   * No retry, fabricated Run/ABORTED, or caller-provided boolean can clear this fence.
   * When such a backend read is unavailable, keep the fence; ordinary editor use is unaffected. */
  async reconcile(read: (mutation: Readonly<RuntimeUnconfirmedMutationV2>, signal: AbortSignal) => Promise<{ project: unknown; run: unknown }>): Promise<boolean> {
    const a = this.dependencies.current();
    if (this.disposed || this.operation || !a?.connected) return false;
    const authority = clone(a), key = this.scope(a), unresolved = this.unresolved.get(key);
    if (!unresolved || unresolved.inFlight) return false;
    return this.reconcileSelected(key,unresolved,authority,read);
  }
  /** Explicit selection only. Generic reconcile() deliberately remains CURRENT-session-only.
   * Full original wire requests stay private in the authenticated caller, never reconstructed here. */
  retainedMutations(): readonly Readonly<RuntimeUnconfirmedMutationV2>[] {
    const a=this.dependencies.current();
    if(this.disposed||!a)return [];
    return [...this.unresolved.values()].filter(e=>!e.inFlight&&e.mutation.projectId===a.projectId&&e.mutation.clientId===a.clientId).map(e=>clone(e.mutation));
  }
  async reconcileRetained(selection: Readonly<RuntimeUnconfirmedMutationV2>,
    read:(mutation:Readonly<RuntimeUnconfirmedMutationV2>,signal:AbortSignal)=>Promise<{project:unknown;run:unknown}>):Promise<boolean> {
    const a=this.dependencies.current();
    if(this.disposed||this.operation||!a?.connected||selection.projectId!==a.projectId||selection.clientId!==a.clientId)return false;
    const key=this.scope(selection),unresolved=this.unresolved.get(key);
    if(!unresolved||unresolved.inFlight||!equal(selection,unresolved.mutation))return false;
    return this.reconcileSelected(key,unresolved,clone(a),read);
  }
  private async reconcileSelected(key:string,unresolved:{mutation:RuntimeUnconfirmedMutationV2;inFlight:boolean},authority:RuntimeAuthorityV2,
    read:(mutation:Readonly<RuntimeUnconfirmedMutationV2>,signal:AbortSignal)=>Promise<{project:unknown;run:unknown}>):Promise<boolean> {
    const operation = new AbortController(), revision = this.revision;
    this.operation = operation;
    try {
      const value = await read(clone(unresolved.mutation), operation.signal), current = this.dependencies.current();
      if (this.disposed || operation.signal.aborted || this.operation !== operation || revision !== this.revision ||
        this.unresolved.get(key) !== unresolved || !current?.connected ||
        (['projectId','sessionId','clientId','connectionGeneration'] as const).some(k => authority[k] !== current[k]) ||
        !value || !Object.hasOwn(value, 'run') || value.run === undefined || !this.applyProject(value.project, value.run))
        throw new Error('Odczyt nie rozstrzygnął niepotwierdzonej operacji. Zachowano blokadę ponowienia i formularz.');
      this.unresolved.delete(key); this.state.error = null;
      return true;
    } catch (error) {
      if (this.operation === operation) this.state.error = error instanceof Error ? error.message : 'Nie potwierdzono odczytu stanu operacji.';
      return false;
    } finally {
      if (this.operation === operation) this.operation = null;
      this.publish();
    }
  }
  private responseCurrent(kind: RuntimeClientV2State['pending'], operation: AbortController, revision: number,
    authority: RuntimeAuthorityV2, value: unknown): boolean {
    if (operation.signal.aborted || this.operation !== operation) return false;
    if (kind === 'SAVE' && this.ownsPendingSaveResponse(operation,value)) return true;
    if (revision !== this.revision && !(kind === 'RUN' && this.ownsPendingRunObservation(operation))) return false;
    return equal(authority,this.dependencies.current());
  }
  private async perform<T>(kind: RuntimeClientV2State['pending'], action: (a: RuntimeAuthorityV2, signal: AbortSignal, dispatched: (requestId: string) => void) => Promise<T>,
    accept: (value: T, a: RuntimeAuthorityV2) => void): Promise<boolean> {
    if (this.operation || this.disposed) return false;
    if (kind !== 'STOP' && this.dependencies.maintenanceBlocked?.()) {
      this.state.error = 'Przygotowanie trwa lub jego wynik wymaga sprawdzenia. Ręczna edycja i Stop pozostają dostępne.';
      this.publish(); return false;
    }
    if (kind !== 'STOP' && this.requiresReconciliation()) {
      this.state.error = 'Wynik poprzedniej operacji jest nieznany. Wymagany autoryzowany odczyt jej rozstrzygnięcia przed nowym Run lub zapisem. Zachowano formularz; edycja ręczna pozostaje dostępna.';
      this.publish(); return false;
    }
    const operation = new AbortController(); this.operation = operation;
    const revision = this.revision;
    const dispatch: { sent?: { key: string; entry: { mutation: RuntimeUnconfirmedMutationV2; inFlight: boolean } } } = {};
    try {
      const a = this.authority(); this.state.pending = kind; this.state.error = null; this.publish();
      const value = await action(a, operation.signal, requestId => {
        if (kind !== 'RUN' && kind !== 'SAVE') return;
        const key = this.scope(a), entry = { mutation: { kind, requestId, projectId: a.projectId, sessionId: a.sessionId, clientId: a.clientId, expectedWorkspaceVersion: a.workspaceVersion }, inFlight: true };
        this.unresolved.set(key, entry); dispatch.sent = { key, entry };
      });
      if (!this.responseCurrent(kind,operation,revision,a,value))
        throw new Error('Odpowiedź dotyczy nieaktualnej sesji lub wersji. Odśwież stan; zachowano wpisane ustawienia.');
      accept(value, a);
      if (dispatch.sent && this.unresolved.get(dispatch.sent.key) === dispatch.sent.entry) {
        this.unresolved.delete(dispatch.sent.key);
        // The operation remains singleflight during this cleanup. Notification failure
        // cannot turn an already validated definitive success back into UNKNOWN.
        try { this.dependencies.confirmedMutation?.(Object.freeze(clone(dispatch.sent.entry.mutation))); } catch { /* Cleanup only. */ }
      }
      return true;
    } catch (error) {
      if (this.operation === operation) this.state.error = error instanceof Error ? error.message : 'Operacja niepotwierdzona. Odśwież stan przed ponowieniem.';
      return false;
    } finally {
      if (dispatch.sent) dispatch.sent.entry.inFlight = false;
      if (this.pendingRun?.operation === operation) this.pendingRun = null;
      if (this.pendingSave?.operation === operation) this.pendingSave = null;
      if (this.operation === operation) { this.operation = null; this.state.pending = null; }
      this.publish();
    }
  }
  async run(mode: RunKind): Promise<boolean> {
    let admission: RuntimeClientV2['pendingRun'] = null;
    return this.perform('RUN', async (a, signal, dispatched) => {
      const project = this.state.project;
      if (!project) throw new Error('LEGACY_RUN_PROFILE_REQUIRES_MIGRATION. Przygotuj i zapisz jawne ustawienia V2; ręczna edycja pozostaje dostępna.');
      const readiness = project.capabilities.execution.modes[mode];
      if (!a.canExecute || !readiness?.canRun || !project.settings.runProfiles.some(p => p.kind === mode) || busyRun(this.state.run))
        throw new Error(readiness?.problem ? `${readiness.problem.message} ${readiness.problem.recovery}` : 'Uruchomienie niedostępne. Sprawdź ustawienia i stan bieżącego wykonania.');
      const body = { requestId: this.dependencies.requestId(), clientId: a.clientId, sessionId: a.sessionId,
        expectedWorkspaceVersion: a.workspaceVersion, mode, configurationGeneration: a.configurationGeneration };
      if (!validateRunRequestV2(body)) throw new Error('Niepoprawne żądanie wykonania.');
      dispatched(body.requestId);
      admission = { operation: this.operation!, request: clone(body), authority: clone(a), project: clone(project),
        previousRunId: this.state.run?.runId ?? null, runId: null, valid: true, observedRevision: this.revision };
      this.pendingRun = admission;
      return this.dependencies.http.run(body, signal);
    }, (value, a) => {
      if (!validateRunV2(value) || value.mode !== mode || value.configurationGeneration !== a.configurationGeneration ||
        value.profileId !== this.state.project!.capabilities.execution.runtime.profileId || value.workspaceVersionAtStart !== a.workspaceVersion)
        throw new Error('Odrzucono niezgodną odpowiedź wykonania. Odśwież stan przed ponowieniem.');
      if (!admission || !admission.valid || (admission.runId !== null && !this.matchesPendingRun(value, admission)))
        throw new Error('Odpowiedź nie potwierdza obserwowanego oryginalnego uruchomienia. Zachowano blokadę ponowienia.');
      // HTTP is the original acceptance, not a later lifecycle projection. Do not rewind
      // a newer streamed RUNNING/terminal state to its original QUEUED receipt.
      if (admission.runId === null) this.state.run = clone(value);
    });
  }
  async stop(): Promise<boolean> {
    if (this.operation) {
      const pending = this.pendingRun, current = this.dependencies.current();
      if (this.disposed || this.state.pending !== 'RUN' || !current?.connected || !current.canExecute ||
          !busyRun(this.state.run) || !this.ownsPendingRunObservation(this.operation) || !pending) return false;
      const unresolved = this.unresolved.get(this.scope(pending.authority));
      if (!unresolved || unresolved.mutation.kind !== 'RUN' || unresolved.mutation.requestId !== pending.request.requestId) return false;
      // Stop cancels only the local wait, NOT the server effect or its original result.
      // The full request stays retained by the caller, and new RUN/SAVE stay fenced.
      unresolved.inFlight = false;
      this.operation = null; this.pendingRun = null; this.revision++;
      pending.operation.abort();
    }
    const run = this.state.run && clone(this.state.run);
    return this.perform('STOP', async (a, signal) => {
      if (!a.canExecute || !busyRun(run)) throw new Error('Brak aktywnego wykonania do zatrzymania.');
      return this.dependencies.http.stop(run!.runId, { requestId: this.dependencies.requestId(), clientId: a.clientId, sessionId: a.sessionId }, signal);
    }, (value, a) => {
      if (!validateRunV2(value) || value.runId !== run!.runId || value.profileId !== run!.profileId || value.configurationGeneration !== run!.configurationGeneration)
        throw new Error('Nie potwierdzono zatrzymania tego wykonania. Odśwież stan i ponów Stop dla tego samego runId.');
      this.state.run = clone(value);
    });
  }
  async saveSettings(settings: SettingsV2, expectedWorkspaceVersion: number): Promise<SettingsSaveResultV2> {
    const captured = clone(settings); let saved: ProjectV2 | null = null;
    const ok = await this.perform('SAVE', async (a, signal, dispatched) => {
      if (!a.canSaveSettings || a.workspaceVersion !== expectedWorkspaceVersion) throw new Error('Konflikt wersji ustawień. Zachowano formularz; odczytaj nową wersję przed ponownym zapisem.');
      const body = { requestId: this.dependencies.requestId(), clientId: a.clientId, sessionId: a.sessionId, expectedWorkspaceVersion, settings: captured };
      if (!validateUpdateSettingsRequestV2(body)) throw new Error('Niepoprawne ustawienia V2.');
      this.pendingSave = { operation: this.operation!, request: clone(body), authority: clone(a),
        project: clone(this.state.project), run: clone(this.state.run), valid: true, observedRevision: this.revision };
      dispatched(body.requestId);
      return this.dependencies.http.saveSettings(body, signal);
    }, (value, a) => {
      if (!validProject(value) || value.projectId !== a.projectId || value.sessionId !== a.sessionId || value.workspaceVersion !== expectedWorkspaceVersion + 1 ||
        !equal(value.settings, captured))
        throw new Error('Serwer nie potwierdził zapisu tych ustawień. Zachowano formularz; odśwież stan przed ponowieniem.');
      const observed = this.state.project, pending = this.pendingSave;
      const installed = pending && this.ownsPendingSaveResponse(this.operation!, value) && observed &&
        observed.workspaceVersion === value.workspaceVersion ? observed : value;
      saved = clone(installed); this.state.project = clone(installed); this.state.execution = clone(installed.capabilities.execution);
      this.bound = { ...a, workspaceVersion: value.workspaceVersion, configurationGeneration: value.capabilities.execution.runtime.configurationGeneration }; this.revision++;
    });
    return ok && saved ? { ok: true, project: saved } : { ok: false, message: this.state.error ?? 'Operacja zajęta lub anulowana. Zachowano formularz.' };
  }
  dispose(): void { this.invalidate(); this.disposed = true; this.listeners.clear(); }
}
export type { ExecutionView };

export type RuntimeSettingsRawModeV2 = { enabled: boolean; fields: Partial<Record<TaskFieldKey, string>> };
export type RuntimeSettingsDraftV2 = Record<RunKind, RuntimeSettingsRawModeV2>;
export function runtimeRawProfileV2(p?: RunProfileV2): RuntimeSettingsRawModeV2 {
  if (!p) return { enabled: false, fields: {} };
  const e = p.task.entry;
  return { enabled: true, fields: {
    workingDirectory: p.task.workingDirectory, 'entry.kind': e.kind,
    'entry.path': 'path' in e ? e.path : '', 'entry.name': 'name' in e ? e.name : '',
    'entry.className': 'className' in e ? e.className : '', 'entry.containerPort': 'containerPort' in e ? String(e.containerPort) : '',
    'entry.healthPath': 'healthPath' in e ? e.healthPath : '',
    'tests.paths': p.task.tests.paths.join('\n'), 'tests.names': p.task.tests.names.join('\n'), timeoutMs: String(p.timeoutMs),
  } };
}
export function createRuntimeSettingsDraftV2(s: SettingsV2): RuntimeSettingsDraftV2 {
  return { RUN_MAIN: runtimeRawProfileV2(s.runProfiles.find(p => p.kind === 'RUN_MAIN')), RUN_TESTS: runtimeRawProfileV2(s.runProfiles.find(p => p.kind === 'RUN_TESTS')) };
}
export function isRuntimeTaskFieldVisibleV2(key: TaskFieldKey, kind: string): boolean {
  if (!key.startsWith('entry.') || key === 'entry.kind') return true;
  const visible: Record<string,TaskFieldKey[]> = { SCRIPT: ['entry.path'], MODULE: ['entry.name'], JAVA_MAIN: ['entry.className'], SPRING_BOOT: ['entry.containerPort','entry.healthPath'], TESTS: [] };
  return Object.hasOwn(visible,kind) && visible[kind].includes(key);
}

function validateRawField(field: TaskField, value: string) {
  if (field.required && !value.trim()) throw new Error(`Uzupełnij: ${field.label}.`);
  if (!value) return;
  if (field.input === 'CHOICE' && !field.choices.some(c => c.value === value)) throw new Error(`Wybierz dozwoloną wartość: ${field.label}.`);
  if (field.input === 'INTEGER') {
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < field.min! || number > field.max!) throw new Error(`Sprawdź zakres: ${field.label}.`);
  }
}

function taskEntry(f: RuntimeSettingsRawModeV2['fields']): TaskEntry {
  switch (f['entry.kind']) {
    case 'SCRIPT': return { kind: 'SCRIPT', path: f['entry.path'] ?? '' };
    case 'MODULE': return { kind: 'MODULE', name: f['entry.name'] ?? '' };
    case 'JAVA_MAIN': return { kind: 'JAVA_MAIN', className: f['entry.className'] ?? '' };
    case 'SPRING_BOOT': return { kind: 'SPRING_BOOT', containerPort: Number(f['entry.containerPort']), healthPath: f['entry.healthPath'] ?? '' };
    case 'TESTS': return { kind: 'TESTS' };
    default: throw new Error('Wybierz typ wejścia udostępniony przez profil.');
  }
}

function profileFields(previous: RunProfileV2 | undefined, draft: RuntimeSettingsRawModeV2, allowed: ReadonlySet<TaskFieldKey>) {
  const old = runtimeRawProfileV2(previous).fields;
  const values = {...draft.fields};
  for (const key of Object.keys(values) as TaskFieldKey[]) {
    if (!TASK_FIELD_KEYS.includes(key) || (!allowed.has(key) && values[key] !== old[key])) throw new Error(`Pole ${key} nie jest udostępnione przez profil.`);
  }
  // An unadvertised selector cannot be deleted just because its input was omitted.
  for (const key of TASK_FIELD_KEYS) if (!allowed.has(key) && Object.hasOwn(old,key)) values[key]=old[key];
  return values;
}

/** Exact-key dispatch only: never follow arbitrary dotted paths/prototypes. Final shared guard is authoritative. */
export function buildRuntimeSettingsV2(base: SettingsV2, draft: RuntimeSettingsDraftV2, fields: readonly TaskField[]): SettingsV2 {
  if (!validateSettingsV2(base)) throw new Error('Brak poprawnej bazy ustawień V2.');
  const allowed = new Set(fields.map(f => f.key));
  if (fields.some(f => !TASK_FIELD_KEYS.includes(f.key))) throw new Error('Nieznane pole konfiguracji.');
  const runProfiles: RunProfileV2[] = [];
  for (const mode of ['RUN_MAIN','RUN_TESTS'] as const) {
    const d = draft[mode]; if (!d.enabled) continue;
    const f = profileFields(base.runProfiles.find(p => p.kind === mode),d,allowed);
    for (const field of fields) {
      if (isRuntimeTaskFieldVisibleV2(field.key, f['entry.kind'] ?? '')) validateRawField(field,f[field.key] ?? '');
    }
    const entry = taskEntry(f);
    const lines = (value = '') => value.split('\n').map(v => v.trim()).filter(Boolean);
    runProfiles.push({ kind: mode, timeoutMs: Number(f.timeoutMs), task: { workingDirectory: f.workingDirectory ?? '', entry,
      tests: { paths: lines(f['tests.paths']), names: lines(f['tests.names']) } } });
  }
  const settings = { ...clone(base), runProfiles };
  if (!validateSettingsV2(settings)) throw new Error('Niepoprawne ustawienia. Sprawdź pola, selektory i timeout. Wejście TESTS służy tylko do testów.');
  return settings;
}
