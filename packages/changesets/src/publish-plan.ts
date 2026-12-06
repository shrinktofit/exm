import { readFile } from 'node:fs/promises';
import { createExmPackageMetadataUrl, normalizeExmPackageMetadata, NpmRegistryFetchRemoteClient } from '@bsgames/exm';
import { getDependentsGraph } from '@changesets/get-dependents-graph';
import { readPreState } from '@changesets/pre';
import { graphSequencer } from '@pnpm/deps.graph-sequencer';
import { parse as parseVersion } from 'semver';
import { getUntaggedReleases } from './workspace.js';
import type { Workspace } from './workspace.js';

export interface PublishRelease {
  kind: 'publish';
  name: string;
  version: string;
  access: 'public' | 'restricted';
  tag: string;
  tarball?: { path: string; integrity: string };
}

export interface TagRelease {
  kind: 'tag-only';
  name: string;
  version: string;
}

export type Release = PublishRelease | TagRelease;
export type PublishPlan = Release[][];

export async function getPublishPlan(workspace: Workspace, gitTag = true): Promise<PublishPlan> {
  const pre = await readPreState(workspace.packages.rootDir);
  const remote = new NpmRegistryFetchRemoteClient();
  const releases: Release[] = [];
  const pendingTags: TagRelease[] = [];
  for (const [name, extension] of workspace.extensions) {
    const url = createExmPackageMetadataUrl(extension.registry, extension.extensionId);
    const raw = await remote.readJson(url, extension.pkg.dir);
    const metadata = raw === undefined ? undefined : normalizeExmPackageMetadata(raw, extension.extensionId, url);
    const version = extension.pkg.packageJson.version;
    if (metadata?.versions[version]) {
      pendingTags.push({ kind: 'tag-only', name, version });
      continue;
    }
    const published = Object.keys(metadata?.versions ?? {});
    const onlyPre = published.length > 0 && published.every((value) => parseVersion(value)?.prerelease[0] === pre?.tag);
    releases.push({
      kind: 'publish',
      name,
      version,
      access: extension.pkg.packageJson.publishConfig?.access ?? workspace.config.access,
      tag: pre && !onlyPre ? pre.tag : 'latest',
    });
  }
  if (workspace.config.privatePackages.tag) {
    const uploading = new Set([...releases, ...pendingTags].map((release) => release.name));
    const tagOnly: TagRelease[] = workspace.packages.packages
      .filter((pkg) => pkg.packageJson.private && !!pkg.packageJson.version && !workspace.config.ignore.includes(pkg.packageJson.name) && !uploading.has(pkg.packageJson.name))
      .map((pkg) => ({ kind: 'tag-only', name: pkg.packageJson.name, version: pkg.packageJson.version }));
    pendingTags.push(...tagOnly);
  }
  if (gitTag) releases.push(...await getUntaggedReleases(workspace, pendingTags));
  const dependents = getDependentsGraph(workspace.packages, {
    bumpVersionsWithWorkspaceProtocolOnly: workspace.config.bumpVersionsWithWorkspaceProtocolOnly,
    ignoreDevDependencies: true,
  });
  const byName = new Map(releases.map((release) => [release.name, release]));
  const graph = new Map(releases.map((release) => [release, [] as Release[]]));
  for (const [dependency, names] of dependents) {
    const dependencyRelease = byName.get(dependency);
    if (!dependencyRelease) continue;
    for (const name of names) {
      const dependent = byName.get(name);
      if (dependent) graph.get(dependent)!.push(dependencyRelease);
    }
  }
  const result = graphSequencer(graph);
  if (result.cycles.length) console.warn(`Publish plan contains cyclic dependencies: ${result.cycles.map((cycle) => cycle.map((release) => release.name).join(' -> ')).join('; ')}`);
  return result.chunks;
}

export async function readPublishPlan(file: string): Promise<PublishPlan> {
  const data = JSON.parse(await readFile(file, 'utf8')) as { version?: unknown; plan?: unknown };
  if (data.version !== 1 || !Array.isArray(data.plan) || !data.plan.every(Array.isArray)) throw new Error(`Invalid publish plan: ${file}`);
  for (const group of data.plan) {
    for (const release of group as Record<string, unknown>[]) {
      if (!release || typeof release.name !== 'string' || typeof release.version !== 'string' || (release.kind !== 'publish' && release.kind !== 'tag-only')) throw new Error(`Invalid release in publish plan: ${file}`);
      if (release.kind === 'publish' && (typeof release.tag !== 'string' || (release.access !== 'public' && release.access !== 'restricted'))) throw new Error(`Invalid publish release: ${file}`);
    }
  }
  return data.plan as PublishPlan;
}
