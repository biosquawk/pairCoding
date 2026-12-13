import {useEffect,useMemo,useState,useRef} from 'react';
import type {PairCoachClient} from '../services/PairCoachClient';
import type {ClientState} from '../services/liveTypes';
import {currentAttempt,hasCurrentSprintPass,selectTask,type SprintView,type SprintAction,type AttemptOutcome} from '../shared/sprint';
import {CourseContents} from './CourseContents';
type PanelProps = {client:PairCoachClient;state:ClientState};

function useSprintView(client:PairCoachClient, state:ClientState) {
  const [view,setView]=useState<SprintView|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [exampleAttempt,setExampleAttempt]=useState<string>();
  const [startNew,setStartNew]=useState(false);
  const pending=useRef(false);
  const readGeneration=useRef(0);
  const run=state.activeRun;
  const finished = !!run && ['SUCCEEDED','FAILED','CANCELLED','TIMED_OUT'].includes(run.status);
  useEffect(()=>{
    const generation=++readGeneration.current;
    void client.readSprint().then(v=>{if(generation===readGeneration.current)setView(v);})
      .catch(e=>{if(generation===readGeneration.current)setError(String(e));});
    return ()=>{readGeneration.current++;};
  },[client,state.durableProject?.exercisePath,state.durableProject?.sprint,run?.runId,finished]);
  const action=async(kind:SprintAction,extra:object={})=>{
    if(pending.current)return;
    pending.current=true;readGeneration.current++;setBusy(true);setError('');
    try {
      const updated=await client.sprintAction(kind,extra);
      setView(updated);
      if(kind==='example')setExampleAttempt(updated.sprint?.activeAttemptId);
      setStartNew(false);
    } catch(e) {
      setError(e instanceof Error?e.message:String(e));
      const generation=++readGeneration.current;
      try {
        const updated=await client.readSprint();
        if(generation===readGeneration.current)setView(updated);
      } catch { /* Keep the original error visible. */ }
    } finally {pending.current=false;setBusy(false);}
  };
  const example=!!exampleAttempt && exampleAttempt===view?.sprint?.activeAttemptId;
  return {view,busy,error,action,example,startNew,setStartNew};
}

/** Presentation cache only; the leased durable backend owns attempts and transitions. */
export function SprintPanel({client,state}:PanelProps) {
  const en=state.locale==='en',text=(pl:string,english:string)=>en?english:pl;
  const {view,busy,error,action,example,startNew,setStartNew}=useSprintView(client,state);
  const s=view?.sprint,a=s?currentAttempt(s):undefined,task=view?.pack.tasks.find(t=>t.id===a?.taskId);
  const recommendation=useMemo(()=>{
    const sprint=view?.sprint;
    if(sprint?.status!=='ACTIVE' || view?.currentVersion==null || state.workspaceVersion<=view.currentVersion ||
      sprint.recommendation.taskId===null)return sprint?.recommendation;
    return selectTask(view.pack,sprint,'next',state.workspaceVersion);
  },[view,state.workspaceVersion]);
  const elapsed=s?.status==='ACTIVE'?Math.max(s.elapsedMs,state.elapsedMs):s?.elapsedMs??0;
  const passed=hasCurrentSprintPass(a,state.workspaceVersion);
  const blocked=busy||state.isOffline;
  const outcomes=useMemo(()=>{
    const byTask=new Map<string,AttemptOutcome>();
    for (const attempt of s?.attempts??[]) {
      if (attempt.outcome==='IN_PROGRESS' || (attempt.outcome==='INTERRUPTED' && byTask.has(attempt.taskId))) continue;
      byTask.set(attempt.taskId,attempt.outcome);
    }
    return byTask;
  },[s?.attempts]);
  return <section aria-label={text('Sprint nauki','Learning sprint')} className="pc-sprint p-2 text-xs border-b border-zinc-700 space-y-2 min-h-0 overflow-y-auto" aria-busy={busy}>
    {!view?<p>{text('Wczytywanie sprintu…','Loading sprint…')}</p>:!s||startNew?<>
      <SprintSetup view={view} text={text} busy={blocked} action={action} cancel={()=>setStartNew(false)} />
    </>:<>
      {s.status==='ACTIVE' && a && s.packId===view.pack.id && s.packVersion===view.pack.version && <CourseContents key={a.attemptId} pack={view.pack} sprint={s}
        currentId={a.taskId} text={text} outcomes={outcomes} busy={blocked} error={error}
        select={taskId=>void action('openTask',{taskId})} />}
      <strong className="block">{task?.title}</strong>
      <SprintProgress sprint={s} view={view} text={text} busy={blocked} action={action} elapsed={elapsed}
        topicId={task?.topicId} difficulty={task?.difficulty} recommendation={recommendation} outcomes={[...outcomes.values()]} />
      {s.status==='SUSPENDED'?<button disabled={blocked} onClick={()=>void action('resume')}>{text('Wznów sprint','Resume sprint')}</button>:s.status==='FINISHED'?<button onClick={()=>setStartNew(true)}>{text('Nowy sprint','New sprint')}</button>:<>
        <AttemptControls key={s.activeAttemptId} view={view} sprint={s} text={text} busy={blocked}
          passed={passed} action={action} />
      </>}
      {example&&view.pack.sources.filter(source=>task?.sourceIds.includes(source.id)).map(source=><p key={source.id}>{source.section}: {source.text}</p>)}
      {!state.projectSettings.aiConsent&&<p>{text('AI: brak zgody w tym folderze. Ręczny trening i dobór działają.','AI: no consent in this folder. Manual practice and selection remain available.')}</p>}
    </>}
    {busy&&<p role="status">{text('Oczekiwanie na zapis i otwarcie…','Waiting for save and open…')}</p>}
    {error&&<p role="alert" className="text-amber-300">{error}</p>}
  </section>;
}


