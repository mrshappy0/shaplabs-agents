/**
 * The Mastra logger drops the scheduler's per-fire INFO lines and nothing else.
 */
import { PinoLogger } from '@mastra/loggers';
import { describe, expect, it, vi } from 'vitest';
import { withoutSchedulerChatter } from '../../src/mastra/logger';

/** A wrapped logger whose output (its own and every child's) is recorded instead of printed. */
function recorded() {
  const seen: string[] = [];
  vi.spyOn(PinoLogger.prototype, 'info').mockImplementation((message: string) => void seen.push(`info:${message}`));
  vi.spyOn(PinoLogger.prototype, 'warn').mockImplementation((message: string) => void seen.push(`warn:${message}`));
  const logger = withoutSchedulerChatter(new PinoLogger({ name: 'Mastra', level: 'info', prettyPrint: false }));
  return { logger, seen };
}

describe('Mastra logger', () => {
  it("drops the scheduler's per-fire INFO lines, also from component children", () => {
    const { logger, seen } = recorded();
    const scheduler = logger.child({ component: 'WORKFLOW' });
    scheduler.info('Claimed schedule occurrence', { scheduleId: 's' });
    scheduler.info('Published schedule occurrence', { scheduleId: 's' });
    logger.info('Claimed schedule occurrence');
    expect(seen).toEqual([]);
  });

  it('keeps every other message, and the scheduler warnings', () => {
    const { logger, seen } = recorded();
    logger.info('Mastra API running');
    const scheduler = logger.child({ component: 'WORKFLOW' }).child({ name: 'deeper' });
    scheduler.warn('Schedule target is not registered; skipping until it appears');
    scheduler.info('Studio available');
    expect(seen).toEqual([
      'info:Mastra API running',
      'warn:Schedule target is not registered; skipping until it appears',
      'info:Studio available',
    ]);
  });
});
