import { isLegacyCoachModelTier } from '../../shared/coachModel';
import { defaultClaudeModels, llmSettings } from './llmConfig';
import type { CoachConnectorsView } from '../../shared/coach-connectors';
import { defaultCoachProvider, selectedCoachProvider, type CoachProvider } from './provider';

type Selection = 'changed' | 'unchanged' | 'unknown' | 'busy' | 'failed';
const options = [
  { id: 'codex', label: 'Codex CLI' },
  { id: 'claude', label: 'Claude CLI' },
  { id: 'openaiurl', label: 'URL API' },
] as const;
type ConnectorId = typeof options[number]['id'];
const validId = (id: unknown): id is ConnectorId => options.some(option => option.id === id);

export class ConnectorManager {
  private selected = selectedCoachProvider();
  private readonly models = (() => { try { return llmSettings(); } catch { return undefined; } })();
  private revision = 0;
  private pending: ConnectorId | null = null;
  private cancellation: AbortController | null = null;

  view(): CoachConnectorsView {
    return {options:options.map(option => ({...option})),
      activeId:validId(this.selected) ? this.selected : null, pendingId:this.pending};
  }

  activeModels() {
    const catalog = this.selected === 'claude' ? this.models?.claude ?? defaultClaudeModels : this.models;
    if (!catalog) return;
    const profiles = catalog.profiles.map(({id, label, highlight}) => ({id, label, ...(highlight && {highlight})}));
    profiles.sort((a,b) => Number(b.id === catalog.defaultProfile) - Number(a.id === catalog.defaultProfile));
    return {defaultProfile:catalog.defaultProfile, profiles};
  }

  profileScope(): string | undefined { return this.selected === 'claude' ? this.selected : undefined; }

  supportsProfile(tier: string): boolean {
    return (!this.profileScope() && isLegacyCoachModelTier(tier)) ||
      (this.activeModels()?.profiles.some(profile => profile.id === tier) ?? false);
  }

  resolveModel(preferred?: string): string {
    return preferred && this.supportsProfile(preferred) ? preferred : this.activeModels()?.defaultProfile ?? 'auto';
  }

  get switching() { return this.pending !== null; }

  async select(id: unknown, pending: () => void, beforeCommit: () => void): Promise<Selection> {
    if (!validId(id)) return 'unknown';
    if (this.switching) return 'busy';
    if (this.selected === id) return 'unchanged';

    const controller = new AbortController();
    this.pending = id;
    this.cancellation = controller;
    try {
      pending();
      const candidate = defaultCoachProvider(undefined, undefined, id);
      if (candidate.locallyAvailable?.() === false) return 'failed';
      await candidate.prepare?.(controller.signal);
      controller.signal.throwIfAborted();
      beforeCommit();
      this.selected = id;
      this.revision++;
      return 'changed';
    } catch { return 'failed'; }
    finally { this.pending = null; this.cancellation = null; }
  }

  close() { this.cancellation?.abort(); }

  bind(sessions?: Parameters<typeof defaultCoachProvider>[0], budget?: Parameters<typeof defaultCoachProvider>[1]): CoachProvider {
    let version = this.revision;
    let provider = defaultCoachProvider(sessions, budget, this.selected);
    const current = () => {
      if (version !== this.revision) {
        provider = defaultCoachProvider(sessions, budget, this.selected);
        version = this.revision;
      }
      return provider;
    };
    return {
      get name() { return current().name; },
      get mode() { return current().mode; },
      get defaultModelTier() { return current().defaultModelTier; },
      get explicitOnly() { return current().explicitOnly; },
      locallyAvailable: () => current().locallyAvailable?.() ?? true,
      resetExerciseThread: () => current().resetExerciseThread?.(),
      decide: (context, signal) => current().decide(context, signal),
      get generateReport() {
        const owner = current();
        return owner.generateReport?.bind(owner);
      },
    };
  }
}
