/**
 * Sync manifest.json, versions.json + package-lock.json to package.json
 * (standard Obsidian community-plugin release flow):
 *   1. bump "version" in package.json
 *   2. npm run version
 *   3. npm run check && npm run validate
 *   4. commit, tag with exactly the same version (e.g. 0.0.1), push.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const packagePath = 'package.json';
const manifestPath = 'manifest.json';
const versionsPath = 'versions.json';
const lockPath = 'package-lock.json';

const pkg = JSON.parse(readFileSync(packagePath, 'utf-8'));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
const versions = JSON.parse(readFileSync(versionsPath, 'utf-8'));
const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));

if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) {
  console.error(`package.json version '${pkg.version}' is not semver x.y.z`);
  process.exit(1);
}

manifest.version = pkg.version;
versions[pkg.version] = manifest.minAppVersion;
lock.version = pkg.version;
if (lock.packages?.['']) lock.packages[''].version = pkg.version;

writeFileSync(manifestPath, JSON.stringify(manifest, null, '  ') + '\n');
writeFileSync(versionsPath, JSON.stringify(versions, null, '  ') + '\n');
writeFileSync(lockPath, JSON.stringify(lock, null, '  ') + '\n');
console.log(`Synced manifest.json, versions.json and package-lock.json to ${pkg.version}`);
