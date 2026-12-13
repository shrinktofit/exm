import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ExmRegistrySource, ExtensionSourceRegistry, installProjectExtensions, NpmExtensionSource, publishExtensionPackage, updateProjectExtensions } from '../src/index.js';

const roots: string[] = [];
const gitCommand = promisify(execFile);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'exm-static-manifest-'));
  roots.push(root);
  return root;
}

describe('static JSON manifests across installation and publishing', () => {
  it.each([undefined, '{ invalid JSON', 'null', '[]'])(
    'rejects link installation and update with invalid static metadata: %s', async (contents) => {
      /// @case A link source has package.json identity and a dynamic manifest, but its JSON is missing or invalid.
      /// @expect Both errors identify the manifest without executing JavaScript or exposing the extension directory.
      const root = await createProject();
      const extension = path.join(root, 'source');
      const marker = path.join(root, 'executed.txt');
      await mkdir(extension);
      await writeFile(path.join(root, 'package.json'), JSON.stringify({
        exm: { dependencies: { 'Example.Tools': 'link:./source' } },
      }));
      await writeFile(path.join(extension, 'package.json'), JSON.stringify({
        name: 'unrelated-package', vortex: { extensionId: 'Example.Tools' },
      }));
      await writeFile(path.join(extension, 'volix.manifest.cjs'), `
        require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
        exports.default = () => ({ id: 'Example.Tools' });
      `);
      if (contents !== undefined) {
        await writeFile(path.join(extension, 'volix.extension.json'), contents);
      }
      const manifest = path.join(extension, 'volix.extension.json');
      await expect(installProjectExtensions({ projectRoot: root })).rejects.toThrow(manifest);
      await expect(updateProjectExtensions({ projectRoot: root })).rejects.toThrow(manifest);
      await expect(access(path.join(root, 'extensions/Example.Tools'))).rejects.toThrow(/ENOENT/);
      await expect(access(marker)).rejects.toThrow(/ENOENT/);
    },
  );

  it.each(['registry', 'npm'].flatMap((protocol) => [
    { scenario: 'minimal JSON', contents: JSON.stringify({ id: 'Example.Tools' }), accepted: true },
    { scenario: 'only a dynamic manifest', contents: undefined, accepted: false },
    { scenario: 'malformed JSON', contents: '{ invalid JSON', accepted: false },
    { scenario: 'a non-object JSON value', contents: '[]', accepted: false },
  ].map((scenario) => ({ protocol, ...scenario }))))(
    'uses static identity for $protocol artifacts with $scenario', async ({ protocol, contents, accepted }) => {
      /// @case A copied artifact contains an adjacent dynamic manifest and optional JSON identity, without package.json.
      /// @expect Valid JSON alone permits install/reinstall/update; missing or invalid JSON fails without executing code.
      const root = await createProject();
      const marker = path.join(root, 'executed.txt');
      const spec = protocol === 'registry' ? '1.0.0' : 'npm:@example/source@1.0.0';
      await writeFile(path.join(root, 'package.json'), JSON.stringify({
        exm: { registry: 'https://registry.example/', dependencies: { 'Example.Tools': spec } },
      }));
      const extract = async (_metadata: unknown, directory: string): Promise<void> => {
        await mkdir(directory, { recursive: true });
        if (contents !== undefined) {
          await writeFile(path.join(directory, 'volix.extension.json'), contents);
        }
        await writeFile(path.join(directory, 'volix.manifest.cjs'), `
          require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
          exports.default = () => ({ id: 'Example.Tools' });
        `);
      };
      const artifact = {
        version: '1.0.0', resolved: 'https://registry.example/artifact', integrity: 'sha512-test',
      };
      const source = protocol === 'registry'
        ? new ExmRegistrySource({
          async resolve(request) { return { ...request, ...artifact }; },
          async resolveLocked(request) { return { ...request, ...artifact }; },
          extract,
        })
        : new NpmExtensionSource({
          async resolve(request) { return { ...request, ...artifact }; },
          extract,
        });
      const options = {
        projectRoot: root,
        cacheRoot: path.join(root, 'cache'),
        registry: new ExtensionSourceRegistry([source]),
      };
      if (accepted) {
        await expect(installProjectExtensions(options)).resolves.toBeDefined();
        await expect(installProjectExtensions(options)).resolves.toBeDefined();
        await expect(updateProjectExtensions(options)).resolves.toBeDefined();
        expect(await readFile(path.join(root, 'extensions/Example.Tools/volix.extension.json'), 'utf8')).toBe(contents);
      } else {
        await expect(installProjectExtensions(options)).rejects.toThrow();
        await expect(updateProjectExtensions(options)).rejects.toThrow();
        await expect(access(path.join(root, 'extensions/Example.Tools'))).rejects.toThrow(/ENOENT/);
      }
      await expect(access(marker)).rejects.toThrow(/ENOENT/);
    },
  );

  it.each([undefined, '{ invalid JSON', 'null', '[]'])(
    'rejects publication with invalid deployed JSON: %s', async (contents) => {
      /// @case Deployment has package metadata and a dynamic manifest, but no valid static JSON object.
      /// @expect Publication rejects before registry access and never evaluates the dynamic manifest.
      const root = await createProject();
      const extension = path.join(root, 'packages/tool');
      const marker = path.join(root, 'executed.txt');
      await mkdir(extension, { recursive: true });
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      const packageJson = JSON.stringify({
        name: '@example/source', version: '1.0.0',
        vortex: { extensionId: 'Example.Tools' },
        exm: { registry: 'https://registry.example/' },
      });
      await writeFile(path.join(extension, 'package.json'), packageJson);
      let requested = false;
      await expect(publishExtensionPackage({
        packageName: '@example/source',
        cwd: root,
        commandRunner: async () => {
          const deploy = path.join(extension, '.deploy');
          await mkdir(deploy);
          await writeFile(path.join(deploy, 'package.json'), packageJson);
          if (contents !== undefined) {
            await writeFile(path.join(deploy, 'volix.extension.json'), contents);
          }
          await writeFile(path.join(deploy, 'volix.manifest.cjs'), `
            require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
            exports.default = () => ({ id: 'Example.Tools', version: '1.0.0' });
          `);
        },
        registryClient: {
          async plan() {
            requested = true;
            throw new Error('Unexpected registry access');
          },
          async publish() {
            requested = true;
            throw new Error('Unexpected registry access');
          },
        },
      })).rejects.toThrow();
      expect(requested).toBe(false);
      await expect(access(marker)).rejects.toThrow(/ENOENT/);
    },
  );

  it.each([
    { subpath: '', contents: undefined },
    { subpath: 'packages/tool', contents: '{ invalid JSON' },
  ])('preserves an installed Git extension when incoming static metadata is invalid: $subpath', async ({ subpath, contents }) => {
    /// @case A real Git source has static identity and an adjacent executable manifest, then loses valid JSON.
    /// @expect Incoming metadata fails before checkout changes; installed JSON, local files and lock remain intact.
    const root = await createProject();
    const repository = path.join(root, 'repository');
    const extension = path.join(repository, subpath);
    const marker = path.join(root, 'executed.txt');
    await mkdir(extension, { recursive: true });
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: repository });
    const manifest = path.join(extension, 'volix.extension.json');
    await writeFile(manifest, JSON.stringify({ id: 'Example.Tools' }));
    await writeFile(path.join(extension, 'volix.manifest.cjs'), `
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
      exports.default = () => ({ id: 'Example.Tools' });
    `);
    await gitCommand('git', ['add', '.'], { cwd: repository });
    const commitArgs = ['-c', 'user.name=EXM Test', '-c', 'user.email=exm-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m'];
    await gitCommand('git', [...commitArgs, 'Initial static manifest'], { cwd: repository });
    const ref = subpath === '' ? '' : `#main:${subpath}`;
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `git+${pathToFileURL(repository).href}${ref}` } },
    }));
    const options = { projectRoot: root, cacheRoot: path.join(root, 'cache') };
    await installProjectExtensions(options);
    const installed = path.join(root, 'extensions/Example.Tools');
    const before = await readFile(path.join(installed, 'volix.extension.json'), 'utf8');
    const lockBefore = await readFile(path.join(root, 'exm-lock.yaml'), 'utf8');
    await writeFile(path.join(installed, 'local.txt'), 'preserved');
    if (contents === undefined) {
      await rm(manifest);
    } else {
      await writeFile(manifest, contents);
    }
    await gitCommand('git', ['add', '.'], { cwd: repository });
    await gitCommand('git', [...commitArgs, 'Remove valid static metadata'], { cwd: repository });
    await expect(updateProjectExtensions(options)).rejects.toThrow(contents === undefined
      ? 'volix.extension.json'
      : 'FETCH_HEAD:packages/tool/volix.extension.json');
    expect(await readFile(path.join(installed, 'volix.extension.json'), 'utf8')).toBe(before);
    expect(await readFile(path.join(installed, 'local.txt'), 'utf8')).toBe('preserved');
    expect(await readFile(path.join(root, 'exm-lock.yaml'), 'utf8')).toBe(lockBefore);
    const freshProject = path.join(root, 'fresh-project');
    await mkdir(freshProject);
    await writeFile(path.join(freshProject, 'package.json'), await readFile(path.join(root, 'package.json')));
    await expect(installProjectExtensions({ projectRoot: freshProject, cacheRoot: path.join(root, 'cache') })).rejects.toThrow();
    await expect(access(path.join(freshProject, 'extensions/Example.Tools'))).rejects.toThrow(/ENOENT/);
    await expect(access(marker)).rejects.toThrow(/ENOENT/);
  }, 15_000);
});
