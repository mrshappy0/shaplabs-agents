import { describe, expect, it } from 'vitest';
import {
  buildApprovalComponents,
  chunkMessage,
  makeApplyAllId,
  makeApplyOneId,
} from '../../src/utils/discord-bot';

describe('chunkMessage', () => {
  it('returns short text unchanged', () => {
    expect(chunkMessage('hello')).toEqual(['hello']);
  });

  it('keeps every chunk within the limit and loses no content', () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const chunks = chunkMessage(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(500);
    expect(chunks.join('\n').replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
  });

  it('prefers breaking at a newline in the second half of the window', () => {
    const text = `${'a'.repeat(80)}\n${'b'.repeat(80)}`;
    expect(chunkMessage(text, 100)).toEqual(['a'.repeat(80), 'b'.repeat(80)]);
  });

  it('hard-splits text with no newlines', () => {
    const chunks = chunkMessage('z'.repeat(250), 100);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
  });
});

describe('button custom_id helpers', () => {
  it('encodes apply_one and apply_all ids', () => {
    expect(makeApplyOneId('run1', 'radarr')).toBe('apply_one:run1:radarr');
    expect(makeApplyAllId('run1')).toBe('apply_all:run1');
  });
});

describe('buildApprovalComponents', () => {
  const containers = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      containerName: `c${i}`,
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      warnings: [],
    }));

  type Row = { type: number; components: Array<{ custom_id: string; label: string }> };

  it('puts Apply All plus up to 4 containers on the first row', () => {
    const rows = buildApprovalComponents('r', containers(3)) as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe(1);
    expect(rows[0].components.map((b) => b.custom_id)).toEqual([
      'apply_all:r',
      'apply_one:r:c0',
      'apply_one:r:c1',
      'apply_one:r:c2',
    ]);
  });

  it('spills to a second row and caps at 9 individual buttons', () => {
    const rows = buildApprovalComponents('r', containers(12)) as Row[];
    expect(rows).toHaveLength(2);
    expect(rows[0].components).toHaveLength(5);
    expect(rows[1].components).toHaveLength(5);
    expect(rows[1].components.at(-1)?.label).toBe('c8');
  });
});
