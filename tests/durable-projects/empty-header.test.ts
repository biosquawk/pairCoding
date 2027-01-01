import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement, type ComponentProps} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {HeaderBar} from '../../src/components/HeaderBar';
import {setUiLocale} from '../../src/i18n';

const base={writeOwner:'SYNCING',coachMode:'UNAVAILABLE',aiStatus:'OFF',sessionStatus:'STOPPED',elapsedMs:0,limitMs:0,pauseOnHidden:false,taskMode:'IMPLEMENTATION',capabilities:{},executionStatus:'IDLE',isDevSimulatorOpen:false} as ComponentProps<typeof HeaderBar>;
const emptyLabels=['Brak otwartego projektu','Brak otwartego ćwiczenia'] as const;
const states=['SYNCING','STUDENT','COACH'] as const;
const messages={
  pl:{
    empty:emptyLabels,
    SYNCING:['Synchronizacja / Zapis niepotwierdzony','Synchronizacja lub brak połączenia z serwerem. Zmiany niepotwierdzone.'],
    STUDENT:['Ty','Masz potwierdzone prawo zapisu w edytorze'],
    COACH:['Pisze trener','Trener demonstruje kod — wciśnij dwukrotnie Escape, aby natychmiast przerwać'],
  },
  en:{
    empty:['No project is open','No exercise is open'],
    SYNCING:['Synchronizing / Save unconfirmed','Synchronizing or disconnected from server. Changes unconfirmed.'],
    STUDENT:['You','Your editor write permission is confirmed'],
    COACH:['Coach is writing','Coach is demonstrating code — press Escape twice to interrupt immediately'],
  },
} as const;

function render(locale:'pl'|'en',writeOwner:typeof states[number],emptyWorkspaceLabel?:string){
  return renderToStaticMarkup(createElement(HeaderBar,{...base,locale,emptyWorkspaceLabel,writeOwner}));
}

// HUMAN a036ae40: EMPTY is expected, not a claim of write ownership or an unconfirmed source save.
test('empty project/exercise header is neutral in PL and EN; active exercise retains real ownership warnings',()=>{
  try {
    for(const locale of ['pl','en'] as const){
      setUiLocale(locale);
      const expected=messages[locale];
      for(const writeOwner of states){
        for(const [index,label] of emptyLabels.entries()){
          const html=render(locale,writeOwner,label);
          assert.ok(html.includes(`>${expected.empty[index]}</div>`),`${locale}/${writeOwner}: missing ${label}`);
          assert.doesNotMatch(html,/Synchronizacja|Zapis niepotwierdzony|Synchronization|Save unconfirmed|Piszesz Ty|You are writing/);
          for(const absent of states){
            const [badge,title]=expected[absent];
            assert.ok(!html.includes(`<span>${badge}</span>`),`${locale}/${writeOwner}: ownership badge ${badge} in empty view`);
            assert.ok(!html.includes(`title="${title}"`),`${locale}/${writeOwner}: ownership tooltip ${title} in empty view`);
          }
        }
        const [badge,title]=expected[writeOwner];
        const html=render(locale,writeOwner);
        const ownerBadge=html.match(/<div\b[^>]*\btitle="[^"]*"[^>]*>[\s\S]*?<\/div>/g)
          ?.find(fragment=>fragment.includes(`title="${title}"`));
        assert.ok(ownerBadge?.includes(`<span>${badge}</span>`),`${locale}/${writeOwner}: expected badge and tooltip together`);
        for(const absent of states.filter(state=>state!==writeOwner)){
          assert.ok(!html.includes(`title="${expected[absent][1]}"`),`${locale}: only the current ownership tooltip should appear`);
        }
      }
    }
  }finally{setUiLocale('pl');}
});

test('session commands wait for exercise synchronization while emergency veto stays available', () => {
  setUiLocale('pl');
  const controls = [
    { sessionStatus: 'STOPPED', title: 'Start sesji' },
    { sessionStatus: 'RUNNING', title: 'Pauza czasu' },
    { sessionStatus: 'PAUSED', title: 'Wznów czas' },
  ] as const;
  for (const {sessionStatus, title} of controls) {
    for (const sessionReady of [false, true]) {
      const html = renderToStaticMarkup(createElement(HeaderBar, {...base, sessionStatus, sessionReady}));
      const buttons = html.match(/<button\b[^>]*>/g) ?? [];
      for (const label of [title, 'Zakończ próbę i wygeneruj raport z oceny', 'Porzuć bieżącą próbę']) {
        const button = buttons.find(tag => tag.includes(`title="${label}"`));
        assert.ok(button, label);
        assert.equal(button.includes('disabled=""'), !sessionReady, label);
      }
      const checkbox = html.match(/<input\b[^>]*type="checkbox"[^>]*>/)?.[0];
      assert.ok(checkbox);
      assert.equal(checkbox.includes('disabled=""'), !sessionReady);
      const veto = buttons.find(tag => tag.includes('aria-label="Przerwij trenerowi"'));
      assert.ok(veto);
      assert.doesNotMatch(veto, /disabled=""/);
    }
  }
});

test('model picker puts the title and localized highlight in the same button', () => {
  const html = renderToStaticMarkup(createElement(HeaderBar, {...base, locale:'en', coachModelTier:'local-35b',
    coachModelOptions:[{id:'terra-medium',label:'GPT-6.1 Terra medium',highlight:{pl:'Domyślny',en:'Default profile'}},
      {id:'local-35b',label:'Local 35B'}],
    onCoachModelTier:() => undefined}));
  assert.match(html, /aria-label="Coach model"[^>]*><span[^>]*>Local 35B<\/span>/);
  assert.match(html, /<button[^>]*aria-pressed="false"[^>]*>[^]*?<span[^>]*>GPT-6.1 Terra medium<\/span><span[^>]*>Default profile<\/span>[^]*?<\/button>/);
  assert.match(html, /aria-pressed="true"[^>]*>[^]*?<span[^>]*>Local 35B<\/span>/);
  assert.doesNotMatch(html, /Domyślny|GPT-6.2 Sol/);
});

test('legacy Auto displays the configured default profile', () => {
  const html = renderToStaticMarkup(createElement(HeaderBar, {...base, locale:'en', coachModelTier:'auto',
    coachModelOptions:[{id:'local-35b',label:'Local 35B'},{id:'terra-medium',label:'GPT-6.1 Terra medium'}],
    onCoachModelTier:() => undefined}));
  assert.match(html, /aria-label="Coach model"[^>]*><span[^>]*>Local 35B<\/span>/);
  assert.match(html, /aria-pressed="true"[^>]*>[^]*?<span[^>]*>Local 35B<\/span>/);
  assert.doesNotMatch(html, /aria-pressed="true"[^>]*>[^<]*>Auto/);
});
