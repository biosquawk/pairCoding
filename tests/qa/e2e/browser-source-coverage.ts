import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {Page} from '@playwright/test';

// Preserve Chromium execution counts against Vite's one-source module maps.
// A many-source IIFE bundle can lose individual function ranges on remap.
export async function saveChromiumSourceCoverage(page: Page, origin: string, fixture: string, directory: string) {
  const result = [];
  const sourceMaps: Record<string, {data: unknown; lineLengths: number[]}> = {};
  for (const script of await page.coverage.stopJSCoverage()) {
    const url = new URL(script.url);
    if (url.origin !== origin || !url.pathname.startsWith('/src/')) continue;
    const file = path.resolve('.' + decodeURIComponent(url.pathname));
    const source = script.source;
    const inline = source?.match(/\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/)?.[1];
    if (!source || !inline) continue;
    const data = JSON.parse(Buffer.from(inline, 'base64').toString('utf8'));
    if (data.sources.length !== 1 || data.sourcesContent?.[0] !== await fs.readFile(file, 'utf8')) continue;
    data.sources = [file];
    // Chromium and Node offsets for the same source must be remapped separately.
    const urlForC8 = pathToFileURL(path.join(fixture, path.relative(process.cwd(), file)) + '.js').href;
    result.push({scriptId: script.scriptId, url: urlForC8, functions: script.functions});
    sourceMaps[urlForC8] = {data, lineLengths: source.split('\n').map(line => line.length)};
  }
  const witness = path.join(directory, `paircoach-chromium-${process.pid}-${path.basename(fixture)}.json`);
  await fs.writeFile(witness, JSON.stringify({result, 'source-map-cache': sourceMaps}), {flag: 'wx'});
  return result;
}
