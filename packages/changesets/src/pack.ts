import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { deployExtensionPackage, normalizeExmRegistryUrl, packDeployedExtension } from '@bsgames/exm';
import { list } from 'tar';
import { parseExtensionManifest } from './workspace.js';
import { getPublishPlan, readPublishPlan } from './publish-plan.js';
import type { Extension, Workspace } from './workspace.js';

export async function tarballIntegrity(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return `sha256-${hash.digest('base64')}`;
}

export async function assertPackedManifest(file: string, extension: Extension): Promise<void> {
  const { name, version } = extension.pkg.packageJson;
  const documents = new Map<string, Buffer[]>();
  await list({
    file,
    onReadEntry(entry) {
      if (entry.path !== 'package/package.json' && entry.path !== 'package/volix.extension.json') return;
      const chunks: Buffer[] = [];
      documents.set(entry.path, chunks);
      entry.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
    },
  });
  const packageContents = Buffer.concat(documents.get('package/package.json') ?? []).toString('utf8');
  const extensionContents = Buffer.concat(documents.get('package/volix.extension.json') ?? []).toString('utf8');
  if (!packageContents || !extensionContents) throw new Error(`Packed archive has no extension manifest for ${name}`);
  const packageManifest = JSON.parse(packageContents) as { name?: string; version?: string };
  const manifest = parseExtensionManifest(extensionContents, 'package/volix.extension.json');
  if (packageManifest.name !== name || packageManifest.version !== version
    || manifest.id !== extension.extensionId || manifest.version !== version
    || typeof manifest.exm?.registry !== 'string'
    || normalizeExmRegistryUrl(manifest.exm.registry, 'package/volix.extension.json exm.registry') !== extension.registry) {
    throw new Error(`Packed manifest does not match ${name}@${version} (${extension.extensionId})`);
  }
}

export async function packExtension(extension: Extension, file: string) {
  const deployed = await deployExtensionPackage({ packageName: extension.pkg.packageJson.name, cwd: extension.pkg.dir });
  const artifact = await packDeployedExtension(deployed.deployDir, file);
  await assertPackedManifest(file, extension);
  return artifact;
}

export async function pack(workspace: Workspace, outDir: string, fromPublishPlan?: string): Promise<void> {
  const plan = fromPublishPlan ? await readPublishPlan(path.resolve(fromPublishPlan)) : await getPublishPlan(workspace);
  const output = path.resolve(outDir);
  await mkdir(path.join(output, 'packages'), { recursive: true });
  for (const group of plan) {
    for (const release of group) {
      if (release.kind !== 'publish') continue;
      const extension = workspace.extensions.get(release.name);
      if (!extension || extension.pkg.packageJson.version !== release.version) throw new Error(`Extension version not found: ${release.name}@${release.version}`);
      const filename = `${release.name.replace(/^@/, '').replace('/', '-')}-${release.version}.tgz`;
      const tarballPath = path.join(output, 'packages', filename);
      await packExtension(extension, tarballPath);
      release.tarball = { path: path.posix.join('packages', filename), integrity: await tarballIntegrity(tarballPath) };
    }
  }
  await writeFile(path.join(output, 'publish-plan.json'), JSON.stringify({ version: 1, plan }, undefined, 2));
}
