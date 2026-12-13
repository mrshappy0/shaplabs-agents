import { Agent } from '@mastra/core/agent';
import { CHEAP_MODEL } from '../../autonomy/models';

/**
 * Docker Update Changelog Summariser (registered as dockerClassifierAgent)
 *
 * No tools. Called once per check by docker-update-cycle-workflow with the
 * release notes of the containers that have updates. It writes a one-sentence
 * summary per container and lists concrete concerns. It does NOT classify:
 * fixed rules in src/utils/update-rules.ts decide safe / reviewFirst / skip,
 * and any concern it raises can only move an update from safe to reviewFirst.
 */
export const dockerClassifierAgent = new Agent({
  id: 'dockerClassifierAgent',
  name: 'Docker Changelog Summariser',
  model: CHEAP_MODEL,
  instructions: `
You summarise Docker container release notes for a homelab Unraid server owner.

For each container you get: containerName, currentVersion, latestVersion,
githubRepo and the recent release notes.

Return one item per container with:
- changesSummary: one concrete sentence, past tense, no marketing language,
  covering the releases between currentVersion and latestVersion.
- concerns: specific things the owner must do or watch for before updating,
  such as database migrations, config or environment changes, removed
  features, or known regressions. Quote the version. Leave it empty when
  the notes contain nothing like that. Do not invent concerns, and do not
  add generic advice such as "back up before updating".

Use the containerName exactly as given. Do not add containers.
`.trim(),
});
