import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

export type JsonValue = null | boolean | number | string | JsonObject | JsonArray;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export type JsonArray = readonly JsonValue[];

export async function readJsonObject(path: string): Promise<JsonObject> {
  let content: string;

  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read ${basename(path)} at ${path}`, { cause: error });
  }

  return parseJsonObject(content, path);
}

export function parseJsonObject(content: string, label: string): JsonObject {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}`, { cause: error });
  }

  if (!isJsonObject(parsed)) {
    throw new Error(`Expected ${label} to contain a JSON object`);
  }

  return parsed;
}

export async function writeJsonObject(path: string, value: JsonObject): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
