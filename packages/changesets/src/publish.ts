import { Buffer } from 'node:buffer';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createSha512IntegrityFromFile, HttpExmRegistryPublishClient, publishExtensionPackage } from '@bsgames/exm';
import { tag } from '@changesets/git';
import { list } from 'tar';
import { tarballIntegrity } from './pack.js';
import { getPublishPlan, readPublishPlan } from './publish-plan.js';
import { getUntaggedReleases, gitTagName } from './workspace.js';
import type { Release } from './publish-plan.js';
import type { Workspace } from './workspace.js';

export async function publish(workspace: Workspace, options: { fromPackDir?: string; gitTag: boolean; output?: string }): Promise<number> {
  if (options.output) {
    await mkdir(path.dirname(path.resolve(options.output)), { recursive: true });
    await appendFile(options.output, '');
  }
  const artifactDir = options.fromPackDir ? path.resolve(options.fromPackDir) : undefined;
  const plan = artifactDir ? await readPublishPlan(path.join(artifactDir, 'publish-plan.json')) : await getPublishPlan(workspace);
  const tagged: Release[] = [];
  let failed = false;
  for (const group of plan) {
    const results = await Promise.all(group.map(async (release) => {
      if (release.kind === 'tag-only') return release;
      try {
        const extension = workspace.extensions.get(release.name);
        if (!extension || extension.pkg.packageJson.version !== release.version) throw new Error(`Extension/version not found: ${release.name}@${release.version}`);
        if (artifactDir) {
          const tarball = release.tarball;
          if (!tarball || typeof tarball.path !== 'string' || typeof tarball.integrity !== 'string') throw new Error(`Missing packed tarball for ${release.name}`);
          const file = path.resolve(artifactDir, tarball.path);
          const relative = path.relative(artifactDir, file);
          if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Tarball path escapes packed output: ${tarball.path}`);
          if (await tarballIntegrity(file) !== tarball.integrity) throw new Error(`Tarball integrity mismatch for ${release.name}`);
          const chunks: Buffer[] = [];
          await list({
            file,
            onReadEntry(entry) {
              if (entry.path !== 'package/package.json') return;
              entry.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
              });
            },
          });
          const contents = Buffer.concat(chunks).toString('utf8');
          if (!contents) throw new Error(`Packed archive has no package manifest for ${release.name}`);
          const manifest = JSON.parse(contents) as { name?: string; version?: string; vortex?: { extensionId?: string } };
          if (manifest.name !== release.name || manifest.version !== release.version || manifest.vortex?.extensionId !== extension.extensionId) throw new Error(`Packed manifest does not match ${release.name}@${release.version} (${extension.extensionId})`);
          const artifact = await createSha512IntegrityFromFile(file);
          await new HttpExmRegistryPublishClient().publish({ registry: extension.registry, packageName: extension.extensionId, version: release.version, projectRoot: extension.pkg.dir, tarballPath: file, ...artifact });
        } else {
          await publishExtensionPackage({ packageName: release.name, cwd: workspace.packages.rootDir });
        }
        return release;
      } catch (error) {
        console.error(error);
        failed = true;
        return undefined;
      }
    }));
    for (const release of results) if (release) tagged.push(release);
    if (failed) break;
  }
  if (options.gitTag) {
    for (const release of await getUntaggedReleases(workspace, tagged)) {
      const name = gitTagName(workspace, release);
      if (!await tag(name, workspace.packages.rootDir)) {
        console.error(`Failed to create git tag ${name}`);
        failed = true;
        continue;
      }
      if (options.output) await appendFile(options.output, `${JSON.stringify({ type: 'git-tag', tag: name, packageName: release.name })}\n`);
    }
  }
  return failed ? 1 : 0;
}
