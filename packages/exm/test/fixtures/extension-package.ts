import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function writeExtensionPackage(
  file: string,
  packageJson: Record<string, unknown>,
  id: unknown,
  exm?: { registry: string },
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(packageJson));
  const manifest = { id, version: packageJson.version ?? '1.0.0', exm };
  await writeFile(path.join(path.dirname(file), 'volix.extension.json'), JSON.stringify(manifest));
}
