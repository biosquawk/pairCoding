import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

test('isolated Java workspace: day/night, keyboard Vampire, reload/persist, real Monaco graphite/red', async ({page, browser}, info) => {
  const url = process.env.PAIRCOACH_GUI_URL, token = process.env.PAIRCOACH_GUI_TOKEN;
  const project = process.env.PAIRCOACH_VAMPIRE_PROJECT_FILE, exercise = process.env.PAIRCOACH_VAMPIRE_EXERCISE_DIR;
  const source = process.env.PAIRCOACH_GUI_PATH, revision = process.env.PAIRCOACH_QA_REVISION;
  expect(process.env.PAIRCOACH_VAMPIRE_GUI_ISOLATED, 'explicit isolated-fixture authorization required').toBe('1');
  expect(url && token && project && exercise && source && revision, 'operator must supply all fixture/revision inputs').toBeTruthy();
  const target = new URL(url!);
  expect(['127.0.0.1','localhost','[::1]']).toContain(target.hostname);
  expect(target.port, 'never exercise the existing user service').not.toBe('18120');
  expect(source).toMatch(/\.java$/);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  const day = page.getByRole('button', {name: /^(Zmień motyw|Change theme)$/});
  const vampire = page.getByRole('button', {name: /^(Motyw Vampire|Vampire theme)$/});
  const root = page.locator('html');
  const openProject = async () => {
    await page.getByRole('button', {name: /^(Otwórz projekt|Open project)$/}).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', {name: /^(Bieżący folder|Current folder)$/});
    await expect(input).toBeEnabled();
    await input.fill(path.dirname(project!)); await input.press('Enter');
    await dialog.getByRole('button', {name: '📄 '+path.basename(project!), exact: true}).click();
    await expect(dialog).toHaveCount(0);
  };
  const openExercise = async (checkError = false) => {
    await page.getByRole('button', {name: /^(Otwórz folder…|Open folder…)$/}).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', {name: /^(Bieżący folder|Current folder)$/});
    await expect(input).toBeEnabled();
    const choose = dialog.getByRole('button', {name: /^(Otwórz ten folder|Open this folder)$/});
    if (checkError) {
      await input.fill(exercise!+'/__vampire_missing_directory__'); await input.press('Enter');
      const alert = dialog.getByRole('alert');
      await expect(alert).toBeVisible(); await expect(choose).toBeDisabled();
      await expect(choose).toHaveCSS('opacity', '1');
      await expect(choose).toHaveCSS('color', 'rgb(210, 143, 153)');
      await expect(alert).toHaveCSS('color', 'rgb(255, 173, 184)');
      await page.screenshot({path: info.outputPath('vampire-error-disabled.png')});
    }
    await input.fill(exercise!); await input.press('Enter');
    await expect(choose).toBeEnabled(); await choose.click(); await expect(dialog).toHaveCount(0);
    const tab = page.getByRole('tab', {name: source!, exact: true});
    if (await tab.count()) await tab.click();
    else await page.getByText(path.basename(source!), {exact: true}).first().click();
    await expect(page.getByRole('textbox', {name: new RegExp('^(Edytor pliku|File editor) '+source!.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$')})).toBeVisible();
  };
  await page.goto(`${url}/#token=${encodeURIComponent(token!)}`);
  await expect(page.getByText(/^(Połączono z backendem\.|Connected to backend\.)$/)).toBeVisible();
  await openProject(); await vampire.click();
  await expect(root).toHaveAttribute('data-theme', 'vampire');
  await openExercise(true);
  // Dedicated browser context; drive the real controls rather than injecting saved theme state.
  await vampire.click(); await expect(root).toHaveAttribute('data-theme', 'vampire');
  await day.click(); await expect(root).toHaveAttribute('data-theme', 'dark');
  await day.click(); await expect(root).toHaveAttribute('data-theme', 'light');
  await page.screenshot({path: info.outputPath('day.png')});
  await day.click(); await expect(root).toHaveAttribute('data-theme', 'darcula');
  await day.click(); await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({path: info.outputPath('night.png')});
  await day.focus(); await page.keyboard.press('Tab'); await expect(vampire).toBeFocused();
  await expect(vampire).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Enter'); await expect(vampire).toHaveAttribute('aria-pressed', 'true');
  await expect(root).toHaveAttribute('data-theme', 'vampire');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('paircoach:theme'))).toBe('vampire');
  await day.click(); await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(vampire).toHaveAttribute('aria-pressed', 'false');
  await vampire.focus(); await page.keyboard.press('Space');
  await expect(root).toHaveAttribute('data-theme', 'vampire');
  const editorBackground = page.locator('.monaco-editor .monaco-editor-background').first();
  await expect(editorBackground).toHaveCSS('background-color', 'rgb(28, 29, 33)');
  await expect.poll(async () => (await page.locator('.monaco-editor .view-line span').allTextContents()).join('').trim().length).toBeGreaterThan(10);
  const syntax = await page.locator('.monaco-editor .view-line span').evaluateAll(nodes => nodes
    .filter(node => node.textContent?.trim()).map(node => ({text: node.textContent, color: getComputedStyle(node).color})));
  expect(syntax.length).toBeGreaterThan(3);
  for (const token of syntax) {
    const rgb = token.color.match(/\d+/g)!.map(Number);
    expect(rgb[0], token.text ?? 'syntax').toBeGreaterThan(rgb[1]);
    expect(rgb[0], token.text ?? 'syntax').toBeGreaterThan(rgb[2]);
  }
  const editorInput = page.getByRole('textbox', {name: new RegExp('^(Edytor pliku|File editor) ')});
  await editorInput.focus(); await page.keyboard.press('Control+a'); // selection only; no code edits or execution
  await expect(page.locator('.monaco-editor .selected-text').first()).toBeVisible();
  await page.screenshot({path: info.outputPath('vampire-java-selection.png')});
  await page.reload(); await expect(root).toHaveAttribute('data-theme', 'vampire');
  await expect(vampire).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/^(Połączono z backendem\.|Connected to backend\.)$/)).toBeVisible();
  await openProject(); await openExercise();
  await expect(editorBackground).toHaveCSS('background-color', 'rgb(28, 29, 33)');
  await page.screenshot({path: info.outputPath('vampire-reloaded.png')});
  expect(errors).toEqual([]);
  fs.writeFileSync(info.outputPath('proof.json'), JSON.stringify({revision, url, project, exercise, source, syntax, errors,
    browser: browser.version(), node: process.version, platform: process.platform,
    boundary: 'Real GUI controls and Java Monaco only; no AI or Run/Test acceptance, no source edits.'}, null, 2));
});
