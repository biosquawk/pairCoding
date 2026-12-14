import { t, problemText } from '../i18n';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useLayoutEffect, useState, useRef } from 'react';
import { ProjectSettings, SnapshotItem, TaskMode } from '../types/paircoach';
import { parseRunProfiles, parseContextPatterns } from '../services/settingsValidation';
import { Bot, Code2, FileCheck, RotateCcw, Settings, X } from 'lucide-react';

interface ProjectSettingsModalProps {
  settingsVersion?:number; connected?:boolean; canSave?:boolean; onOpenRuntimeSettings?:()=>void;
  isOpen: boolean;
  settings: ProjectSettings;
  snapshots?: SnapshotItem[];
  snapshotsError?: string | null;
  saveProblem?: string;
  rootPath?: string;
  onOpenProject?: (rootPath: string) => Promise<boolean>;
  onClose: () => void;
  onSave: (updated: ProjectSettings) => void | Promise<boolean>;
  onRestoreSnapshot?: (id: string) => void;
}

function ExerciseFolder({rootPath,disabled,opening,setOpening,onOpenProject,onClose}: {
  rootPath?: string; disabled:boolean; opening:boolean; setOpening:(busy:boolean)=>void;
  onOpenProject:(rootPath:string)=>Promise<boolean>; onClose:()=>void;
}) {
  const input=useRef<HTMLInputElement>(null);
  const [folderPath,setFolderPath]=useState(rootPath ?? '');
  const [folderError,setFolderError]=useState('');
  useEffect(()=>{ if(folderError && !opening) input.current?.focus(); },[folderError,opening]);
  const openFolder=async (event:React.FormEvent) => {
    event.preventDefault();
    if(disabled)return;
    const directory=folderPath.trim();
    if(!directory){setFolderError(t("Podaj ścieżkę lokalnego folderu."));return;}
    setOpening(true); setFolderError('');
    try {
      const opened=await onOpenProject(directory);
      if(!input.current)return;
      if(opened)onClose();
      else setFolderError(t("Nie otwarto folderu. Sprawdź błąd połączenia lub rozstrzygnij draft."));
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : t("Nie otwarto folderu. Sprawdź błąd połączenia lub rozstrzygnij draft."));
    } finally {setOpening(false);}
  };
  return <form onSubmit={openFolder} className="pt-4 text-xs">
    <fieldset disabled={disabled} className="p-3 rounded bg-zinc-950 border border-zinc-800 space-y-2">
      <label htmlFor="project-folder" className="block font-semibold">{t("Lokalny folder zadania")}</label>
      <input id="project-folder" ref={input} value={folderPath} onChange={event => setFolderPath(event.target.value)} className="w-full bg-zinc-900 border border-zinc-700 rounded px-2 py-1" placeholder="C:/Zadania/kata" />
      <p className="text-zinc-400">{t("Podaj ścieżkę folderu na komputerze serwera. W nowym ćwiczeniu AI jest domyślnie włączone. Przy zmianie folderu najpierw potwierdzimy zapis.")}</p>
      <button type="submit" className="px-3 py-1.5 bg-blue-700 rounded">
        {opening ? t("Otwieranie…") : t("Otwórz wskazany folder")}
      </button>
      {folderError && <p role="alert" className="text-amber-300">{problemText(folderError)}</p>}
    </fieldset>
  </form>;
}

