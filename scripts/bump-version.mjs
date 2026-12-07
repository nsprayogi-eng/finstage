#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const arg = (process.argv[2] || 'patch').trim();
const pkgPath = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const current = String(pkg.version || '10.1.0').trim();
const match = current.match(/^(\d+)\.(\d+)\.(\d+)$/);
if (!match) {
  console.error(`Versi saat ini tidak valid: ${current}`);
  process.exit(1);
}

let [major, minor, patch] = match.slice(1).map(Number);
let nextSemver = '';
if (arg === 'patch') {
  nextSemver = `${major}.${minor}.${patch + 1}`;
} else if (arg === 'minor') {
  nextSemver = `${major}.${minor + 1}.0`;
} else if (arg === 'major') {
  nextSemver = `${major + 1}.0.0`;
} else if (/^\d+\.\d+\.\d+$/.test(arg)) {
  nextSemver = arg;
} else {
  console.error('Gunakan: node scripts/bump-version.mjs [patch|minor|major|X.Y.Z]');
  process.exit(1);
}

const nextTag = `v${nextSemver}`;

pkg.version = nextSemver;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

fs.writeFileSync(
  path.join(ROOT, 'src/version.ts'),
  `export const APP_SEMVER = '${nextSemver}';\nexport const APP_VERSION = \`v\${APP_SEMVER}\`;\n`,
  'utf8'
);

const configPath = path.join(ROOT, 'public/js/config.js');
let configJs = fs.readFileSync(configPath, 'utf8');
configJs = configJs.replace(/version:\s*'v[^']+'/, `version: '${nextTag}'`);
fs.writeFileSync(configPath, configJs, 'utf8');

const swPath = path.join(ROOT, 'public/sw.js');
let swJs = fs.readFileSync(swPath, 'utf8');
swJs = swJs.replace(/const CACHE_NAME = 'finstage-v[^']+';/, `const CACHE_NAME = 'finstage-${nextTag}';`);
fs.writeFileSync(swPath, swJs, 'utf8');

const htmlPath = path.join(ROOT, 'public/index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
html = html.replace(/<span class="ver-badge">v[^<]+<\/span>/g, `<span class="ver-badge">${nextTag}</span>`);
html = html.replace(/FinStage v[0-9]+\.[0-9]+\.[0-9]+/g, `FinStage ${nextTag}`);
fs.writeFileSync(htmlPath, html, 'utf8');

console.log(`Version synced: ${current} -> ${nextSemver} (${nextTag})`);