type SprintControls = {
  view:SprintView; text:(pl:string,en:string)=>string; busy:boolean;
  action:(kind:SprintAction,extra?:object)=>Promise<void>;
};

function SprintProgress({sprint:s,view,topicId,difficulty,recommendation,elapsed,text,busy,action,outcomes}: SprintControls & {
  outcomes:AttemptOutcome[];
  sprint:NonNullable<SprintView['sprint']>; topicId?:string; difficulty?:number; elapsed:number;
  recommendation?:NonNullable<SprintView['sprint']>['recommendation'];
}) {
  const why:Record<string,string>={NO_EASIER_HINT_AVAILABLE:text('Brak prostszego wariantu — skorzystaj z przykładu.','No easier task — try an example.'),
    BUDGET_SUMMARY_OR_CONTINUE:text('Budżet wyczerpany: podsumuj lub świadomie wydłuż sprint.','Budget exhausted: summarize or explicitly extend.'),
    NO_AVAILABLE_TASK:text('Brak kolejnego dostępnego zadania.','No next available task.'),EASIER:text('Prostszy wariant','Easier variant'),
    HARDER:text('Trudniejszy wariant','Harder variant'),PASSED_NEXT:text('Świeże PASSED — następne zadanie','Fresh PASSED — next task'),
    AVAILABLE_IN_SELECTED_TOPICS:text('Dobór z wybranych tematów','Selected topics'),START:text('Poziom startowy','Starting level')};
  return <>
      <p>{view.pack.topics.find(t=>t.id===topicId)?.title} · {text('trudność','difficulty')} {difficulty}/5 · {Math.max(0,Math.ceil(s.budgetMinutes-elapsed/60000))} min</p>
      {recommendation&&<p>{why[recommendation.reason]??recommendation.reason}</p>}
      <p>{text('Rozwiązane','Test-confirmed')}: {outcomes.filter(x=>x==='TESTED').length} · {text('z pomocą','with help')}: {outcomes.filter(x=>x==='ASSISTED').length} · {text('pominięte','skipped')}: {outcomes.filter(x=>x==='DECLARED_SKIP').length} · {text('do powtórki','review')}: {outcomes.filter(x=>x==='REVIEW').length}</p>
      {s.budgetMinutes*60000<=elapsed&&s.status==='ACTIVE'&&<p>{text('Podsumowanie: użyj Zakończ, lub','Summary: use Finish, or')} <button disabled={busy||s.budgetMinutes>=1440} onClick={()=>void action('extend',{budgetMinutes:Math.min(1440,s.budgetMinutes+15)})}>{text('Kontynuuj +15 min','Continue +15 min')}</button></p>}
  </>;
}