function RecoverySnapshots({snapshots, snapshotsError, onRestoreSnapshot, onClose}:
  Pick<ProjectSettingsModalProps, 'snapshotsError' | 'onRestoreSnapshot' | 'onClose'> & {snapshots: SnapshotItem[]}) {
  return (
    <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
      <div className="flex items-center justify-between">
        <label className="font-semibold text-zinc-200 flex items-center gap-1.5">
          <RotateCcw className="w-3.5 h-3.5 text-blue-400" />
          <span>{t("Kopie odzyskiwania (Snapshots)")}</span>
        </label>
        <span className="text-[10px] text-zinc-500 font-mono">
          {snapshots.length} {snapshots.length === 1 ? t("kopia") : t("kopii")}
        </span>
      </div>

      {snapshotsError && <p role="alert" className="text-amber-300">{t("Nie można pobrać kopii:")}{' '}{problemText(snapshotsError)}</p>}
      {snapshots.length === 0 ? (
        <p className="text-[11px] text-zinc-500 italic">{t("Brak zapisanych migawek stanu projektu.")}</p>
      ) : (
        <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
          {snapshots.map((snap) => (
            <div
              key={snap.id}
              className="flex items-center justify-between p-2 rounded bg-zinc-900/90 border border-zinc-800/80 text-[11px] hover:border-zinc-700 transition-colors"
            >
              <div className="min-w-0 flex-1 pr-2">
                <div className="font-medium text-zinc-200 truncate">{snap.label}</div>
                <div className="text-[10px] text-zinc-500 font-mono">
                  {new Date(snap.timestamp).toLocaleTimeString()} · {snap.files.length} {' '}{t("plików")}{' '}</div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onRestoreSnapshot?.(snap.id);
                  onClose(); // Actual restore requires a server proposal and explicit confirmation.
                }}
                className="px-2.5 py-1 rounded text-xs font-semibold shrink-0 bg-zinc-800 hover:bg-blue-600 text-zinc-200 border border-zinc-700"
              >
                <RotateCcw className="w-3 h-3" />
                {t("Poproś o przywrócenie")}{' '}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const ProjectSettingsModal: React.FC<ProjectSettingsModalProps> = ({
  settingsVersion=0,connected=true,canSave=true,onOpenRuntimeSettings,saveProblem,
  isOpen,
  settings,
  snapshots = [],
  snapshotsError,
  rootPath,
  onOpenProject,
  onClose,
  onSave,
  onRestoreSnapshot,
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState(false);
  const [profilesJson, setProfilesJson] = useState(() => JSON.stringify(settings.wireRunProfiles ?? [], null, 2));
  const [patternsJson, setPatternsJson] = useState(() => JSON.stringify(settings.contextPatterns ?? [], null, 2));
  const [settingsError, setSettingsError] = useState('');
  const [openingVersion, setOpeningVersion] = useState<number | null>(isOpen && connected ? settingsVersion : null);
  const [saving, setSaving] = useState(false);
  const busy = saving || opening;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!isOpen || !dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>('button, input, textarea, select, details > summary:first-of-type, [tabindex="0"]'))
      .filter(el => !el.matches(':disabled') && el.getClientRects().length > 0);
    (focusable()[0] ?? dialog).focus();
    const keys = (event: KeyboardEvent) => {
      const awaitingConfirmation = dialog.getAttribute('aria-busy') === 'true';
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!awaitingConfirmation) onClose();
      }
      if (event.key !== 'Tab') return;
      const targets = awaitingConfirmation ? [] : focusable();
      const first = targets[0], last = targets.at(-1), active = document.activeElement;
      if (targets.some(target => target === active) && active !== (event.shiftKey ? first : last)) return;
      event.preventDefault();
      ((event.shiftKey ? last : first) ?? dialog).focus();
    };
    dialog.addEventListener('keydown', keys);
    return () => { dialog.removeEventListener('keydown', keys); previous?.focus(); };
  }, [isOpen]);
  useLayoutEffect(() => { if (isOpen && busy) dialogRef.current?.focus(); }, [isOpen, busy]);
  const [aiConsent, setAiConsent] = useState(settings.aiConsent);
  const [taskMode, setTaskMode] = useState<TaskMode>(settings.taskMode);
  const [taskFilePath, setTaskFilePath] = useState(settings.taskFilePath);
  const [reviewNotesPath, setReviewNotesPath] = useState(settings.reviewNotesPath);


  // Seed the draft from the first connected state. Keep edits across reconnects.
  useEffect(() => {
    if (!isOpen) {
      setOpeningVersion(null);
      return;
    }
    if (!connected || openingVersion !== null) return;
    setOpeningVersion(settingsVersion);
    setAiConsent(settings.aiConsent);
    setTaskMode(settings.taskMode);
    setTaskFilePath(settings.taskFilePath);
    setReviewNotesPath(settings.reviewNotesPath);
    setProfilesJson(JSON.stringify(settings.wireRunProfiles ?? [], null, 2));
    setPatternsJson(JSON.stringify(settings.contextPatterns ?? [], null, 2));
    setSettingsError('');
  }, [isOpen, connected, settings, settingsVersion, openingVersion]);

  if (!isOpen) return null;
  const available = connected && canSave && openingVersion === settingsVersion;
  const canSubmit = available && !busy;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault(); setSettingsError('');
    if (!canSubmit) { setSettingsError(t("Sesja, uprawnienia lub wersja zmieniły się. Zachowano formularz.")); return; }
    try {
      const wireRunProfiles = onOpenRuntimeSettings ? settings.wireRunProfiles : parseRunProfiles(profilesJson);
      const contextPatterns = parseContextPatterns(patternsJson);
      setSaving(true);
      const accepted = await onSave({ ...settings, aiConsent, taskMode, taskFilePath, reviewNotesPath, wireRunProfiles, contextPatterns });
      if (accepted === false) setSettingsError(t("Serwer nie potwierdził ustawień. Sprawdź błąd połączenia u góry; formularz pozostaje otwarty."));
      else onClose();
    } catch (error) { setSettingsError(error instanceof Error ? error.message : t("Niepoprawne ustawienia.")); }
    finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center z-50 p-4 select-none">
      <div ref={dialogRef} tabIndex={-1} aria-busy={busy} role="dialog" aria-modal="true" aria-label={t("Ustawienia Projektu i Trenera AI")} className="bg-zinc-900 border border-zinc-800 rounded-xl max-w-lg max-h-[90vh] overflow-y-auto w-full shadow-2xl p-5 text-zinc-200">
        <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
          <div className="flex items-center gap-2 font-bold text-sm text-zinc-100">
            <Settings className="w-4 h-4 text-blue-400" />
            <span>{t("Ustawienia Projektu i Trenera AI")}</span>
          </div>
          <button aria-label={t("Zamknij ustawienia")} disabled={busy} onClick={onClose} className="p-1 rounded hover:bg-zinc-800 text-zinc-400">
            <X className="w-4 h-4" />
          </button>
        </div>

        {openingVersion === null ? <p className="py-4 text-xs" role="status">{t("Oczekiwanie na ustawienia z sesji…")}</p> :
        <>
        {onOpenProject && <ExerciseFolder key={rootPath} rootPath={rootPath} disabled={!canSubmit} opening={opening}
          setOpening={setOpening} onOpenProject={onOpenProject} onClose={onClose} />}
        <form onSubmit={handleSubmit} className="py-4 text-xs">
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {/* AI Consent */}
          <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="ai-consent" className="font-semibold text-zinc-200 flex items-center gap-1.5 cursor-pointer">
                <Bot className="w-4 h-4 text-purple-400" />
                <span>{t("Zgoda na asystę Trenera AI (aiConsent)")}</span>
              </label>
              <input
                id="ai-consent"
                type="checkbox"
                checked={aiConsent}
                aria-describedby="ai-consent-details"
                disabled={!connected || !canSave}
                onChange={(e) => setAiConsent(e.target.checked)}
                className="rounded bg-zinc-900 border-zinc-700 text-blue-600 focus:ring-0"
              />
            </div>
            <p id="ai-consent-details" className="text-[11px] text-zinc-400">
              {t("Włączenie pozwala wysyłać do dostawcy AI wiadomości i dozwolony kontekst ćwiczenia. Zmiana działa dopiero po wybraniu „Zapisz Ustawienia”. Odznacz i zapisz, aby cofnąć zgodę.")}</p>
          </div>

          {/* Task Mode */}
          <div className="space-y-1">
            <label className="font-semibold text-zinc-300">{t("Tryb Zadania (taskMode):")}</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setTaskMode('IMPLEMENTATION')}
                className={`p-2.5 rounded-lg border flex items-center gap-2 text-left transition-all ${
                  taskMode === 'IMPLEMENTATION'
                    ? 'bg-blue-950/80 border-blue-500 text-blue-200'
                    : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <Code2 className="w-4 h-4 text-cyan-400 shrink-0" />
                <div>
                  <div className="font-semibold text-xs">IMPLEMENTATION</div>
                  <div className="text-[10px] opacity-75">{t("Pisanie algorytmu / Code Kata")}</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setTaskMode('CODE_REVIEW')}
                className={`p-2.5 rounded-lg border flex items-center gap-2 text-left transition-all ${
                  taskMode === 'CODE_REVIEW'
                    ? 'bg-amber-950/80 border-amber-500 text-amber-200'
                    : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <FileCheck className="w-4 h-4 text-amber-400 shrink-0" />
                <div>
                  <div className="font-semibold text-xs">CODE_REVIEW</div>
                  <div className="text-[10px] opacity-75">{t("Przegląd kodu w review.md")}</div>
                </div>
              </button>
            </div>
          </div>

          {/* Paths */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="task-file" className="block text-zinc-400 mb-1">{t("Ścieżka pliku zadania:")}</label>
              <input
                id="task-file"
                type="text"
                value={taskFilePath}
                onChange={(e) => setTaskFilePath(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-200 focus:outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label htmlFor="review-file" className="block text-zinc-400 mb-1">{t("Ścieżka notatek z review:")}</label>
              <input
                id="review-file"
                type="text"
                value={reviewNotesPath}
                onChange={(e) => setReviewNotesPath(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-200 focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>

          {onOpenRuntimeSettings && <button type="button" className="underline" onClick={onOpenRuntimeSettings}>{t("Ustawienia wykonania V2")}</button>}
          {/* Run Profiles Info */}
          <div className="p-2.5 rounded bg-zinc-950/60 border border-zinc-800/80 text-[11px] text-zinc-400">
            <p>{onOpenRuntimeSettings ? t("Uruchomienia wymagają jawnej konfiguracji V2 i gotowego środowiska. Brak gotowości nie blokuje ręcznej edycji.") : t("Jawny tryb developerskiej symulacji.")}</p><span className="font-semibold text-zinc-300">{t("Profile wykonawcze:")}{' '}</span>
            {settings.runProfiles.map((p) => p.name).join(', ')}
          </div>

          <details className="p-3 rounded bg-zinc-950 border border-zinc-800">
            <summary className="cursor-pointer font-semibold">{t("Konfiguracja Run/Test i kontekstu AI")}</summary>
            {!onOpenRuntimeSettings ? <><label htmlFor="run-profiles" className="block mb-1">{t("Profile symulacji (JSON)")}</label>
            <textarea id="run-profiles" value={profilesJson} onChange={event=>setProfilesJson(event.target.value)} spellCheck={false} className="w-full h-48 bg-zinc-900 border border-zinc-700 rounded p-2 font-mono text-xs" /></> :
              <p>{t("Program i testy edytuj przez „Ustawienia wykonania V2”. Stare lub nieznane ustawienia zachowujemy bez automatycznego przenoszenia poleceń. Jeśli serwer nie dostarczył szkicu migracji, zachowaj kopię istniejącego pliku ustawień i przygotuj jawny plik schemaVersion 2 zgodnie z dokumentacją profilu, następnie uruchom ponownie projekt.")}</p>}
            <label htmlFor="context-patterns" className="block mb-1 mt-3">{t("Wzorce plików kontekstu AI (JSON)")}</label>
            <textarea id="context-patterns" value={patternsJson} onChange={event => setPatternsJson(event.target.value)} spellCheck={false} className="w-full h-24 bg-zinc-900 border border-zinc-700 rounded p-2 font-mono text-xs" />
            <p className="text-zinc-500">{t("Np. [\"**/*.ts\", \"**/*.md\"]. Bez zgody AI nic nie jest wysyłane. Sekrety są wykluczone niezależnie od wzorców.")}</p>
          </details>
          {settingsError && <p role="alert" className="text-amber-300"><strong>SETTINGS_UNCONFIRMED</strong> · {problemText(saveProblem || settingsError)}</p>}

          <RecoverySnapshots snapshots={snapshots} snapshotsError={snapshotsError}
            onRestoreSnapshot={onRestoreSnapshot} onClose={onClose} />

          {!available && !saving && !settingsError && <p role="alert">
            <strong>{!connected ? 'SESSION_OFFLINE' : openingVersion !== settingsVersion ? 'SETTINGS_VERSION_CHANGED' : 'SETTINGS_BUSY'}</strong> ·{' '}
            {t("Zapis niedostępny: offline, brak uprawnienia lub konflikt wersji. Zachowano formularz; skopiuj pola przed odświeżeniem.")}</p>}
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-800">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs"
            >
              {t("Anuluj")}{' '}</button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="px-4 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs shadow-sm"
            >
              {saving ? t("Zapisywanie…") : t("Zapisz Ustawienia")}
            </button>
          </div>
        </fieldset>
        </form></>}
      </div>
    </div>
  );
};
