import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HeaderBar } from '../../src/components/HeaderBar';
import { coachStatusDetails, type CoachStatusContext } from '../../src/components/CoachStatusBadge';
import { ProjectSettingsModal } from '../../src/components/ProjectSettingsModal';
import { setUiLocale } from '../../src/i18n';

const context: CoachStatusContext = { consent: true, offline: false, exerciseOpen: true, presence: 'FOCUSED' };
const header = { writeOwner: 'STUDENT', coachMode: 'UNAVAILABLE', aiStatus: 'OFF', sessionStatus: 'RUNNING', elapsedMs: 0,
  limitMs: 0, pauseOnHidden: true, taskMode: 'IMPLEMENTATION', capabilities: {}, executionStatus: 'IDLE',
  isDevSimulatorOpen: false } as ComponentProps<typeof HeaderBar>;

test('both status badges are keyboard-focusable and expose consent instructions plus an explicit settings action in PL and EN', () => {
  try {
    for (const locale of ['pl','en'] as const) {
      setUiLocale(locale);
      const expected = locale === 'pl' ? /Projekt nie ma zgody na AI.*Zapisz Ustawienia/ : /AI consent is off.*Save settings/;
      const markup = renderToStaticMarkup(createElement(HeaderBar, { ...header, theme:'vampire',
        coachStatusContext:{...context,consent:false}, onOpenCoachSettings:()=>{},onSelectVampire:()=>{} }));
      const ids = [...markup.matchAll(/tabindex="0" aria-describedby="([^"]+)"/g)].map(m=>m[1]);
      assert.equal(ids.length,2);
      assert.notEqual(ids[0],ids[1]);
      for (const id of ids) {
        const detail = markup.split(`id="${id}" role="tooltip" hidden=""`)[1]?.split('</span>')[0] ?? '';
        assert.match(detail,expected);
      }
      assert.match(markup,locale==='pl' ? /<button[^>]*>Ustawienia AI<\/button>/ : /<button[^>]*>AI settings<\/button>/);
      assert.match(markup, /aria-pressed="true"/);
      const modal = renderToStaticMarkup(createElement(ProjectSettingsModal, {isOpen:true,
        settings:{aiConsent:false,taskMode:'IMPLEMENTATION',taskFilePath:'challenge.md',reviewNotesPath:'review.md',runProfiles:[]},
        onClose:()=>{},onSave:()=>{}}));
      assert.match(modal, /<input[^>]*id="ai-consent"[^>]*type="checkbox"[^>]*aria-describedby="ai-consent-details"/);
      assert.doesNotMatch(modal, /<input[^>]*id="ai-consent"[^>]* checked/);
      assert.match(modal, locale==='pl' ? /Odznacz i zapisz, aby cofnąć zgodę/ : /Uncheck and save to withdraw consent/);
      assert.match(modal, /type="submit"/);
    }
  } finally { setUiLocale('pl'); }
});

test('safe status copy distinguishes provider setup/failure and actual coach blockers', () => {
  const details = (ai: Parameters<typeof coachStatusDetails>[1], patch: Partial<CoachStatusContext>={},
    mode: Parameters<typeof coachStatusDetails>[2]='UNAVAILABLE', timer: Parameters<typeof coachStatusDetails>[3]='RUNNING') =>
    coachStatusDetails({...context,...patch},ai,mode,timer);
  setUiLocale('en');
  try {
    assert.match(details('OFF').engine,/No AI provider is configured/);
    assert.match(details('THINKING').engine,/Editing the code or moving focus away cancels editor analysis. A chat reply can still arrive/);
    assert.match(details('FAILED',{reason:'PROVIDER_UNAVAILABLE'}).engine,/executable is unavailable/);
    assert.match(details('FAILED',{reason:'PROVIDER_FAILURE'}).coach,/check sign-in/);
    assert.match(details('READY',{offline:true}).engine,/Reconnect/);
    assert.match(details('READY',{offline:true,leaseConflict:true}).coach,/Another tab owns the session lease/);
    assert.match(details('READY',{presence:'BLURRED'},'ACTIVE_WATCHING').coach,/active window/);
    assert.match(details('READY',{},'MUTED_MANUAL','PAUSED').coach,/Resume the timer/);
    assert.match(details('READY',{},'MUTED_MANUAL').coach,/manually muted/);
    assert.match(details('READY',{},'COOLDOWN_AFTER_VETO').coach,/respecting a veto/);
    assert.match(details('READY',{lifecycle:'FINISHED'},'UNAVAILABLE','STOPPED').coach,/ended/);
    assert.match(details('READY',{},'UNAVAILABLE','STOPPED').coach,/has not started/);
    setUiLocale('pl');
    assert.match(details('THINKING').engine,/Odpowiedź na czacie może nadal dotrzeć/);
  } finally { setUiLocale('pl'); }
});
