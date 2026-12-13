import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cac } from 'cac';
import { readConfig } from '@changesets/config';
import { getPackages } from '@manypkg/get-packages';
import { loadWorkspace, parseExtensionManifest } from './workspace.js';
import { getPublishPlan } from './publish-plan.js';
import { pack } from './pack.js';
import { publish } from './publish.js';

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const cliArgs = ['node', 'exm-changesets', ...argv];
  const routing = cac()
    .option('-h, --help', 'Show help')
    .option('-v, --version', 'Show version')
    .option('--snapshot [name]', 'Create a snapshot prerelease');
  routing.command('publish').option('--git-tag', 'Create local release tags');
  const { args, options } = routing.parse(cliArgs, { run: false });
  const command = routing.matchedCommandName ?? args[0];
  if (command !== 'publish-plan' && command !== 'pack' && command !== 'publish') {
    const manifests = new Map<string, { filename: string; version: string; metadata: Record<string, unknown> }>();
    if (command === 'version' && !options.help) {
      const packages = await getPackages(process.cwd());
      for (const pkg of packages.packages) {
        const filename = path.join(pkg.dir, 'volix.extension.json');
        if (!existsSync(filename)) continue;
        const metadata = parseExtensionManifest(await readFile(filename, 'utf8'), filename);
        manifests.set(pkg.packageJson.name, { filename, version: pkg.packageJson.version, metadata });
      }
      // Changesets takes the last option value and converts numeric snapshot tags to strings.
      const value = Array.isArray(options.snapshot) ? options.snapshot.at(-1) : options.snapshot;
      const snapshot = typeof value === 'number' ? String(value) : value;
      if (manifests.size && !snapshot) {
        const { config } = await readConfig(packages.rootDir, packages);
        if (config?.commit) {
          console.error('Set "commit": false in .changeset/config.json so package versions and volix.extension.json can be committed together.');
          return 1;
        }
      }
    }
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve('@changesets/cli/bin.js')), ...argv], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal) process.kill(process.pid, result.signal);
    if (result.status === 0 && manifests.size) {
      for (const pkg of (await getPackages(process.cwd())).packages) {
        const manifest = manifests.get(pkg.packageJson.name);
        if (!manifest || manifest.version === pkg.packageJson.version) continue;
        manifest.metadata.version = pkg.packageJson.version;
        await writeFile(manifest.filename, JSON.stringify(manifest.metadata, undefined, 2) + '\n');
      }
    }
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
      exitCode = await publish(process.cwd(), { fromPackDir: options.fromPackDir, gitTag: options.gitTag, output: process.env.CHANGESETS_OUTPUT });
    });
  try {
    cli.parse(cliArgs, { run: false });
    await cli.runMatchedCommand();
    return exitCode;
  } catch (error) {
    console.error(error);
    return 1;
  }
}
