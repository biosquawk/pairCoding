import type { LanguageAckLedger } from './LanguageAckLedger';
import type { VerifiedLanguageAck } from './ports';
import { isDeepStrictEqual as same } from 'node:util';
import { LANGUAGE_LIMITS } from '../../shared/language-v2';
import * as codec from '../../language/uriCodec';
import { DockerLanguageProcess, type DockerLanguageProcessOptions } from './DockerLanguageProcess';
import { LanguageServerSession } from './LanguageServerSession';
import { LanguageShadowStore, type LanguageShadow, type LanguageSnapshotAuthority, type TrustedLanguageSnapshot, type UnlaunchedLanguageStage, type UnlaunchedLanguageReadStage } from './LanguageShadowStore';
import { LanguageBootPublisher, type LanguageBootPublication } from './LanguageBootPublisher';
import { buildLanguageProviderConfiguration, readLanguageProviderConfiguration, type LanguageProviderConfiguration, type TrustedPreparedLanguageDependencies } from './LanguageProviderConfiguration';
import type { RegistryCallbacks, RegistryFactory, RegistryLaunch, RegistrySession, RegistrySnapshot, RegistryCaptureOperationHint } from './LanguageFeatureRegistry';
import type { ImmutableDiagnosticGeneration, LanguageProjectScope } from './ports';

/** Required trusted backend dependency, NOT a wire shape, prepare receipt parser or readiness flag.
 * The coordinator's selected prepared consumer must prove actual cache/tools/manifest/image/engine
 * admission and retain it under the SAME complete source/overlay/dependency authority. No default.
 */
export interface ProductionLanguageBinding {
  installationId: string; engineId: string; imageId: string;
  source: Omit<TrustedLanguageSnapshot, 'identity'>;
  prepared: TrustedPreparedLanguageDependencies;
}
export interface ProductionLanguageAuthority {
  capture(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot): ProductionLanguageBinding;
  /** Actual selected-cache composition additionally asserts SAME held gate through every copy fence.
   * Dispatch currentness is persistent, not an assertion that a long-lived LSP owns WriteGate. */
  assertCopyLease?(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, binding: ProductionLanguageBinding): void;
  /** Complete currentness, including external sources, inactive overlays, dependency and preparation
   * revocation. Must support immutable copies; never identity-of-object or equal-byte-only authority.
   */
  isCurrent(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, binding: ProductionLanguageBinding): boolean;
}
export interface ProductionLanguageRegistryFactoryOptions extends Omit<DockerLanguageProcessOptions, 'rpc' | 'onTransportClosed'> {
  authority: ProductionLanguageAuthority;
  withCaptureLease?: NonNullable<RegistryFactory['withCaptureLease']>;
}
const copy = <T>(v: T): T => { const cloned = structuredClone(v); const freeze = (x: unknown): void => {
  if (x && typeof x === 'object') { Object.values(x).forEach(freeze); Object.freeze(x); }
}; freeze(cloned); return cloned; };
const sorted = <T extends { path: string }>(v: readonly T[]): T[] => [...v].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
function canStage(operation: RegistryCaptureOperationHint | undefined): operation is RegistryCaptureOperationHint {
  if (!operation || Object.keys(operation).length !== 2) return false;
  if (operation.kind === 'REFRESH') return operation.phase === 'completion';
  return operation.kind === 'CREATE' && (operation.phase === 'completion' || operation.phase === 'diagnostics');
}

interface LaunchState {
  scope: Readonly<LanguageProjectScope>; snapshot: RegistrySnapshot; binding: ProductionLanguageBinding;
  config: Readonly<LanguageProviderConfiguration>; shadow: LanguageShadow; boot: LanguageBootPublication;
  session: LanguageServerSession;
  ack: { proof: VerifiedLanguageAck; ledger: LanguageAckLedger } | null;
}
/** Actual private filesystem -> pinned configuration -> durable boot -> Docker process -> framed
 * session composition. create is synchronous and transfers the session owner BEFORE start/await.
 * No host fallback, original source/cache mount, duplicated codec or implicit prepare execution.
 */
