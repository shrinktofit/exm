import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parse, stringify } from 'yaml';
import { pathExists } from '../fs/path.js';
import { EXM_LOCAL_FILE, readDependencies, readProjectDocument } from './project-config.js';
import { isJsonObject, writeJsonObject } from './package-json.js';
import type { JsonObject, JsonValue } from './package-json.js';

export type InitProjectConfigStatus = 'initialized' | 'updated' | 'unchanged';

export interface InitProjectConfigOptions {
  readonly projectRoot?: string;
  readonly local?: boolean;
}

export interface InitProjectConfigResult {
  readonly projectRoot: string;
  readonly configPath: string;
  readonly local: boolean;
  readonly status: InitProjectConfigStatus;
}

export async function initProjectConfig(
  options: InitProjectConfigOptions = {},
): Promise<InitProjectConfigResult> {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());

  if (options.local === true) {
    return await initLocalConfig(projectRoot);
  }

  return await initSharedConfig(projectRoot);
}

async function initSharedConfig(
  projectRoot: string,
): Promise<InitProjectConfigResult> {
  const { configPath, data } = await readProjectDocument(projectRoot);
  const initialExm = data.exm === undefined;
  const exm = normalizeExmConfig(data.exm, `${path.basename(configPath)} exm field`);
  const nextExm = applyInitDefaults(exm);
  const changed = initialExm || !jsonEquals(exm, nextExm);

  if (changed) {
    await writeJsonObject(configPath, { ...data, exm: nextExm });
  }

  return {
    projectRoot,
    configPath,
    local: false,
    status: getInitStatus(initialExm, changed),
  };
}

async function initLocalConfig(
  projectRoot: string,
): Promise<InitProjectConfigResult> {
  await readProjectDocument(projectRoot);

  const localPath = path.join(projectRoot, EXM_LOCAL_FILE);
  const exists = await pathExists(localPath);
  const currentExm = exists ? await readLocalConfig(localPath) : undefined;
  const exm = normalizeExmConfig(currentExm, EXM_LOCAL_FILE);
  const nextExm = applyInitDefaults(exm);
  const changed = !exists || !jsonEquals(exm, nextExm);

  if (changed) {
    await writeFile(localPath, stringify(nextExm), 'utf8');
  }

  return {
    projectRoot,
    configPath: localPath,
    local: true,
    status: getInitStatus(!exists, changed),
  };
}

async function readLocalConfig(localPath: string): Promise<unknown> {
  try {
    return parse(await readFile(localPath, 'utf8')) ?? {};
  } catch (error) {
    throw new Error(`Failed to read ${EXM_LOCAL_FILE}`, { cause: error });
  }
}

function normalizeExmConfig(value: unknown, label: string): JsonObject {
  if (value === undefined) {
    return {};
  }

  if (!isJsonObject(value)) {
    throw new Error(`${label} must be an object`);
  }

  const dependencies = value.dependencies;

  if (dependencies !== undefined) {
    readDependencies(dependencies, `${label} dependencies`);
  }

  rejectInstallDir(value.installDir, `${label} installDir`);

  return value;
}

function applyInitDefaults(exm: JsonObject): JsonObject {
  const nextExm: Record<string, JsonValue> = { ...exm };

  if (nextExm.dependencies === undefined) {
    nextExm.dependencies = {};
  }

  return nextExm;
}

function rejectInstallDir(value: JsonValue | undefined, label: string): void {
  if (value === undefined) {
    return;
  }

  throw new Error(`${label} is no longer supported; remove it because exm always installs into extensions`);
}

function getInitStatus(initial: boolean, changed: boolean): InitProjectConfigStatus {
  if (!changed) {
    return 'unchanged';
  }

  return initial ? 'initialized' : 'updated';
}

function jsonEquals(left: JsonObject, right: JsonObject): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
