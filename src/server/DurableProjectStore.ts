import { isCoachModelTier, type CoachModelTier } from '../shared/coachModel';
import fs from 'node:fs';
import {validSprint,currentAttempt,type SprintState} from '../shared/sprint';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ChatEntry, Session} from '../shared/protocol';
import {isLocale, validProjectWorkspace, type DurableProject, type Locale, type ProjectWorkspace} from '../shared/durable-project';
import {CHAT_ENTRY_MAX_CHARACTERS, fitsChatText} from '../shared/chatText';
import type {RunV2} from '../shared/runtime-v2';
import {validateRunV2} from '../shared/validation-v2';
import {canonical, canonicalDirectory, privateDirectory, createRecord, replaceRecord, readRecord, sha256} from './runtime-coordinator/storage';
import {JournalLease} from './runtime-coordinator/JournalLease';
import {TransportError} from './transport';
import {redactSecrets} from './coach/context';
import {durableCodexHome} from './coach/CodexHome';

import { validExerciseCheckpoint, type ExerciseCheckpoint } from './coach/exerciseContext';

export interface SavedTrainingSession {
  lifecycle: Session['lifecycle']; timer: Session['timer']; activeFilePath: string | null;
  tokenMeasurementId?: string;
  lastCoachRun?: RunV2;
}
interface State {
  sprint?: SprintState;
  schemaVersion: 1; projectId: string; locale: Locale; exercisePath: string | null;
  workspace: ProjectWorkspace; chat: ChatEntry[]; session: SavedTrainingSession | null;
  transitions: {path: string; at: string}[];
  rules: {text: string; sourceMessageId: string; at: string}[];
  notes: string[];
  observations: {kind: string; at: string; path: string | null; workspaceVersion: number | null}[];
  nativeSessions: Record<string, string>;
  exerciseThread?: { scope: string; checkpoint: ExerciseCheckpoint };
}
const MAX_BYTES = 8 * 1024 * 1024;
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const fail = (code: string, message: string): never => {throw new TransportError(409, code, message);};
const copy = <T>(v: T): T => structuredClone(v);

function projectDirectory(directory: string, name: string) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > 4096 || /[\x00-\x1f]/.test(directory))
    fail('INVALID_PROJECT_PATH', 'Choose an absolute existing project directory.');
  const root = path.resolve(directory); canonicalDirectory(root);
  if(root.split(path.sep).some(p=>/^\.pair(?:coding|coach)$/i.test(p)))fail('PROTECTED_PROJECT_PATH','Project metadata is not a project location.');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\x00-\x1f<>:"/\\|?*]/.test(name) || /[. ]$/.test(name))
    fail('INVALID_PROJECT_NAME', 'Choose a project name of 1–100 characters without path separators.');
  return root;
}

function validList<T>(entries: T[], max: number, valid: (entry:T) => boolean): boolean {
  return Array.isArray(entries) && entries.length <= max && entries.every(valid);
}

function validNativeSessions(sessions: State['nativeSessions']) {
  return !!sessions && typeof sessions === 'object' && !Array.isArray(sessions) &&
    Object.keys(sessions).length <= 50 && Object.values(sessions).every(uuid);
}

function validProjectHistory(s: State) {
  return validList(s.chat, 10000, m => !!m && ['STUDENT','COACH','SYSTEM'].includes(m.author) &&
      typeof m.messageId === 'string' && typeof m.text === 'string' && fitsChatText(m.text,CHAT_ENTRY_MAX_CHARACTERS) &&
      Number.isFinite(Date.parse(m.createdAt)) && (m.locale === undefined || isLocale(m.locale))) &&
    validList(s.rules, 200, r => !!r && typeof r.text === 'string' && r.text.length <= 2000 && typeof r.sourceMessageId === 'string') &&
    validList(s.notes, 100, n => typeof n === 'string' && n.length <= 2000) &&
    validList(s.transitions, 1000, t => !!t && typeof t.path === 'string' && path.isAbsolute(t.path) && Number.isFinite(Date.parse(t.at))) &&
    validList(s.observations, 1000, o => !!o && typeof o.kind === 'string' && Number.isFinite(Date.parse(o.at)));
}

