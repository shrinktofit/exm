import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { deployExtensionPackage, packDeployedExtension } from '@bsgames/exm';
import { getPublishPlan, readPublishPlan } from './publish-plan.js';
import type { Workspace } from './workspace.js';

export async function tarballIntegrity(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return `sha256-${hash.digest('base64')}`;
}

export async function pack(workspace: Workspace, outDir: string, fromPublishPlan?: string): Promise<void> {
  const plan = fromPublishPlan ? await readPublishPlan(path.resolve(fromPublishPlan)) : await getPublishPlan(workspace);
  const output = path.resolve(outDir);
  await mkdir(path.join(output, 'packages'), { recursive: true });
  for (const group of plan) {
    for (const release of group) {
      if (release.kind !== 'publish') continue;
      const extension = workspace.extensions.get(release.name);
      if (!extension) throw new Error(`Extension not found: ${release.name}`);
      const deployed = await deployExtensionPackage({ packageName: release.name, cwd: workspace.packages.rootDir });
      if (deployed.extensionId !== extension.extensionId || deployed.version !== release.version) throw new Error(`Deployment does not match ${release.name}@${release.version}`);
      const filename = `${release.name.replace(/^@/, '').replace('/', '-')}-${release.version}.tgz`;
      const tarballPath = path.join(output, 'packages', filename);
      await packDeployedExtension(deployed.deployDir, tarballPath);
      release.tarball = { path: path.posix.join('packages', filename), integrity: await tarballIntegrity(tarballPath) };
    }
  }
  await writeFile(path.join(output, 'publish-plan.json'), JSON.stringify({ version: 1, plan }, undefined, 2));
}
