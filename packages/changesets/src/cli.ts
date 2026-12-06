import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cac } from 'cac';
import { loadWorkspace } from './workspace.js';
import { getPublishPlan } from './publish-plan.js';
import { pack } from './pack.js';
import { publish } from './publish.js';

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0];
  if (command !== 'publish-plan' && command !== 'pack' && command !== 'publish') {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve('@changesets/cli/bin.js')), ...argv], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal) process.kill(process.pid, result.signal);
    return result.status ?? 1;
  }
  const cli = cac('exm-changesets');
  const manifest = JSON.parse(await readFile(new URL(import.meta.resolve('@changesets/cli/package.json')), 'utf8')) as { version: string };
  cli.version(manifest.version).help();
  let exitCode = 0;
  cli.command('publish-plan', 'Show extensions ready to publish or tag')
    .option('-o, --output <file>', 'Write a Changesets-compatible publish plan')
    .action(async (options: { output?: string }) => {
      const workspace = await loadWorkspace(process.cwd());
      const plan = await getPublishPlan(workspace);
      const file = options.output ?? process.env.CHANGESETS_OUTPUT;
      if (file) {
        await mkdir(path.dirname(path.resolve(file)), { recursive: true });
        await writeFile(file, JSON.stringify({ version: 1, plan }, undefined, 2));
      } else {
        console.log(plan.length ? plan.flat().map((release) => `${release.name}@${release.version}`).join('\n') : 'No projects to publish or tag.');
      }
    });
  cli.command('pack', 'Pack extensions with their production dependencies')
    .option('--from-publish-plan <file>', 'Read an existing publish plan')
    .option('--out-dir <dir>', 'Write packed output into this directory')
    .action(async (options: { fromPublishPlan?: string; outDir?: string }) => {
      if (!options.outDir) throw new Error('The --out-dir option is required.');
      await pack(await loadWorkspace(process.cwd()), options.outDir, options.fromPublishPlan);
    });
  cli.command('publish', 'Publish extensions to EXM and create git tags')
    .option('--from-pack-dir <dir>', 'Publish from a packed output directory')
    .option('--git-tag', 'Create local release tags', { default: true })
    .option('--otp <code>', 'Unsupported npm-specific option')
    .option('--tag <name>', 'Unsupported npm-specific option')
    .action(async (options: { fromPackDir?: string; gitTag: boolean; otp?: string; tag?: string }) => {
      if (options.otp !== undefined || options.tag !== undefined) throw new Error('EXM does not support npm OTP or dist-tag overrides.');
      exitCode = await publish(await loadWorkspace(process.cwd()), { fromPackDir: options.fromPackDir, gitTag: options.gitTag, output: process.env.CHANGESETS_OUTPUT });
    });
  try {
    cli.parse(['node', 'exm-changesets', ...argv], { run: false });
    await cli.runMatchedCommand();
    return exitCode;
  } catch (error) {
    console.error(error);
    return 1;
  }
}
