import { t, problemText } from '../i18n';
import React,{useEffect,useRef,useState} from 'react';
import type {FolderListing} from '../shared/folders';

interface Props {
  mode?: 'exercise'|'create'|'project';
  create?: (directory:string,name:string)=>Promise<boolean>;
  list: (path?:string,signal?:AbortSignal)=>Promise<FolderListing>;
  open: (path:string)=>Promise<boolean>;
  blocked: string|null;
  actionError?:string;
  onClose: ()=>void;
}

const titles = {create:'Wybierz katalog projektu',project:'Wybierz plik projektu',exercise:'Otwórz folder zadania'};
const instructions = {
  create:'Utwórz projekt w wybranym folderze. Ćwiczenie wybierzesz osobno.',
  project:'Wybierz istniejący plik .paircoding.json dostępny dla backendu.',
  exercise:'Wybierz istniejący folder dostępny dla backendu PairCoach. Zmiana folderu nie zmienia profilu języka ani JDK.',
};

function chooseAction(mode: NonNullable<Props['mode']>, folder: FolderListing, open: Props['open'],
  create: Props['create'], name: string, projectFile?: string) {
  if (mode === 'create') return create && name.trim() ? create(folder.path,name) : false;
  if (mode === 'project') return projectFile ? open(projectFile) : false;
  return open(folder.path);
}

