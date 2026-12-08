/**
 * Small HTTP helpers for the monitors' senses. Every call has a timeout and
 * throws a short, readable error; the runner turns that into a "couldn't
 * check" instead of a finding.
 */
import { request } from 'node:https';

export async function getJson<T>(url: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return (await res.json()) as T;
}

export async function postText(url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.text();
}

export async function getText(url: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<string> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.text();
}

/**
 * GET JSON without verifying the TLS certificate. Only for LAN devices with a
 * self-signed certificate (a UniFi console), and only when the owner opted in.
 * Applies to this one request, never to the process.
 */
export function getJsonInsecure<T>(url: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'GET', headers: { Accept: 'application/json', ...headers }, rejectUnauthorized: false, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if ((res.statusCode ?? 500) >= 400) return reject(new Error(`${new URL(url).host} answered ${res.statusCode}`));
          try {
            resolve(JSON.parse(body) as T);
          } catch {
            reject(new Error(`${new URL(url).host} sent invalid JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${new URL(url).host} timed out`)));
    req.on('error', reject);
    req.end();
  });
}

/** POST a GraphQL query to the Unraid API. Throws on HTTP or GraphQL errors. */
export async function unraidQuery<T>(query: string): Promise<T> {
  const url = process.env.UNRAID_API_URL;
  const key = process.env.UNRAID_API_KEY;
  if (!url || !key) throw new Error('UNRAID_API_URL / UNRAID_API_KEY not set');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Unraid API ${res.status}`);
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (json.errors?.length) throw new Error(`Unraid API: ${json.errors.map((e) => e.message).join('; ')}`);
  if (!json.data) throw new Error('Unraid API returned no data');
  return json.data;
}
