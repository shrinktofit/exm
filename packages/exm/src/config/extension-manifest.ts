import { join } from 'node:path';
import { readJsonObject } from './package-json.js';
import type { JsonObject } from './package-json.js';

const extensionIdPattern = /^[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u;

export function validateExtensionId(value: unknown, label = 'extensionId'): asserts value is string {
  if (typeof value !== 'string' || extensionIdPattern.exec(value)?.[0] !== value) {
    throw new Error(
      `${label} must contain at least two dot-separated segments of ASCII letters, digits and hyphens; `
      + 'each segment must start with a letter and must not end with a hyphen',
    );
  }
}

export function assertExtensionManifestIdentity(manifest: JsonObject, expectedId: string, label: string): void {
  const { id } = manifest;
  validateExtensionId(id, `${label}.id`);
  if (id !== expectedId) {
    throw new Error(`Extension identity mismatch at ${label}: expected '${expectedId}', found '${id}'`);
  }
}

export function readExtensionManifestData(directory: string): Promise<JsonObject> {
  return readJsonObject(join(directory, 'volix.extension.json'));
}

export async function assertExtensionIdentity(directory: string, expectedId: string): Promise<void> {
  assertExtensionManifestIdentity(await readExtensionManifestData(directory), expectedId, join(directory, 'volix.extension.json'));
}
