import {coachFailureDetails} from './CoachStatusBadge';
import {useEffect,useState} from 'react';
import type {PairCoachClient} from '../services/PairCoachClient';
import type {ClientState} from '../services/liveTypes';
import {t} from '../i18n';

function blockingTrainingStatus(state: ClientState, text: (pl: string, en: string) => string) {
  if (state.isOffline) return text('Brak połączenia z sesją.','Session disconnected.');
  if (state.coachSessionLifecycle === 'FINISHED')
    return t('Sesja została zakończona. Otwórz nowe ćwiczenie, aby skorzystać z trenera.', {}, state.locale);
  if (!state.projectSettings.aiConsent) return text('Trener: brak zgody AI w tym folderze.','Coach: no AI consent in this folder.');
  if (state.coachMode === 'MUTED_MANUAL') return text('Trener wyciszony ręcznie.','Coach manually muted.');
  if (state.aiStatus === 'FAILED') return coachFailureDetails(state.aiStatusReason,state.coachFailure,state.locale);
  if (state.aiStatus === 'OFF') return text('Trener AI wyłączony lub niedostępny.','AI coach disabled or unavailable.');
}

function trainingCoachStatus(state: ClientState, text: (pl: string, en: string) => string): string {
  const blocked = blockingTrainingStatus(state, text);
  if (blocked) return blocked;
  if (state.coachMode === 'COOLDOWN_AFTER_VETO') return text('Trener wstrzymany po wecie. Ręczna edycja pozostaje dostępna.','Coach paused after veto. Manual editing remains available.');
  if (state.windowPresence === 'HIDDEN') return text('Trener czeka na widoczne okno treningu.','The coach is waiting for the training window to become visible.');
  if (state.coachMode === 'INTERVENING')
    return t('Trener pokazuje zmianę w edytorze. Poczekaj lub przerwij trenerowi, aby przejąć pisanie.', {}, state.locale);
  if (state.aiStatus === 'THINKING') return text('Trener analizuje… (THINKING)','Coach is analyzing… (THINKING)');
  if (state.sessionStatus === 'PAUSED') return text('Zegar wstrzymany. Trener odpowiada na jawne prośby. Lokalna wskazówka po błędzie testu działa bez tokenów.','Timer paused. The coach still answers explicit requests. Local test hints use no tokens.');
  if (state.sessionStatus === 'STOPPED') return t('Zegar stoi. Trener odpowiada na jawne prośby w czacie i edytorze.', {}, state.locale);
  if (state.coachMode === 'ACTIVE_WATCHING')
    return text('Trener aktywny. Zadaj pytanie na czacie lub w komentarzu „AI:”. Zwykły zapis i lokalne wskazówki po błędach kompilacji lub testów nie zużywają tokenów.','Coach active. Ask in chat or in an “AI:” comment. Ordinary saves and local compiler and test hints use no tokens.');
  return text('Trener oczekuje na rozpoczęcie treningu.','Coach is waiting for training to start.');
}

type TrainingProps = { client: PairCoachClient; state: ClientState; onSettings: () => void; showDetails?: boolean };

function TimerAction({client, state, paused}: Pick<TrainingProps, 'client' | 'state'> & {paused: boolean}) {
  const text=(pl:string,en:string)=>state.locale==='en'?en:pl;
  const [pending,setPending]=useState(false),[notice,setNotice]=useState('');
  useEffect(()=>{setPending(false);setNotice('');},[state.sessionStatus,state.coachSessionLifecycle,state.durableProject?.exercisePath,state.isOffline,state.connectionError]);
  useEffect(()=>{
    if(!pending)return;
    const timer=setTimeout(()=>{setPending(false);setNotice(text('Nie potwierdzono wznowienia. Sprawdź połączenie; nie wznowiono automatycznie.','Resume was not confirmed. Check the connection; no automatic resume.'));},10000);
    return ()=>clearTimeout(timer);
  },[pending,state.locale]);
  return <>
    <button type="button" className="pc-training-action pc-training-primary" disabled={pending||state.isOffline||state.writeOwner!=='STUDENT'} aria-busy={pending}
      onClick={()=>{if(pending)return;setPending(true);setNotice('');if(paused)client.resumeTimer();else client.startTimer();}}>
      {pending?text('Oczekiwanie na potwierdzenie…','Waiting for confirmation…'):paused?text('Wznów trening','Resume training'):text('Rozpocznij trening','Start training')}</button>
    {notice&&<p role="alert">{notice}</p>}
  </>;
}

function providerStatus(state: ClientState, text: (pl: string, en: string) => string) {
  return state.aiStatus==='READY'?text('Dostawca AI: gotowy (READY), nie oznacza trwającej analizy.','AI provider: ready (READY), not an ongoing analysis.'):
    state.aiStatus==='THINKING'?text('Dostawca AI: THINKING','AI provider: THINKING'):
    state.aiStatus==='FAILED'?text('Dostawca AI: FAILED','AI provider: FAILED'):text('Dostawca AI: OFF','AI provider: OFF');
}

function trainingView(state: ClientState, showDetails: boolean) {
  const finished=state.coachSessionLifecycle==='FINISHED';
  const paused=!finished&&state.sessionStatus==='PAUSED',stopped=!finished&&state.sessionStatus==='STOPPED';
  // Keep actionable states/errors in Task; policy/provider detail belongs to Chat.
  const muted=!finished&&state.coachMode==='MUTED_MANUAL';
  const showStatus=showDetails||finished||state.isOffline||!state.projectSettings.aiConsent||paused||muted||
    state.coachMode==='INTERVENING'||state.aiStatus==='FAILED'||state.aiStatus==='OFF';
  const needsConsent = !finished && !state.isOffline && !state.projectSettings.aiConsent;
  const admittingRun = state.runtime?.pending === 'RUN';
  return {paused, stopped, muted, showStatus, needsConsent, admittingRun,
    showProvider: showDetails && !finished && !state.isOffline};
}

/** The training timer and the coach have independent controls. */
export function TrainingControls({client, state, onSettings, showDetails=true}: TrainingProps) {
  const text=(pl:string,en:string)=>state.locale==='en'?en:pl;
  const {paused, stopped, muted, showStatus, needsConsent, admittingRun, showProvider} = trainingView(state, showDetails);
  if (!showStatus && !stopped && !admittingRun) return null;
  return <section aria-label={text('Trening i trener','Training and coach')} className="p-2 border-b border-zinc-700 text-xs space-y-2 shrink-0">
    {showStatus&&<p role="status" className="whitespace-pre-line break-words">{trainingCoachStatus(state,text)}</p>}
    {showProvider&&<p className="text-zinc-400">{providerStatus(state,text)}</p>}
    {muted&&<button type="button" className="pc-training-action" disabled={state.isOffline} onClick={()=>client.unmuteCoach()}>
      {text('Włącz trenera','Unmute coach')}</button>}
    {(paused || stopped) && <TimerAction client={client} state={state} paused={paused} />}
    {needsConsent&&<button type="button" className="pc-training-action" onClick={onSettings}>{text('Ustawienia zgody AI','AI consent settings')}</button>}
    {admittingRun&&<p role="status">{text('Run/Test: przygotowanie potwierdzonego wejścia i oczekiwanie na przyjęcie. Nie ponawiaj uruchomienia.','Run/Test: preparing acknowledged input and awaiting admission. Do not start another run.')}</p>}
  </section>;
}
