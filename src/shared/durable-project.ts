import type { CoachConnectorsView } from './coach-connectors';
import type { CoachModelOption, CoachModelTier } from './coachModel';

/** A training project is independent of any exercise's runtime ProjectV2. */
export type Locale = 'pl' | 'en';
export interface ProjectEditorView {
  selection: {startLineNumber:number;startColumn:number;endLineNumber:number;endColumn:number};
  position: {lineNumber:number;column:number};
  scrollTop:number;
  scrollLeft:number;
}
export interface ProjectWorkspace {
  editorViews?: Record<string,ProjectEditorView>;
  sidebarTab?: 'files'|'task'|'chat'|'environment';
  bottomTab?: 'console'|'report';
  openTabs: string[];
  activePath: string | null;
}
export interface DurableProject {
  id: string;
  name: string;
  directory: string;
  projectFile: string;
  exercisePath: string | null;
  workspace: ProjectWorkspace;
  locale: Locale;
  coachModelTier?: CoachModelTier;
  sprint?: import("./sprint").SprintState;
}
export interface DurableProjectState {
  coachConnectors?: CoachConnectorsView;
  coachModelOptions?: CoachModelOption[];
  durableProject: DurableProject | null;
  locale: Locale;
  coachModelTier?: CoachModelTier;
  projectError: string | null;
}
export const isLocale = (value: unknown): value is Locale => value === 'pl' || value === 'en';
function workspaceRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const safeTab = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= 1024 &&
    !/[\\:\x00-\x1f<>"|?*]/.test(p) && !p.startsWith('/') && p.split('/').every(s => s && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s) && !/^\.pair(?:coding|coach)$/i.test(s) && !s.toLowerCase().endsWith('.paircoding.json'));

function validEditorViews(views: ProjectWorkspace['editorViews'], tabs: Set<string>) {
  if (views === undefined) return true;
  if (!workspaceRecord(views) || Object.keys(views).length > tabs.size) return false;
  const coords=(o:unknown,keys:string[]):boolean=>!!o && typeof o==='object' && workspaceRecord(o) && Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k)&&Number.isSafeInteger((o as Record<string,unknown>)[k])&&Number((o as Record<string,unknown>)[k])>0&&Number((o as Record<string,unknown>)[k])<=1e8);
  const validView=(view:ProjectEditorView):boolean=>workspaceRecord(view) && Object.keys(view).length===4 &&
    Object.keys(view).every(k=>['selection','position','scrollTop','scrollLeft'].includes(k)) &&
    coords(view.position,['lineNumber','column']) && coords(view.selection,['startLineNumber','startColumn','endLineNumber','endColumn']) &&
    (view.selection.startLineNumber<view.selection.endLineNumber || view.selection.startLineNumber===view.selection.endLineNumber && view.selection.startColumn<=view.selection.endColumn) &&
    Number.isFinite(view.scrollTop) && view.scrollTop>=0 && view.scrollTop<=1e8 && Number.isFinite(view.scrollLeft) && view.scrollLeft>=0 && view.scrollLeft<=1e8;
  return Object.entries(views).every(([key,view])=>tabs.has(key) && validView(view));
}

export function validProjectWorkspace(value: unknown): value is ProjectWorkspace {
  if (!workspaceRecord(value)) return false;
  const v = value as ProjectWorkspace;
  if (!Array.isArray(v.openTabs) || v.openTabs.length > 100) return false;
  const tabs = new Set<string>();
  // Array.every skips holes. Persisting one would turn it into a null tab on reopen.
  for (const tab of v.openTabs) {
    if (!safeTab(tab) || tabs.has(tab)) return false;
    tabs.add(tab);
  }
  if (v.activePath !== null && !tabs.has(v.activePath)) return false;
  return Object.keys(v).every(k => ['openTabs', 'activePath','sidebarTab','bottomTab','editorViews'].includes(k)) &&
    (v.sidebarTab===undefined || ['files','task','chat','environment'].includes(v.sidebarTab)) &&
    (v.bottomTab===undefined || ['console','report'].includes(v.bottomTab)) &&
    validEditorViews(v.editorViews, tabs);
}
