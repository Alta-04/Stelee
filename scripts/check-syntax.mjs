// Parses every project JS file (`node --check`), so CI catches syntax errors
// in files the tests don't import (background, offscreen, panel modules).
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'tessdata', 'onnxruntime-web']);
const VENDORED = /^(tesseract\.min|worker\.min|tesseract-core-simd\.wasm)\.js$/;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(m?js)$/.test(name) && !VENDORED.test(name)) yield p;
  }
}

let failed = 0;
let count = 0;
for (const file of walk('.')) {
  count++;
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`✖ ${file}\n${err.stderr}`);
  }
}
console.log(`${count - failed}/${count} files parse.`);
process.exit(failed ? 1 : 0);