export class ProductionLanguageRegistryFactory implements RegistryFactory {
  private ackLedger: LanguageAckLedger | null = null;
  /** One composition binding; another issuer can never replace this registry's private save authority. */
  bindAckLedger(ledger: LanguageAckLedger): void {
    if (this.ackLedger && this.ackLedger !== ledger) throw new Error('Production language issuer already bound');
    this.ackLedger = ledger;
  }
  withCaptureLease(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, action: () => void, operation?: RegistryCaptureOperationHint): Promise<void> {
    if (this.options.withCaptureLease) return this.options.withCaptureLease(scope, snapshot, action, operation);
    action(); return Promise.resolve(); // Legacy authority only; selected composition supplies a required guard.
  }
  private readonly store: LanguageShadowStore;
  private readonly boot: LanguageBootPublisher;
  private staged: { scope: Readonly<LanguageProjectScope>; snapshot: RegistrySnapshot;
    kind: 'CREATE' | 'REFRESH'; phase: 'completion' | 'diagnostics'; authority: LanguageSnapshotAuthority; captured: ReturnType<ProductionLanguageRegistryFactory['capture']>; token: UnlaunchedLanguageStage | null; readToken: UnlaunchedLanguageReadStage | null; used: boolean } | null = null;
  /** Selected composition only, under the SAME backend FIFO. No token survives synchronous action. */
  async stageCapture(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, action: () => void,
    operation?: RegistryCaptureOperationHint): Promise<void> {
    // Scheduling hint is NOT authority. REFRESH stages bytes ONLY, never an eager private tree.
    // Legacy three-argument/manual-held callers retain their original guarded synchronous behavior.
    if (!canStage(operation)) { action(); return; }
    const phase = operation.phase, kind = operation.kind;
    if (this.staged) throw new Error('Concurrent/reentrant staged capture');
    const capturedScope = copy(scope), capturedSnapshot = copy(snapshot), captured = this.capture(capturedScope, capturedSnapshot);
    const context = { scope: capturedScope, snapshot: capturedSnapshot, phase, kind, captured,
      authority: this.authority(capturedScope, capturedSnapshot, captured.binding, captured.source),
      token: null as UnlaunchedLanguageStage | null, readToken: null as UnlaunchedLanguageReadStage | null, used: false };
    this.staged = context;
    try {
      if (kind === 'CREATE') context.token = await this.store.stage(context.authority);
      else context.readToken = await this.store.stageRead(context.authority);
      if (!same(scope, capturedScope) || !same(snapshot, capturedSnapshot) || operation.kind !== kind || operation.phase !== phase) throw new Error('Staged caller scope/snapshot changed');
      this.current(capturedScope, capturedSnapshot, captured.binding);
      this.options.authority.assertCopyLease?.(capturedScope, capturedSnapshot, captured.binding);
      action(); // Still synchronous: registry transfers owner BEFORE this SAME held lease can release.
      this.current(capturedScope, capturedSnapshot, captured.binding);
      this.options.authority.assertCopyLease?.(capturedScope, capturedSnapshot, captured.binding);
    } finally {
      try { if (context.token) this.store.discardStage(context.token); if (context.readToken) this.store.discardReadStage(context.readToken); }
      finally { this.staged = null; }
    }
  }
  /** Immutable binding/config/source metadata reuse, NOT a retained currentness boolean.
   * stageCapture and Store consumption both freshly check the actual SAME selected/held lease.
   * Avoid a second authority.capture + three nested isCurrent wrappers inside the sync action. */
  private stagedCapture(kind: 'CREATE' | 'REFRESH', phase: 'completion' | 'diagnostics',
    scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot): NonNullable<ProductionLanguageRegistryFactory['staged']> {
    const stage = this.staged;
    if (!stage || stage.used || stage.kind !== kind || stage.phase !== phase || !same(stage.scope, scope) || !same(stage.snapshot, snapshot) ||
      (kind === 'CREATE' ? !stage.token : !stage.readToken)) throw new Error('Mismatched/reused staged language capture');
    stage.used = true; return stage;
  }
  private readonly states = new WeakMap<RegistrySession, LaunchState>();
  constructor(private readonly options: ProductionLanguageRegistryFactoryOptions) {
    this.store = new LanguageShadowStore(options.ownedRoot, codec);
    this.boot = new LanguageBootPublisher(shadow => this.store.assertIntegrity(shadow));
  }
  private current(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, binding: ProductionLanguageBinding): void {
    if (this.options.authority.isCurrent(scope, snapshot, binding) !== true) throw new Error('Stale production language binding');
  }
  private capture(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot): {
    binding: ProductionLanguageBinding; config: Readonly<LanguageProviderConfiguration>; source: TrustedLanguageSnapshot;
  } {
    if (scope.shadowDirectory !== this.options.ownedRoot) throw new Error('Language scope outside controlled factory root');
    const original = this.options.authority.capture(scope, snapshot), binding = copy(original);
    this.current(scope, snapshot, original); this.current(scope, snapshot, binding);
    if (!binding.source || binding.source.leaseId !== snapshot.revision || !binding.source.dependencies ||
      typeof binding.imageId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(binding.imageId) || !Array.isArray(binding.prepared?.files) ||
      !same(sorted(binding.source.dependencies.files), sorted(binding.prepared.files)) ||
      !same(sorted(binding.source.overlays.map(d => ({ path: d.stamp.path, stamp: d.stamp, content: d.content }))),
        sorted(snapshot.documents.map(d => ({ path: d.stamp.path, stamp: d.stamp, content: d.content })))))
      throw new Error('Unbound complete source/selected preparation');
    const config = buildLanguageProviderConfiguration(scope.profile, binding.prepared);
    const source: TrustedLanguageSnapshot = copy({ ...binding.source, identity: {
      projectId: scope.projectId, sessionId: scope.sessionId, profileId: scope.profile.id,
      configurationGeneration: scope.configurationGeneration, providerGeneration: scope.providerGeneration,
      shadowGeneration: scope.shadowGeneration, connectionGeneration: scope.connectionGeneration,
      provider: config.provider, imageId: binding.imageId, toolchainSha256: binding.prepared.toolchainSha256,
      dependencyManifestSha256: binding.prepared.dependencySha256, analysisSettingsSha256: config.analysisSettingsSha256,
    } });
    this.current(scope, snapshot, binding); return { binding, config, source };
  }
  private authority(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, binding: ProductionLanguageBinding,
    source: TrustedLanguageSnapshot): LanguageSnapshotAuthority {
    return { capture: () => source, isCurrent: candidate => {
      if (!same(candidate, source)) return false;
      this.options.authority.assertCopyLease?.(scope, snapshot, binding);
      this.current(scope, snapshot, binding); return true;
    } };
  }
  private assertCurrent(state: LaunchState, shadow: LanguageShadow): void {
    if (state.shadow !== shadow) throw new Error('Stale production shadow handle');
    if (state.ack && !state.ack.ledger.isVerified(state.ack.proof)) throw new Error('Revoked production ACK handoff');
    this.current(state.scope, state.snapshot, state.binding);
    this.store.assertIntegrity(shadow); this.boot.assertLaunchFiles(state.config, state.boot);
    this.current(state.scope, state.snapshot, state.binding);
  }
  create(scope: Readonly<LanguageProjectScope>, phase: 'completion' | 'diagnostics', snapshot: RegistrySnapshot,
    callbacks: RegistryCallbacks, requested?: Readonly<ImmutableDiagnosticGeneration>): RegistryLaunch {
    const capturedScope = copy(scope), capturedSnapshot = copy(snapshot);
    const stage = this.staged ? this.stagedCapture('CREATE', phase, capturedScope, capturedSnapshot) : null;
    const { binding, config, source } = stage ? stage.captured : this.capture(capturedScope, capturedSnapshot);
    let shadow: LanguageShadow;
    if (stage) {
      // Clear BEFORE consumption: failure cannot downgrade to the legacy synchronous materializer.
      const token = stage.token; stage.token = null; shadow = this.store.consumeStage(token!, phase);
    } else shadow = this.store.materialize(phase, this.authority(capturedScope, capturedSnapshot, binding, source));
    const generation: ImmutableDiagnosticGeneration | null = phase === 'diagnostics' ? copy({ launchId: shadow.launchId,
      inputManifestSha256: shadow.inputManifestSha256, wholeProjectManifestPath: shadow.wholeProjectManifestPath,
      immutableShadowDirectory: shadow.workspaceDirectory, policy: 'IMMUTABLE_WHOLE_PROJECT',
      maxAnalysisMs: LANGUAGE_LIMITS.diagnosticAnalysisMs, retirementDeadlineMs: LANGUAGE_LIMITS.diagnosticRetirementMs,
      sources: capturedSnapshot.documents.map(d => ({ sourceStamp: d.stamp, provenance: { kind: 'IMMUTABLE_GENERATION',
        launchId: shadow.launchId, lspVersion: 1, inputManifestSha256: shadow.inputManifestSha256 } })),
    }) : null;
    if (requested && !same(requested, generation)) throw new Error('Requested generation is not the actual fresh private shadow');
    const boot = this.boot.publish(shadow, config); this.current(capturedScope, capturedSnapshot, binding);
    this.options.authority.assertCopyLease?.(capturedScope, capturedSnapshot, binding);
    const process = DockerLanguageProcess.prepare({ ...source.identity, launchId: shadow.launchId, phase,
      installationId: binding.installationId, engineId: binding.engineId, argv: config.argv }, { ...this.options,
      rpc: { configuration: (method, params) => readLanguageProviderConfiguration(config, method, params) } });
    let state!: LaunchState;
    const session = new LanguageServerSession({ process, shadow, codec, settings: config.settings,
      expectedProjectUri: config.expectedProjectUri, ackLedger: this.ackLedger ?? undefined, assertCurrent: current => this.assertCurrent(state, current), ...callbacks });
    state = { scope: capturedScope, snapshot: capturedSnapshot, binding, config, shadow, boot, session, ack: null };
    this.states.set(session, state); this.assertCurrent(state, shadow);
    this.options.authority.assertCopyLease?.(capturedScope, capturedSnapshot, binding);
    return { session, generation }; // No process admission/command/await has occurred before this transfer.
  }
  private acceptsTransition(state: LaunchState, proof: VerifiedLanguageAck, ledger: LanguageAckLedger, revision: string): boolean {
    const transition = ledger.readVerifiedTransition(proof);
    if (!transition || revision !== transition.afterProjectRevision) return false;
    if (state.snapshot.revision === transition.beforeProjectRevision) return true;
    // A repeated handoff is valid only for the exact presentation already joined here.
    return state.ack?.ledger === ledger && state.snapshot.revision === revision &&
      same(state.ack.proof.source, proof.source) && same(state.ack.proof.presentation, proof.presentation);
  }
  /** Called only by the registry with its SAME private issuer, after authentic ACK publication.
   * Backend-only seam: passing a branded-looking value or merely equal bytes cannot advance a lease.
   */
  acknowledge(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, launch: RegistryLaunch,
    proof: VerifiedLanguageAck, ledger: LanguageAckLedger): void {
    const state = this.states.get(launch.session);
    if (this.ackLedger !== ledger || !state || !same(scope, state.scope) ||
      !this.acceptsTransition(state, proof, ledger, snapshot.revision)) throw new Error('Unbound production ACK transition');
    const original = state.shadow.manifest.overlays.find(s => s.path === proof.previous.path);
    if (!original || !same(original, proof.previous)) throw new Error('ACK not in original factory shadow');
    const { binding, config, source } = this.capture(state.scope, copy(snapshot));
    const old = state.binding, path = proof.previous.path;
    const expectedDocuments = state.snapshot.documents.map(d => d.stamp.path === path ? { ...d, stamp: proof.presentation } : d);
    const strip = (b: ProductionLanguageBinding) => ({ ...b, source: { ...b.source, leaseId: '',
      files: sorted(b.source.files.filter(f => f.path !== path)),
      overlays: sorted(b.source.overlays.map(d => ({ ...d, path: d.stamp.path, stamp: d.stamp.path === path ? proof.presentation : d.stamp }))) } });
    if (!same(snapshot.documents, expectedDocuments) || !same(config, state.config) || !same(strip(old), strip(binding)) ||
      binding.prepared.dependencySha256 !== proof.dependencyManifestSha256 ||
      old.source.files.filter(f => f.path === path).length !== 1 || binding.source.files.filter(f => f.path === path).length !== 1)
      throw new Error('ACK changed unrelated production input');
    this.store.assertAcknowledgedSnapshot(state.shadow, this.authority(state.scope, snapshot, binding, source), proof.previous, proof.presentation);
    this.boot.assertLaunchFiles(state.config, state.boot);
    if (!ledger.isVerified(proof)) throw new Error('ACK revoked during production join');
    // No shadow/manifest mutation or process operation. All future boundaries require BOTH the real
    // committed current lease and the still-current exact proof. Diagnostic source remains original.
    state.snapshot = copy(snapshot); state.binding = binding; state.ack = { proof, ledger };
    this.assertCurrent(state, state.shadow);
    if (state.shadow.phase === 'completion') state.session.acknowledgePresentation(proof, ledger);
  }
  refreshCompletion(scope: Readonly<LanguageProjectScope>, snapshot: RegistrySnapshot, launch: RegistryLaunch): boolean {
    const state = this.states.get(launch.session);
    if (!state || launch.generation !== null || state.shadow.phase !== 'completion' || !same(scope, state.scope)) throw new Error('Foreign/immutable production launch');
    const capturedSnapshot = copy(snapshot);
    const stage = this.staged ? this.stagedCapture('REFRESH', 'completion', state.scope, capturedSnapshot) : null;
    const { binding, config, source } = stage ? stage.captured : this.capture(state.scope, capturedSnapshot);
    const before = state.binding;
    // Incompatible preparation/configuration returns BEFORE any mutable shadow or process operation.
    if (binding.installationId !== before.installationId || binding.engineId !== before.engineId || binding.imageId !== before.imageId ||
      binding.source.projectRoot !== before.source.projectRoot || binding.source.dependencies!.root !== before.source.dependencies!.root ||
      !same(binding.prepared, before.prepared) || !same(config, state.config)) return false;
    try {
      const readToken = stage?.readToken;
      if (stage) stage.readToken = null; // Clear BEFORE consume; failure never downgrades to sync capture.
      const next = this.store.refreshCompletion(state.shadow, stage ? stage.authority : this.authority(state.scope, capturedSnapshot, binding, source), readToken ?? undefined);
      state.binding = binding; state.snapshot = capturedSnapshot; state.shadow = next; state.ack = null;
      state.session.replaceCompletionShadow(next); this.assertCurrent(state, next); return true;
    } catch (error) { state.session.invalidate(String(error)); throw error; }
  }
}
