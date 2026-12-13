import { t, problemText } from '../i18n';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ExecutionView, RunKind, SettingsV2, TaskFieldKey } from '../shared/runtime-v2';
import { validateExecutionView, validateSettingsV2 } from '../shared/validation-v2';
import { buildRuntimeSettingsV2, createRuntimeSettingsDraftV2, runtimeRawProfileV2, isRuntimeTaskFieldVisibleV2, type SettingsSaveResultV2, type RuntimeSettingsDraftV2 } from '../services/RuntimeClientV2';
const clone = <T,>(v: T): T => structuredClone(v);
export interface RuntimeSettingsV2Props {
  open: boolean; settings: unknown; expectedWorkspaceVersion: number; execution: ExecutionView | null;
  /** Explicit backend-produced migration draft preserving unrelated settings. Never infer commands. */
  migrationDraft?: SettingsV2 | null;
  connected: boolean; canSave: boolean;
  onSave(settings: SettingsV2, expectedWorkspaceVersion: number): Promise<SettingsSaveResultV2>;
  onClose(): void;
}

const dialogControls = (dialog: HTMLDivElement) =>
  Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled)'));

function wrapDialogTab(event: KeyboardEvent, dialog: HTMLDivElement) {
  const controls = dialogControls(dialog);
  const first = controls[0], last = controls.at(-1);
  const active = document.activeElement;
  const wraps = event.shiftKey ? active === first || active === dialog : active === last;
  if (controls.length && !wraps) return;
  event.preventDefault();
  ((event.shiftKey ? last : first) ?? dialog).focus();
}

function settingsAvailability(connected: boolean, canSave: boolean, conflict: boolean, descriptorsReady: boolean) {
  if (conflict) return t("Konflikt wersji. Zachowano wpisane pola; skopiuj je przed zamknięciem i odczytaniem nowej wersji.");
  if (!connected) return t("Offline. Zachowano wpisane pola; połącz ponownie.");
  if (!canSave) return t("Brak uprawnienia do zapisu ustawień.");
  if (!descriptorsReady) return t("Ładowanie deskryptorów profilu. Zapis niedostępny.");
  return null;
}

function readProfile(open: boolean, execution: ExecutionView | null) {
  const view = open && execution && validateExecutionView(execution) ? execution : null;
  const runtime = view?.runtime;
  return {
    label: runtime?.label || t("nieustalony"),
    executionGeneration: runtime?.configurationGeneration ?? null,
    migrationRequired: runtime?.state === 'CONFIG_ERROR' &&
      runtime.problem?.code === 'LEGACY_RUN_PROFILE_REQUIRES_MIGRATION',
    fields: runtime?.taskFields ?? [],
  };
}

