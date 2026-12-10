import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const providerPackages = Object.entries(packageJson.peerDependencies ?? {})
  .filter(([name]) => name !== 'zookeeper')
  .map(([name, version]) => `${name}@${version}`);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const providerInstallDirectory = join(tmpdir(), 'prometheus-ts-provider-test-dependencies');
const result = spawnSync(npm, [
  'install',
  '--prefix', providerInstallDirectory,
  '--no-save',
  '--no-package-lock',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  ...providerPackages,
], { stdio: 'inherit' });

if (result.error) {throw result.error;}
if (result.status !== 0) {process.exit(result.status ?? 1);}

const providerNodeModules = join(providerInstallDirectory, 'node_modules');
const projectNodeModules = join(packageRoot, 'node_modules');
mkdirSync(projectNodeModules, { recursive: true });
for (const packageName of Object.keys(packageJson.peerDependencies ?? {}).filter((name) => name !== 'zookeeper')) {
  const installedPackage = join(providerNodeModules, packageName);
  const projectPackage = join(projectNodeModules, packageName);
  if (!existsSync(installedPackage)) {throw new Error(`Test provider package was not installed: ${packageName}`);}
  if (existsSync(projectPackage)) {continue;}
  try {
    lstatSync(projectPackage);
    rmSync(projectPackage, { force: true, recursive: true });
  } catch (error) {
    if ((error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') === false) {throw error;}
  }
  mkdirSync(dirname(projectPackage), { recursive: true });
  symlinkSync(installedPackage, projectPackage, process.platform === 'win32' ? 'junction' : 'dir');
}
