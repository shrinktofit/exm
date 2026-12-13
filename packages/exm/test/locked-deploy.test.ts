import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { create as createTar } from 'tar';
import { expect, it } from 'vitest';
import { ExmRegistrySource, HttpExmRegistryClient, createSha512IntegrityFromFile, publishExtensionPackage } from '../src/index.js';

it('publishes and installs locked runtimes through a hoisted deployment', async () => {
  /// @case
  /// 1. Install an extension with locked registry and workspace runtimes.
  /// 2. Its workspace defines a deploy script that must not shadow the built-in command.
  /// 3. Make compatible 1.1.0 releases available in its local registry.
  /// 4. Publish through the public API, install its tarball, and remove the source workspace and cache.
  /// @expect
  /// The relocated production entry still executes both locked 1.0.0 runtimes,
  /// and source/configuration files stay intact.
  const workspace = await mkdtemp(path.join(tmpdir(), 'exm-locked-deploy-'));
  const packageRoot = path.join(workspace, 'packages', 'extension');
  const relocated = await mkdtemp(path.join(tmpdir(), 'exm-relocated-deploy-'));
  const archives = new Map<string, Buffer>();
  let newerPublished = false;
  const registry = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    const archive = archives.get(pathname);
    if (archive) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(archive);
      return;
    }
    const name = pathname.slice(1);
    if (!['exm-lock-runtime', 'exm-lock-transitive'].includes(name)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const address = registry.address();
    if (!address || typeof address === 'string') throw new Error('Registry is not listening');
    const versions = Object.fromEntries((newerPublished ? ['1.0.0', '1.1.0'] : ['1.0.0']).map((version) => {
      const artifact = `/${name}/-/${version}.tgz`;
      const bytes = archives.get(artifact)!;
      return [version, {
        name,
        version,
        ...(name === 'exm-lock-runtime' ? { dependencies: { 'exm-lock-transitive': '^1.0.0' } } : {}),
        dist: {
          tarball: `http://127.0.0.1:${address.port}${artifact}`,
          integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        },
      }];
    }));
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ name, 'dist-tags': { latest: newerPublished ? '1.1.0' : '1.0.0' }, versions }));
  });
  try {
    for (const name of ['exm-lock-runtime', 'exm-lock-transitive']) {
      for (const version of ['1.0.0', '1.1.0']) {
        const root = path.join(workspace, 'registry', name, version);
        await mkdir(path.join(root, 'package'), { recursive: true });
        await writeFile(path.join(root, 'package', 'package.json'), JSON.stringify({
          name,
          version,
          type: 'commonjs',
          main: 'index.cjs',
          ...(name === 'exm-lock-runtime' ? { dependencies: { 'exm-lock-transitive': '^1.0.0' } } : {}),
        }));
        await writeFile(path.join(root, 'package', 'index.cjs'), name === 'exm-lock-runtime'
          ? `module.exports = { version: '${version}', transitive: require('exm-lock-transitive').version };`
          : `module.exports = { version: '${version}' };`);
        const tarball = path.join(root, 'package.tgz');
        await createTar({ cwd: root, file: tarball, gzip: true }, ['package']);
        archives.set(`/${name}/-/${version}.tgz`, await readFile(tarball));
      }
    }
    await new Promise<void>((done) => registry.listen(0, '127.0.0.1', done));
    const address = registry.address();
    if (!address || typeof address === 'string') throw new Error('Registry is not listening');
    await mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await writeFile(path.join(workspace, 'package.json'), JSON.stringify({ name: 'locked-deploy-fixture', private: true, type: 'module', packageManager: 'pnpm@12.26.0', scripts: { deploy: 'node -e "process.exit(87)"' } }));
    const workspaceFile = path.join(workspace, 'pnpm-workspace.yaml');
    const workspaceConfig = `packages:\n  - packages/*\nstoreDir: ${JSON.stringify(path.join(workspace, 'store'))}\ncacheDir: ${JSON.stringify(path.join(workspace, 'source-cache'))}\n`;
    await writeFile(workspaceFile, workspaceConfig);
    await writeFile(path.join(workspace, '.npmrc'), `registry=http://127.0.0.1:${address.port}/\n`);
    const localRuntime = path.join(workspace, 'packages', 'local-runtime');
    await mkdir(localRuntime, { recursive: true });
    await writeFile(path.join(localRuntime, 'package.json'), JSON.stringify({ name: 'exm-local-runtime', version: '1.0.0', type: 'commonjs', main: 'index.cjs', files: ['index.cjs'] }));
    await writeFile(path.join(localRuntime, 'index.cjs'), 'module.exports = \'local-runtime\';');
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'extension-lock-proof',
      version: '1.0.0',
      type: 'commonjs',
      private: true,
      main: 'dist/main.cjs',
      files: ['dist', 'volix.extension.json'],
      dependencies: { 'exm-lock-runtime': '^1.0.0', 'exm-local-runtime': 'workspace:*' },
    }));
    await writeFile(path.join(packageRoot, 'volix.extension.json'), JSON.stringify({
      id: 'tech.test.lock-proof',
      version: '1.0.0',
      main: './dist/main.cjs',
    }));
    await writeFile(path.join(packageRoot, 'dist', 'main.cjs'), 'module.exports = { ...require(\'exm-lock-runtime\'), local: require(\'exm-local-runtime\') };');
    await new Promise<void>((done, fail) => {
      const child = spawn('pnpm', ['install'], { cwd: workspace, shell: process.platform === 'win32', stdio: 'pipe' });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        output += String(chunk);
      });
      child.on('error', fail);
      child.on('exit', (code) => code === 0 ? done() : fail(new Error(`Fixture install failed (${code}): ${output}`)));
    });
    const lockBefore = await readFile(path.join(workspace, 'pnpm-lock.yaml'));
    const manifestBefore = await readFile(path.join(packageRoot, 'package.json'));
    await access(path.join(workspace, 'store'));
    await access(path.join(workspace, 'source-cache'));
    const fromSource = createRequire(path.join(packageRoot, 'package.json'));
    expect(fromSource('./dist/main.cjs')).toEqual({ version: '1.0.0', transitive: '1.0.0', local: 'local-runtime' });
    const runtimeBefore = await readFile(fromSource.resolve('exm-lock-runtime'));
    const runtimePathBefore = fromSource.resolve('exm-lock-runtime');
    newerPublished = true;
    // The deploy resolver sees fresh metadata; its store still contains the locked tarballs.
    await writeFile(workspaceFile, workspaceConfig.replace(JSON.stringify(path.join(workspace, 'source-cache')), JSON.stringify(path.join(workspace, 'deploy-cache'))));
    const workspaceBefore = await readFile(workspaceFile);
    for (const name of ['exm-lock-runtime', 'exm-lock-transitive']) {
      const metadata = await fetch(`http://127.0.0.1:${address.port}/${name}`, { cache: 'no-store' });
      expect(metadata.ok).toBe(true);
      expect(await metadata.json()).toMatchObject({ versions: { '1.1.0': { version: '1.1.0' } } });
    }
    const result = await publishExtensionPackage({
      cwd: workspace,
      packageName: 'extension-lock-proof',
      registry: 'https://registry.example.invalid/',
      registryClient: {
        async plan() { throw new Error('Unexpected plan request'); },
        async publish(request) {
          const cachePath = path.join(relocated, 'cache', 'extension');
          const client = new HttpExmRegistryClient({
            async readJson() { throw new Error('Unexpected metadata request'); },
            async downloadFile(_url, targetPath) {
              await copyFile(request.tarballPath, targetPath);
              return createSha512IntegrityFromFile(targetPath);
            },
          });
          const source = new ExmRegistrySource(client);
          await source.materialize({
            id: 'tech.test.lock-proof',
            spec: '1.0.0',
            sourceType: 'exm',
            reference: 'tech.test.lock-proof@1.0.0',
            sourcePath: cachePath,
            exm: { registry: request.registry, packageName: request.packageName, version: request.version, resolved: 'https://registry.example.invalid/extension.tgz', integrity: request.integrity },
          }, { projectRoot: relocated, installRoot: path.join(relocated, 'extensions'), cacheRoot: path.join(relocated, 'cache') });
          await rm(cachePath, { recursive: true, force: true });
          return {
            packageName: request.packageName,
            version: request.version,
            metadataUrl: 'https://registry.example.invalid/tech.test.lock-proof',
            artifactUrl: 'https://registry.example.invalid/tech.test.lock-proof/1.0.0/extension.tgz',
            integrity: request.integrity,
            size: request.size,
          };
        },
      },
    });
    expect(result.deployDir).toBe(path.join(packageRoot, '.deploy'));
    await rm(result.deployDir, { recursive: true, force: true });
    expect(fromSource.resolve('exm-lock-runtime')).toBe(runtimePathBefore);
    expect(await readFile(runtimePathBefore)).toEqual(runtimeBefore);
    expect(await readFile(path.join(workspace, 'pnpm-lock.yaml'))).toEqual(lockBefore);
    expect(await readFile(path.join(packageRoot, 'package.json'))).toEqual(manifestBefore);
    expect(await readFile(workspaceFile)).toEqual(workspaceBefore);
    await rm(workspace, { recursive: true, force: true });
    const fromDeploy = createRequire(path.join(relocated, 'extensions/tech.test.lock-proof/package.json'));
    expect(fromDeploy('./dist/main.cjs')).toEqual({ version: '1.0.0', transitive: '1.0.0', local: 'local-runtime' });
  } finally {
    registry.closeAllConnections();
    await new Promise<void>((done, fail) => registry.close((error) => error ? fail(error) : done()));
    await rm(workspace, { recursive: true, force: true });
    await rm(relocated, { recursive: true, force: true });
  }
}, 120_000);
