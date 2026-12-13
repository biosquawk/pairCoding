/** Actual composition of the public neutral Runner, accepted executor, adapters and SAME gate.
 * No host tasks, alternate implementations, automatic preparation or wire-owned execution policy.
 */
import path from 'node:path';
import { Runner } from '../Runner';
import { DockerExecutor } from '../execution/DockerExecutor';
import { DurableRunJournal, type JournalRecord } from '../execution/DurableRunJournal';
import { copyAcknowledgedInput, readRunSourceInventory } from '../execution/ImmutableInput';
import { createTaskRuntimeAdapterRegistry } from '../runtime-adapters';
import type { DockerTransport } from '../execution/DockerTransport';
import type { ExecutionHandle, ExecutionPlan, ExecutionPort, ExecutionReadiness, PlanContext } from '../execution/ports';
import type { RuntimeProfile, RunRequestV2, RunV2, ModeReadiness, SettingsV2 } from '../../shared/runtime-v2';
import type { RuntimeConfiguration, RuntimeReadinessDependencies } from '../runtime-config';
import { AppError } from '../errors';
import { canonical, SerialQueue } from './storage';
import { inspectRuntimeServiceNetwork, prepareRuntimeServiceNetwork, serviceNetworkIntent, type PreparedServiceNetwork, type RuntimeServiceNetworkContext } from './RuntimeServiceNetwork';
import { NetworkMaintenanceAbsence, type RuntimeNetworkPrepareRequest, type NetworkMaintenanceContext } from './RuntimeNetworkMaintenance';
import type { RuntimeWorkspace } from './RuntimeWorkspace';
import { RuntimeRunState } from './RuntimeRunState';
import type { MutationIdentity, RunAdmissionStage } from './MutationJournal';
import type { RuntimeExecutionLayout } from './RuntimeExecutionLayout';
import { PreparedRuntimeError, type PreparedRuntimeResolver, type VerifiedPreparedCache, type PreparedRuntimeSelection } from './PreparedRuntimeResolver';

/** Original private execution policy. Kept with the original admission, not later config. */
export interface RetainedRunPolicy { managedCacheRoot: string; serviceNetwork: string | null }
export type OriginalRunAdmission = (run: RunV2, plan: ExecutionPlan, policy: RetainedRunPolicy) => void | (() => void);

