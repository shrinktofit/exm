import { Buffer } from 'node:buffer';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
const roots: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
const controllers: AbortController[] = [];
const adapter = fileURLToPath(new URL('../bin/exm-changesets.js', import.meta.url));
const original = fileURLToPath(import.meta.resolve('@changesets/cli/bin.js'));
afterEach(async () => {
  for (const controller of controllers.splice(0))
    controller.abort();
  for (const server of servers.splice(0))
    await new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
  for (const root of roots.splice(0)) {
    if (!root.startsWith(path.resolve(tmpdir()) + path.sep) || !path.basename(root).startsWith('exm-changesets-test-'))
      throw new Error('Unexpected fixture cleanup path');
    await rm(root, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'exm-changesets-test-'));
  roots.push(root);
  const controller = new AbortController();
  controllers.push(controller);
  await writeFile(path.join(root, '.npmrc'), 'fetch-retries=0\n');
  const reads: string[] = [];
  const putAttempts: string[] = [];
  const uploads: {
    id: string;
    bytes: Buffer;
  }[] = [];
  const versions = new Map<string, Record<string, unknown>>();
  const failures = new Set<string>();
  let readStatus: number | undefined;
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET') {
      reads.push(request.url!);
      if (readStatus) {
        response.writeHead(readStatus).end('{}');
        return;
      }
      const id = request.url!.slice(1);
      const entries = versions.get(id);
      if (!entries)
        response.writeHead(404).end('{}');
      else
        response.end(JSON.stringify({ name: id, versions: entries }));
      return;
    }
    if (request.method === 'PUT') {
      const query = new URL(request.url!, 'http://fixture').searchParams;
      const id = query.get('name')!, version = query.get('version')!;
      putAttempts.push(id);
      if (failures.has(id)) {
        response.writeHead(500).end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      if (versions.get(id)?.[version]) {
        response.writeHead(409).end('{}');
        return;
      }
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
      if (request.headers['x-exm-integrity'] !== integrity) {
        response.writeHead(400).end('{}');
        return;
      }
      const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const artifactUrl = `${registry}${id}/${version}/extension.tgz`;
      versions.set(id, { ...versions.get(id), [version]: { name: id, version, dist: { tarball: artifactUrl, integrity }, exm: { artifact: { type: 'tgz', path: `${version}/extension.tgz`, integrity, size: bytes.length } } } });
      uploads.push({ id, bytes });
      response.end(JSON.stringify({ packageName: id, version, metadataUrl: registry + id, artifactUrl, integrity, size: bytes.length }));
      return;
    }
    response.writeHead(404).end('{}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  await mkdir(path.join(root, '.changeset'), { recursive: true });
  await mkdir(path.join(root, 'bin'));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'contract-workspace', private: true, workspaces: ['packages/*'] }));
  await writeFile(path.join(root, 'package-lock.json'), '');
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
  await writeFile(path.join(root, '.changeset/config.json'), JSON.stringify({ access: 'public', privatePackages: { version: true, tag: false } }));
  for (const name of ['a', 'b']) {
    const directory = path.join(root, 'packages', name);
    await mkdir(path.join(directory, 'dist'), { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: `@fixture/${name}`, version: '1.0.0', vortex: { extensionId: `org.example.${name}` }, exm: { registry }, files: ['dist'], ...(name === 'b' ? { dependencies: { '@fixture/a': 'workspace:*' } } : {}) }));
    await writeFile(path.join(directory, 'dist/index.js'), `module.exports = '${name}';\n`);
  }
  // Substitute only the package-manager process. EXM deployment validation,
  // archive creation, HTTP upload and local git operations remain real.
  await writeFile(path.join(root, 'pm.cjs'), String.raw`
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),root=process.env.MOCK_WORKSPACE_ROOT;
fs.appendFileSync(path.join(root,'pm-calls.ndjson'),JSON.stringify({args,cwd:process.cwd()})+'\n');
if(args[0]==='info'){console.log(JSON.stringify({versions:[],'dist-tags':{}}));process.exit(0)}
if(args.includes('deploy')){
 const name=args[args.indexOf('--filter')+1],dir=path.join(root,'packages',name.split('/').at(-1)),out=path.resolve(root,args.at(-1));
 if(!out.startsWith(root+path.sep)||path.basename(out)!=='.deploy')throw new Error('Unsafe test deploy path');
 fs.mkdirSync(out,{recursive:true});fs.copyFileSync(path.join(dir,'package.json'),path.join(out,'package.json'));fs.cpSync(path.join(dir,'dist'),path.join(out,'dist'),{recursive:true});
 const runtime=path.join(out,'node_modules','runtime-fixture');fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'index.js'),'module.exports = 42;\n');process.exit(0);
}
const pkg=JSON.parse(fs.readFileSync(path.join(process.cwd(),'package.json'),'utf8'));
if(args[0]==='pack'){
 const map=JSON.parse(fs.readFileSync(path.join(root,'mock-tarballs.json'),'utf8'));
 const filename=pkg.name.replace(/^@/,'').replace('/','-')+'-'+pkg.version+'.tgz';
 const out=args.includes('--out')?args[args.indexOf('--out')+1]:path.join(args[args.indexOf('--pack-destination')+1],filename);
 fs.copyFileSync(map[pkg.name],out);console.log(JSON.stringify([{filename:path.basename(out)}]));process.exit(0);
}
if(args[0]==='publish'){
 if(fs.existsSync(path.join(root,'fail-package'))&&fs.readFileSync(path.join(root,'fail-package'),'utf8')===pkg.name){console.log(JSON.stringify({error:{code:'EFAIL',summary:'Fixture publication failed'}}));process.exit(1)}
 console.log('{}');process.exit(0);
}
throw new Error('Unexpected package-manager command '+args.join(' '));
`);
  for (const name of ['npm', 'pnpm']) {
    const shim = path.join(root, 'bin', name + (process.platform === 'win32' ? '.cmd' : ''));
    await writeFile(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${path.join(root, 'pm.cjs')}" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${path.join(root, 'pm.cjs')}' "$@"\n`);
    await chmod(shim, 0o755);
  }
  const env = { ...process.env, NPM_CONFIG_CACHE: path.join(root, 'npm-cache'), MOCK_WORKSPACE_ROOT: root, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH };
  async function command(file: string, args: string[], extra: Record<string, string> = {}) {
    return await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((done, fail) => {
      const child = spawn(file, args, { cwd: root, env: { ...env, ...extra }, signal: controller.signal });
      let stdout = '', stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', fail);
      child.on('close', (code) => done({ code, stdout, stderr }));
    });
  }
  const run = async (bin: string, args: string[], extra?: Record<string, string>) => command(process.execPath, [bin, ...args], extra);
  async function git(args: string[]) {
    const result = await command('git', args);
    if (result.code !== 0)
      throw new Error(result.stderr + result.stdout);
    return result.stdout.trim();
  }
  async function initializeGit() {
    await git(['init', '--initial-branch=main']);
    await git(['config', 'user.name', 'fixture']);
    await git(['config', 'user.email', 'fixture@example.test']);
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n.deploy\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'fixture']);
  }
  async function packed() {
    const result = await run(adapter, ['pack', '--out-dir', 'exm-packed']);
    expect(result, result.stdout + result.stderr).toMatchObject({ code: 0 });
    const map: Record<string, string> = {};
    for (const name of ['a', 'b'])
      map[`@fixture/${name}`] = path.join(root, 'exm-packed/packages', `fixture-${name}-1.0.0.tgz`);
    await writeFile(path.join(root, 'mock-tarballs.json'), JSON.stringify(map));
  }
  return { root, reads, uploads, putAttempts, failures, run, git, initializeGit, packed, setReadStatus(value: number) {
    readStatus = value;
  } };
}
async function events(file: string) {
  return (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as unknown);
}
describe('Changesets CLI 3 publication contracts', () => {
  it('writes the same publish-plan document and dependency groups', async () => {
    /// @case Two publishable extensions have a workspace dependency; each CLI queries its own registry authority.
    /// @expect The flags and full plan document match, while EXM requests use real extension IDs.
    const { root, reads, run } = await fixture();
    const baseline = await run(original, ['publish-plan', '--output', 'original.json']);
    expect(baseline, baseline.stdout + baseline.stderr).toMatchObject({ code: 0 });
    const actual = await run(adapter, ['publish-plan', '--output', 'actual.json']);
    expect(actual, actual.stdout + actual.stderr).toMatchObject({ code: 0 });
    expect(JSON.parse(await readFile(path.join(root, 'actual.json'), 'utf8'))).toEqual(JSON.parse(await readFile(path.join(root, 'original.json'), 'utf8')));
    expect(reads.sort()).toEqual(['/org.example.a', '/org.example.b']);
  });
  it('packs the original plan into the same artifact layout and integrity format', async () => {
    /// @case The EXM packer prepares real deployment archives; the native CLI receives those same fixture bytes from its package-manager boundary.
    /// @expect The complete packed plans match, including dependency groups, names, relative paths and sha256 integrity.
    const f = await fixture();
    await f.packed();
    const baseline = await f.run(original, ['pack', '--out-dir', 'original-packed']);
    expect(baseline, baseline.stdout + baseline.stderr).toMatchObject({ code: 0 });
    const actual = JSON.parse(await readFile(path.join(f.root, 'exm-packed/publish-plan.json'), 'utf8'));
    expect(actual).toEqual(JSON.parse(await readFile(path.join(f.root, 'original-packed/publish-plan.json'), 'utf8')));
  });
  it('emits identical publication events and local tags', async () => {
    /// @case Both real CLIs publish the same packed plan through their respective publication boundaries.
    /// @expect CHANGESETS_OUTPUT events, local annotated tag names and success exit codes match exactly.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    const baseline = await f.run(original, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'original.ndjson') });
    expect(baseline, baseline.stdout + baseline.stderr).toMatchObject({ code: 0 });
    const originalTags = await f.git(['tag', '--list']);
    await f.git(['tag', '-d', '@fixture/a@1.0.0', '@fixture/b@1.0.0']);
    const actual = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'actual.ndjson') });
    expect(actual, actual.stdout + actual.stderr).toMatchObject({ code: 0 });
    expect(await events(path.join(f.root, 'actual.ndjson'))).toEqual(await events(path.join(f.root, 'original.ndjson')));
    expect(await f.git(['tag', '--list'])).toBe(originalTags);
    expect(f.uploads.map((upload) => upload.id)).toEqual(['org.example.a', 'org.example.b']);
  });
  it('preserves partial-success events and the failing exit code', async () => {
    /// @case Extension A succeeds and dependent B fails in both publication backends.
    /// @expect Both CLIs exit 1, tag only A, and flush A's event before returning failure.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    await writeFile(path.join(f.root, 'fail-package'), '@fixture/b');
    f.failures.add('org.example.b');
    const baseline = await f.run(original, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'original.ndjson') });
    expect(baseline.code, baseline.stdout + baseline.stderr).toBe(1);
    await f.git(['tag', '-d', '@fixture/a@1.0.0']);
    const actual = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'actual.ndjson') });
    expect(actual.code, actual.stdout + actual.stderr).toBe(1);
    expect(await events(path.join(f.root, 'actual.ndjson'))).toEqual(await events(path.join(f.root, 'original.ndjson')));
    expect(await f.git(['tag', '--list'])).toBe('@fixture/a@1.0.0');
    expect(f.uploads.map((upload) => upload.id)).toEqual(['org.example.a']);
    f.failures.delete('org.example.b');
    const retry = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'retry.ndjson') });
    expect(retry.code, retry.stdout + retry.stderr).toBe(0);
    expect(await events(path.join(f.root, 'retry.ndjson'))).toEqual([{ type: 'git-tag', tag: '@fixture/b@1.0.0', packageName: '@fixture/b' }]);
    expect(f.uploads.map((upload) => upload.id)).toEqual(['org.example.a', 'org.example.b']);
    expect(f.putAttempts).toEqual(['org.example.a', 'org.example.b', 'org.example.b']);
  });
  it('supports private EXM extensions and standard ignore settings', async () => {
    /// @case A private extension is versioned by Changesets while a second extension is ignored.
    /// @expect Only the unignored extension is planned, without querying the ignored extension.
    const f = await fixture();
    const file = path.join(f.root, 'packages/a/package.json');
    const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...manifest, private: true }));
    await writeFile(path.join(f.root, '.changeset/config.json'), JSON.stringify({ access: 'public', ignore: ['@fixture/b'], privatePackages: { version: true, tag: false } }));
    const result = await f.run(adapter, ['publish-plan', '-o', 'actual.json']);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(f.root, 'actual.json'), 'utf8'))).toEqual({ version: 1, plan: [[{ kind: 'publish', name: '@fixture/a', version: '1.0.0', access: 'public', tag: 'latest' }]] });
    expect(f.reads).toEqual(['/org.example.a']);
  });
  it('reports registry outages instead of planning false new releases', async () => {
    /// @case Metadata cannot be read because the EXM registry returns HTTP 503.
    /// @expect Planning fails without producing a plan or attempting any upload.
    const f = await fixture();
    await f.packed();
    f.setReadStatus(503);
    const result = await f.run(adapter, ['publish-plan', '-o', 'actual.json']);
    expect(result.code).toBe(1);
    await expect(readFile(path.join(f.root, 'actual.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const packed = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed', '--no-git-tag']);
    expect(packed.code).toBe(1);
    expect(f.putAttempts).toHaveLength(0);
    expect(f.uploads).toHaveLength(0);
  });
  it.each(['extensionId', 'name', 'version'])('rejects packed archive identity drift in %s before upload', async (field) => {
    /// @case Pack a real extension, then change its current identity; name/version changes also edit the saved plan while keeping the archive and integrity intact.
    /// @expect The CLI rejects the archive manifest before uploading anything or emitting tags/events.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    const file = path.join(f.root, 'packages/a/package.json');
    const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const planFile = path.join(f.root, 'exm-packed/publish-plan.json');
    const plan = JSON.parse(await readFile(planFile, 'utf8'));
    if (field === 'extensionId') {
      manifest.vortex = { extensionId: 'org.example.changed' };
    } else if (field === 'name') {
      manifest.name = '@fixture/changed';
      plan.plan[0][0].name = manifest.name;
    } else {
      manifest.version = '1.0.1';
      plan.plan[0][0].version = manifest.version;
    }
    await writeFile(file, JSON.stringify(manifest));
    await writeFile(planFile, JSON.stringify(plan));
    const output = path.join(f.root, 'identity.ndjson');
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: output });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain('Packed manifest does not match');
    expect(f.uploads).toEqual([]);
    expect(await events(output)).toEqual([]);
    expect(await f.git(['tag', '--list'])).toBe('');
  });
  it('reports failure and emits no success events when git tagging fails', async () => {
    /// @case Publish real EXM archives while Git has no usable committer identity, then retry with a valid identity.
    /// @expect Tag failure is reported without success events; retry creates the missing tags without reuploading published archives.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    const output = path.join(f.root, 'tag-failure.ndjson');
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], {
      CHANGESETS_OUTPUT: output,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.useConfigOnly',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'user.email',
      GIT_CONFIG_VALUE_2: '',
      GIT_COMMITTER_NAME: '',
      GIT_COMMITTER_EMAIL: '',
    });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain('Failed to create git tag @fixture/a@1.0.0');
    expect(await events(output)).toEqual([]);
    expect(await f.git(['tag', '--list'])).toBe('');
    expect(f.uploads).toHaveLength(2);
    const retryOutput = path.join(f.root, 'tag-retry.ndjson');
    const retry = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: retryOutput });
    expect(retry.code, retry.stdout + retry.stderr).toBe(0);
    expect(await events(retryOutput)).toHaveLength(2);
    expect(await f.git(['tag', '--list'])).toBe('@fixture/a@1.0.0\n@fixture/b@1.0.0');
    expect(f.uploads).toHaveLength(2);
  });
  it.each(['version', 'name', 'extensionId', 'ignored'])('rejects saved tag-only plan drift in %s', async (field) => {
    /// @case Generate a tag-only plan from an actually published version, then change current package metadata before consuming that saved plan.
    /// @expect Stale version, missing package, changed unpublished extension identity and ignored contributions create no tags or events.
    const f = await fixture();
    await f.initializeGit();
    expect((await f.run(adapter, ['publish', '--no-git-tag'])).code).toBe(0);
    expect((await f.run(adapter, ['pack', '--out-dir', 'tag-packed'])).code).toBe(0);
    const file = path.join(f.root, 'packages/a/package.json');
    const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    if (field === 'version') manifest.version = '2.0.0';
    else if (field === 'name') manifest.name = '@fixture/changed';
    else if (field === 'extensionId') manifest.vortex = { extensionId: 'org.example.changed' };
    else await writeFile(path.join(f.root, '.changeset/config.json'), JSON.stringify({ access: 'public', ignore: ['@fixture/a', '@fixture/b'] }));
    await writeFile(file, JSON.stringify(manifest));
    await f.git(['add', 'packages/a/package.json', '.changeset/config.json']);
    await f.git(['commit', '-m', 'change current identity']);
    const output = path.join(f.root, 'stale.ndjson');
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'tag-packed'], { CHANGESETS_OUTPUT: output });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(await events(output)).toEqual([]);
    expect(await f.git(['tag', '--list'])).toBe('');
    expect(f.putAttempts).toHaveLength(2);
  });
  it('rejects different packed bytes for an already published version', async () => {
    /// @case Two valid packed archives share one identity/version but contain different runtime code; the first archive is already published.
    /// @expect Publishing the other archive fails the integrity comparison without issuing another PUT or creating tags.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    await writeFile(path.join(f.root, 'packages/a/dist/index.js'), 'module.exports = 99;\n');
    expect((await f.run(adapter, ['pack', '--out-dir', 'different-packed'])).code).toBe(0);
    expect((await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed', '--no-git-tag'])).code).toBe(0);
    const output = path.join(f.root, 'conflict.ndjson');
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'different-packed'], { CHANGESETS_OUTPUT: output });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Published archive does not match');
    expect(f.putAttempts).toHaveLength(2);
    expect(await events(output)).toEqual([]);
    expect(await f.git(['tag', '--list'])).toBe('');
  });
  it('skips already published versions without Git when tagging is disabled', async () => {
    /// @case Publish archives from a workspace without .git, then rerun normal publication with --no-git-tag.
    /// @expect The no-op does not require Git and does not upload those versions again.
    const f = await fixture();
    await f.packed();
    expect((await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed', '--no-git-tag'])).code).toBe(0);
    const output = path.join(f.root, 'no-git.ndjson');
    const result = await f.run(adapter, ['publish', '--no-git-tag'], { CHANGESETS_OUTPUT: output });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(f.putAttempts).toHaveLength(2);
    expect(await events(output)).toEqual([]);
  });
  it('rejects tampered archives before uploading or tagging', async () => {
    /// @case An archive changes after the pack job wrote its sha256 integrity.
    /// @expect Publication fails with an empty output report and no upload or local tag.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    await writeFile(path.join(f.root, 'exm-packed/packages/fixture-a-1.0.0.tgz'), 'corrupt');
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed'], { CHANGESETS_OUTPUT: path.join(f.root, 'actual.ndjson') });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('integrity mismatch');
    expect(await events(path.join(f.root, 'actual.ndjson'))).toEqual([]);
    expect(f.uploads).toHaveLength(0);
    expect(await f.git(['tag', '--list'])).toBe('');
  });
  it('honors --no-git-tag while retaining an empty output report', async () => {
    /// @case A consumer disables tagging explicitly for a successful packed publication.
    /// @expect Uploads succeed without creating local tags or git-tag events.
    const f = await fixture();
    await f.initializeGit();
    await f.packed();
    const result = await f.run(adapter, ['publish', '--from-pack-dir', 'exm-packed', '--no-git-tag'], { CHANGESETS_OUTPUT: path.join(f.root, 'actual.ndjson') });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(f.uploads).toHaveLength(2);
    expect(await events(path.join(f.root, 'actual.ndjson'))).toEqual([]);
    expect(await f.git(['tag', '--list'])).toBe('');
  });
  it('publishes directly and skips existing EXM versions on a normal rerun', async () => {
    /// @case A consumer uses publish without a prepack step, then invokes it again against the same registry.
    /// @expect The first run deploys and emits tags; the second run returns an empty report without redeploying or uploading.
    const f = await fixture();
    await f.initializeGit();
    const first = await f.run(adapter, ['publish'], { CHANGESETS_OUTPUT: path.join(f.root, 'first.ndjson') });
    expect(first.code, first.stdout + first.stderr).toBe(0);
    expect(await events(path.join(f.root, 'first.ndjson'))).toHaveLength(2);
    const second = await f.run(adapter, ['publish'], { CHANGESETS_OUTPUT: path.join(f.root, 'second.ndjson') });
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(await events(path.join(f.root, 'second.ndjson'))).toEqual([]);
    expect(f.uploads).toHaveLength(2);
    const calls = (await readFile(path.join(f.root, 'pm-calls.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as {
      args: string[];
    });
    expect(calls.filter((call) => call.args.includes('deploy'))).toHaveLength(2);
  });
  it('retains the original private-package tag-only plan contract', async () => {
    /// @case Only private versioned internal packages are present and privatePackages.tag is enabled.
    /// @expect Both CLIs produce identical tag-only dependency groups without any EXM registry access.
    const f = await fixture();
    await f.initializeGit();
    for (const name of ['a', 'b']) {
      const file = path.join(f.root, 'packages', name, 'package.json');
      const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      delete manifest.vortex;
      delete manifest.exm;
      manifest.private = true;
      await writeFile(file, JSON.stringify(manifest));
    }
    await writeFile(path.join(f.root, '.changeset/config.json'), JSON.stringify({ access: 'public', privatePackages: { version: true, tag: true } }));
    const baseline = await f.run(original, ['publish-plan', '-o', 'original.json']);
    expect(baseline.code, baseline.stdout + baseline.stderr).toBe(0);
    const actual = await f.run(adapter, ['publish-plan', '-o', 'actual.json']);
    expect(actual.code, actual.stdout + actual.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(f.root, 'actual.json'), 'utf8'))).toEqual(JSON.parse(await readFile(path.join(f.root, 'original.json'), 'utf8')));
    const publication = await f.run(adapter, ['publish'], { CHANGESETS_OUTPUT: path.join(f.root, 'private.ndjson') });
    expect(publication.code, publication.stdout + publication.stderr).toBe(0);
    expect(await events(path.join(f.root, 'private.ndjson'))).toHaveLength(2);
    expect(await f.git(['tag', '--list'])).toBe('@fixture/a@1.0.0\n@fixture/b@1.0.0');
    expect(f.reads).toEqual([]);
  });
});

