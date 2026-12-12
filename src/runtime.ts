import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RunSettings } from './invocation';
import { readBeneath } from './paths';

/** Profiles come only from host/user settings, never from candidate source. */
export function projectRuntime(settings: RunSettings, root: string | undefined, profiles: unknown): RunSettings {
  if (!root || !profiles || typeof profiles !== 'object' || !Object.hasOwn(profiles, root)) return settings;
  const profile = (profiles as Record<string, unknown>)[root] as { image?: unknown; packagesPath?: unknown } | undefined;
  if (!profile || typeof profile.image !== 'string' || !profile.image.trim() ||
      typeof profile.packagesPath !== 'string' || !path.isAbsolute(profile.packagesPath)) {
    throw new Error(`Invalid runtime profile for ${root}. Set image and an absolute packagesPath in the host's eureka.projectRuntimes setting.`);
  }
  return { ...settings, image: profile.image, packagesPath: profile.packagesPath };
}

interface LakePackage {
  name: string;
  type?: unknown;
  rev?: unknown;
}

/** Return the original entries so Docker can verify the package revisions. */
export function manifestPackages(manifest: unknown): LakePackage[] | string {
  const entries = (manifest as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(entries)) return 'lake-manifest.json needs a packages array.';
  for (const entry of entries) {
    const name: unknown = entry?.name;
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) {
      return 'Invalid package name in lake-manifest.json.';
    }
  }
  return entries;
}

export async function readManifestPackages(root: string): Promise<LakePackage[]> {
  const bytes = await readBeneath(root, 'lake-manifest.json', 4 * 1024 * 1024);
  const packages = manifestPackages(JSON.parse(bytes.toString('utf8')));
  if (typeof packages === 'string') throw new Error(packages);
  return packages;
}

/** Fast, actionable preflight; Rust remains responsible for exact revision and compiler validation. */
export async function projectPackages(root: string): Promise<string[]> {
  return (await readManifestPackages(root)).map(entry => entry.name);
}

export async function checkProjectPackages(root: string, settings: RunSettings): Promise<void> {
  const directory = settings.packagesPath || path.join(settings.harnessPath, 'lean-packages-stable');
  const missing: string[] = [];
  for (const name of await projectPackages(root)) {
    if (!(await fs.stat(path.join(directory, name)).catch(() => undefined))?.isDirectory()) missing.push(name);
  }
  if (missing.length) throw new Error(`The runtime for ${root} is missing prepared packages: ${missing.join(', ')}. Selected image: ${settings.image}; packages: ${directory}. Configure this project's matching image and packagesPath in the host's eureka.projectRuntimes setting. The bundled setup only prepares its pinned Mathlib runtime.`);
}
