/**
 * The Mastra logger, minus the scheduler's routine chatter.
 *
 * Mastra's built-in scheduler logs "Claimed schedule occurrence" and
 * "Published schedule occurrence" at INFO for every fire: with the agents
 * waking every 15–60 minutes that was 462 of 476 Mastra log messages in a day,
 * six lines each, burying the startup lines and our own [agents] /
 * [docker-update] lines. Those two messages are dropped; everything else
 * (startup, shutdown, every warning and error, the scheduler's included) still
 * logs. Our own code logs with console.log, not through this logger.
 *
 * PinoLogger has no filter option, and Mastra gives each component a child()
 * of the logger, so the filter is applied to the logger and to every child.
 */
import { PinoLogger } from '@mastra/loggers';

/** INFO messages from Mastra's scheduler that say nothing beyond "a schedule fired". */
export const DROPPED_INFO = new Set(['Claimed schedule occurrence', 'Published schedule occurrence']);

/** Make `logger` (and every child it creates) skip the DROPPED_INFO messages. */
export function withoutSchedulerChatter<L extends PinoLogger>(logger: L): L {
  const info = logger.info.bind(logger);
  const child = logger.child.bind(logger);
  logger.info = (message, args) => {
    if (DROPPED_INFO.has(message)) return;
    info(message, args);
  };
  logger.child = (bindings) => withoutSchedulerChatter(child(bindings));
  return logger;
}

export function createLogger(): PinoLogger {
  return withoutSchedulerChatter(new PinoLogger({ name: 'Mastra', level: 'info' }));
}
