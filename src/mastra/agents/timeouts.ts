/**
 * Time budgets for agent runs (`modelSettings.timeout`, Mastra core ≥ 1.60).
 *
 * Without them a stalled OpenAI call hangs the caller forever: the daily check,
 * a watchdog or monitor wake, or a chat reply that never comes.
 *
 * - `stepMs` caps one model call, including a stream that opens and then stalls.
 * - `totalMs` caps the whole run. Used only where the run has no tools (or just
 *   one step), because the chat agent's `applyDockerUpdates` tool can legitimately
 *   run for many minutes while images pull, and a run-level deadline would cut
 *   off the agent's answer about an update that is still going.
 *
 * A breach throws `MastraTimeoutError` (see `isAgentTimeout`).
 */
import { isMastraTimeoutError } from '@mastra/core/loop';

/** Same shape as Mastra's `ModelTimeoutSettings` (not on a public export path); call sites type-check it. */
type Timeout = { stepMs?: number; totalMs?: number; firstChunkMs?: number };

/** Chat with the docker manager: per model call only (tools may run long). */
export const CHAT_TIMEOUT: Timeout = { stepMs: 120_000 };

/** One-step structured "brain" calls (watchdog, monitor agents). */
export const BRAIN_TIMEOUT: Timeout = { stepMs: 120_000, totalMs: 180_000 };

/** Changelog summaries in the update check: one big structured call, no tools. */
export const SUMMARY_TIMEOUT: Timeout = { stepMs: 180_000, totalMs: 240_000 };

/** True when a run failed because one of these budgets ran out. */
export const isAgentTimeout = isMastraTimeoutError;