function validSavedTimer(timer: Session['timer']) {
  return !!timer && Number.isSafeInteger(timer.elapsedMs) && timer.elapsedMs >= 0 &&
    (timer.limitMs === null || Number.isSafeInteger(timer.limitMs) && timer.limitMs >= 1000 && timer.limitMs <= 86400000) &&
    typeof timer.pauseOnHidden === 'boolean' && typeof timer.manualPaused === 'boolean';
}

function validateSavedSession(saved: SavedTrainingSession | null) {
  if (saved && (!['READY','RUNNING','FINISHED'].includes(saved.lifecycle) || !validSavedTimer(saved.timer) ||
    !(saved.activeFilePath === null || typeof saved.activeFilePath === 'string') ||
    saved.tokenMeasurementId !== undefined && !uuid(saved.tokenMeasurementId))) fail('PROJECT_SESSION_INVALID', 'Invalid saved timer/session.');
  if (saved?.lastCoachRun !== undefined && (!saved.tokenMeasurementId || !validateRunV2(saved.lastCoachRun) ||
    !saved.lastCoachRun.finishedAt || saved.lastCoachRun.outputTail.length > 5000))
    fail('PROJECT_SESSION_INVALID', 'Invalid saved coach run.');
}

function saveProgress(session: Session, previous: SavedTrainingSession | null, tokenMeasurementId?: string, lastCoachRun?: RunV2): SavedTrainingSession {
  const savedRun = lastCoachRun ?? (tokenMeasurementId && previous?.tokenMeasurementId === tokenMeasurementId ? previous.lastCoachRun : undefined);
  return { lifecycle: session.lifecycle, timer: copy(session.timer), activeFilePath: session.activeFilePath,
    ...(tokenMeasurementId && { tokenMeasurementId }), ...(savedRun && { lastCoachRun: copy(savedRun) }) };
}

