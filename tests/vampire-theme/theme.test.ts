import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { type ComponentProps } from 'react';
import { HeaderBar } from '../../src/components/HeaderBar';
import { setUiLocale } from '../../src/i18n';
import { type UiTheme, THEME_STORAGE_KEY, parseUiTheme, nextDayNightTheme, monacoThemeName } from '../../src/shared/uiTheme';
import { VAMPIRE_MONACO_THEME } from '../../src/shared/vampireMonacoTheme';

const base = { writeOwner:'SYNCING',coachMode:'UNAVAILABLE',aiStatus:'OFF',sessionStatus:'STOPPED',elapsedMs:0,limitMs:0,
  pauseOnHidden:false,taskMode:'IMPLEMENTATION',capabilities:{},executionStatus:'IDLE',isDevSimulatorOpen:false } as ComponentProps<typeof HeaderBar>;
function buttons(node: any): any[] {
  if (!node || typeof node !== 'object') return [];
  return [...(node.type === 'button' ? [node] : []), ...[node.props?.children].flat(Infinity).flatMap(buttons)];
}
test('saved values and fallback are unchanged; Vampire round-trips through the same key', () => {
  assert.equal(THEME_STORAGE_KEY, 'paircoach:theme');
  for (const value of ['darcula','dark','light','vampire'] as const) assert.equal(parseUiTheme(value), value);
  for (const value of [null,'','unknown','Vampire','__proto__']) assert.equal(parseUiTheme(value), 'darcula');
  assert.deepEqual(['darcula','dark','light','vampire'].map(v => nextDayNightTheme(v as UiTheme)), ['dark','light','darcula','dark']);
  assert.deepEqual(['darcula','dark','light','vampire'].map(v => monacoThemeName(v as UiTheme)),
    ['paircoach-darcula','paircoach-solarized-dark','paircoach-solarized-light','paircoach-vampire']);
});
test('actual HeaderBar controls are adjacent native buttons, localized, pressed and wired independently', () => {
  try {
    for (const locale of ['pl','en'] as const) {
      setUiLocale(locale);
      let selected: UiTheme = 'darcula';
      const render = () => buttons(HeaderBar({...base,theme:selected,onToggleTheme:()=>{selected=nextDayNightTheme(selected);},onSelectVampire:()=>{selected='vampire';}}));
      const dayName = locale === 'pl' ? 'Zmień motyw' : 'Change theme';
      const vampireName = locale === 'pl' ? 'Motyw Vampire' : 'Vampire theme';
      let controls = render(), dayIndex = controls.findIndex(b => b.props['aria-label'] === dayName);
      assert.ok(dayIndex >= 0);
      let vampire = controls[dayIndex+1];
      assert.equal(vampire.props['aria-label'], vampireName);
      assert.equal(vampire.props.type, 'button', 'native button provides Enter and Space activation');
      assert.equal(vampire.props['aria-pressed'], false);
      const icon = [vampire.props.children].flat(Infinity).find(n => n?.type === 'svg');
      assert.equal(icon?.props['aria-hidden'], 'true');
      assert.equal(icon?.props.focusable, 'false');
      vampire.props.onClick(); assert.equal(selected, 'vampire');
      controls = render(); vampire = controls.find(b => b.props['aria-label'] === vampireName);
      assert.equal(vampire.props['aria-pressed'], true);
      vampire.props.onClick(); assert.equal(selected, 'vampire', 'selecting active Vampire is idempotent');
      controls.find(b => b.props['aria-label'] === dayName).props.onClick(); assert.equal(selected, 'dark');
      assert.equal(render().find(b => b.props['aria-label'] === vampireName).props['aria-pressed'], false);
      render().find(b => b.props['aria-label'] === dayName).props.onClick(); assert.equal(selected, 'light');
      render().find(b => b.props['aria-label'] === dayName).props.onClick(); assert.equal(selected, 'darcula');
    }
  } finally { setUiLocale('pl'); }
});
function contrast(a: string, b: string): number {
  const luminance = (color: string) => {
    const hex = color.replace('#','');
    const channels = [0,2,4].map(i => parseInt(hex.slice(i,i+2),16)/255)
      .map(c => c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4);
    return channels[0]*0.2126 + channels[1]*0.7152 + channels[2]*0.0722;
  };
  const [low,high] = [luminance(a),luminance(b)].sort((x,y)=>x-y);
  return (high+0.05)/(low+0.05);
}
test('Vampire syntax, selection, widgets and diagnostic colors remain readable on graphite', () => {
  const colors = VAMPIRE_MONACO_THEME.colors;
  assert.equal(VAMPIRE_MONACO_THEME.base, 'vs-dark');
  assert.equal(VAMPIRE_MONACO_THEME.inherit, false, 'no inherited non-red token-specific overrides');
  assert.equal(colors['editor.background'], '#1C1D21');
  assert.notEqual(colors['editor.selectionBackground'], colors['editor.background']);
  for (const rule of VAMPIRE_MONACO_THEME.rules) {
    assert.ok(rule.foreground, rule.token);
    const hex = rule.foreground!;
    assert.ok(parseInt(hex.slice(0,2),16) > parseInt(hex.slice(2,4),16), 'red-family syntax: '+rule.token);
    for (const bg of [colors['editor.background'],colors['editor.selectionBackground']]) {
      assert.ok(contrast(hex,bg)>=4.5, `${rule.token || 'default'} contrast on ${bg}`);
    }
  }
  for (const key of ['editorError.foreground','editorWarning.foreground','editorInfo.foreground'])
    assert.ok(contrast(colors[key], colors['editor.background'])>=4.5, key);
  assert.notEqual(colors['editorError.foreground'], colors['editorWarning.foreground']);
  assert.ok(contrast(colors['editorSuggestWidget.foreground'],colors['editorSuggestWidget.background'])>=4.5);
  assert.ok(contrast(colors['editorSuggestWidget.selectedForeground'],colors['editorSuggestWidget.selectedBackground'])>=4.5);
  assert.ok(contrast(colors['focusBorder'],colors['editor.background'])>=3);
  assert.ok(contrast(colors['editorWidget.border'],colors['editorWidget.background'])>=3);
});
test('shared CSS covers workspace, selection, focus and non-transparent disabled controls', () => {
  const css = fs.readFileSync(new URL('../../src/index.css',import.meta.url),'utf8');
  const palette = css.match(/:root\[data-theme="vampire"\] \{([\s\S]*?)\n\}/)![1];
  const variables = Object.fromEntries([...palette.matchAll(/(--[\w-]+):\s*(#[a-f\d]{6});/gi)].map(m=>[m[1],m[2]]));
  for (const text of ['--color-zinc-600','--color-zinc-500','--color-zinc-400','--color-zinc-300','--color-zinc-100'])
    for (const bg of ['--color-zinc-950','--color-zinc-900','--color-zinc-800'])
      assert.ok(contrast(variables[text],variables[bg])>=4.5, `${text} on ${bg}`);
  assert.ok(contrast(variables['--color-zinc-100'],variables['--pc-selection'])>=4.5);
  assert.match(css, /:root\[data-theme="vampire"\] :where\(button:disabled[^}]*opacity: 1/s);
  assert.match(css, /:root\[data-theme="vampire"\][^{]*:focus-visible\s*\{[^}]*outline: 2px solid/s);
  const app = fs.readFileSync(new URL('../../src/App.tsx',import.meta.url),'utf8');
  assert.match(app,/parseUiTheme\(window.localStorage.getItem\(THEME_STORAGE_KEY\)\)/);
  assert.match(app,/window.localStorage.setItem\(THEME_STORAGE_KEY,theme\)/);
  assert.match(app,/onSelectVampire=\{\(\)=>setTheme\('vampire'\)\}/);
  const panel = fs.readFileSync(new URL('../../src/components/EditorPanel.tsx',import.meta.url),'utf8');
  assert.match(panel,/defineTheme\('paircoach-vampire', VAMPIRE_MONACO_THEME\)/);
  assert.match(panel,/theme=\{monacoThemeName\(theme\)\}/);
  assert.match(panel,/editor.setTheme\(monacoThemeName\(theme\)\)/);
});
