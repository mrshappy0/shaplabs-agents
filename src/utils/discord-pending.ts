/**
 * Pending review-first container state for Discord approval buttons.
 *
 * Stored as a JSON file alongside mastra.db — no extra DB driver needed.
 * Entries expire after PENDING_TTL_MS (7 days) via pruneExpired(). A daily
 * check re-finds the same review-first updates, so a TTL shorter than a day
 * or two would re-prompt for them every day.
 *
 * Each container has at most one live approval: saving a newer run removes
 * that container from older runs (their buttons then report "superseded").
 */

export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Resolve relative to this file (src/mastra/tools/) → 4 levels up = project root.
// This is stable regardless of what process.cwd() is at runtime (mastra dev changes it).
const PROJECT_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const STORE_PATH = process.env.DISCORD_PENDING_PATH ?? resolve(PROJECT_ROOT, 'discord-pending.json');

export interface PendingContainer {
  containerName: string;
  currentVersion: string;
  latestVersion: string;
  warnings: string[];
  /** Last time a daily check reminded about this waiting update (ms). */
  remindedAt?: number;
}

interface PendingEntry {
  channelId: string;
  containers: PendingContainer[];
  createdAt: number;
}

type Store = Record<string, PendingEntry>;

function readStore(): Store {
  if (!existsSync(STORE_PATH)) return {};
  try {
    return JSON.parse(readFileSync(STORE_PATH, 'utf8')) as Store;
  } catch {
    return {};
  }
}

function writeStore(store: Store): void {
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

/**
 * Save review-first containers awaiting Discord approval. The same containers
 * are removed from any older run, so only the newest buttons stay live.
 */
export function savePending(
  runId: string,
  channelId: string,
  containers: PendingContainer[],
): void {
  const store = readStore();
  const names = new Set(containers.map((c) => c.containerName));
  for (const [id, entry] of Object.entries(store)) {
    if (id === runId) continue;
    entry.containers = entry.containers.filter((c) => !names.has(c.containerName));
    if (entry.containers.length === 0) delete store[id];
  }
  store[runId] = { channelId, containers, createdAt: Date.now() };
  writeStore(store);
}

/**
 * The live (not expired) approval for a container, if any. Used to avoid
 * re-posting an approval for an update that is already waiting.
 */
export function findLivePending(
  containerName: string,
): (PendingContainer & { runId: string; createdAt: number }) | null {
  const store = readStore();
  const cutoff = Date.now() - PENDING_TTL_MS;
  for (const [runId, entry] of Object.entries(store)) {
    if (entry.createdAt < cutoff) continue;
    const hit = entry.containers.find((c) => c.containerName === containerName);
    if (hit) return { ...hit, runId, createdAt: entry.createdAt };
  }
  return null;
}

/**
 * Drop these containers from every waiting approval, e.g. because a check found
 * them already up to date: updated outside the bot (Unraid's Docker tab, a
 * manual pull). Returns the waiting entries that were dropped.
 */
export function dropPending(containerNames: string[]): PendingContainer[] {
  if (containerNames.length === 0) return [];
  const names = new Set(containerNames);
  const store = readStore();
  const dropped: PendingContainer[] = [];
  for (const [runId, entry] of Object.entries(store)) {
    const keep = entry.containers.filter((c) => !names.has(c.containerName));
    if (keep.length === entry.containers.length) continue;
    dropped.push(...entry.containers.filter((c) => names.has(c.containerName)));
    if (keep.length === 0) delete store[runId];
    else entry.containers = keep;
  }
  if (dropped.length > 0) writeStore(store);
  return dropped;
}

/** Record that the waiting updates for these containers were just reminded about. */
export function markReminded(containerNames: string[], at = Date.now()): void {
  if (containerNames.length === 0) return;
  const names = new Set(containerNames);
  const store = readStore();
  for (const entry of Object.values(store)) {
    for (const c of entry.containers) if (names.has(c.containerName)) c.remindedAt = at;
  }
  writeStore(store);
}

/** Retrieve pending containers for a runId. Returns null if not found. */
export function getPending(
  runId: string,
): { channelId: string; containers: PendingContainer[] } | null {
  const store = readStore();
  const entry = store[runId];
  if (!entry) return null;
  return { channelId: entry.channelId, containers: entry.containers };
}

/** Delete pending state after it has been consumed. */
export function deletePending(runId: string): void {
  const store = readStore();
  delete store[runId];
  writeStore(store);
}

/** Remove entries older than PENDING_TTL_MS. */
export function pruneExpired(): void {
  const store = readStore();
  const cutoff = Date.now() - PENDING_TTL_MS;
  let changed = false;
  for (const [runId, entry] of Object.entries(store)) {
    if (entry.createdAt < cutoff) {
      delete store[runId];
      changed = true;
    }
  }
  if (changed) writeStore(store);
}

/**
 * Remove one container from a pending run after it has been applied via a
 * single-container button click. Deletes the entire entry when no containers
 * remain so that a subsequent "Apply All" click sees an empty/missing run.
 */
export function removeContainerFromPending(runId: string, containerName: string): void {
  const store = readStore();
  const entry = store[runId];
  if (!entry) return;
  entry.containers = entry.containers.filter(c => c.containerName !== containerName);
  if (entry.containers.length === 0) {
    delete store[runId];
  }
  writeStore(store);
}
