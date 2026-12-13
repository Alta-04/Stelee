// Captures DOMSnapshot + accessibility tree + viewport info for a page, in
// exactly the shape background.js gets them, and saves them as a JSON
// fixture for the semantic-tree tests.
//
//   node scripts/capture-fixture.mjs [url-or-file] [out.json]

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, connectToPage, navigate } from './cdp.mjs';
import { CAPTURE_SNAPSHOT_PARAMS, VIEWPORT_EXPRESSION } from '../lib/capture.js';

const target = process.argv[2] || 'tests/fixtures/page.html';
const out = process.argv[3] || 'tests/fixtures/page.snapshot.json';
const url = /^[a-z]+:/i.test(target) ? target : pathToFileURL(resolve(target)).href;

const browser = await launchBrowser();
try {
  const cdp = await connectToPage(browser.port);
  await navigate(cdp, url);
  const [snapshot, mainAx, vp] = await Promise.all([
    cdp.send('DOMSnapshot.captureSnapshot', CAPTURE_SNAPSHOT_PARAMS),
    cdp.send('Accessibility.getFullAXTree', {}),
    cdp.send('Runtime.evaluate', { expression: VIEWPORT_EXPRESSION, returnByValue: true }),
  ]);
  const frameIds = snapshot.documents.slice(1).map((d) => snapshot.strings[d.frameId]).filter(Boolean);
  const frameAx = await Promise.all(frameIds.map((frameId) => cdp.send('Accessibility.getFullAXTree', { frameId }).catch(() => ({ nodes: [] }))));
  const ax = [...mainAx.nodes, ...frameAx.flatMap((f) => f.nodes)];
  // Fixtures are committed: replace this computer's folder path (which shows
  // the local user name) with a neutral one.
  const json = JSON.stringify({ url, snapshot, ax, viewport: JSON.parse(vp.result.value) })
    .split(pathToFileURL(resolve('.')).href + '/').join('file:///stelee/')
    .replace(/file:\/\/\/[A-Za-z]:\//g, 'file:///');
  writeFileSync(out, json);
  console.log(`Saved ${out} (${snapshot.documents.length} documents, ${ax.length} AX nodes)`);
  cdp.close();
} finally {
  await browser.close();
}