export function FolderPicker({list,open,blocked,onClose,mode='exercise',create,actionError}:Props) {
  const [name,setName]=useState(t('Mój projekt'));
  const [location,setLocation]=useState<{listing:FolderListing; verified:boolean}|null>(null);
  const [pathInput,setPathInput]=useState('');
  const [loading,setLoading]=useState(true),[opening,setOpening]=useState(false),[error,setError]=useState('');
  const dialog=useRef<HTMLDivElement>(null),request=useRef<AbortController|null>(null),alive=useRef(true);
  const openingRef=useRef(false);
  const folder=location?.listing;
  const verified=location?.verified===true&&pathInput===location.listing.path&&!loading;
  const busy = loading || opening;
  const canBrowse = !busy && pathInput.trim().length > 0;
  const canChoose=verified&&!opening&&!blocked;
  const canSubmit=canChoose && (mode!=='create' || Boolean(create && name.trim()));
  const problem = actionError || error || blocked;
  async function browse(path?:string) {
    request.current?.abort();const controller=new AbortController();request.current=controller;
    dialog.current?.focus();
    setLoading(true);setError('');
    try {
      const next=await list(path,controller.signal);
      if(alive.current&&!controller.signal.aborted){
        setLocation({listing:next,verified:true});
        setPathInput(next.path);
      }
    } catch(e) {
      if(alive.current&&!controller.signal.aborted){
        setLocation(current=>current && current.listing.path===path
          ? {...current,verified:false} : current);
        setError(e instanceof Error?e.message:String(e));
      }
    }
    finally {if(alive.current&&!controller.signal.aborted)setLoading(false);}
  }
  useEffect(()=>{
    const previous=document.activeElement as HTMLElement|null;
    alive.current=true;void browse();
    return ()=>{alive.current=false;request.current?.abort();previous?.focus();};
  },[]);
  function close() {if(!openingRef.current)onClose();}
  function subfolders() {
    if(loading) return <p className="p-2">{t('Odczytywanie…')}</p>;
    if(!folder?.directories.length) return verified && <p className="p-2 text-zinc-400">{t('Brak podfolderów.')}</p>;
    return folder.directories.map(child=>
      <button type="button" key={child.path} disabled={opening} className="block w-full text-left px-3 py-2 hover:bg-zinc-800 break-all"
        aria-label={t('Przejdź do folderu ')+child.name} onClick={()=>void browse(child.path)}>📁 {child.name}</button>);
  }
  function projectChoices() {
    if(!folder?.projectFiles?.length) return verified && <p className="p-2 text-zinc-400 text-xs">
      {t('Brak pliku .paircoding.json w tym folderze. Sprawdź folder nadrzędny. Jeśli masz tylko kod, otwórz lub utwórz projekt, a następnie wybierz „Otwórz folder…”.')}
    </p>;
    return folder.projectFiles.map(file=><button type="button" key={file.path} disabled={!canChoose}
      className="block w-full text-left px-3 py-2 hover:bg-zinc-800 break-all disabled:opacity-50" onClick={()=>void choose(file.path)}>📄 {file.name}</button>);
  }
  function actionButton() {
    if(mode==='project') return null;
    const label=mode==='create'?t('Utwórz projekt'):t('Otwórz ten folder');
    return <button type="button" onClick={()=>void choose()} disabled={!canSubmit}
      className="bg-blue-700 rounded px-3 py-2 disabled:opacity-50">{opening?t('Otwieranie…'):label}</button>;
  }
  function finishChoice(completed: boolean) {
    if (!alive.current) return;
    if (completed) onClose();
    else setError(t('Nie zmieniono bieżącego projektu. Sprawdź komunikat błędu.'));
  }
  async function choose(projectFile?:string) {
    if(!folder||!canSubmit||openingRef.current)return;
    openingRef.current=true;setOpening(true);setError('');
    dialog.current?.focus();
    try {
      finishChoice(await chooseAction(mode,folder,open,create,name,projectFile));
    } catch(e) {
      if(alive.current)setError(e instanceof Error?e.message:String(e));
    } finally {
      openingRef.current=false;
      if(alive.current)setOpening(false);
    }
  }
  return <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="folder-picker-title" aria-busy={opening} tabIndex={-1}
      className="bg-zinc-900 border border-zinc-600 rounded-lg p-4 w-full max-w-2xl max-h-[85dvh] flex flex-col gap-3 text-zinc-100"
      onKeyDown={event=>{
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
        if(event.key==='Tab') {
          const controls=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)'));
          const first=controls[0],last=controls.at(-1);
          const active=document.activeElement;
          if(!controls.some(control=>control===active)||active===(event.shiftKey?first:last)) {
            event.preventDefault();
            (event.shiftKey?last:first)?.focus();
          }
        }
      }}>
      <h2 id="folder-picker-title" className="font-semibold">{t(titles[mode])}</h2>
      <p className="text-xs text-zinc-400">{t(instructions[mode])}</p>
      <div className="flex items-end gap-2 min-w-0">
        <label className="flex-1 min-w-0 text-xs text-zinc-400">{t('Bieżący folder')}
          <input type="text" value={pathInput} disabled={busy} maxLength={4096}
            placeholder={t('Wklej pełną ścieżkę folderu')}
            className="block w-full min-w-0 bg-zinc-950 border border-zinc-700 rounded px-2 py-2 text-sm text-zinc-100 font-mono"
            onChange={event=>setPathInput(event.target.value)}
            onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();event.stopPropagation();if(canBrowse)void browse(pathInput);}}}/>
        </label>
        <button type="button" disabled={!canBrowse} className="border rounded px-3 py-2 disabled:opacity-50"
          onClick={()=>void browse(pathInput)}>{t('Przejdź')}</button>
      </div>
      {folder&&pathInput!==folder.path&&<p className="text-xs text-zinc-400">{t('Naciśnij Enter lub Przejdź, aby odczytać wpisany folder.')}</p>}
      <button type="button" className="border rounded px-3 py-1 self-start disabled:opacity-50" disabled={busy||!folder?.parent}
        onClick={()=>void browse(folder!.parent!)}>{t("Poziom wyżej")}</button>
      <div className="overflow-y-auto min-h-24 border border-zinc-700 rounded" aria-label={t("Podfoldery")} aria-busy={loading}>
        {subfolders()}
      </div>
      {mode==='create' && <label className="text-sm">{t('Nazwa projektu')}
        <input className="block w-full bg-zinc-950 border border-zinc-700 rounded p-2" value={name}
          disabled={opening} maxLength={100} onChange={event=>setName(event.target.value)}
          onKeyDown={event=>{
            if (event.key!=='Enter' || event.nativeEvent.isComposing || event.repeat) return;
            event.preventDefault();
            event.stopPropagation();
            void choose();
          }}/>
      </label>}
      {mode==='project' && <div className="overflow-y-auto min-h-16 border border-zinc-700 rounded" aria-label={t('Plik projektu')}>
        {projectChoices()}
      </div>}
      {problem&&<p role="alert" className="text-amber-300 text-sm">{problemText(problem)}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" onClick={close} disabled={opening} className="border rounded px-3 py-2">{t("Anuluj")}</button>
        {actionButton()}
      </div>
    </div>
  </div>;
}