export interface RuntimeExecutionOptions {
  core: RuntimeWorkspace;
  configuration: RuntimeConfiguration;
  prepared: PreparedRuntimeResolver;
  layout: RuntimeExecutionLayout;
  transport: DockerTransport;
  serviceNetwork: string | null;
  emit(type: 'RUN_STATE' | 'RUN_OUTPUT', payload: unknown): void;
  /** Actual binding/transition guard, not a client flag. */
  assertCurrent(): void;
}
const denied = (code: string, message: string): ModeReadiness => ({ canRun: false,
  problem: { code, message, recovery: 'Correct runtime settings and explicitly prepare the selected profile. Preserve retained Run ownership; manual editing remains available.', retryable: true } });
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export function createRuntimeExecution(options: RuntimeExecutionOptions) {
  const { core, configuration, prepared, layout } = options;
  if (layout.projectId !== core.workspace.projectId || layout.workspaceRoot !== core.workspace.rootPath)
    throw new AppError(409, 'RUNTIME_OWNERSHIP_CHANGED', 'Execution layout does not belong to this exact project.');
  const adapters = createTaskRuntimeAdapterRegistry();
  const journal = new DurableRunJournal(layout.journalDirectory, layout.installationId);
  const byRun = new Map<string, DockerExecutor>();
  const states = new RuntimeRunState(path.join(layout.stateDirectory,'run-state'));
  const knownPlans = new Map<string,ExecutionPlan>();
  const noDispatchProof = new Map<string,()=>boolean>();
  let recoveryError:unknown=null, recovered=false;
  const maintenanceQueue = new SerialQueue();
  const check = () => { options.assertCurrent(); if (core.workspace.rootPath !== layout.workspaceRoot || core.workspace.projectId !== layout.projectId)
    throw new AppError(409, 'PROJECT_STATE_CHANGED', 'Execution project changed.'); };
  const executorFor = (selected: PreparedRuntimeSelection, profile: RuntimeProfile, serviceNetworkIdentity?:PreparedServiceNetwork): DockerExecutor => new DockerExecutor({
    transport: options.transport, journal, policy: {
      installationId: layout.installationId, engineId: selected.engineId, runRoot: layout.runRoot,
      nonRootUser: '10001:10001', managedCacheRoot: selected.outputRoot, serviceNetwork: options.serviceNetwork, serviceNetworkIdentity,
      // Executor independently validates the COMPLETE dispatcher grammar before this exact structural guard.
      runtimes: [{ profile, image: selected.image, caches: selected.caches,
        commandAllowed: command => command.executable === '/opt/paircoach/node/bin/node' && command.args.length === 2 &&
          command.args[0] === '/opt/paircoach/runtime-task.mjs' }],
    },
  });
  const executorFromOriginal = (plan:ExecutionPlan, policy:RetainedRunPolicy) => new DockerExecutor({
    transport:options.transport,journal,policy:{installationId:layout.installationId,engineId:plan.ownership.engineId,
      runRoot:layout.runRoot,nonRootUser:'10001:10001',managedCacheRoot:policy.managedCacheRoot,serviceNetwork:policy.serviceNetwork,
      runtimes:[{profile:plan.profile,image:plan.lockedImage,caches:plan.caches,
        commandAllowed:command=>command.executable==='/opt/paircoach/node/bin/node' && command.args.length===2 && command.args[0]==='/opt/paircoach/runtime-task.mjs'}]}});
  const retained = (handle: ExecutionHandle) => {
    const executor = byRun.get(handle.runId);
    if (!executor) throw new AppError(409, 'RUN_HANDLE_UNAVAILABLE', 'No exact retained executor for this Run. Preserve the original request and reconcile.');
    return executor;
  };
  const readinessFor = (proposed?: SettingsV2): ExecutionPort['readiness'] => async (profile, generation) => {
    check();await assertAccounted();check();
    if (!configuration.resolved || generation !== configuration.configurationGeneration || !same(profile, configuration.resolved.profile))
      throw new AppError(409, 'CONFIGURATION_STALE', 'Runtime configuration changed.');
    const source = core.readSettings(), modes = {} as ExecutionReadiness['modes'];
    for (const mode of ['RUN_MAIN','RUN_TESTS'] as const) {
      const run = (proposed ?? source.settings)?.runProfiles.find(run => run.kind === mode);
      if (!run) { modes[mode] = denied('TASK_CONFIG_INVALID', 'This mode has no explicitly saved V2 task.'); continue; }
      const valid = await adapters.get(profile).validate(profile, run); check();
      if (!valid.valid) { modes[mode] = { canRun: false, problem: valid.problem }; continue; }
      try {
        const selected = await prepared.resolve(configuration.resolved, mode, run); check();
        if (mode === 'RUN_MAIN' && 'containerPort' in run.task.entry) {
          try {
            const receipt=await inspectRuntimeServiceNetwork({layout,transport:options.transport,engineId:selected.engineId,purpose:'http-nat-v1',assertCurrent:check});check();
            if(!receipt || receipt.name!==options.serviceNetwork)throw Error('Missing exact owned bridge');
          } catch {
            check();modes[mode]=denied('SERVICE_NETWORK_PREPARE_REQUIRED','Explicitly prepare/reconcile the installation-owned HTTP NAT bridge and exact engine receipt; HTTP Main permits outbound access, Tests/nonservice stay offline.');continue;
          }
        }
        modes[mode] = (await executorFor(selected, profile).readiness(profile, generation)).modes[mode]; check();
      } catch (error) {
        check();
        modes[mode] = denied('PREPARE_REQUIRED', error instanceof PreparedRuntimeError ? error.message : 'Current prepared runtime or exact owned execution state is not ready.');
      }
    }
    if (core.readSettings().sourceSha256 !== source.sourceSha256) throw new AppError(409, 'PROJECT_STATE_CHANGED', 'Settings changed during readiness.');
    return { configurationGeneration: generation, modes };
  };
  const readiness = readinessFor();
  // All actual process operations go to the SAME executor retained at real capture, never a new policy
  // selected from a later draft/configuration. The wrapper is only neutral lifecycle routing.
  const port: ExecutionPort = {
    readiness,
    start: async plan => { const executor = byRun.get(plan.ownership.runId); if (!executor) throw Error('No captured execution policy'); return executor.start(plan); },
    subscribe: (h, listener) => retained(h).subscribe(h, listener),
    serviceReadiness: h => retained(h).serviceReadiness(h),
    wait: (h, signal, onTimeout) => retained(h).wait(h, signal, onTimeout), stop: (h, reason) => retained(h).stop(h, reason),
    recoverUnstarted: h => retained(h).recoverUnstarted(h),
    collect: (h, exit) => retained(h).collect(h, exit), cleanup: receipt => retained(receipt.handle).cleanup(receipt),
    inspectOwnedOrphans: async installationId => {
      if (installationId !== layout.installationId) throw Error('Foreign installation');
      const result = [];
      await assertAccounted();
      for (const executor of new Set(byRun.values())) result.push(...await executor.inspectOwnedOrphans(installationId));
      return result.filter((orphan, index, all) => all.findIndex(other => same(other.handle, orphan.handle)) === index);
    },
  };
  const runner = new Runner({ execution: port, getWorkspaceVersion: () => core.workspace.workspaceVersion,
    emit: options.emit, retainState:(plan,run,requested)=>states.retain(plan,run,requested), persistTerminal: (handle, outcome) => retained(handle).persistTerminal(handle, outcome) });
  const dependencies: RuntimeReadinessDependencies = { execution: port, probe: prepared };
  async function start(original: RunRequestV2, admitOriginal?: OriginalRunAdmission) {
    const request = structuredClone(original); check(); await assertAccounted(); check();
    if(core.session.state.lifecycle==='FINISHED') throw new AppError(409,'SESSION_FINISHED','This session is finished; its Run/report facts are immutable.');
    core.session.assertClient(request.clientId, request.sessionId);
    const runtime = configuration.resolved, source = core.readSettings();
    if (!runtime || request.configurationGeneration !== configuration.configurationGeneration)
      throw new AppError(409, 'CONFIGURATION_STALE', 'Reload the current runtime configuration.');
    const run = source.settings?.runProfiles.find(run => run.kind === request.mode);
    if (!run) throw new AppError(409, source.problem?.code ?? 'TASK_CONFIG_INVALID', 'Explicitly save a valid V2 task for this mode.');
    const epoch = core.session.state.controlEpoch;
    const assertCurrent = () => {
      check(); core.session.assertClient(request.clientId, request.sessionId);
      if (core.session.state.controlEpoch !== epoch || core.session.state.writeOwner !== 'STUDENT')
        throw new AppError(409, 'WRITE_OWNER_CONFLICT', 'Student control changed during Run admission.');
      if (core.workspace.workspaceVersion !== request.expectedWorkspaceVersion || core.readSettings().sourceSha256 !== source.sourceSha256)
        throw new AppError(409, 'RUN_INPUT_CHANGED', 'Workspace or settings changed during Run admission.');
    };
    assertCurrent();
    let retainedPolicy: RetainedRunPolicy | undefined;
    let claimDispatch:(()=>void)|undefined;
    return runner.start({ projectId: core.workspace.projectId, request, profile: runtime.profile,
      runProfile: run, adapter: adapters.get(runtime.profile), assertCurrent,
      admitOriginal: (result, plan) => {
        assertCurrent();
        if (!retainedPolicy) throw Error('No original captured execution policy');
        const claim=admitOriginal?.(result, plan, structuredClone(retainedPolicy));
        if(admitOriginal && typeof claim!=='function')throw Error('Original admission did not retain durable dispatch authority');
        claimDispatch=claim || undefined;
        knownPlans.set(result.runId,structuredClone(plan));
      },
      claimDispatch: () => claimDispatch?.(),
      capture: async runId => {
        let selected: VerifiedPreparedCache | undefined;
        let retainedLease: { assertCurrent(): void } | undefined;
        const input = await core.gate.captureRun({ clientId: request.clientId, sessionId: request.sessionId,
          controlEpoch: epoch, actor: 'STUDENT', runId, profileId: runtime.profile.id,
          configurationGeneration: runtime.configurationGeneration, expectedWorkspaceVersion: request.expectedWorkspaceVersion,
          runDirectory: path.join(layout.runRoot, runId) }, {
          inventory: readRunSourceInventory, assertCurrent,
          prepare: async lease => { retainedLease = lease; selected = await prepared.resolveCache(runtime, request.mode, run, lease); lease.assertCurrent(); },
          copy: async args => {
            if (!selected) throw Error('No current selected cache');
            const copied = await copyAcknowledgedInput(args);
            await args.acknowledgement.assertCurrent();
            // Repeat full raw cache verification after the real copy, with the SAME held token.
            const after = await prepared.resolveCache(runtime, request.mode, run, retainedLease!);
            if (!same(after, selected)) throw new AppError(409, 'RUN_INPUT_CHANGED', 'Prepared cache changed during immutable capture.');
            retainedLease!.assertCurrent();
            return copied;
          },
        });
        assertCurrent();
        if (!selected) throw Error('No current selected cache');
        const ownership = { installationId: layout.installationId, runId, profileId: runtime.profile.id,
          engineId: selected.engineId, imageId: selected.image.imageId,
          containerName: `paircoach-${layout.installationId}-${runtime.profile.id}-${runId}` };
        retainedPolicy = { managedCacheRoot: selected.outputRoot, serviceNetwork: options.serviceNetwork };
        let serviceNetworkIdentity:PreparedServiceNetwork|undefined;
        if (request.mode==='RUN_MAIN' && run.task.entry.kind==='SPRING_BOOT') {
          const receipt=await inspectRuntimeServiceNetwork({layout,transport:options.transport,engineId:selected.engineId,purpose:'http-nat-v1',assertCurrent});
          assertCurrent();
          if(!receipt || receipt.name!==options.serviceNetwork)throw new AppError(409,'SERVICE_NETWORK_PREPARE_REQUIRED','Explicit HTTP network preparation required.');
          serviceNetworkIdentity=receipt;
        }
        byRun.set(runId, executorFor(selected, runtime.profile, serviceNetworkIdentity));
        return { ownership, input, profile: runtime.profile, lockedImage: selected.image, caches: selected.caches } satisfies PlanContext;
      },
    });
  }
  async function assertAccounted(requireTerminal=false):Promise<void> {
    if(recoveryError)throw new AppError(409,'RUN_RECOVERY_REQUIRED','Unaccounted/corrupt durable Run owner; preserve original admissions and executor journal for exact recovery.');
    await journal.initialize();
    const records=await journal.list();
    const recordedRunIds = new Set(records.map(record => record.handle.runId));
    for(const id of knownPlans.keys())if(!recordedRunIds.has(id) && !noDispatchProof.get(id)?.())
      throw new AppError(409,'RUN_RECOVERY_REQUIRED','Missing executor record is not positive no-dispatch proof; preserve original ownership.');
    for(const record of records) {
      const plan=knownPlans.get(record.handle.runId);
      if(!plan || !same(plan,record.plan) || !byRun.has(record.handle.runId))
        throw new AppError(409,'RUN_RECOVERY_REQUIRED','Durable Run has no unique original executor owner; finish/project replacement is fenced.');
      if(record.phase==='REMOVED' && record.unstartedCancellation)await byRun.get(record.handle.runId)!.readUnstartedCancellation(record.handle);
      if(requireTerminal && record.phase!=='REMOVED')
        throw new AppError(409,'PROCESS_STOP_UNCONFIRMED','Durable Run ownership is not fully settled.');
    }
  }
  function assertRunAdmission(identity: MutationIdentity, plan: ExecutionPlan, id: string, ids: Set<string>) {
    const request = identity.payload as RunRequestV2;
    if(ids.has(id) || identity.projectId!==layout.projectId || identity.sessionId!==plan.input.sessionId ||
      identity.kind!=='RUN' || request.clientId!==identity.clientId ||
      request.sessionId!==identity.sessionId || request.requestId!==identity.requestId)
      throw Error('Ambiguous/foreign original Run admission');
    assertRunLocation(plan, id);
  }

  function assertRunLocation(plan: ExecutionPlan, id: string) {
    if(plan.ownership.installationId!==layout.installationId || plan.ownership.runId!==id ||
      plan.input.immutableDirectory!==path.join(layout.runRoot,id,'input') ||
      plan.input.buildDirectory!==path.join(layout.runRoot,id,'build') || plan.input.artifactsDirectory!==path.join(layout.runRoot,id,'artifacts'))
      throw Error('Run directories do not belong to the original installation');
  }

  async function checkExecutorEvidence(executor: DockerExecutor, record: JournalRecord | null, plan: ExecutionPlan) {
    if(record && (!same(record.plan,plan) || !same(record.ownership,plan.ownership)))throw Error('Executor intent does not match original plan');
    // Existing collection verification is read-only and independent of daemon/config.
    // Use accepted executor verifier, never mint/cast a terminal receipt here.
    if(record?.collection) {
      if(!record.exit || !same(await executor.collect(record.handle,record.exit),record.collection))throw Error('Retained collection changed');
    }
    return record?.unstartedCancellation && record.phase==='REMOVED' ? await executor.readUnstartedCancellation(record.handle) : null;
  }

  function readRetainedRun(plan: ExecutionPlan, record: JournalRecord | null) {
    const retained = states.read(plan);
    if (record || !retained) return retained;
    const { startedAt, exitCode, finishedAt, processProblem } = retained.run;
    if (startedAt !== null || exitCode !== null || (finishedAt !== null && processProblem?.code !== 'RUN_NOT_DISPATCHED'))
      throw Error('Missing executor intent contradicts retained process/terminal evidence');
    return retained;
  }

  /** Awaited startup only, under real project kernel + mutation journal exclusion. No
   * current settings/profile/cache resolution, Docker invocation, create/start or cleanup. */
  async function recover(admissions:readonly {identity:MutationIdentity;stage:RunAdmissionStage}[],validate?:(identity:MutationIdentity,stage:RunAdmissionStage)=>void,
    revokeDispatch?:(identity:MutationIdentity,stage:RunAdmissionStage)=>boolean):Promise<void> {
    if(recovered)throw Error('Run ownership may be restored only once');recovered=true;
    try {
      for(const a of admissions)validate?.(a.identity,a.stage);
      await journal.initialize();
      const records=await journal.list(), byId=new Map(records.map(r=>[r.handle.runId,r]));
      if(byId.size!==records.length)throw Error('Duplicate executor owner');
      const ids=new Set<string>();
      states.assertInventory(admissions.map(a=>a.stage.plan));
      for(const {identity,stage} of admissions) {
        const {result:original,plan,policy}=structuredClone(stage), id=original.runId;
        assertRunAdmission(identity, plan, id, ids);
        ids.add(id);knownPlans.set(id,plan);
        const executor=executorFromOriginal(plan,policy);byRun.set(id,executor);
        const record=byId.get(id)??null;
        const cancellation=await checkExecutorEvidence(executor, record, plan);
        const retained=readRetainedRun(plan,record);
        // Read and revoke original-admission authority under its native lifetime lease.
        // Missing executor intent, phase, run-state or timestamps are NEVER a certificate.
        const undispatched=!record && !!revokeDispatch?.(identity,stage);
        if(undispatched)noDispatchProof.set(id,()=>revokeDispatch!(identity,stage));
        runner.restore({sessionId:identity.sessionId,original,plan,adapter:adapters.get(plan.profile),
          handle:record?.handle??null,exit:record?.exit??null,collection:record?.collection??null,outcome:record?.outcome??null,
          removed:record?.phase==='REMOVED',noProcess:undispatched,cancellation,retained});
      }
      if(records.some(r=>!ids.has(r.handle.runId)))throw Error('Executor orphan has no unique original admission');
      await assertAccounted();
    } catch(error) { recoveryError=error; }
  }
  async function stopAll():Promise<void> {
    await assertAccounted();await runner.stopAll();await assertAccounted(true);
  }
  async function readNetworkOutcome(context: RuntimeServiceNetworkContext, requestId: string) {
    // An unreceipted bridge may indicate a lost create response. Only the
    // validated intent for this request can authorize reconciliation.
    let absent = false;
    try {
      const receipt = await inspectRuntimeServiceNetwork(context);
      if (receipt) return receipt;
      absent = true;
    } catch { context.assertCurrent(); }
    context.assertCurrent();
    if (serviceNetworkIntent(context, requestId)) return null;
    if (absent) throw new NetworkMaintenanceAbsence('NOT_DISPATCHED');
    throw Error('Original dispatch is unconfirmed; never retry create without its durable helper intent');
  }

  async function executeNetworkRequest(context: RuntimeServiceNetworkContext, requestId: string, reconcileOnly: boolean) {
    try { return await prepareRuntimeServiceNetwork({...context, requestId, reconcileOnly}); }
    catch (error) {
      context.assertCurrent();
      // The service ledger validates the proof against the original intent.
      // Independently confirm that the network is still absent on this engine.
      if (serviceNetworkIntent(context, requestId) === 'ABSENT' && await inspectRuntimeServiceNetwork(context) === null) {
        context.assertCurrent();
        throw new NetworkMaintenanceAbsence('ABSENCE_CONFIRMED');
      }
      throw error;
    }
  }

  async function prepareServiceNetwork(original:RuntimeNetworkPrepareRequest,recovery:boolean,originalContext:NetworkMaintenanceContext|null,stage:(context:NetworkMaintenanceContext)=>void,assertAdmission:()=>void) {
    const request=structuredClone(original);
    return maintenanceQueue.run(()=>core.workspace._withQueuedMutation(async()=>{
      const source=core.readSettings(), runtime=configuration.resolved;
      const guard=()=>{check();assertAdmission();
        if((!recovery && (!runtime || request.configurationGeneration!==configuration.configurationGeneration ||
            core.workspace.workspaceVersion!==request.expectedWorkspaceVersion)) || core.readSettings().sourceSha256!==source.sourceSha256)
          throw new AppError(409,'PROJECT_STATE_CHANGED','Maintenance source/configuration changed.');
        if(runner.list().some(r=>['QUEUED','RUNNING','STOPPING','PROCESS_STOP_UNCONFIRMED'].includes(r.status)))
          throw new AppError(409,'RUN_IN_PROGRESS','Active/unsettled Run excludes network maintenance.');
      };
      guard();await assertAccounted();
      if((await journal.list()).some(r=>r.phase!=='REMOVED'))throw new AppError(409,'RUN_IN_PROGRESS','Durable orphan Run excludes network maintenance; reconcile that exact owner first.');
      guard();
      let engineId:string, purpose:NetworkMaintenanceContext['purpose'];
      if(recovery) {
        if(!originalContext)throw new NetworkMaintenanceAbsence('NOT_DISPATCHED');
        if(!same(originalContext.layout,layout))throw Error('Retained original maintenance layout mismatch; no replay');
        engineId=originalContext.engineId;purpose=originalContext.purpose;
      } else {
        const run=source.settings?.runProfiles.find(r=>r.kind==='RUN_MAIN');
        if(!runtime || !run)throw new AppError(409,'PREPARE_REQUIRED','Select a verified prepared runtime and explicit main task first.');
        if(run.task.entry.kind!=='SPRING_BOOT')throw new AppError(409,'SERVICE_NETWORK_INELIGIBLE','Only an explicitly saved HTTP Main task can prepare this network.');
        const valid=await adapters.get(runtime.profile).validate(runtime.profile,run);guard();
        if(!valid.valid)throw new AppError(409,'SERVICE_NETWORK_INELIGIBLE','Save a valid HTTP Main task before preparation.');
        const selected=await prepared.resolve(runtime,'RUN_MAIN',run);guard();engineId=selected.engineId;
        purpose='http-nat-v1';stage({layout:structuredClone(layout),engineId,purpose});guard();
      }
      const context={layout,transport:options.transport,engineId,purpose,assertCurrent:guard};
      if (recovery) {
        const receipt = await readNetworkOutcome(context, request.requestId);
        guard();
        if (receipt) return receipt;
      }
      return executeNetworkRequest(context, request.requestId, recovery);
    }));
  }
  return { runner, recover, assertAccounted, stopAll, start:(original:RunRequestV2,admit?:OriginalRunAdmission)=>{const request=structuredClone(original);return maintenanceQueue.run(()=>start(request,admit));}, prepareServiceNetwork, readiness: dependencies,
    readinessForSettings: (settings: SettingsV2): RuntimeReadinessDependencies => ({ execution: { readiness: readinessFor(structuredClone(settings)) }, probe: prepared }), journal };
}