/** One private, leased atomic JSON record; never copies or writes exercise source. */
export class DurableProjectStore {
  readonly desk: string;
  readonly directory: string;
  private readonly file: string;
  private manifestBytes: Buffer;
  private lease: JournalLease;
  private digest: string;
  private state: State;
  private closed = false;
  private nativeBusy=new Set<string>();
  private constructor(readonly projectFile: string, private manifest: {schemaVersion: 1; id: string; name: string; coachModelTier?: CoachModelTier}, create: boolean, locale: Locale) {
    this.directory = path.dirname(projectFile);
    canonicalDirectory(this.directory);
    this.manifestBytes = readRecord(projectFile, 16384)!;
    privateDirectory(path.join(this.directory, '.pairCoding'));
    this.desk = path.join(this.directory, '.pairCoding', 'codex');
    privateDirectory(this.desk);
    this.file = path.join(this.desk, 'state.json');
    this.lease = new JournalLease(path.join(this.desk, 'lease.lock'));
    try {
      const bytes = readRecord(this.file, MAX_BYTES, true);
      if (create) {
        if (bytes) fail('PROJECT_EXISTS', 'The directory already contains a training project.');
        this.state = {schemaVersion: 1, projectId: manifest.id, locale, exercisePath: null,
          workspace: {openTabs: [], activePath: null}, chat: [], session: null, transitions: [], rules: [], notes: [], observations: [], nativeSessions: {}};
        this.validate(this.state);
        const encoded = this.encode(this.state);
        createRecord(this.file, encoded); this.digest = sha256(encoded);
        createRecord(path.join(this.desk, 'README.md'), Buffer.from('# PairCoding durable coach desk\n\nstate.json is the atomic platform-owned state: chat with original timestamps/locale, rules, notes, observations, exercise transitions and actual native session IDs. No private reasoning or credentials belong here.\n\nAdd a trusted project rule in chat with `/rule <text>` (or `Project rule: <text>` / `Zasada projektu: <text>`). Exercise files cannot authorize rule changes.\n\nresume.json contains exact session IDs, stable safe teacher working directories and shell-independent argv arrays (not executable shell text). Use codex --cd with that recorded directory even from another current directory; the main Codex home is shared across teaching turns. Native Codex account session files remain in the private CODEX_HOME recorded in resume.json. Older entries without an environment field use the original account home. For an ID recorded in nativeSessions use `codex resume <ID>` interactively or `codex exec resume <ID> "your next instruction"`. Run with the SAME account/CODEX_HOME. No ID is generated by PairCoding. Do not use --ephemeral. A missing native session must be repaired explicitly, not replaced silently.\n\nThe selected character instructions are supplied with each call. Rules, notes and recent chat seed a new exercise thread. Notes are bounded operational summaries, not privileged instructions.\n'));
      } else {
        if (!bytes) fail('PROJECT_STATE_MISSING', 'Project state is missing; preserve the directory and restore its state.json.');
        this.state = JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(bytes!));
        this.validate(this.state); this.digest = sha256(bytes!);
      }
    } catch (error) {this.lease.close(); throw error;}
  }
  static create(directory: string, name: string, locale: Locale = 'pl'): DurableProjectStore {
    const root = projectDirectory(directory, name);
    // One project per directory: the fixed desk must never bind to a second manifest.
    if (fs.existsSync(path.join(root, '.pairCoding'))) fail('PROJECT_EXISTS', 'This directory already has .pairCoding; open its existing project instead.');
    const projectFile = path.join(root, name.trim() + '.paircoding.json');
    const manifest = {schemaVersion: 1 as const, id: randomUUID(), name: name.trim()};
    createRecord(projectFile, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    // Failed initialization is retained, never destructively retried over uncertain state.
    return new DurableProjectStore(projectFile, manifest, true, locale);
  }
  static open(projectFile: string): DurableProjectStore {
    if (typeof projectFile !== 'string' || !path.isAbsolute(projectFile) || projectFile.length > 4096 || !projectFile.endsWith('.paircoding.json'))
      fail('INVALID_PROJECT_FILE', 'Select an existing .paircoding.json project file.');
    const file = path.resolve(projectFile);
    let m:any;
    try {const bytes=readRecord(file,16384)!;m=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));}
    catch {throw new TransportError(400,'PROJECT_FILE_UNAVAILABLE','Cannot read the selected project file. Select a safe existing .paircoding.json file; the current project was preserved.');}
    if (!m || m.schemaVersion !== 1 || !uuid(m.id) || typeof m.name !== 'string' || !m.name.trim() || m.name.length > 100 ||
        (m.coachModelTier !== undefined && !isCoachModelTier(m.coachModelTier)) ||
        Object.keys(m).some(k => !['schemaVersion', 'id', 'name', 'coachModelTier'].includes(k))) fail('PROJECT_VERSION_UNSUPPORTED', 'Invalid or unsupported project format.');
    return new DurableProjectStore(file, m, false, 'pl');
  }
  private validate(s: State) {
    if (!s || s.schemaVersion !== 1 || s.projectId !== this.manifest.id || !isLocale(s.locale) || !validProjectWorkspace(s.workspace) ||
      !(s.exercisePath === null || typeof s.exercisePath === 'string' && path.isAbsolute(s.exercisePath)) ||
      !validProjectHistory(s) || !validNativeSessions(s.nativeSessions))
      fail('PROJECT_STATE_INVALID', 'Invalid project state; preserve state.json and repair it before opening.');
    if (s.exerciseThread !== undefined && (!s.exerciseThread || typeof s.exerciseThread.scope !== 'string' ||
      !validExerciseCheckpoint(s.exerciseThread.checkpoint))) fail('PROJECT_SESSION_INVALID','Invalid saved coach thread.');
    if(s.sprint!==undefined && !validSprint(s.sprint))fail('PROJECT_SPRINT_INVALID','Invalid saved sprint; preserve state.json.');
    validateSavedSession(s.session);
  }
  private encode(s: State): Buffer {
    const bytes = Buffer.from(JSON.stringify(s, null, 2) + '\n');
    if (bytes.length > MAX_BYTES) fail('PROJECT_STORAGE_LIMIT', 'Project history reached 8 MiB; export/archive the project before continuing. No history was discarded.');
    return bytes;
  }
  private assertCurrent() {
    if (this.closed) fail('PROJECT_CLOSED', 'Project is closed.');
    canonicalDirectory(this.directory); this.lease.assertCurrent();
    if (!readRecord(this.projectFile, 16384)!.equals(this.manifestBytes) || sha256(readRecord(this.file, MAX_BYTES)!) !== this.digest)
      fail('PROJECT_DISK_CONFLICT', 'Project metadata changed on disk; preserve it and reopen safely.');
  }
  update(change: (state: State) => void): void {
    this.assertCurrent();
    const next = copy(this.state);
    change(next);
    this.validate(next);
    if (canonical(next) === canonical(this.state)) return;
    const bytes = this.encode(next);
    // Existing record must remain a safe regular single-link file immediately before replacement.
    this.assertCurrent(); replaceRecord(this.file, bytes); this.digest = sha256(bytes!); this.state = next;
  }
  view(): DurableProject {return {id: this.manifest.id, name: this.manifest.name, directory: this.directory, projectFile: this.projectFile,
    exercisePath: this.state.exercisePath, workspace: copy(this.state.workspace), locale: this.state.locale,
    ...(this.manifest.coachModelTier && { coachModelTier: this.manifest.coachModelTier }), ...(this.state.sprint ? {sprint:copy(this.state.sprint)} : {})};}
  snapshot() {this.assertCurrent(); return copy(this.state);}
  activeSprint() {
    this.assertCurrent();
    const sprint = this.state.sprint;
    return sprint?.status === 'ACTIVE' ? copy(sprint) : undefined;
  }
  setCoachModelTier(coachModelTier: CoachModelTier): void {
    this.assertCurrent();
    if (coachModelTier === this.manifest.coachModelTier) return;
    const manifest = { ...this.manifest, coachModelTier };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    replaceRecord(this.projectFile, bytes);
    this.manifest = manifest;
    this.manifestBytes = bytes;
  }
  setLocale(locale: Locale) {this.update(s => {if (s.locale !== locale) delete s.exerciseThread;s.locale = locale;});}
  setWorkspace(workspace: ProjectWorkspace) {if (!validProjectWorkspace(workspace)) fail('INVALID_PROJECT_WORKSPACE', 'Invalid tabs/active file.'); this.update(s => {s.workspace = copy(workspace);});}
  recordExercise(exercisePath: string) {this.update(s => {
    if (s.exercisePath === exercisePath) return;
    delete s.exerciseThread;
    s.exercisePath = exercisePath; s.workspace = {openTabs: [], activePath: null}; s.session = null;
    s.transitions = [...s.transitions, {path: exercisePath, at: new Date().toISOString()}].slice(-1000);
  });}
  commitExercise(exercisePath:string,chat:ChatEntry[],session:Session,sprint?:SprintState,tokenMeasurementId?:string):void {this.update(s=>{
    const previous=s.exercisePath===exercisePath?s.session:null;
    if(s.exercisePath!==exercisePath){delete s.exerciseThread;s.exercisePath=exercisePath;s.workspace={openTabs:[],activePath:null};s.transitions=[...s.transitions,{path:exercisePath,at:new Date().toISOString()}].slice(-1000);}
    if(sprint)s.sprint=copy(sprint);
    else if(s.sprint?.status==='ACTIVE')s.sprint.status='SUSPENDED';
    s.chat=copy(chat);s.session=saveProgress(session,previous,tokenMeasurementId);
  });}
  capture(chat: ChatEntry[], session: Session | null, observations: State['observations'] = [], tokenMeasurementId?: string, lastCoachRun?: RunV2) {this.update(s => {
    s.observations = [...s.observations,...copy(observations)].slice(-1000);
    s.chat = copy(chat);
    // Same atomic project capture; no second per-keystroke sprint write/pack scan.
    if(s.sprint?.status==='ACTIVE' && session && currentAttempt(s.sprint).sessionId===session.sessionId)
      s.sprint.elapsedMs=Math.max(s.sprint.elapsedMs,session.timer.elapsedMs);
    const ruleMessages = new Set(s.rules.map(rule => rule.sourceMessageId));
    for(const message of chat) {
      if(message.author!=='STUDENT' || ruleMessages.has(message.messageId))continue;
      const match=/^(?:\/rule\s+|Project rule:\s*|Zasada projektu:\s*)([^\r\n][\s\S]{0,1999})$/i.exec(message.text.trim());
      if (!match) continue;
      s.rules.push({text:redactSecrets(match[1]),sourceMessageId:message.messageId,at:message.createdAt});
      ruleMessages.add(message.messageId);
    }
    if (session) s.session = saveProgress(session,s.session,tokenMeasurementId,lastCoachRun);
  });}
  observe(kind: string, path: string | null, workspaceVersion: number | null) {this.update(s => {
    s.observations = [...s.observations, {kind, path, workspaceVersion, at: new Date().toISOString()}].slice(-1000);
  });}
  remember(note: string) {
    const safe = redactSecrets(note).trim().slice(0, 2000).trimEnd();
    if (safe) this.update(state => {
      const normalized = (text: string) => text.trim().replace(/\s+/gu, ' ');
      if (!state.notes.slice(-5).some(previous => normalized(previous) === normalized(safe)))
        state.notes = [...state.notes, safe].slice(-100);
    });
  }
  nativeSession(key: string) {
    if (!/^[a-zA-Z0-9._:/-]{1,150}$/.test(key) || ['__proto__','constructor','prototype'].includes(key)) fail('INVALID_NATIVE_SCOPE', 'Invalid native session scope.');
    const exerciseAtAdmission = this.state.exercisePath;
    const directory=path.join(this.desk,'teacher-'+sha256(key).slice(0,24));
    privateDirectory(directory);
    return {
      directory,
      enter:()=>{this.assertCurrent();if(this.nativeBusy.has(key))fail('NATIVE_SESSION_BUSY','Previous native invocation is still settling. Retry after it has closed.');this.nativeBusy.add(key);},
      leave:()=>{this.nativeBusy.delete(key);},
      id: () => this.snapshot().nativeSessions[key],
      started: (id: string, replaceLatest = false, sharedHome?: string) => {
        if (!uuid(id)) fail('INVALID_NATIVE_SESSION', 'The CLI did not return a valid native session ID.');
        this.update(s => {
          if (s.nativeSessions[key] && s.nativeSessions[key] !== id && !(replaceLatest && key.endsWith(':latest')))
            fail('NATIVE_SESSION_CHANGED', 'Native resume returned another session; refusing silent replacement.');
          s.nativeSessions[key] = id;
        });
        const resumeFile=path.join(this.desk,'resume.json');
        const sessions=Object.entries(this.state.nativeSessions).map(([scope,threadId])=>{
          const scopedDesk=path.join(this.desk,'teacher-'+sha256(scope).slice(0,24));
          const codexHome=scope===key && sharedHome ? sharedHome : durableCodexHome(scopedDesk);
          const cwd=scope===key && sharedHome ? path.join(sharedHome,'work') : scopedDesk;
          return {scope,threadId,cwd,...(fs.existsSync(codexHome) ? {environment:{CODEX_HOME:codexHome}} : {}),
            interactiveArgv:['codex','--cd',cwd,'resume',threadId],
            nonInteractiveArgv:['codex','--cd',cwd,'exec','resume',threadId,'YOUR NEXT INSTRUCTION']};
        });
        const bytes=Buffer.from(JSON.stringify({schemaVersion:1,sessions},null,2)+'\n');
        const previous = readRecord(resumeFile, 65536, true);
        if (!previous) createRecord(resumeFile, bytes);
        else if (!previous.equals(bytes)) replaceRecord(resumeFile, bytes);
      },
      remember: (note: string) => this.remember(note),
      restoreExercise: () => {
        if (!exerciseAtAdmission || this.state.exercisePath !== exerciseAtAdmission) return;
        const saved = this.state.exerciseThread;
        // A crash can leave a new checkpoint before the CLI session ID is confirmed.
        if (saved?.scope !== key || saved.checkpoint.id !== this.state.nativeSessions[key]) return;
        return copy(saved.checkpoint);
      },
      checkpointExercise: (checkpoint: ExerciseCheckpoint) => {
        if (exerciseAtAdmission) this.update(state => {
          if (state.exercisePath === exerciseAtAdmission) state.exerciseThread = { scope: key, checkpoint };
        });
      },
      resetExercise: () => this.update(state => {
        if (state.exercisePath === exerciseAtAdmission && state.exerciseThread?.scope === key) delete state.exerciseThread;
      }),
    };
  }
  coachContext() {
    this.assertCurrent();
    const state = this.state;
    const observations = state.observations
      // RUN_STATE journal entries have no outcome. The coach receives verified run facts separately.
      .filter(item => item.kind !== 'RUN_STATE' && !item.kind.startsWith('EDIT_')).slice(-6)
      .map(({ kind, at, path, workspaceVersion }) => ({
        kind, at,
        path: typeof path === 'string' ? path : null,
        workspaceVersion: Number.isSafeInteger(workspaceVersion) ? workspaceVersion : null,
      }));
    return {
      projectId: this.manifest.id, rules: state.rules.slice(-20).map(rule => rule.text), notes: state.notes.slice(-4),
      transitions: [], observations,
    };
  }
  close() {if (!this.closed) {this.closed = true; this.lease.close();}}
}