function AttemptControls({view,sprint:s,text,busy,passed,action}: SprintControls & {
  sprint:NonNullable<SprintView['sprint']>; passed:boolean;
}) {
  const [more,setMore]=useState(false);
  const a=currentAttempt(s);
  return <>
        <div className="flex flex-wrap gap-2" aria-label={text('Akcje zadania','Task actions')}>
          <button disabled={busy} onClick={()=>void action('easier')}>{text('Łatwiejsze','Easier')}</button>
          <button disabled={busy} onClick={()=>void action('example')}>{text('Przykład','Example')}</button>
          <button className="pc-training-primary" disabled={busy} onClick={()=>void action('next')}>{text('Dalej','Next')}</button>
          <button disabled={busy} aria-expanded={more} onClick={()=>setMore(!more)}>{text('Więcej','More')}</button>
        </div>
        {more&&<div className="flex flex-wrap gap-2">{([['harder','Trudniejsze / Umiem to','Harder / I know this'],['deeper','Głębiej','Deeper'],['bugfix','Odpytaj','Find the bug']] as const).map(([kind,pl,eng])=>
          <button key={kind} disabled={busy} onClick={()=>void action(kind)}>{text(pl,eng)}</button>)}
          <select aria-label={text('Inny temat','Another topic')} value="" disabled={busy} onChange={e=>void action('topic',{topicId:e.target.value})}><option value="">{text('Inny temat','Another topic')}</option>
            {view.pack.topics.filter(t=>s.topics.includes(t.id)).map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select>
        </div>}
        {passed&&<label>{text('Pewność (opcjonalnie)','Confidence (optional)')} <select value={a.selfAssessment??''} disabled={busy} onChange={e=>void action('selfAssess',{selfAssessment:Number(e.target.value)})}>
          <option value="" disabled>—</option>{[1,2,3,4,5].map(n=><option key={n} value={n}>{n}</option>)}</select></label>}
  </>;
}

function SprintSetup({view,text,busy,action,cancel}: SprintControls & {cancel:()=>void}) {
  const s=view.sprint;
  const [level,setLevel]=useState(1),[minutes,setMinutes]=useState(view.pack.ordered?1440:45),[selectedTopics,setTopics]=useState<string[]|null>(null);
  const topics=selectedTopics??(view.pack.ordered?view.pack.topics:view.pack.topics.slice(0,1)).map(topic=>topic.id);
  const validMinutes=Number.isInteger(minutes)&&minutes>=1&&minutes<=1440;
  return <>
      <strong>{view.pack.title}</strong>
      {view.pack.ordered ? <p>{text('Zadania w kolejności kursu','Tasks in course order')}</p> :
      <label className="block">{text('Poziom','Level')} <select aria-label={text('Poziom startowy','Starting level')} value={level} onChange={e=>setLevel(Number(e.target.value))} className="bg-zinc-800">
        <option value={1}>{text('Początkujący','Beginner')}</option><option value={3}>{text('Średni','Intermediate')}</option><option value={5}>{text('Zaawansowany','Advanced')}</option></select></label>}
      <label className="block">{text('Minuty','Minutes')} <input type="number" min={1} max={1440} value={minutes} onChange={e=>setMinutes(Number(e.target.value))} className="w-14 bg-zinc-800"/></label>
      <fieldset><legend>{text('Tematy','Topics')}</legend>{view.pack.topics.map(topic=><label key={topic.id} className="block">
        <input type="checkbox" checked={topics.includes(topic.id)} onChange={e=>setTopics(e.target.checked?[...topics,topic.id]:topics.filter(t=>t!==topic.id))}/>{topic.title}</label>)}</fieldset>
      <button disabled={busy||!topics.length||!validMinutes} onClick={()=>void action(s?'new':'start',{level,budgetMinutes:minutes,topics})}>{text('Rozpocznij sprint','Start sprint')}</button>
      {s&&<button onClick={cancel}>{text('Anuluj','Cancel')}</button>}
      <p>{text('Sprawdzone zadania:','Verified tasks:')} {view.pack.tasks.filter(t=>t.ready).length}/{view.pack.tasks.length}.</p>
  </>;
}