describe('Changesets CLI forwarding', () => {
  it('runs the upstream init, add, status, prerelease and version workflow', async () => {
    /// @case A consumer uses the wrapper for its existing Changesets workflow in the same project.
    /// @expect Arguments, cwd and CHANGESETS_OUTPUT reach the original CLI; it reads the normal config and writes changelog and versions without EXM access.
    const f = await fixture();
    await f.initializeGit();
    const expectedInit = await f.run(original, ['init']);
    const initialized = await f.run(adapter, ['init']);
    expect(initialized).toEqual(expectedInit);
    expect(JSON.parse(await readFile(path.join(f.root, '.changeset/config.json'), 'utf8'))).toHaveProperty('access', 'public');
    const added = await f.run(adapter, ['add', '--patch', '@fixture/a', '--message', 'Release fixture with spaces']);
    expect(added.code, added.stdout + added.stderr).toBe(0);
    const changeset = (await readdir(path.join(f.root, '.changeset'))).find((name) => name.endsWith('.md') && name !== 'README.md');
    expect(changeset).toBeDefined();
    expect(await readFile(path.join(f.root, '.changeset', changeset!), 'utf8')).toContain('Release fixture with spaces');
    const status = await f.run(adapter, ['status'], { CHANGESETS_OUTPUT: path.join(f.root, 'status.json') });
    expect(status.code, status.stdout + status.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(f.root, 'status.json'), 'utf8')).releases).toContainEqual(expect.objectContaining({ name: '@fixture/a', newVersion: '1.0.1' }));
    const entered = await f.run(adapter, ['pre', 'enter', 'beta']);
    expect(entered.code, entered.stdout + entered.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(f.root, '.changeset/pre.json'), 'utf8'))).toMatchObject({ mode: 'pre', tag: 'beta' });
    const exited = await f.run(adapter, ['pre', 'exit']);
    expect(exited.code, exited.stdout + exited.stderr).toBe(0);
    await f.git(['add', '.changeset']);
    await f.git(['commit', '-m', 'release fixture']);
    const versioned = await f.run(adapter, ['version']);
    expect(versioned.code, versioned.stdout + versioned.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(f.root, 'packages/a/package.json'), 'utf8')).version).toBe('1.0.1');
    expect(await readFile(path.join(f.root, 'packages/a/CHANGELOG.md'), 'utf8')).toContain('Release fixture with spaces');
    await expect(readFile(path.join(f.root, '.changeset', changeset!))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.reads).toEqual([]);
    expect(f.uploads).toEqual([]);
  });
  it('preserves upstream help, version output and nonzero exit results', async () => {
    /// @case A consumer asks for upstream help/version or supplies an incomplete prerelease command.
    /// @expect Both output streams and the exit code match the original CLI exactly.
    const f = await fixture();
    for (const args of [['--help'], ['--version'], ['pre', 'enter']]) {
      const expected = await f.run(original, args);
      const actual = await f.run(adapter, args);
      expect(actual).toEqual(expected);
    }
    expect(f.reads).toEqual([]);
  });
});
