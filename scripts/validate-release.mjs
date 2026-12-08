/**
 * Release validation for publication to the Obsidian community plugin
 * directory. Checks manifest shape/semver, version agreement across
 * package.json / manifest.json / versions.json, required release assets,
 * and that no private vault data (data.json, backups, node_modules) is
 * tracked in git. Exits non-zero on any error.
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

const errors = [];
const warnings = [];
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    fail(`${path}: cannot read/invalid JSON (${error.message})`);
    return null;
  }
}

const manifest = readJson('manifest.json');
const pkg = readJson('package.json');
const versions = readJson('versions.json');
const lock = readJson('package-lock.json');

if (manifest) {
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(manifest.id ?? '')) {
    fail(`manifest.id '${manifest.id}' must be lowercase alphanumeric, '-' or '_'`);
  }
  if (!manifest.name?.trim()) fail('manifest.name is missing');
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) {
    fail(`manifest.version '${manifest.version}' is not semver x.y.z`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.minAppVersion ?? '')) {
    fail(`manifest.minAppVersion '${manifest.minAppVersion}' is not semver x.y.z`);
  }
  const description = manifest.description ?? '';
  if (!description.trim()) fail('manifest.description is missing');
  if (description.length > 250) {
    fail(`manifest.description is ${description.length} chars (max 250)`);
  }
  if (!description.endsWith('.')) fail('manifest.description must end with a period');
  if (!manifest.author?.trim()) fail('manifest.author is missing');
  if (typeof manifest.isDesktopOnly !== 'boolean') {
    fail('manifest.isDesktopOnly must be a boolean');
  }
  if (lock && (lock.version !== pkg?.version || lock.packages?.['']?.version !== pkg?.version)) {
    fail(`package-lock.json version metadata must match package.json ${pkg?.version}`);
  }
  if (pkg && manifest.version !== pkg.version) {
    fail(`version mismatch: manifest ${manifest.version} vs package.json ${pkg.version}`);
  }
  if (versions) {
    if (versions[manifest.version] !== manifest.minAppVersion) {
      fail(
        `versions.json['${manifest.version}'] is '${versions[manifest.version]}', expected minAppVersion '${manifest.minAppVersion}' (run: npm run version)`,
      );
    }
  } else {
    fail('versions.json is missing');
  }
}

for (const file of [
  'main.js',
  'styles.css',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'RELEASE-READINESS.md',
]) {
  if (!existsSync(file)) fail(`required file missing: ${file}`);
  else if (statSync(file).size === 0) fail(`required file is empty: ${file}`);
}

if (process.env.GITHUB_REF_TYPE === 'tag') {
  const tag = process.env.GITHUB_REF_NAME ?? '';
  if (manifest && tag !== manifest.version) {
    fail(`git tag '${tag}' does not match manifest version '${manifest.version}'`);
  }
}

if (existsSync('.git')) {
  try {
    const tracked = execSync('git ls-files', { encoding: 'utf-8' }).split('\n').filter(Boolean);
    const forbidden = tracked.filter(
      (file) =>
        /(^|\/)data(\.backup|\.pre-[^/]*)?\.json$/.test(file) ||
        file.startsWith('node_modules/') ||
        file.includes('.tmp-'),
    );
    if (forbidden.length) {
      fail(`private/build files must not be tracked by git: ${forbidden.join(', ')}`);
    }
  } catch {
    warn('could not run `git ls-files` to check tracked files');
  }
}

// Platform readiness: macOS, Windows, Linux, iOS, and Android support is a
// release requirement, so the fallbacks below are gated permanently.
if (manifest && manifest.isDesktopOnly !== false) {
  fail('manifest.isDesktopOnly must be false (mobile and desktop support)');
}
const srcText = readdirSync('src')
  .filter((file) => file.endsWith('.ts'))
  .map((file) => readFileSync(`src/${file}`, 'utf-8'))
  .join('\n');
if (/electron|process\.platform/.test(srcText)) {
  fail('src/ must not depend on Electron or process.platform (mobile-safe)');
}
if (/[^\w-]require\s*\(/.test(srcText)) {
  fail('src/ must not use CommonJS require (mobile-safe)');
}
const ctrlOnly = srcText
  .split('\n')
  .filter((line) => line.includes('ctrlKey') && !line.includes('metaKey'));
if (ctrlOnly.length) {
  fail(`ctrlKey without metaKey breaks macOS Cmd shortcuts: ${ctrlOnly[0].trim()}`);
}
const css = existsSync('styles.css') ? readFileSync('styles.css', 'utf-8') : '';
const bundle = existsSync('main.js') ? readFileSync('main.js', 'utf-8') : '';
if (manifest && existsSync('main.js') && !bundle.includes(`My Board ${manifest.version}`)) {
  fail(
    `main.js is not stamped for version ${manifest.version}; run npm run build after source changes`,
  );
}
if (/\(\?<[=!]/.test(srcText)) {
  fail('src/ contains RegExp lookbehind, which is unavailable in older iOS WebViews');
}
if (!css.includes('@media (forced-colors: active)')) {
  fail('styles.css must include forced-colors support');
}
if (!css.includes('@media (prefers-reduced-motion: reduce)')) {
  fail('styles.css must respect reduced-motion preferences');
}
if (css.includes('100dvh') && !css.includes('@supports not (height: 100dvh)')) {
  fail('styles.css uses 100dvh without the vh @supports fallback (older OS versions)');
}
const plainBackdrop = (css.match(/(?<!-webkit-)backdrop-filter:/g) ?? []).length;
const webkitBackdrop = (css.match(/-webkit-backdrop-filter:/g) ?? []).length;
if (plainBackdrop !== webkitBackdrop) {
  fail(
    `backdrop-filter must pair with -webkit- for older Safari: ${plainBackdrop} unprefixed vs ${webkitBackdrop} prefixed`,
  );
}
const colorMixBg = (css.match(/background:\s*color-mix\(in srgb, var\(--mb-bg\)/g) ?? []).length;
const colorMixFallback = (
  css.match(
    /background:\s*var\(--background-secondary\);\s*background:\s*color-mix\(in srgb, var\(--mb-bg\)/g,
  ) ?? []
).length;
if (colorMixBg !== colorMixFallback) {
  fail(
    `color-mix backgrounds need solid fallbacks: ${colorMixBg} color-mix vs ${colorMixFallback} with fallback`,
  );
}

for (const warning of warnings) console.warn(`warn: ${warning}`);
if (errors.length) {
  console.error('Release validation FAILED:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(
  `Release validation passed for ${manifest.name} ${manifest.version} (id: ${manifest.id}).`,
);