export function RuntimeSettingsV2(props: RuntimeSettingsV2Props) {
  const { open, settings, expectedWorkspaceVersion, execution, migrationDraft, connected, canSave, onSave, onClose } = props;
  const {label, executionGeneration, migrationRequired, fields} = readProfile(open,execution);
  const closeCallback = useRef(onClose); closeCallback.current = onClose;
  const errorElement = useRef<HTMLParagraphElement>(null);
  const id = useId(), dialog = useRef<HTMLDivElement>(null), saveLock = useRef<symbol | null>(null);
  const [base, setBase] = useState<SettingsV2 | null>(() => validateSettingsV2(settings) ? clone(settings) : null);
  const [draft, setDraft] = useState<RuntimeSettingsDraftV2>(() => createRuntimeSettingsDraftV2(validateSettingsV2(settings) ? settings : { runProfiles: [] } as unknown as SettingsV2));
  const [generation, setGeneration] = useState(executionGeneration);
  const [version, setVersion] = useState(expectedWorkspaceVersion), [saving, setSaving] = useState(false), [error, setError] = useState('');
  useLayoutEffect(() => {
    if (!open) return;
    const s = validateSettingsV2(settings) ? clone(settings) : null;
    setBase(s); setDraft(s ? createRuntimeSettingsDraftV2(s) : { RUN_MAIN: runtimeRawProfileV2(), RUN_TESTS: runtimeRawProfileV2() });
    setVersion(expectedWorkspaceVersion); setGeneration(executionGeneration);
    setError(''); setSaving(false);
    return () => { saveLock.current = null; };
  }, [open]);
  useLayoutEffect(() => {
    if (open && generation === null && executionGeneration !== null && version === expectedWorkspaceVersion)
      setGeneration(executionGeneration);
  }, [open, generation, executionGeneration, version, expectedWorkspaceVersion]);
  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const previous = document.activeElement as HTMLElement | null;
    (dialogControls(element)[0] ?? element).focus();
    const keys = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); if (!saveLock.current) closeCallback.current(); }
      if (e.key === 'Tab') wrapDialogTab(e, element);
    };
    element.addEventListener('keydown', keys);
    return () => { element.removeEventListener('keydown', keys); previous?.focus(); };
  }, [open]);
  // Save disables the focused submit button along with the other controls.
  useLayoutEffect(() => { if (saving) dialog.current?.focus(); }, [saving]);
  useEffect(() => { if (error) { errorElement.current?.focus(); errorElement.current?.scrollIntoView({block:'nearest'}); } }, [error]);
  if (!open) return null;
  const conflict = version !== expectedWorkspaceVersion ||
    (generation !== null && executionGeneration !== null && generation !== executionGeneration);
  const saveNotice = settingsAvailability(connected,canSave,conflict,generation !== null && executionGeneration !== null);
  const prepareMigration = (settings: SettingsV2) => {
    // The trigger disappears with the legacy warning. Keep Escape and Tab inside the modal.
    dialog.current?.focus();
    setBase(clone(settings));
    setDraft(createRuntimeSettingsDraftV2(settings));
  };
  const setField = (mode: RunKind, key: TaskFieldKey, value: string) => setDraft(d => ({ ...d, [mode]: { ...d[mode], fields: { ...d[mode].fields, [key]: value } } }));
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (saveLock.current || !base || saveNotice !== null) return;
    const request = Symbol();
    saveLock.current = request; setSaving(true); setError('');
    try {
      const next = buildRuntimeSettingsV2(base, draft, fields);
      const result = await onSave(next, version);
      if (saveLock.current !== request) return;
      if (result.ok) closeCallback.current(); else setError(result.message);
    } catch (error) {
      if (saveLock.current === request) setError(error instanceof Error ? error.message : t("Zapis niepotwierdzony. Zachowano formularz."));
    } finally {
      if (saveLock.current === request) { saveLock.current = null; setSaving(false); }
    }
  };
  return <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-3">
    <div ref={dialog} role="dialog" aria-modal="true" aria-busy={saving} aria-labelledby={`${id}-title`} tabIndex={-1} className="bg-zinc-950 text-zinc-300 border border-zinc-700 rounded-xl p-4 w-full max-w-xl max-h-[90dvh] overflow-y-auto min-w-0 [overflow-wrap:anywhere]">
      <h2 id={`${id}-title`} className="font-bold">{t("Ustawienia wykonania V2")}</h2>
      <p>{t("Profil:")}{' '}{label}{t(". Zapis wymaga potwierdzenia serwera; nie zmienia sposobu ręcznej edycji.")}</p>
      {base && migrationRequired && <div role="alert">
        <p>{t("LEGACY_RUN_PROFILE_REQUIRES_MIGRATION. Oryginalne ustawienia (raw) pozostają bez zmian.")}</p>
        <p>{t("Otwarcie i edycja formularza nie wykonują migracji ani nie odblokowują Run/Test. Migracja następuje dopiero po jawnym, potwierdzonym zapisie przyciskiem „Zapisz ustawienia”.")}</p>
      </div>}
      {!base ? <div role="alert"><p>{t("LEGACY_RUN_PROFILE_REQUIRES_MIGRATION. Stare lub nieznane ustawienia pozostają bez zmian. Nie przepisujemy poleceń automatycznie.")}</p>
        <p>{t("Przygotuj jawny profil zadania. Kopia zapasowa i migracja następują dopiero przy potwierdzonym zapisie.")}</p>
        {migrationDraft && validateSettingsV2(migrationDraft) ? <button type="button" onClick={() => prepareMigration(migrationDraft)}>{t("Przygotuj migrację V2")}</button> : <p>{t("Brak bezpiecznego szkicu migracji. Odczytaj go z ustawień projektu po połączeniu.")}</p>}
      </div> : <form onSubmit={submit}>
        <p>{t("Wyłączenie obu trybów zapisuje pustą listę [] i wyłącza Run/Test.")}</p>
        {(['RUN_MAIN','RUN_TESTS'] as const).map(mode => <fieldset key={mode} disabled={saving} className="border rounded p-3 my-3 min-w-0">
          <legend>{mode === 'RUN_MAIN' ? t("Program") : t("Testy")}</legend>
          <label className="flex gap-2"><input type="checkbox" checked={draft[mode].enabled} onChange={e => setDraft(d => ({ ...d, [mode]: { ...d[mode], enabled: e.target.checked } }))} />{t("Włącz")}{' '}{mode === 'RUN_MAIN' ? t("program") : t("testy")}</label>
          {draft[mode].enabled && fields.filter(f => isRuntimeTaskFieldVisibleV2(f.key, draft[mode].fields['entry.kind'] ?? '')).map(field => {
            const fid = `${id}-${mode}-${field.key}`, value = draft[mode].fields[field.key] ?? '';
            const classes = 'block w-full min-w-0 rounded border border-zinc-700 bg-zinc-900 p-2';
            return <div key={field.key} className="my-2"><label htmlFor={fid}>{t(field.label)}{field.required ? ' *' : ''}</label>
              {field.input === 'CHOICE' ? <select id={fid} className={classes} value={value} required={field.required} aria-describedby={`${fid}-help`} onChange={e => setField(mode, field.key, e.target.value)}><option value="">{t("Wybierz…")}</option>{field.choices.filter(c => mode !== 'RUN_MAIN' || field.key !== 'entry.kind' || c.value !== 'TESTS').map(c => <option key={c.value} value={c.value}>{t(c.label)}</option>)}</select>
              : ['tests.paths','tests.names'].includes(field.key) ? <textarea id={fid} className={classes} rows={3} value={value} required={field.required} aria-describedby={`${fid}-help`} onChange={e => setField(mode, field.key, e.target.value)} />
              : <input id={fid} className={classes} type={field.input === 'INTEGER' ? 'number' : 'text'} min={field.min ?? undefined} max={field.max ?? undefined} step={field.input === 'INTEGER' ? 1 : undefined} value={value} required={field.required} aria-describedby={`${fid}-help`} onChange={e => setField(mode, field.key, e.target.value)} />}
              <p id={`${fid}-help`} className="text-sm break-words">{t(field.help)}{['tests.paths','tests.names'].includes(field.key) ? t(" Jeden selektor na linię. Pusta lista nazw oznacza wszystkie testy obsługiwane przez profil.") : ''}</p>
            </div>;
          })}
        </fieldset>)}
        {saveNotice !== null && <p role="alert">{saveNotice}</p>}
        {error && <p ref={errorElement} role="alert" tabIndex={-1}>{problemText(error)} {' '}{t("Zachowano wpisane pola.")}</p>}
        <button type="submit" className="border rounded px-3 py-2 disabled:opacity-50" disabled={saving || saveNotice !== null}>{saving ? t("Zapisywanie…") : t("Zapisz ustawienia")}</button>
      </form>}
      <button type="button" disabled={saving} className="underline mt-3" onClick={onClose}>{t("Anuluj — bez zapisu")}</button>
    </div>
  </div>;
}
