/** Nonpersisted ProjectV2 form is NEVER settings/readiness/Run/language authority. K030a03f8. */
import type { SettingsV2Store, SettingsReadResult } from '../settings-v2';
import type { WorkspaceService } from '../WorkspaceService';
import type { RuntimeConfiguration, RuntimeReadinessDependencies } from '../runtime-config';
import { aggregateRuntimeReadiness, runtimeProblem, runtimeTaskFields } from '../runtime-config';
import { DEFAULT_EXERCISE_CONTEXT_PATTERNS, type ExecutionView, type ProjectV2, type RunKind, type RuntimeProblem, type SettingsV2 } from '../../shared/runtime-v2';
import type { LanguageView } from '../../shared/language-v2';
import { validateLanguageView, validateSettingsV2, validateTaskForProfile, validateV2WireShape } from '../../shared/validation-v2';
import { AppError } from '../errors';
import { readRecord, sha256 } from './storage';

type Core = { workspace: WorkspaceService; settingsStore: SettingsV2Store };
export interface RuntimeProjectSettings {
  /** SOLE authority, including settings:null and original migration problem/hash. */
  readonly source: SettingsReadResult;
  /** Editor and coach metadata. Run readiness and persisted settings still come from the source. */
  readonly form: SettingsV2;
}
const changed = (): never => { throw new AppError(409, 'PROJECT_STATE_CHANGED', 'Project or settings changed during the read. Preserve drafts and request current state.'); };
/** Read-only projection of source-hash-bound nonexecution fields. Never parse/guess old commands. */
export function readRuntimeProjectSettings(core: Core): RuntimeProjectSettings {
  const source = core.settingsStore.read();
  if (source.settings !== null) return { source, form: structuredClone(source.settings) };
  // Apply the default only when this exercise has no settings. Legacy or invalid
  // settings still use their own valid metadata and keep AI off when consent is unreadable.
  const form: SettingsV2 = { schemaVersion: 2, taskFilePath: null, taskMode: 'IMPLEMENTATION', reviewNotesPath: 'review.md',
    runProfiles: [], aiConsent: !source.exists, contextPatterns: source.exists ? [] : [...DEFAULT_EXERCISE_CONTEXT_PATTERNS] };
  if (source.exists) {
    const bytes = readRecord(core.settingsStore.settingsPath, 4 * 1024 * 1024)!;
    if (sha256(bytes) !== source.sourceSha256) return changed();
    let object: unknown;
    try { object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { object = null; } // Malformed raw is retained; neutral IN-MEMORY fields, not repair/save.
    if (object && typeof object === 'object' && !Array.isArray(object)) {
      // Use the actual shared field semantics instead of inventing a path/settings validator.
      for (const key of ['taskFilePath', 'taskMode', 'reviewNotesPath', 'aiConsent', 'contextPatterns'] as const) {
        if (!Object.hasOwn(object, key)) continue;
        const candidate = { ...form, [key]: (object as Record<string, unknown>)[key] };
        if (validateSettingsV2(candidate)) Object.assign(form, { [key]: structuredClone(candidate[key]) });
      }
    }
  }
  const after = core.settingsStore.read();
  if (after.sourceSha256 !== source.sourceSha256 || after.kind !== source.kind || after.exists !== source.exists) return changed();
  return { source, form };
}
/** Construction/save application to the neutral legacy policy core; never V2 tasks→host profiles. */
export function applyRuntimeSettingsMetadata(workspace: WorkspaceService, form: SettingsV2): void {
  const { schemaVersion: _version, runProfiles: _profiles, ...metadata } = form;
  workspace.settings = { ...structuredClone(metadata), runProfiles: [] };
}

/** Project known selector failures while actual execution readiness is still pending. */
export function describeUnmeasuredExecution(configuration: RuntimeConfiguration, settings: SettingsV2,
  source: 'SAVE' | 'EDITOR'): ExecutionView {
  const { resolved } = configuration;
  const selected = resolved ?? configuration.local;
  const problem = configuration.problem ?? (source === 'SAVE'
    ? runtimeProblem('RUNTIME_READINESS_PENDING', 'Execution readiness has not been measured for these saved settings.',
      'Keep editing. The connected session will receive actual runtime readiness separately.', true)
    : runtimeProblem('RUNTIME_READINESS_PENDING', 'Execution readiness has not been measured for this editor snapshot.',
      'Keep editing. The connected session will receive the actual runtime readiness separately.', true));
  const mode = (kind: RunKind) => {
    const run = settings.runProfiles.find(profile => profile.kind === kind);
    const taskInvalid = resolved && (!run || !validateTaskForProfile(resolved.profile, run));
    return { canRun: false, problem: taskInvalid
      ? runtimeProblem('TASK_CONFIG_INVALID', 'Task selectors are absent or incompatible with the active runtime.', 'Review task selectors in project settings.')
      : problem };
  };
  return {
    runtime: { profileId: selected?.profile.id ?? null, label: selected?.profile.label ?? '',
      configurationGeneration: configuration.configurationGeneration, taskFields: runtimeTaskFields(selected?.profile),
      state: configuration.problem ? 'CONFIG_ERROR' : 'PREPARE_REQUIRED', problem },
    modes: { RUN_MAIN: mode('RUN_MAIN'), RUN_TESTS: mode('RUN_TESTS') },
  };
}

export function describeUnavailableExecution(execution: ExecutionView, problem: RuntimeProblem): ExecutionView {
  return { runtime: { ...execution.runtime, state: 'CONFIG_ERROR', problem },
    modes: { RUN_MAIN: { canRun: false, problem }, RUN_TESTS: { canRun: false, problem } } };
}

/** Coherent read for the actual HTTP/WS coordinator. Readiness always consumes Store.settings,
 * NOT form/project.settings. Editor-only reads never call runtime ports or grant Run.
 * Caller supplies the actual language authority, never a READY stub.
 */
export async function readRuntimeProject(options: {
  core: Core;
  sessionId: string;
  configuration: RuntimeConfiguration;
  readiness: RuntimeReadinessDependencies;
  /** Omit for an actual measurement; false is a nonauthoritative editor projection. */
  measureReadiness?: boolean;
  readLanguage(): LanguageView;
  assertCurrent(): void;
  /** Trusted admission for short synchronous source materialization and final
   * validation. No runtime probe runs under it. Direct callers remain fail-closed. */
  admitRead?: <T>(read: () => T) => Promise<T>;
}): Promise<ProjectV2> {
  options.assertCurrent();
  const { core, configuration } = options;
  const capture = () => {
    options.assertCurrent();
    const before = readRuntimeProjectSettings(core), files = core.workspace.listFiles(), version = core.workspace.workspaceVersion;
    return { before, files, version };
  };
  // Guarded source reads are materialized together BEFORE any readiness await,
  // including the configuration/migration-error aggregator's zero-port await.
  const { before, files, version } = options.admitRead ? await options.admitRead(capture) : capture();
  options.assertCurrent();
  let execution: ExecutionView;
  if (options.measureReadiness !== false || configuration.problem !== null || before.source.settings === null) {
    // Configuration/settings errors are synchronous in the existing aggregator (zero ports).
    execution = await aggregateRuntimeReadiness(configuration, before.source.settings, options.readiness);
  } else {
    execution = describeUnmeasuredExecution(configuration, before.source.settings, 'EDITOR');
  }
  const finish = () => {
    // Retain the genuine readable/binding/version guards at final publication,
    // without rereading a source document or holding a lease across runtime I/O.
    options.assertCurrent();
    core.workspace.listFiles();
    const after = core.settingsStore.read();
    if (core.workspace.workspaceVersion !== version || after.sourceSha256 !== before.source.sourceSha256 || after.kind !== before.source.kind || after.exists !== before.source.exists) return changed();
    const language = structuredClone(options.readLanguage());
    if (!validateLanguageView(language) || language.projectId !== core.workspace.projectId ||
        language.configurationGeneration !== configuration.configurationGeneration ||
        configuration.resolved && language.profileId !== configuration.resolved.profile.id) return changed();
    if (before.source.settings === null) {
      // A shape-valid form cannot hide migration even when another runtime problem also exists.
      const problem = before.source.problem!;
      execution.runtime.state = 'CONFIG_ERROR'; execution.runtime.problem = structuredClone(problem);
      execution.modes = { RUN_MAIN: { canRun: false, problem: structuredClone(problem) }, RUN_TESTS: { canRun: false, problem: structuredClone(problem) } };
      language.state = 'OFF'; language.autocomplete = 'OFF'; language.problem = structuredClone(problem);
    }
    const project: ProjectV2 = { projectId: core.workspace.projectId, sessionId: options.sessionId,
      rootPath: core.workspace.rootPath, workspaceVersion: version, files,
      settings: before.form, capabilities: { execution, language } };
    if (!validateV2WireShape('Project', project)) throw Error('Actual V2 project does not match the frozen transport contract');
    return project;
  };
  return options.admitRead ? options.admitRead(finish) : finish();
}
