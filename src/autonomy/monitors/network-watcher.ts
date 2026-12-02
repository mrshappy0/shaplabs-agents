/**
 * Network watcher: UniFi devices and clients, through the UniFi Network
 * integration API on the console (read-only API key).
 *
 * Env:
 *   UNIFI_URL         e.g. https://192.168.1.1 (the console)
 *   UNIFI_API_KEY     Network → Settings → Control Plane → Integrations → API key
 *   UNIFI_SITE        optional site name; default: the first site
 *   UNIFI_VERIFY_TLS  "false" if the console uses its self-signed certificate
 *                     (only that request skips verification)
 *
 * Rules:
 *   - an adopted device (AP, switch, gateway) offline for 10+ minutes
 *   - a client never seen before joins (the first run learns the current
 *     clients quietly, so only genuinely new ones are reported)
 *
 * Not covered yet: UniFi Protect events and IPS alerts (not in this API).
 */
import type { Finding, MonitorDef, SenseContext, SenseResult } from '../monitor';
import { getJson, getJsonInsecure } from '../http';

export interface UnifiDevice {
  id: string;
  name?: string;
  model?: string;
  ipAddress?: string;
  state: string;
}

export interface UnifiClient {
  id: string;
  name?: string;
  type?: string;
  macAddress?: string;
  ipAddress?: string;
}

interface Page<T> {
  data: T[];
  totalCount?: number;
}

interface NetMemory {
  baselined?: boolean;
  /** Client key → first seen (ISO). */
  known?: Record<string, string>;
  /** Device id → when it was first seen offline. */
  offlineSince?: Record<string, string>;
}

const OFFLINE_STATES = new Set(['OFFLINE', 'CONNECTION_INTERRUPTED', 'ISOLATED']);
const OFFLINE_GRACE_MS = 10 * 60_000;
const MAX_KNOWN = 5000;

async function unifiGet<T>(path: string): Promise<T> {
  const url = `${process.env.UNIFI_URL!.replace(/\/$/, '')}/proxy/network/integration/v1${path}`;
  const headers = { 'X-API-KEY': process.env.UNIFI_API_KEY! };
  return process.env.UNIFI_VERIFY_TLS === 'false' ? getJsonInsecure<T>(url, headers) : getJson<T>(url, headers);
}

async function all<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < 5000; offset += 200) {
    const page = await unifiGet<Page<T>>(`${path}${path.includes('?') ? '&' : '?'}offset=${offset}&limit=200`);
    out.push(...page.data);
    if (page.data.length < 200 || (page.totalCount !== undefined && out.length >= page.totalCount)) break;
  }
  return out;
}

export async function fetchNetwork(): Promise<{ devices: UnifiDevice[]; clients: UnifiClient[] }> {
  const sites = await unifiGet<Page<{ id: string; name: string }>>('/sites');
  const wanted = process.env.UNIFI_SITE;
  const site = wanted ? sites.data.find((s) => s.name === wanted) : sites.data[0];
  if (!site) throw new Error(wanted ? `UniFi site "${wanted}" not found` : 'no UniFi site');
  const [devices, clients] = await Promise.all([
    all<UnifiDevice>(`/sites/${site.id}/devices`),
    all<UnifiClient>(`/sites/${site.id}/clients`),
  ]);
  return { devices, clients };
}

const clientKey = (c: UnifiClient) => (c.macAddress ?? c.id).toLowerCase();

export function networkFindings(data: { devices: UnifiDevice[]; clients: UnifiClient[] }, mem: NetMemory, now: Date): SenseResult {
  const findings: Finding[] = [];
  mem.known ??= {};
  mem.offlineSince ??= {};

  for (const d of data.devices) {
    if (OFFLINE_STATES.has(d.state)) {
      const since = (mem.offlineSince[d.id] ??= now.toISOString());
      const mins = Math.round((now.getTime() - new Date(since).getTime()) / 60_000);
      if (now.getTime() - new Date(since).getTime() >= OFFLINE_GRACE_MS) {
        findings.push({
          id: `device:${d.id}:offline`,
          severity: 'alert',
          title: `${d.name ?? d.model ?? d.id} is offline`,
          detail: `${d.model ?? 'device'}${d.ipAddress ? ` at ${d.ipAddress}` : ''}, ${d.state.toLowerCase().replace(/_/g, ' ')} for ${mins} min.`,
        });
      }
    } else {
      delete mem.offlineSince[d.id];
    }
  }

  const fresh: UnifiClient[] = [];
  for (const c of data.clients) {
    const key = clientKey(c);
    if (mem.known[key]) continue;
    mem.known[key] = now.toISOString();
    if (mem.baselined) fresh.push(c);
  }
  mem.baselined = true;
  const keys = Object.keys(mem.known);
  if (keys.length > MAX_KNOWN) {
    for (const k of keys.sort((a, b) => mem.known![a].localeCompare(mem.known![b])).slice(0, keys.length - MAX_KNOWN)) delete mem.known[k];
  }
  for (const c of fresh) {
    findings.push({
      id: `client:${clientKey(c)}`,
      severity: 'warn',
      title: `New device on the network: ${c.name || c.macAddress || c.id}`.slice(0, 120),
      detail: [c.type, c.ipAddress, c.macAddress].filter(Boolean).join(' · ') || 'no details',
    });
  }

  return {
    findings,
    context: [`${data.devices.length} UniFi devices, ${data.clients.length} clients connected.`],
  };
}

export const networkWatcher: MonitorDef = {
  agent: 'network-watcher',
  missingConfig: () => (process.env.UNIFI_URL && process.env.UNIFI_API_KEY ? null : 'UNIFI_URL / UNIFI_API_KEY'),
  async sense({ now, memory }: SenseContext) {
    return networkFindings(await fetchNetwork(), memory as NetMemory, now);
  },
  // New clients come and go; each is reported once. Offline devices again after a day.
  brainHint:
    'You watch a home UniFi network. A phone or laptop with a recognisable name joining is usually ' +
    'a guest or a new gadget (heads-up at most); an unnamed client, several at once, or an access ' +
    'point / switch / gateway going offline deserves an alert. Say which device and what to check.',
};
