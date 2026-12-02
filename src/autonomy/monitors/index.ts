import type { AgentId } from '../config';
import type { MonitorDef } from '../monitor';
import { backupVerifier } from './backup-verifier';
import { haExperiment } from './ha-experiment';
import { mediaDoctor } from './media-doctor';
import { networkWatcher } from './network-watcher';
import { towerSentinel } from './tower-sentinel';

/** Every monitor agent, by id. Add a new one here and in AGENTS (config.ts). */
export const MONITORS: Partial<Record<AgentId, MonitorDef>> = {
  'tower-sentinel': towerSentinel,
  'media-doctor': mediaDoctor,
  'network-watcher': networkWatcher,
  'backup-verifier': backupVerifier,
  'ha-experiment': haExperiment,
};
