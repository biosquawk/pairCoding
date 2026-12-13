import {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {ChevronRight, ListOrdered, Search, X} from 'lucide-react';
import type {AttemptOutcome, LearningPack, SprintState} from '../shared/sprint';

type ContentsProps = {
  pack: LearningPack;
  sprint: SprintState;
  currentId: string;
  outcomes: Map<string, AttemptOutcome>;
  text: (pl: string, en: string) => string;
  busy: boolean;
  error: string;
  select: (taskId: string) => void;
};

function searchable(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replaceAll('ł','l');
}

export function CourseContents(props: ContentsProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="w-full gap-2" aria-haspopup="dialog"
      disabled={props.busy} onClick={() => setOpen(true)}>
      <ListOrdered size={16} aria-hidden="true" />
      {props.text('Spis zadań','Task list')}
      <span className="ml-auto rounded bg-zinc-700 px-2 tabular-nums">{props.pack.tasks.length}</span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
    {open && <ContentsDialog {...props} close={() => setOpen(false)} />}
  </>;
}

function ContentsDialog({pack, sprint, currentId, outcomes, text, busy, error, select, close}:
  ContentsProps & {close: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [chapter, setChapter] = useState('');
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    search.current?.focus();
    node.querySelector('[aria-current="step"]')?.scrollIntoView({block:'center'});
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    if (chapter || query) list.current!.scrollTop = 0;
  }, [chapter,query]);

  const needle = searchable(query.trim());
  const numbered = /^\d+$/.test(needle);
  const matches = pack.tasks.map((task, i) => ({task, number:i+1}))
    .filter(({task,number}) => (!chapter || chapter === task.topicId) &&
      (numbered ? number === Number(needle) : searchable(task.title).includes(needle)));
  const labels: Partial<Record<AttemptOutcome,string>> = {
    TESTED: text('Rozwiązane','Solved'), ASSISTED: text('Z pomocą','Assisted'),
    INTERRUPTED: text('Rozpoczęte','Started'), DECLARED_SKIP: text('Pominięte','Skipped'),
    REVIEW: text('Do powtórki','Review'),
  };
  return createPortal(
    <dialog ref={dialog} aria-labelledby="course-contents-title" aria-busy={busy}
      onCancel={e => {e.preventDefault(); close();}}
      className="m-auto flex h-[min(82dvh,46rem)] w-[min(94vw,48rem)] flex-col rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-100 shadow-2xl backdrop:bg-black/60">
      <header className="flex items-start gap-3 px-5 pt-4">
        <div className="min-w-0 flex-1">
          <h2 id="course-contents-title" className="text-lg font-semibold">{text('Spis zadań','Task list')}</h2>
          <p className="text-sm text-zinc-300">{pack.title}</p>
        </div>
        <button type="button" onClick={close} aria-label={text('Zamknij spis','Close task list')}
          className="cursor-pointer rounded p-2 hover:bg-zinc-700"><X size={18}/></button>
      </header>
      <div className="flex flex-col gap-2 px-5 py-3 text-sm sm:flex-row">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-zinc-600 bg-zinc-950 px-3 focus-within:border-blue-400">
          <Search size={16} className="text-zinc-400" aria-hidden="true" />
          <input ref={search} type="search" aria-label={text('Szukaj zadania','Search tasks')}
            placeholder={text('Numer lub tytuł zadania','Task number or title')} value={query}
            onKeyDown={e => {
              if (e.key==='Enter' && matches.length===1 && !e.nativeEvent.isComposing)
                list.current?.querySelector('button')?.click();
            }}
            onChange={e => setQuery(e.target.value)} className="min-w-0 flex-1 py-2 outline-none"/>
        </label>
        <select aria-label={text('Rozdział','Chapter')} value={chapter} onChange={e => setChapter(e.target.value)}
          className="min-w-0 rounded-md border border-zinc-600 bg-zinc-950 px-2 py-2 sm:w-2/5">
          <option value="">{text('Wszystkie rozdziały','All chapters')}</option>
          {pack.topics.map((topic,i) => <option key={topic.id} value={topic.id}>{i+1}. {topic.title}</option>)}
        </select>
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-y border-zinc-700 bg-zinc-950">
        {pack.topics.map((topic,i) => {
          const rows = matches.filter(({task}) => task.topicId === topic.id);
          if (!rows.length) return null;
          return <section key={topic.id} aria-labelledby={'chapter-'+topic.id}>
            <h3 id={'chapter-'+topic.id} className="sticky top-0 bg-zinc-800 px-5 py-2 text-sm font-semibold text-blue-300">
              {i+1}. {topic.title}
            </h3>
            {rows.map(({task, number}) => {
              const active = task.id === currentId;
              const unavailable = !task.ready ? text('Niedostępne','Unavailable') :
                !sprint.topics.includes(task.topicId) ? text('Poza sprintem','Outside sprint') : '';
              const outcome = outcomes.get(task.id);
              const badge = active ? text('Bieżące','Current') : unavailable || (outcome && labels[outcome]);
              const prefix = number+'/'+pack.tasks.length+' · ';
              return <button type="button" key={task.id} aria-current={active?'step':undefined}
                disabled={busy || !!unavailable} onClick={() => active ? close() : select(task.id)}
                className="flex min-h-11 w-full scroll-mt-12 cursor-pointer items-center gap-3 border-l-2 border-transparent px-4 py-2 text-left text-sm hover:bg-zinc-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-400 disabled:cursor-default disabled:opacity-60 aria-[current=step]:border-blue-400 aria-[current=step]:bg-blue-900">
                <span className="w-7 shrink-0 text-right text-xs text-zinc-400 tabular-nums">{number}</span>
                <span className="min-w-0 flex-1 break-words">{task.title.startsWith(prefix) ? task.title.slice(prefix.length) : task.title}</span>
                {badge && <span className="rounded bg-zinc-700 px-2 py-1 text-xs">{badge}</span>}
                <span className="hidden text-xs text-zinc-400 sm:inline">{task.estimatedMinutes} min</span>
                <ChevronRight size={14} className="shrink-0 text-zinc-400" aria-hidden="true"/>
              </button>;
            })}
          </section>;
        })}
        {!matches.length && <p className="p-6 text-center text-sm">{text('Brak pasujących zadań.','No matching tasks.')}</p>}
      </div>
      <footer className="flex items-center justify-between gap-3 px-5 py-3 text-xs text-zinc-300">
        <span aria-live="polite" className="shrink-0">{text('Widoczne','Showing')} {matches.length} / {pack.tasks.length}</span>
        {busy ? <span role="status">{text('Zapisywanie i otwieranie zadania…','Saving and opening task…')}</span> :
          error ? <span role="alert" className="text-amber-300">{error}</span> :
          <span>{text('Zmiany zapiszą się przed przejściem.','Changes are saved before switching tasks.')}</span>}
      </footer>
    </dialog>, document.body);
}
