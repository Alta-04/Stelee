// Packages the extension into dist/stelee-<version>.zip for the Chrome Web Store.
// Only runtime files are included (no tests, scripts, node_modules, dotfiles).
// No dependencies: a small ZIP writer on top of node:zlib.

import { deflateRawSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

const INCLUDE_TOP = new Set([
  'manifest.json', 'background.js', 'sidepanel.html', 'sidepanel.css', 'sidepanel.js',
  'offscreen.html', 'offscreen.js', 'permission.html', 'permission.js',
  'options.html', 'options.js', 'theme.js',
  'icons', 'lib', 'panel', 'models', 'LICENSE', 'NOTICE', 'AUTHORS.md', 'THIRD_PARTY_NOTICES.md', 'PRIVACY.md',
]);
const SKIP = /(^|\/)(\.|node_modules\/|tests?\/)|\.map$/; // matched against forward-slash paths
// Vendored files Chrome 125+ never loads: ONNX Runtime's non-SIMD build (every
// supported Chrome has WASM SIMD) and Tesseract's separate core .wasm (the
// .wasm.js build we load embeds it). Together about 13 MB.
const UNUSED = new Set(['lib/onnxruntime-web/ort-wasm.wasm', 'lib/tesseract-core-simd.wasm']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(root, full);
    const posix = rel.split(sep).join('/');
    if (SKIP.test(posix) || UNUSED.has(posix)) continue;
    if (statSync(full).isDirectory()) walk(full, out); else out.push(rel);
  }
  return out;
}

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const files = readdirSync(root)
  .filter((n) => INCLUDE_TOP.has(n))
  .flatMap((n) => (statSync(join(root, n)).isDirectory() ? walk(join(root, n)) : [n]))
  .sort();

// Every page, script and stylesheet the manifest and HTML pages reference must
// be in the zip, or Chrome refuses to load the extension.
const inZip = new Set(files.map((f) => f.split(sep).join('/')));
const required = new Set(['manifest.json', manifest.background.service_worker, manifest.side_panel.default_path]);
if (manifest.options_ui) required.add(manifest.options_ui.page);
for (const html of [...inZip].filter((f) => f.endsWith('.html'))) {
  const text = readFileSync(join(root, html), 'utf8');
  for (const m of text.matchAll(/(?:src|href)="([^"#:?]+\.(?:js|css|html|png|svg|json))"/g)) required.add(m[1].replace(/^\.\//, ''));
}
const missing = [...required].filter((f) => !inZip.has(f));
if (missing.length) throw new Error(`Files referenced by the extension are missing from the zip: ${missing.join(', ')}`);

// Credits must be filled in before a release (author names, GitHub and Ko-fi
// handles are left as [[PLACEHOLDER]] markers until then).
const placeholderFiles = [...files, 'README.md', 'package.json', '.github/FUNDING.yml']
  .filter((f) => /\.(js|html|css|json|md|yml)$|^(LICENSE|NOTICE)$/.test(f))
  .filter((f) => { try { return /\[\[[A-Z0-9_]+\]\]/.test(readFileSync(join(root, f), 'utf8')); } catch { return false; } });
if (placeholderFiles.length && !process.env.STELEE_ALLOW_PLACEHOLDERS) {
  throw new Error(`Fill in the credit placeholders ([[AUTHOR_1_NAME]] etc.) before building a release: ${placeholderFiles.join(', ')}`);
}

const locals = [];
const centrals = [];
let offset = 0;
const { time, date } = dosTime(new Date());
for (const rel of files) {
  const name = Buffer.from(rel.split(sep).join('/'), 'utf8');
  const data = readFileSync(join(root, rel));
  const crc = crc32(data);
  const deflated = deflateRawSync(data, { level: 9 });
  const stored = deflated.length >= data.length;
  const body = stored ? data : deflated;
  const method = stored ? 0 : 8;

  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
  lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
  locals.push(lh, name, body);

  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(method, 10); ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16);
  ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
  ch.writeUInt32LE(offset, 42);
  centrals.push(ch, name);
  offset += lh.length + name.length + body.length;
}
const central = Buffer.concat(centrals);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);

mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist', `stelee-${manifest.version}.zip`);
const zip = Buffer.concat([...locals, central, end]);
writeFileSync(out, zip);
console.log(`${relative(root, out)}: ${files.length} files, ${(zip.length / 1048576).toFixed(1)} MB`);
if (!files.includes('LICENSE') || !files.includes('NOTICE')) throw new Error('LICENSE and NOTICE must be in the release.');
