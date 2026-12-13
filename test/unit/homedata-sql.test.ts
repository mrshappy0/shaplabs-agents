import { describe, expect, it } from 'vitest';
import { assertReadOnlySql, formatResult, runUntrustedQuery, SQL_LIMITS, UnsafeQueryError, type SqlRunner } from '../../src/integrations/homedata/sql';

describe('assertReadOnlySql', () => {
  it.each([
    'SELECT count(*) FROM features.draws',
    "select date_trunc('day', started_at AT TIME ZONE 'America/Denver') d, count(*) from features.draws group by 1 order by 1;",
    "WITH x AS (SELECT * FROM features.slot_usage) SELECT * FROM x",
    "SELECT 'please delete; drop table' AS words",
    'SELECT "comment", "update" FROM t',
  ])('accepts %s', (sql) => {
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });

  it.each([
    ['DELETE FROM ha.states', /SELECT/],
    ['SELECT 1; DROP TABLE x', /One statement/],
    ['WITH d AS (DELETE FROM ha.states RETURNING *) SELECT * FROM d', /delete/i],
    ['SELECT * INTO newtab FROM ha.states', /into/i],
    ['SELECT * FROM ha.states FOR UPDATE', /update/i],
    ['SELECT * FROM ha.states FOR SHARE', /for share/i],
    ['SELECT pg_sleep(100)', /pg_sleep/],
    ["SELECT pg_read_file('/etc/passwd')", /pg_read_file/],
    ["SELECT set_config('statement_timeout', '0', false)", /set_config/],
    ['SELECT 1 -- sneaky', /comments/],
    ['SELECT 1 /* x */', /comments/],
    ['SELECT $$x$$', /dollar/],
    ["SELECT 'unbalanced", /quotes/],
    ['', /Empty/],
    ['SELECT ' + 'x'.repeat(5000), /longer/],
  ])('refuses %s', (sql, msg) => {
    expect(() => assertReadOnlySql(sql)).toThrow(UnsafeQueryError);
    expect(() => assertReadOnlySql(sql)).toThrow(msg);
  });
});

describe('runUntrustedQuery', () => {
  it('wraps the query in a LIMIT one past the row cap', async () => {
    const seen: string[] = [];
    const runner: SqlRunner = { query: async (sql) => (seen.push(sql), { columns: ['n'], rows: [{ n: 1 }], truncated: false }) };
    await runUntrustedQuery('SELECT 1 AS n;', runner);
    expect(seen).toEqual([`SELECT * FROM (SELECT 1 AS n) AS q LIMIT ${SQL_LIMITS.maxRows + 1}`]);
  });

  it('never reaches the database with an unsafe query', async () => {
    const runner: SqlRunner = { query: async () => { throw new Error('should not run'); } };
    await expect(runUntrustedQuery('TRUNCATE ha.states', runner)).rejects.toThrow(UnsafeQueryError);
  });
});

describe('formatResult', () => {
  it('renders rows as tab-separated text and says when rows were cut', () => {
    const text = formatResult({
      columns: ['day', 'draws'],
      rows: [{ day: new Date('2026-12-01T07:00:00Z'), draws: 12 }, { day: null, draws: 3 }],
      truncated: true,
    });
    expect(text).toContain('day\tdraws');
    expect(text).toContain('2026-12-01T07:00:00.000Z\t12');
    expect(text).toContain(`only the first ${SQL_LIMITS.maxRows} rows`);
  });

  it('says when there are no rows', () => {
    expect(formatResult({ columns: ['a'], rows: [], truncated: false })).toBe('No rows. Columns: a');
  });
});
