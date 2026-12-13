/**
 * Read-only SQL over the HomeData archive (TimescaleDB on Tower, repo
 * shaplabs-homedata): Home Assistant history in schema `ha`, derived views in
 * schema `features` (draws, slot_usage, daily_hot_water, ...).
 *
 * The chat agent writes these queries, so they are untrusted. Layers, each of
 * which holds on its own:
 *   1. the database role (`mastra_ro`, in group homedata_read): SELECT only,
 *      statement_timeout and default_transaction_read_only set on the role;
 *   2. every query runs in a READ ONLY transaction with its own
 *      statement_timeout, and is rolled back afterwards;
 *   3. a text check here: one SELECT/WITH statement, no comments, no
 *      locking clauses, no session settings;
 *   4. results are capped (rows and characters) before they reach the model.
 *
 * Env: HOMEDATA_PG_URL=postgres://mastra_ro:<password>@homedata-timescaledb:5432/homedata
 * (the container joins the external `homedata` Docker network).
 */
import pg from 'pg';

export const SQL_LIMITS = { maxRows: 200, maxChars: 20_000, statementTimeoutMs: 10_000, maxQueryChars: 4_000 };

export class UnsafeQueryError extends Error {}

const FORBIDDEN = [
  // One statement that starts with SELECT/WITH can still hide a write in a
  // data-modifying CTE (WITH x AS (DELETE ...)). Words that only ever start
  // their own statement (BEGIN, SET, ...) can't appear: there is no second one.
  /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|copy|vacuum|refresh|lock|listen|notify|prepare|execute|call)\b/i,
  /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i,
  /\binto\b/i, // SELECT ... INTO creates a table
  /\b(pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|dblink\w*|set_config|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_advisory\w*|current_setting)\b/i,
];

/**
 * Accept one read-only statement or throw. Deliberately strict: a few harmless
 * queries get refused (a column named "comment", say: quote it as "comment").
 * Words inside string literals and quoted identifiers are not checked.
 */
export function assertReadOnlySql(sql: string): string {
  const text = sql.trim().replace(/;\s*$/, '');
  if (!text) throw new UnsafeQueryError('Empty query.');
  if (text.length > SQL_LIMITS.maxQueryChars) throw new UnsafeQueryError(`Query longer than ${SQL_LIMITS.maxQueryChars} characters.`);
  if (/--|\/\*/.test(text)) throw new UnsafeQueryError('No SQL comments, please.');
  if (text.includes('$$') || /\$[a-z_]*\$/i.test(text)) throw new UnsafeQueryError('No dollar-quoted strings.');
  // Blank out literals and quoted identifiers, then inspect what's left.
  const bare = text.replace(/'(?:[^']|'')*'/g, ' $str ').replace(/"(?:[^"]|"")*"/g, ' $ident ');
  if (/'|"/.test(bare)) throw new UnsafeQueryError('Unbalanced quotes.');
  if (bare.includes(';')) throw new UnsafeQueryError('One statement only.');
  if (!/^\s*(select|with)\b/i.test(bare)) throw new UnsafeQueryError('Only SELECT (or WITH ... SELECT) queries.');
  for (const re of FORBIDDEN) {
    const m = bare.match(re);
    if (m) throw new UnsafeQueryError(`Not allowed in a read-only query: "${m[0]}".`);
  }
  return text;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  /** True when more rows existed than were returned. */
  truncated: boolean;
}

/** What the code needs from a database; a pg Pool in prod, a fake in tests. */
export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
}

let pool: pg.Pool | null = null;

export function homedataConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.HOMEDATA_PG_URL);
}

function getPool(): pg.Pool {
  if (pool) return pool;
  const url = process.env.HOMEDATA_PG_URL;
  if (!url) throw new Error('HOMEDATA_PG_URL is not set');
  pool = new pg.Pool({
    connectionString: url,
    max: 2,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: SQL_LIMITS.statementTimeoutMs,
    query_timeout: SQL_LIMITS.statementTimeoutMs + 2_000,
    application_name: 'mastra',
  });
  pool.on('error', () => {
    // An idle client dropped (database restart). The pool replaces it; nothing to do.
  });
  return pool;
}

/** Run one query in a READ ONLY transaction that is always rolled back. */
async function runReadOnly(sql: string, params: unknown[] = []): Promise<QueryResult> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${SQL_LIMITS.statementTimeoutMs}`);
    const res = await client.query({ text: sql, values: params, rowMode: 'array' });
    const columns = res.fields.map((f) => f.name);
    const all = res.rows as unknown[][];
    const rows = all.slice(0, SQL_LIMITS.maxRows).map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
    return { columns, rows, truncated: all.length > SQL_LIMITS.maxRows };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** The production runner: trusted queries written in this repo (parameterized). */
export const homedataSql: SqlRunner = { query: runReadOnly };

/**
 * An untrusted query (from the chat agent). Checked, wrapped in a LIMIT so the
 * database stops early, then run like any other.
 */
export async function runUntrustedQuery(sql: string, runner: SqlRunner = homedataSql): Promise<QueryResult> {
  const safe = assertReadOnlySql(sql);
  return runner.query(`SELECT * FROM (${safe}) AS q LIMIT ${SQL_LIMITS.maxRows + 1}`);
}

/** Rows as compact text for the model, capped in size. */
export function formatResult(res: QueryResult): string {
  if (res.rows.length === 0) return `No rows. Columns: ${res.columns.join(', ')}`;
  const cell = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const lines = [res.columns.join('\t'), ...res.rows.map((r) => res.columns.map((c) => cell(r[c])).join('\t'))];
  let out = '';
  for (const line of lines) {
    if (out.length + line.length > SQL_LIMITS.maxChars) {
      out += `… (output cut at ${SQL_LIMITS.maxChars} characters)\n`;
      break;
    }
    out += line + '\n';
  }
  if (res.truncated) out += `(only the first ${SQL_LIMITS.maxRows} rows; aggregate or filter for more)\n`;
  return out.trimEnd();
}

/** For tests and shutdown. */
export async function closeHomedataPool(): Promise<void> {
  const p = pool;
  pool = null;
  await p?.end();
}
