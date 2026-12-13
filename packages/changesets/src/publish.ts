import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createExmPackageMetadataUrl,
  createSha512IntegrityFromFile,
  HttpExmRegistryPublishClient,
  normalizeExmPackageMetadata,
  NpmRegistryFetchRemoteClient,
} from '@bsgames/exm';
import { tag } from '@changesets/git';
import { assertPackedManifest, packExtension, tarballIntegrity } from './pack.js';
import { getPublishPlan, readPublishPlan } from './publish-plan.js';
import { getUntaggedReleases, gitTagName, loadWorkspace } from './workspace.js';
import type { Release } from './publish-plan.js';
import type { Extension } from './workspace.js';

async function readPublishedVersion(extension: Extension, version: string) {
  const url = createExmPackageMetadataUrl(extension.registry, extension.extensionId);
  const raw = await new NpmRegistryFetchRemoteClient().readJson(url, extension.pkg.dir);
  return raw === undefined ? undefined : normalizeExmPackageMetadata(raw, extension.extensionId, url).versions[version];
}

export async function publish(cwd: string, options: { fromPackDir?: string; gitTag: boolean; output?: string }): Promise<number> {
  if (options.output) {
    await mkdir(path.dirname(path.resolve(options.output)), { recursive: true });
    await appendFile(options.output, '');
  }
  const workspace = await loadWorkspace(cwd);
  const artifactDir = options.fromPackDir ? path.resolve(options.fromPackDir) : undefined;
  const plan = artifactDir ? await readPublishPlan(path.join(artifactDir, 'publish-plan.json')) : await getPublishPlan(workspace, options.gitTag);
  const tagged: Release[] = [];
  let failed = false;
  for (const group of plan) {
    const results = await Promise.all(group.map(async (release) => {
      let tempDir: string | undefined;
      try {
        const pkg = workspace.packages.packages.find((pkg) => pkg.packageJson.name === release.name);
        if (!pkg || pkg.packageJson.version !== release.version || workspace.config.ignore.includes(release.name)) throw new Error(`Package/version not found or ignored: ${release.name}@${release.version}`);
        const extension = workspace.extensions.get(release.name);
        if (release.kind === 'tag-only') {
          if (extension) {
            if (!await readPublishedVersion(extension, release.version)) throw new Error(`Extension version is not published: ${extension.extensionId}@${release.version}`);
          } else if (!pkg.packageJson.private || !workspace.config.privatePackages.tag) {
            throw new Error(`Package is not eligible for tag-only publication: ${release.name}`);
          }
          return release;
        }
        if (!extension) throw new Error(`Extension not found: ${release.name}`);
        let file: string;
        let artifact: { integrity: string; size: number };
        if (artifactDir) {
          const tarball = release.tarball;
          if (!tarball || typeof tarball.path !== 'string' || typeof tarball.integrity !== 'string') throw new Error(`Missing packed tarball for ${release.name}`);
          file = path.resolve(artifactDir, tarball.path);
          const relative = path.relative(artifactDir, file);
          if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Tarball path escapes packed output: ${tarball.path}`);
          if (await tarballIntegrity(file) !== tarball.integrity) throw new Error(`Tarball integrity mismatch for ${release.name}`);
          await assertPackedManifest(file, extension);
          artifact = await createSha512IntegrityFromFile(file);
          const published = await readPublishedVersion(extension, release.version);
          if (published) {
            if (published.dist.integrity !== artifact.integrity) throw new Error(`Published archive does not match ${release.name}@${release.version}`);
            return release;
          }
        } else {
          tempDir = await mkdtemp(path.join(tmpdir(), 'exm-changesets-publish-'));
          file = path.join(tempDir, 'extension.tgz');
          artifact = await packExtension(extension, file);
        }
        await new HttpExmRegistryPublishClient().publish({
          registry: extension.registry,
          packageName: extension.extensionId,
          version: release.version,
          projectRoot: extension.pkg.dir,
          tarballPath: file,
          ...artifact,
        });
        return release;
      } catch (error) {
        console.error(error);
        failed = true;
        return undefined;
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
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
