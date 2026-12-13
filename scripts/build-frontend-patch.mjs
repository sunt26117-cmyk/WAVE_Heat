import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CORE_API_VERSION = 1;
const PATCH_SCHEMA = 'wave-test-patch-v1';

const distDir = path.resolve('dist');
const standaloneHtmlPath = path.join(distDir, 'waveform-viewer-standalone.html');
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
const tauriConf = JSON.parse(fs.readFileSync(path.resolve('src-tauri', 'tauri.conf.json'), 'utf8'));

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error('dist/index.html not found. Run "npm run build" first.');
  process.exit(1);
}

const now = new Date();
const stamp = [
  now.getUTCFullYear(),
  String(now.getUTCMonth() + 1).padStart(2, '0'),
  String(now.getUTCDate()).padStart(2, '0'),
  '-',
  String(now.getUTCHours()).padStart(2, '0'),
  String(now.getUTCMinutes()).padStart(2, '0'),
].join('');
const baseVersion = tauriConf.version || pkg.version || '1.0.0';
const patchVersion = `${baseVersion}+patch.${stamp}`;

const outRoot = path.resolve('dist-patch');
const patchDir = path.join(outRoot, 'wave-patch');
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(patchDir, { recursive: true });

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectFiles(srcRoot, relPrefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    const abs = path.join(srcRoot, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectFiles(abs, rel));
    } else if (entry.isFile()) {
      // Exclude standalone duplicate HTML inside multi-file patch directory
      if (rel === 'waveform-viewer-standalone.html' || rel === 'waveform-viewer-offline.json') {
        continue;
      }
      results.push({ abs, rel });
    }
  }
  return results;
}

// 1. Assemble multi-file `dist-patch/wave-patch/` with SHA-256 manifest
const filesMap = {};
for (const { abs, rel } of collectFiles(distDir)) {
  const dest = path.join(patchDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const bytes = fs.readFileSync(abs);
  fs.writeFileSync(dest, bytes);
  filesMap[rel] = sha256(bytes);
}

const dirManifest = {
  schema: PATCH_SCHEMA,
  version: patchVersion,
  minCoreApiVersion: CORE_API_VERSION,
  builtAtUtc: now.toISOString(),
  entry: 'index.html',
  files: filesMap,
};
fs.writeFileSync(
  path.join(patchDir, 'patch-manifest.json'),
  JSON.stringify(dirManifest, null, 2),
  'utf8'
);

// 2. Assemble single-file drop-in `dist-patch/wave-patch.html` + optional sidecar manifest
if (fs.existsSync(standaloneHtmlPath)) {
  let html = fs.readFileSync(standaloneHtmlPath, 'utf8');
  const patchMetaTags = `<meta name="wvp-patch-version" content="${patchVersion}" />\n    <meta name="wvp-min-core-api" content="${CORE_API_VERSION}" />`;
  if (!html.includes('name="wvp-patch-version"')) {
    html = html.replace(/<head>/i, `<head>\n    ${patchMetaTags}`);
  }
  const htmlBuf = Buffer.from(html, 'utf8');
  fs.writeFileSync(path.join(outRoot, 'wave-patch.html'), htmlBuf);
  const singleManifest = {
    schema: PATCH_SCHEMA,
    version: patchVersion,
    minCoreApiVersion: CORE_API_VERSION,
    builtAtUtc: now.toISOString(),
    entry: 'wave-patch.html',
    files: {
      'wave-patch.html': sha256(htmlBuf),
    },
  };
  fs.writeFileSync(
    path.join(outRoot, 'wave-patch.manifest.json'),
    JSON.stringify(singleManifest, null, 2),
    'utf8'
  );
}

console.log(
  `Frontend patch built successfully (v${patchVersion}, coreApi>=${CORE_API_VERSION}, ${Object.keys(filesMap).length} assets) -> dist-patch/wave-patch/ & dist-patch/wave-patch.html`
);
