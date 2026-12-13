/**
 * Home Assistant experiment: does a model notice things HA's own automations
 * don't? Read-only REST API with a long-lived token. Strict budget: 3 LLM
 * calls and $0.10 a day. Review after 30 days; turn off if it found nothing.
 *
 * Env:
 *   HOME_ASSISTANT_URL           e.g. http://192.168.1.50:8123; defaults to
 *                                the origin of HOME_ASSISTANT_MCP_URL
 *   HOME_ASSISTANT_ACCESS_TOKEN  long-lived access token (already in prod env)
 *
 * Rules (the first run learns what's already broken, quietly):
 *   - an entity (incl. automations) newly unavailable for 1 h+, except weather:
 *     the public service behind it drops out now and then and comes back
 *   - a battery under 15 %, except phones and other Companion-app devices
 *     (mobile_app): a phone at 5 % is daily life, not a homelab problem
 *   - a lock unlocked, or a garage door open, for 1 h+ at night (22:00–06:00
 *     in HA's time zone)
 */
import type { Finding, MonitorDef, SenseContext, SenseResult } from '../monitor';
import { getJson, postText } from '../http';

export interface HaState {
  entity_id: string;
  state: string;
  last_changed: string;
  attributes: Record<string, unknown>;
}

interface HaMemory {
  baselined?: boolean;
  /** Entities already known to be unavailable (not news). */
  knownUnavailable?: Record<string, true>;
}

const IGNORED_DOMAINS = new Set(['button', 'input_button', 'scene', 'event', 'update', 'tts', 'stt', 'conversation', 'image', 'notify', 'weather']);
const UNAVAILABLE_FOR_MS = 3600_000;
const NIGHT_OPEN_MS = 3600_000;

export function haBaseUrl(): string | null {
  if (process.env.HOME_ASSISTANT_URL) return process.env.HOME_ASSISTANT_URL.replace(/\/$/, '');
  const mcp = process.env.HOME_ASSISTANT_MCP_URL;
  if (!mcp) return null;
  try {
    return new URL(mcp).origin;
  } catch {
    return null;
  }
}

const token = () => process.env.HOME_ASSISTANT_ACCESS_TOKEN;

/** Local hour (0–23) in a time zone. */
export function hourIn(timeZone: string, now: Date): number {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone }).format(now)) % 24;
  } catch {
    return now.getUTCHours();
  }
}

const friendly = (s: HaState) => (typeof s.attributes.friendly_name === 'string' ? s.attributes.friendly_name : s.entity_id);

export interface HaOptions {
  /** Entities whose battery isn't worth a finding (the Companion app's phones). */
  skipBattery?: Set<string>;
}

export function haFindings(states: HaState[], timeZone: string, mem: HaMemory, now: Date, opts: HaOptions = {}): SenseResult {
  const findings: Finding[] = [];
  mem.knownUnavailable ??= {};
  const night = (() => {
    const h = hourIn(timeZone, now);
    return h >= 22 || h < 6;
  })();
  const age = (s: HaState) => now.getTime() - Date.parse(s.last_changed);

  const newlyDown: HaState[] = [];
  const downNow = new Set<string>();
  for (const s of states) {
    const domain = s.entity_id.split('.')[0];
    if (IGNORED_DOMAINS.has(domain)) continue;

    if (s.state === 'unavailable') {
      downNow.add(s.entity_id);
      if (!mem.baselined) mem.knownUnavailable[s.entity_id] = true;
      else if (!mem.knownUnavailable[s.entity_id] && age(s) >= UNAVAILABLE_FOR_MS) {
        newlyDown.push(s);
        mem.knownUnavailable[s.entity_id] = true;
      }
      continue;
    }

    if (s.attributes.device_class === 'battery' && domain === 'sensor' && !opts.skipBattery?.has(s.entity_id)) {
      const pct = Number(s.state);
      if (Number.isFinite(pct) && pct < 15) {
        findings.push({
          id: `battery:${s.entity_id}`,
          aliases: [`battery:${friendly(s)}`],
          severity: 'warn',
          title: `${friendly(s)} battery at ${pct}%`,
          detail: s.entity_id,
        });
      }
    }

    const openAtNight =
      (domain === 'lock' && s.state === 'unlocked') || (domain === 'cover' && s.attributes.device_class === 'garage' && s.state === 'open');
    if (night && openAtNight && age(s) >= NIGHT_OPEN_MS) {
      findings.push({
        id: `night:${s.entity_id}:${s.last_changed}`,
        aliases: [`night:${friendly(s)}:${s.last_changed}`],
        severity: 'alert',
        title: `${friendly(s)} has been ${s.state} for ${Math.round(age(s) / 3600_000)} h at night`,
        detail: s.entity_id,
      });
    }
  }
  // Back online → forget, so it's news again if it drops later.
  for (const id of Object.keys(mem.knownUnavailable)) if (!downNow.has(id)) delete mem.knownUnavailable[id];
  mem.baselined = true;

  if (newlyDown.length > 5) {
    findings.push({
      id: `unavailable:batch:${newlyDown[0].entity_id}:${newlyDown.length}`,
      severity: 'warn',
      title: `${newlyDown.length} entities went unavailable`,
      detail: newlyDown.slice(0, 10).map((s) => s.entity_id).join(', ') + (newlyDown.length > 10 ? ', …' : ''),
    });
  } else {
    for (const s of newlyDown) {
      findings.push({
        id: `unavailable:${s.entity_id}`,
        aliases: [`unavailable:${friendly(s)}`],
        severity: s.entity_id.startsWith('automation.') ? 'alert' : 'warn',
        title: `${friendly(s)} is unavailable`,
        detail: `${s.entity_id}, since ${s.last_changed}.`,
      });
    }
  }

  return {
    findings,
    context: [`${states.length} entities; ${downNow.size} unavailable in total (most already known). Local time: ${hourIn(timeZone, now)}:00.`],
  };
}

/**
 * Entities of the Companion app (phones, tablets), read with a template
 * (read only). Empty when it can't be read: then phone batteries count again,
 * which is the old behavior, not a blind spot.
 */
export async function mobileAppEntities(base: string, headers: Record<string, string>): Promise<Set<string>> {
  try {
    const text = await postText(`${base}/api/template`, { template: "{{ integration_entities('mobile_app') | tojson }}" }, headers);
    const list = JSON.parse(text) as unknown;
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export const haExperiment: MonitorDef = {
  agent: 'ha-experiment',
  missingConfig: () => (haBaseUrl() && token() ? null : 'HOME_ASSISTANT_URL (or HOME_ASSISTANT_MCP_URL) / HOME_ASSISTANT_ACCESS_TOKEN'),
  async sense({ now, memory }: SenseContext) {
    const base = haBaseUrl()!;
    const headers = { Authorization: `Bearer ${token()}` };
    const [states, config, phones] = await Promise.all([
      getJson<HaState[]>(`${base}/api/states`, headers, 20_000),
      getJson<{ time_zone?: string }>(`${base}/api/config`, headers),
      mobileAppEntities(base, headers),
    ]);
    return haFindings(states, config.time_zone ?? 'UTC', memory as HaMemory, now, { skipBattery: phones });
  },
  realertHours: 72,
  brainHint:
    'You are an experiment: Home Assistant already has its own automations and alerts, so only ' +
    'alert when a person would genuinely want to know now and HA probably would not have told ' +
    'them (a pattern across findings, a security-relevant state, an integration quietly broken). ' +
    'A single flaky sensor or a low battery on something unimportant is not worth an alert.',
};
