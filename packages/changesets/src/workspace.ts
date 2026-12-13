import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readConfig } from '@changesets/config';
import { getAllTags, remoteTagExists } from '@changesets/git';
import { getPackages } from '@manypkg/get-packages';
import { normalizeExmRegistryUrl, validateExtensionId } from '@bsgames/exm';
import { valid } from 'semver';
import type { Config } from '@changesets/types';
import type { Package } from '@manypkg/get-packages';

export interface Extension {
  pkg: Package;
  extensionId: string;
  registry: string;
}

export interface Workspace {
  packages: Awaited<ReturnType<typeof getPackages>>;
  config: Config;
  extensions: Map<string, Extension>;
}

export function parseExtensionManifest(contents: string, filename: string) {
  let manifest: unknown;
  try {
    manifest = JSON.parse(contents);
  } catch (error) {
    throw new SyntaxError(`Invalid JSON in ${filename}`, { cause: error });
  }
  if (typeof manifest !== 'object' || !manifest || Array.isArray(manifest)) throw new TypeError(`${filename} must contain a JSON object`);
  return manifest as { id?: unknown; version?: unknown; exm?: { registry?: unknown } };
}

export async function loadWorkspace(cwd: string): Promise<Workspace> {
  const packages = await getPackages(cwd);
  const parsed = await readConfig(packages.rootDir, packages);
  if (parsed.errors) throw new Error(parsed.errors.join('\n'));
  for (const warning of parsed.warnings) console.warn(warning);
  const extensions = new Map<string, Extension>();
  const ids = new Set<string>();
  for (const pkg of packages.packages) {
    if (parsed.config.ignore.includes(pkg.packageJson.name)) continue;
    const manifestFile = path.join(pkg.dir, 'volix.extension.json');
    if (!existsSync(manifestFile)) continue;
    const manifest = parseExtensionManifest(await readFile(manifestFile, 'utf8'), manifestFile);
    const id = manifest.id;
    if (typeof id !== 'string') throw new Error(`${pkg.packageJson.name}: volix.extension.json.id must be a string`);
    validateExtensionId(id);
    if (ids.has(id)) throw new Error(`Multiple packages declare extensionId ${id}`);
    ids.add(id);
    if (!valid(pkg.packageJson.version)) throw new Error(`${pkg.packageJson.name}: invalid extension version`);
    if (manifest.version !== pkg.packageJson.version) throw new Error(`${pkg.packageJson.name}: volix.extension.json.version must match package.json version ${pkg.packageJson.version}`);
    if (typeof manifest.exm?.registry !== 'string') throw new Error(`${pkg.packageJson.name}: volix.extension.json exm.registry is required`);
    extensions.set(pkg.packageJson.name, {
      pkg,
      extensionId: id,
      registry: normalizeExmRegistryUrl(manifest.exm.registry, `${pkg.packageJson.name}: volix.extension.json exm.registry`),
    });
  }
  return { packages, config: parsed.config, extensions };
}

export function gitTagName(workspace: Workspace, release: { name: string; version: string }): string {
  return workspace.packages.tool.type === 'root' ? `v${release.version}` : `${release.name}@${release.version}`;
}

export async function getUntaggedReleases<T extends { name: string; version: string }>(workspace: Workspace, releases: T[]): Promise<T[]> {
  if (!releases.length) return [];
  const localTags = await getAllTags(workspace.packages.rootDir);
  const pending: T[] = [];
  for (const release of releases) {
    const name = gitTagName(workspace, release);
    if (!localTags.has(name) && !(await remoteTagExists(name))) pending.push(release);
  }
  return pending;
}
