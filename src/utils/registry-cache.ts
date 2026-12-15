/**
 * The registry lookups the update check can reuse, saved to a file so they
 * survive a restart.
 *
 * Manifests are content-addressed: the config digest behind a manifest digest,
 * and the version label in a config, never change. Kept only in memory, every
 * deploy and every AppdataBackup run (which stops all containers) started the
 * next daily check from nothing: about 5 ghcr.io requests per image instead of
 * 2, enough to hit ghcr's burst limit and leave the last images unchecked.
 *
 * Stored as JSON next to the other runtime files (see dataDir()). A missing or
 * corrupt file just means an empty cache.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dataDir } from './update-log';

export interface RegistryCacheData {
  /** `${registryUrl}/${repo}@${manifestDigest}` → image config digest. */
  configDigests: Record<string, string>;
  /** `${registryUrl}/${repo}@${configDigest}` → app version from the image labels (null = none). */
  versions: Record<string, string | null>;
}

export function registryCachePath(): string {
  return process.env.REGISTRY_CACHE_PATH ?? resolve(dataDir(), 'registry-cache.json');
}

export function loadRegistryCache(): RegistryCacheData {
  const path = registryCachePath();
  if (!existsSync(path)) return { configDigests: {}, versions: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RegistryCacheData>;
    return { configDigests: parsed.configDigests ?? {}, versions: parsed.versions ?? {} };
  } catch {
    return { configDigests: {}, versions: {} };
  }
}

/** Write atomically (temp file, then rename), so a crash can't leave half a file. */
export function saveRegistryCache(data: RegistryCacheData): void {
  const path = registryCachePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, path);
}

/** Test hook: forget the saved cache. */
export function deleteRegistryCache(): void {
  rmSync(registryCachePath(), { force: true });
}
