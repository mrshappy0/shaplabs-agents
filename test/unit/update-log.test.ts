/**
 * The update run log: one line per event to stdout and a JSON-lines file that
 * survives deploys and rotates itself.
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPDATE_LOG_LIMITS, updateLog, updateLogPath } from '../../src/utils/update-log';

const path = join(tmpdir(), `update-log-test-${process.pid}`, 'docker-updates.log');
const saved = { ...UPDATE_LOG_LIMITS };

afterEach(() => {
  Object.assign(UPDATE_LOG_LIMITS, saved);
  rmSync(join(path, '..'), { recursive: true, force: true });
});

describe('updateLog', () => {
  it('lives next to the other runtime data unless UPDATE_LOG_PATH says otherwise', () => {
    vi.stubEnv('UPDATE_LOG_PATH', '');
    vi.stubEnv('DISCORD_PENDING_PATH', '/data/discord-pending.json');
    expect(updateLogPath().replace(/\\/g, '/')).toMatch(/\/data\/logs\/docker-updates\.log$/);
  });

  it('writes a readable line to stdout and a JSON line to the file', () => {
    vi.stubEnv('UPDATE_LOG_PATH', path);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});

    updateLog('apply.container.done', { container: 'radarr', result: 'updated', seconds: 41, message: 'Now on the new image' });

    expect(out).toHaveBeenCalledWith(
      '[docker-update] apply.container.done container=radarr result=updated seconds=41 message="Now on the new image"',
    );
    const line = JSON.parse(readFileSync(path, 'utf8').trim());
    expect(line).toMatchObject({ event: 'apply.container.done', container: 'radarr', seconds: 41 });
    expect(line.at).toMatch(/^\d{4}-/);
  });

  it('rotates at the size limit and keeps a fixed number of files', () => {
    vi.stubEnv('UPDATE_LOG_PATH', path);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    UPDATE_LOG_LIMITS.maxBytes = 200;
    UPDATE_LOG_LIMITS.keep = 3;

    for (let i = 0; i < 40; i++) updateLog('check.decision', { container: `c${i}`, why: 'x'.repeat(80) });

    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.2`)).toBe(true);
    expect(existsSync(`${path}.3`)).toBe(false);
    expect(statSync(path).size).toBeLessThan(400);
  });

  it('never throws, even when the file cannot be written', () => {
    vi.stubEnv('UPDATE_LOG_PATH', join(tmpdir(), '\0bad', 'x.log'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(() => updateLog('check.start')).not.toThrow();
  });
});

describe('appendLogLine', () => {
  it("never lets a field overwrite the line's own time or event", async () => {
    const { appendLogLine } = await import('../../src/utils/update-log');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    appendLogLine(path, 'agents', 'wake.scheduled', { at: '2099-01-01T00:00:00.000Z', event: 'x', due: 'later' });
    const line = JSON.parse(readFileSync(path, 'utf8').trim());
    expect(line.event).toBe('wake.scheduled');
    expect(line.at).not.toBe('2099-01-01T00:00:00.000Z');
    expect(line.due).toBe('later');
  });
});
