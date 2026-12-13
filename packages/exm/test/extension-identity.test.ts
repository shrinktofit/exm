import { writeExtensionPackage } from './fixtures/extension-package.js';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { extract } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { createGitCacheKey, ExmRegistrySource, ExtensionSourceRegistry, installProjectExtensions, publishExtensionPackage, saveExmLock, updateProjectExtensions } from '../src/index.js';
import type { ExmRegistryPublishRequest } from '../src/index.js';

const roots: string[] = [];
const gitCommand = promisify(execFile);
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<{ root: string; extension: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'exm-identity-'));
  roots.push(root);
  const extension = path.join(root, 'packages', 'arbitrary-directory');
  await mkdir(extension, { recursive: true });
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ private: true }));
  await writeExtensionPackage(path.join(extension, 'package.json'), {
    name: '@example/source-package',
    version: '1.0.0',
  }, 'Example.Tools', { registry: 'https://registry.example/' });
  return { root, extension };
}

async function commitGitManifest(repository: string, id: string | undefined, manifestPath = 'package.json', name = '@fixture/source-package'): Promise<void> {
  const file = path.join(repository, manifestPath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeExtensionPackage(file, { name }, id);
  await gitCommand('git', ['add', manifestPath, path.posix.join(path.posix.dirname(manifestPath), 'volix.extension.json')], { cwd: repository });
  await gitCommand('git', [
    '-c', 'user.name=EXM Test', '-c', 'user.email=exm-test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Write extension manifest',
  ], { cwd: repository });
}

describe('one persistent identity for EXM publishing and installation', () => {
  it('publishes identity and version from the deployed JSON without reading the source or executing modules', async () => {
    /// @case The source JSON is invalid; deployment provides static metadata and an adjacent executable manifest.
    /// @expect Publishing uses the deployed ID/version, ignores source metadata and never executes JavaScript.
    const { root, extension } = await workspace();
    await writeFile(path.join(extension, 'volix.extension.json'), '{ invalid source JSON');
    const evaluations = path.join(root, 'manifest-evaluations.txt');
    const result = await publishExtensionPackage({
      cwd: root,
      packageName: '@example/source-package',
      commandRunner: async () => {
        const deploy = path.join(extension, '.deploy');
        await writeExtensionPackage(path.join(deploy, 'package.json'), {
          name: '@example/source-package', version: '9.9.9',
        }, 'Deployed.Tools');
        await writeFile(path.join(deploy, 'volix.extension.json'), JSON.stringify({
          id: 'Deployed.Tools', version: '2.3.4', exm: { registry: 'https://deployed.example' },
        }));
        await writeFile(path.join(deploy, 'volix.manifest.cjs'), `
          require('node:fs').appendFileSync(${JSON.stringify(evaluations)}, 'x');
          throw new Error('Dynamic extension manifest must not execute');
        `);
      },
      registryClient: {
        async plan() { throw new Error('Unexpected dry-run'); },
        async publish(request) {
          expect(request.registry).toBe('https://deployed.example/');
          expect(request.packageName).toBe('Deployed.Tools');
          expect(request.version).toBe('2.3.4');
          return { ...request, metadataUrl: 'https://registry.example/Deployed.Tools', artifactUrl: 'https://registry.example/artifact' };
        },
      },
    });
    expect(result.extensionId).toBe('Deployed.Tools');
    expect(result.version).toBe('2.3.4');
    await expect(access(evaluations)).rejects.toThrow(/ENOENT/);
  });

  it('publishes metadata without validating editor-only manifest fields', async () => {
    /// @case A deployed manifest supplies valid publication metadata and editor fields that EXM does not consume.
    /// @expect Publication uses the ID, version and registry without validating editor fields.
    const { root, extension } = await workspace();
    const result = await publishExtensionPackage({
      cwd: root,
      packageName: '@example/source-package',
      commandRunner: async () => {
        const deploy = path.join(extension, '.deploy');
        await mkdir(deploy);
        await cp(path.join(extension, 'package.json'), path.join(deploy, 'package.json'));
        await writeFile(path.join(deploy, 'volix.extension.json'), JSON.stringify({
          id: 'Example.Tools', version: '1.2.3', exm: { registry: 'https://registry.example/' },
          contributions: null, acceptingContributions: 'not-an-editor-schema',
        }));
      },
      registryClient: {
        async plan() { throw new Error('Unexpected dry-run'); },
        async publish(request) {
          return { ...request, metadataUrl: 'https://registry.example/Example.Tools', artifactUrl: 'https://registry.example/artifact' };
        },
      },
    });
    expect(result.extensionId).toBe('Example.Tools');
    expect(result.version).toBe('1.2.3');
  });

  it('checks only the extension ID when installing or reusing a link', async () => {
    /// @case A linked extension has only a static identity, no package.json, and an adjacent JavaScript manifest.
    /// @expect Installation, repeated installation and update use only the JSON ID without executing JavaScript.
    const { root, extension } = await workspace();
    await rm(path.join(extension, 'package.json'));
    await writeFile(path.join(extension, 'volix.extension.json'), JSON.stringify({ id: 'Example.Tools' }));
    const evaluations = path.join(root, 'manifest-evaluations.txt');
    await writeFile(path.join(extension, 'volix.manifest.cjs'), `
      require('node:fs').appendFileSync(${JSON.stringify(evaluations)}, 'x');
      throw new Error('Dynamic extension manifest must not execute');
    `);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `link:${extension}` } },
    }));
    const installed = await installProjectExtensions({ projectRoot: root });
    expect(installed.installed[0]?.path).toBe(path.join(root, 'extensions/Example.Tools'));
    await expect(installProjectExtensions({ projectRoot: root })).resolves.toBeDefined();
    await expect(updateProjectExtensions({ projectRoot: root })).resolves.toBeDefined();
    await expect(access(evaluations)).rejects.toThrow(/ENOENT/);
  });

  it('publishes by manifest identity and preserves the source package name in the tarball', async () => {
    /// @case A differently named source package declares a mixed-case persistent ID.
    /// @expect Publishing selects the ID, retains both manifest fields, and never patches name.
    const { root, extension } = await workspace();
    let request: ExmRegistryPublishRequest | undefined;
    const result = await publishExtensionPackage({
      cwd: root,
      packageName: '@example/source-package',
      commandRunner: async () => {
        const deploy = path.join(extension, '.deploy');
        await mkdir(deploy);
        await cp(path.join(extension, 'package.json'), path.join(deploy, 'package.json'));
        await cp(path.join(extension, 'volix.extension.json'), path.join(deploy, 'volix.extension.json'));
      },
      registryClient: {
        async plan() { throw new Error('Unexpected dry-run'); },
        async publish(value) {
          request = value;
          const unpacked = path.join(root, 'unpacked');
          await mkdir(unpacked);
          await extract({ file: value.tarballPath, cwd: unpacked });
          const json = JSON.parse(await readFile(path.join(unpacked, 'package/package.json'), 'utf8'));
          expect(json.name).toBe('@example/source-package');
          expect(JSON.parse(await readFile(path.join(unpacked, 'package/volix.extension.json'), 'utf8')).id).toBe('Example.Tools');
          expect(json.vortex).toBeUndefined();
          return { ...value, metadataUrl: 'https://registry.example/Example.Tools', artifactUrl: 'https://registry.example/artifact' };
        },
      },
    });
    expect(request?.packageName).toBe('Example.Tools');
    expect(result.extensionId).toBe('Example.Tools');
  });

  it.each([undefined, 'single-segment', 'Example.1tools'])(
    'rejects an invalid deployed identity: %s', async (id) => {
      /// @case Deployment produces an artifact whose identity is absent or malformed.
      /// @expect Publication rejects the deployed metadata before accessing the registry.
      const { root, extension } = await workspace();
      let deployed = false;
      await expect(publishExtensionPackage({
        cwd: root,
        packageName: '@example/source-package',
        commandRunner: async () => {
          deployed = true;
          await writeExtensionPackage(path.join(extension, '.deploy/package.json'), {
            name: '@example/source-package', version: '1.0.0',
          }, id);
        },
        registryClient: {
          async plan() { throw new Error('Unexpected registry request'); },
          async publish() { throw new Error('Unexpected registry request'); },
        },
      })).rejects.toThrow(/volix.extension.json.*id/);
      expect(deployed).toBe(true);
    },
  );

  it.each([undefined, '', 'not-semver'])(
    'rejects an invalid deployed publication version: %s', async (version) => {
      /// @case The artifact declares a valid ID but omits its publication version or supplies an invalid value.
      /// @expect Publication rejects the required version before accessing the registry.
      const { root, extension } = await workspace();
      await expect(publishExtensionPackage({
        cwd: root,
        packageName: '@example/source-package',
        commandRunner: async () => {
          const deploy = path.join(extension, '.deploy');
          await mkdir(deploy);
          await cp(path.join(extension, 'package.json'), path.join(deploy, 'package.json'));
          await writeFile(path.join(deploy, 'volix.extension.json'), JSON.stringify({ id: 'Example.Tools', version }));
        },
        registryClient: {
          async plan() { throw new Error('Unexpected registry request'); },
          async publish() { throw new Error('Unexpected registry request'); },
        },
      })).rejects.toThrow(/version/);
    },
  );

  it('rejects the removed publishing aliases before deployment', async () => {
    /// @case The package still declares either removed EXM publishing identity alias.
    /// @expect Publication rejects the old configuration before deployment or registry access.
    for (const exm of [
      { extensionId: 'old-name' },
      { registryPackageName: '@example/old' },
    ]) {
      const { root, extension } = await workspace();
      await writeExtensionPackage(path.join(extension, 'package.json'), {
        name: '@example/source-package', version: '1.0.0', exm,
      }, 'Example.Tools');
      let deployed = false;
      await expect(publishExtensionPackage({
        cwd: root,
        packageName: '@example/source-package',
        commandRunner: async () => { deployed = true; },
      })).rejects.toThrow(/extensionId|registryPackageName/);
      expect(deployed).toBe(false);
    }
  });

  it('uses the dependency ID with a bare registry version range', async () => {
    /// @case A dependency uses a version range without an EXM prefix or repeated ID.
    /// @expect Registry resolution receives the dependency key unchanged, including case.
    let requested: unknown;
    const source = new ExmRegistrySource({
      async resolve(value) {
        requested = value;
        return { ...value, version: '1.2.3', resolved: 'https://registry.example/artifact', integrity: 'sha512-test' };
      },
      async resolveLocked() { throw new Error('No lock'); },
      async extract() { throw new Error('No extraction'); },
    });
    expect(source.canResolve('^1.0.0')).toBe(true);
    await source.resolve({ id: 'Example.Tools', spec: '^1.0.0' }, {
      projectRoot: '/project', cacheRoot: '/cache', installRoot: '/extensions',
      exmRegistry: 'https://registry.example/',
    });
    expect(requested).toMatchObject({ packageName: 'Example.Tools', range: '^1.0.0' });
  });

  it('links an arbitrary source directory by ID and rejects a mismatching manifest', async () => {
    /// @case An ID-keyed link points to an unrelated directory and package name, then changes identity.
    /// @expect Initial installation succeeds under the ID directory; reinstall and update reject mismatch.
    const { root, extension } = await workspace();
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `link:${extension}` } },
    }));
    const result = await installProjectExtensions({ projectRoot: root });
    expect(result.installed[0]?.path).toBe(path.join(root, 'extensions/Example.Tools'));
    await writeExtensionPackage(path.join(extension, 'package.json'), {
      name: '@example/source-package',
    }, 'Example.Other');
    await expect(installProjectExtensions({ projectRoot: root })).rejects.toThrow(/Example.Tools.*Example.Other|Example.Other.*Example.Tools/);
    await expect(updateProjectExtensions({ projectRoot: root })).rejects.toThrow(/Example.Tools.*Example.Other|Example.Other.*Example.Tools/);
  });

  it.each([undefined, 'Example.Other', 'example.tools'])(
    'rejects a registry artifact whose manifest identity is %s', async (artifactId) => {
      /// @case Registry metadata matches the requested ID, but the downloaded manifest does not.
      /// @expect Installation rejects the payload before copying it into the extension directory.
      const { root } = await workspace();
      await writeFile(path.join(root, 'package.json'), JSON.stringify({
        exm: { registry: 'https://registry.example/', dependencies: { 'Example.Tools': '1.0.0' } },
      }));
      const source = new ExmRegistrySource({
        async resolve(value) {
          return { ...value, version: '1.0.0', resolved: 'https://registry.example/artifact', integrity: 'sha512-test' };
        },
        async resolveLocked() { throw new Error('No lock'); },
        async extract(_resolved, directory) {
          await mkdir(directory, { recursive: true });
          await writeExtensionPackage(path.join(directory, 'package.json'), {
            name: 'different-package-name',
          }, artifactId);
        },
      });
      await expect(installProjectExtensions({
        projectRoot: root, cacheRoot: path.join(root, 'cache'), registry: new ExtensionSourceRegistry([source]),
      })).rejects.toThrow(/volix\.extension\.json|identity mismatch|"id"/);
      await expect(readFile(path.join(root, 'extensions/Example.Tools/package.json'))).rejects.toThrow(/ENOENT/);
    },
  );

  it.each([
    { ref: '', id: 'Example.Other' },
    { ref: '#main', id: undefined },
  ])('does not leave a rejected Git extension installed: $ref / $id', async ({ ref, id }) => {
    /// @case A real Git repository omits the requested ID or declares another valid ID.
    /// @expect Rejected installation leaves no extension at the public installation path.
    const { root, extension } = await workspace();
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: extension });
    await commitGitManifest(extension, id);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `git+${pathToFileURL(extension).href}${ref}` } },
    }));
    await expect(installProjectExtensions({ projectRoot: root })).rejects.toThrow(/volix\.extension\.json|identity mismatch|"id"/);
    await expect(access(path.join(root, 'extensions/Example.Tools'))).rejects.toThrow(/ENOENT/);
  });

  it.each([
    { ref: '', manifestPath: 'package.json' },
    { ref: '#main:packages/tool', manifestPath: 'packages/tool/package.json' },
  ])('preserves the installed Git extension when an update changes identity: $ref', async ({ ref, manifestPath }) => {
    /// @case A root checkout or linked monorepo subdirectory has a valid installed identity, then Git changes it.
    /// @expect Rejected update preserves the installed manifest, local files and existing lock.
    const { root, extension } = await workspace();
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: extension });
    await commitGitManifest(extension, 'Example.Tools', manifestPath);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `git+${pathToFileURL(extension).href}${ref}` } },
    }));
    await installProjectExtensions({ projectRoot: root, cacheRoot: path.join(root, 'cache') });
    const target = path.join(root, 'extensions/Example.Tools');
    const manifestBefore = await readFile(path.join(target, 'volix.extension.json'), 'utf8');
    const lockBefore = await readFile(path.join(root, 'exm-lock.yaml'), 'utf8');
    await writeFile(path.join(target, 'local-notes.txt'), 'keep local content');
    await commitGitManifest(extension, 'Example.Other', manifestPath);
    await expect(updateProjectExtensions({ projectRoot: root, cacheRoot: path.join(root, 'cache') })).rejects.toThrow(/identity mismatch/);
    expect(await readFile(path.join(target, 'volix.extension.json'), 'utf8')).toBe(manifestBefore);
    expect(await readFile(path.join(target, 'local-notes.txt'), 'utf8')).toBe('keep local content');
    expect(await readFile(path.join(root, 'exm-lock.yaml'), 'utf8')).toBe(lockBefore);
  });

  it('keeps a rejected sibling extension intact when another extension updates from the same Git repository', async () => {
    /// @case Two installed subdirectories share a Git URL/ref; the next commit preserves A but renames B's ID.
    /// @expect Updating A cannot expose the rejected identity through B's installed link.
    const { root, extension } = await workspace();
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: extension });
    await commitGitManifest(extension, 'Example.A', 'packages/a/package.json');
    await commitGitManifest(extension, 'Example.B', 'packages/b/package.json');
    const url = `git+${pathToFileURL(extension).href}`;
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.A': `${url}#main:packages/a`, 'Example.B': `${url}#main:packages/b` } },
    }));
    const options = { projectRoot: root, cacheRoot: path.join(root, 'cache') };
    await installProjectExtensions(options);
    const before = await readFile(path.join(root, 'extensions/Example.B/volix.extension.json'), 'utf8');
    await commitGitManifest(extension, 'Example.C', 'packages/b/package.json');
    await expect(updateProjectExtensions(options)).rejects.toThrow(/identity mismatch/);
    expect(await readFile(path.join(root, 'extensions/Example.B/volix.extension.json'), 'utf8')).toBe(before);
  }, 15_000);

  it('keeps another project on its installed Git revision when a shared-cache consumer updates', async () => {
    /// @case Two projects install the same ID from a shared Git cache; one updates after a package rename.
    /// @expect The other project's installed content stays on its own revision until it updates.
    const { root, extension } = await workspace();
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: extension });
    await commitGitManifest(extension, 'Example.Tools', 'packages/tool/package.json');
    const config = { exm: { dependencies: { 'Example.Tools': `git+${pathToFileURL(extension).href}#main:packages/tool` } } };
    const otherProject = path.join(root, 'other-project');
    await mkdir(otherProject);
    for (const project of [root, otherProject]) {
      await writeFile(path.join(project, 'package.json'), JSON.stringify(config));
      await installProjectExtensions({ projectRoot: project, cacheRoot: path.join(root, 'cache') });
    }
    const otherManifest = path.join(otherProject, 'extensions/Example.Tools/package.json');
    const before = await readFile(otherManifest, 'utf8');
    await commitGitManifest(extension, 'Example.Tools', 'packages/tool/package.json', '@fixture/renamed-package');
    await updateProjectExtensions({ projectRoot: root, cacheRoot: path.join(root, 'cache') });
    expect(JSON.parse(await readFile(path.join(root, 'extensions/Example.Tools/package.json'), 'utf8')).name).toBe('@fixture/renamed-package');
    expect(await readFile(otherManifest, 'utf8')).toBe(before);
  }, 15_000);

  it('migrates an existing shared-cache Git link without changing another legacy consumer', async () => {
    /// @case A project already links the previous shared checkout layout and then updates with a valid ID.
    /// @expect The project switches to its own checkout; another link to the old checkout stays unchanged.
    const { root, extension } = await workspace();
    await gitCommand('git', ['init', '--initial-branch=main'], { cwd: extension });
    await commitGitManifest(extension, 'Example.Tools', 'packages/tool/package.json');
    const url = pathToFileURL(extension).href;
    const spec = `git+${url}#main:packages/tool`;
    const cacheRoot = path.join(root, 'cache');
    const legacyCheckout = path.join(cacheRoot, 'git', createGitCacheKey({ url, ref: 'main' }));
    await mkdir(path.dirname(legacyCheckout), { recursive: true });
    await gitCommand('git', ['clone', url, legacyCheckout]);
    const legacySource = path.join(legacyCheckout, 'packages/tool');
    const target = path.join(root, 'extensions/Example.Tools');
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(legacySource, target, process.platform === 'win32' ? 'junction' : 'dir');
    const otherLink = path.join(root, 'legacy-consumer');
    await symlink(legacySource, otherLink, process.platform === 'win32' ? 'junction' : 'dir');
    const { stdout } = await gitCommand('git', ['rev-parse', 'HEAD'], { cwd: legacyCheckout });
    await saveExmLock(root, { lockFileVersion: 1, extensions: { 'Example.Tools': { spec, resolution: { commit: stdout.trim() } } } });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ exm: { dependencies: { 'Example.Tools': spec } } }));
    await commitGitManifest(extension, 'Example.Tools', 'packages/tool/package.json', '@fixture/renamed-package');
    await updateProjectExtensions({ projectRoot: root, cacheRoot });
    expect(JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8')).name).toBe('@fixture/renamed-package');
    expect(JSON.parse(await readFile(path.join(otherLink, 'package.json'), 'utf8')).name).toBe('@fixture/source-package');
  }, 15_000);

  it.runIf(process.platform === 'win32')('rejects case-colliding target directories without replacing the existing extension', async () => {
    /// @case Two different IDs map to the same Windows directory name.
    /// @expect EXM reports the directory collision and preserves the first extension.
    const { root, extension } = await workspace();
    const second = path.join(root, 'packages/other-source');
    await mkdir(second);
    await writeExtensionPackage(path.join(second, 'package.json'), {
      name: 'other-source',
    }, 'example.tools');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `link:${extension}` } },
    }));
    await installProjectExtensions({ projectRoot: root });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      exm: { dependencies: { 'Example.Tools': `link:${extension}`, 'example.tools': `link:${second}` } },
    }));
    await expect(installProjectExtensions({ projectRoot: root })).rejects.toThrow(/directory.*case|case.*directory/i);
    const installed = JSON.parse(await readFile(path.join(root, 'extensions/Example.Tools/package.json'), 'utf8'));
    expect(JSON.parse(await readFile(path.join(root, 'extensions/Example.Tools/volix.extension.json'), 'utf8')).id).toBe('Example.Tools');
    expect(installed.vortex).toBeUndefined();
  });
});
