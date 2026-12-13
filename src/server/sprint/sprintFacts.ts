import type {LearningPack,SprintState,SprintAttempt} from '../../shared/sprint';
import {currentAttempt} from '../../shared/sprint';
// A sprint can retain 1,000 runs per attempt. Limit only the interactive
// model input. Selection, reports and persisted data use the complete history.
const recentRunLimit=8;
const candidateLimit=12;
const fragmentBytes=8192;

function recentRuns(attempt:SprintAttempt,version:number) {
  const recent=attempt.runs.slice(-recentRunLimit);
  if (attempt.runs.length>recent.length && !recent.some(run=>run.inputVersion===version)) {
    // A late result for older code must not push the latest current result out.
    for(let i=attempt.runs.length-recent.length-1;i>=0;i--) {
      if(attempt.runs[i].inputVersion===version) {recent[0]=attempt.runs[i];break;}
    }
  }
  return recent.map(run=>({...run,current:run.inputVersion===version}));
}

function selectedSources(available:LearningPack['sources']) {
  const sources:LearningPack['sources']=[];
  let remaining=fragmentBytes;
  for (const source of available) {
    // Preserve full fragments and verbatim quotes. Only assigned sources can be cited.
    const bytes=Buffer.byteLength(JSON.stringify(source))+1;
    if (bytes>remaining) continue;
    remaining-=bytes;
    sources.push(source);
  }
  return sources;
}

export function sprintContext(pack:LearningPack,s:SprintState|undefined,version:number) {
  if(!s||s.status!=='ACTIVE'||s.packId!==pack.id||s.packVersion!==pack.version)return undefined;
  const attempt=currentAttempt(s),task=pack.tasks.find(t=>t.id===attempt.taskId);
  if(!task)return undefined;
  const runs=recentRuns(attempt,version);
  const available=pack.tasks.filter(t=>t.ready&&s.topics.includes(t.topicId)&&t.id!==task.id);
  const candidates=available.slice(0,candidateLimit);
  const recommended=available.find(t=>t.id===s.recommendation.taskId);
  if (recommended && !candidates.includes(recommended)) candidates[candidateLimit-1]=recommended;
  const linked=pack.sources.filter(source=>task.sourceIds.includes(source.id));
  const sources=selectedSources(linked);
  const omitted={runs:attempt.runs.length-runs.length,candidates:available.length-candidates.length,sources:linked.length-sources.length};
  return {sprintId:s.sprintId,attemptId:attempt.attemptId,task:{id:task.id,topicId:task.topicId,difficulty:task.difficulty,title:task.title},
    candidates:candidates.map(t=>({id:t.id,title:t.title,topicId:t.topicId,difficulty:t.difficulty})),
    runs,selfAssessment:attempt.selfAssessment,help:attempt.help,sources,
    ...(Object.values(omitted).some(Boolean)?{omitted}:{})};
}
export type SprintCoachContext=NonNullable<ReturnType<typeof sprintContext>>;
export interface SprintReportFacts {sprint:SprintState;tasks:LearningPack['tasks'];sources:LearningPack['sources']}
export function sprintReportFacts(pack:LearningPack,s:SprintState):SprintReportFacts {
  const ids=new Set(s.attempts.map(a=>a.taskId));
  const tasks=pack.tasks.filter(t=>ids.has(t.id));
  const sources=pack.sources.filter(source=>tasks.some(t=>t.sourceIds.includes(source.id)));
  const {previous:_,...current}=s;
  return structuredClone({sprint:{...current,requests:[]},tasks,sources});
}
export function localSprintReport(f:SprintReportFacts,locale:'pl'|'en'):string {
  const en=locale==='en';
  const labels:Record<SprintAttempt['outcome'],string>=en?
    {IN_PROGRESS:'unfinished',TESTED:'test-confirmed',ASSISTED:'with help',DECLARED_SKIP:'declared skip',INTERRUPTED:'interrupted',REVIEW:'to review'}:
    {IN_PROGRESS:'nieukończone',TESTED:'potwierdzone testami',ASSISTED:'z pomocą',DECLARED_SKIP:'pominięcie zadeklarowane',INTERRUPTED:'przerwane',REVIEW:'do powtórki'};
  const lines=[en?'## Sprint summary':'## Podsumowanie sprintu',
    en?'Facts from all attempts; no mastery certificate.':'Fakty ze wszystkich prób; nie jest to certyfikat opanowania tematu.',
    ...f.tasks.map(t=>{
      const attempts=f.sprint.attempts.filter(a=>a.taskId===t.id);
      return '- '+t.title+': '+[...new Set(attempts.map(a=>labels[a.outcome]))].join(', ')+
        ' ('+attempts.flatMap(a=>a.runs).filter(r=>r.outcome==='PASSED').length+' PASSED; '+attempts.flatMap(a=>a.runs).filter(r=>r.outcome==='FAILED').length+' FAILED)';
    }),
    en?'### Review':'### Do powtórki',
    ...f.sprint.attempts.filter(a=>['REVIEW','INTERRUPTED'].includes(a.outcome)).slice(0,12).map(a=>'- '+(f.tasks.find(t=>t.id===a.taskId)?.title??a.taskId)),
    en?'### Flashcards':'### Fiszki',
    ...f.sources.slice(0,7).map(s=>'- '+s.section+': '+(s.quote??s.text.slice(0,160))),
    en?'### Glossary':'### Pojęcia',
    ...f.sources.slice(0,10).map(s=>'- '+s.section+' — '+s.sourceTitle),
    en?'### Interview questions':'### Pytania rekrutacyjne',
    ...f.sources.slice(0,4).map(s=>en?'- Explain '+s.section+' using your code.':'- Wyjaśnij '+s.section+' na przykładzie swojego kodu.'),
    en?'### Further practice':'### Dalsze zadania',
    ...f.tasks.slice(0,3).map(t=>en?'- Repeat independently: '+t.title:'- Powtórz samodzielnie: '+t.title)];
  if(!f.sources.length)lines.push(en?'Not in the supplied material.':'Brak w dostarczonym materiale.');
  return lines.join('\n');
}

export function projectSprintContext(c:SprintCoachContext):SprintCoachContext {
  return {sprintId:c.sprintId,attemptId:c.attemptId,
    ...(c.omitted && {omitted:{runs:c.omitted.runs,candidates:c.omitted.candidates,sources:c.omitted.sources}}),
    task:{id:c.task.id,topicId:c.task.topicId,difficulty:c.task.difficulty,title:c.task.title},
    candidates:c.candidates.map(t=>({id:t.id,title:t.title,topicId:t.topicId,difficulty:t.difficulty})),
    runs:c.runs.map(r=>({runId:r.runId,inputVersion:r.inputVersion,outcome:r.outcome,testCount:r.testCount,current:r.current})),
    selfAssessment:c.selfAssessment,help:c.help,
    sources:c.sources.map(s=>({id:s.id,sourceKind:s.sourceKind,sourceTitle:s.sourceTitle,section:s.section,text:s.text,...(s.quote?{quote:s.quote}:{})}))};
}
