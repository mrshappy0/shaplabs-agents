/**
 * Home Assistant client for automations that Mastra drives from learned data
 * (the "learned schedules", src/learned/). Separate from the HA experiment
 * monitor on purpose: its own non-admin HA user and token, and every write is
 * checked against a per-use-case policy.
 *
 * HA has no per-entity permissions for non-admin users, so the policy here is
 * the boundary: a use case may write only to its own calendar(s) and call only
 * the services it lists. There is no "call any service" function. Reads
 * (states, history, calendar events) are open: they change nothing.
 *
 * Env:
 *   HA_AUTOMATION_TOKEN  long-lived token of the dedicated non-admin HA user
 *   HA_AUTOMATION_URL    optional; defaults to HOME_ASSISTANT_URL / the origin of HOME_ASSISTANT_MCP_URL
 */
import { haBaseUrl } from '../../autonomy/monitors/ha-experiment';
import { haWsCommand, type WsCommand } from './ws';

export interface HaPolicy {
  /** Who is asking, for error messages (the use case id). */
  owner: string;
  /** Calendar entities this owner may add events to and delete its own events from. */
  calendars: readonly string[];
  /** Services this owner may call, "domain.service". Calendar writes don't need to be listed. */
  services: readonly string[];
}

export interface HaEntityState {
  entity_id: string;
  state: string;
  last_changed: string;
  last_updated?: string;
  attributes: Record<string, unknown>;
}

export interface HaCalendarEvent {
  uid?: string;
  summary: string;
  description?: string | null;
  start: string;
  end: string;
}

export interface NewCalendarEvent {
  summary: string;
  description?: string;
  /** ISO 8601 with offset. */
  start: string;
  end: string;
}

export class HaPolicyError extends Error {}

export function haAutomationConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string; token: string } | null {
  const token = env.HA_AUTOMATION_TOKEN;
  const baseUrl = env.HA_AUTOMATION_URL?.replace(/\/$/, '') || haBaseUrl();
  return token && baseUrl ? { baseUrl, token } : null;
}

const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;

export class HaClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly policy: HaPolicy,
    private readonly ws: WsCommand = haWsCommand,
  ) {}

  /** A client for `policy`, or null when HA_AUTOMATION_TOKEN isn't set. */
  static fromEnv(policy: HaPolicy, env: NodeJS.ProcessEnv = process.env): HaClient | null {
    const cfg = haAutomationConfig(env);
    return cfg ? new HaClient(cfg.baseUrl, cfg.token, policy) : null;
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, Accept: 'application/json' };
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? this.headers() : { ...this.headers(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Home Assistant answered ${res.status} for ${method} ${path.split('?')[0]}`);
    return (await res.json()) as T;
  }

  private checkEntity(entityId: string): void {
    if (!ENTITY_ID.test(entityId)) throw new HaPolicyError(`Not an entity id: ${entityId}`);
  }

  private checkCalendar(entityId: string): void {
    this.checkEntity(entityId);
    if (!this.policy.calendars.includes(entityId)) {
      throw new HaPolicyError(`${this.policy.owner} may not write to ${entityId}`);
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  async getState(entityId: string): Promise<HaEntityState | null> {
    this.checkEntity(entityId);
    try {
      return await this.request<HaEntityState>('GET', `/api/states/${entityId}`);
    } catch (err) {
      if (err instanceof Error && / 404 /.test(err.message)) return null;
      throw err;
    }
  }

  /** State changes of some entities between two instants (minimal, no attributes). */
  async history(entityIds: string[], start: Date, end: Date): Promise<Record<string, Array<{ state: string; last_changed: string }>>> {
    entityIds.forEach((e) => this.checkEntity(e));
    const q = new URLSearchParams({
      filter_entity_id: entityIds.join(','),
      end_time: end.toISOString(),
      minimal_response: '',
      no_attributes: '',
    });
    const rows = await this.request<Array<Array<{ entity_id?: string; state: string; last_changed: string }>>>(
      'GET',
      `/api/history/period/${encodeURIComponent(start.toISOString())}?${q}`,
    );
    const out: Record<string, Array<{ state: string; last_changed: string }>> = {};
    rows.forEach((series, i) => {
      const id = series[0]?.entity_id ?? entityIds[i];
      out[id] = series.map((s) => ({ state: s.state, last_changed: s.last_changed }));
    });
    return out;
  }

  /** Events on a calendar that overlap [start, end). */
  async calendarEvents(entityId: string, start: Date, end: Date): Promise<HaCalendarEvent[]> {
    this.checkEntity(entityId);
    const q = new URLSearchParams({ start: start.toISOString(), end: end.toISOString() });
    const rows = await this.request<
      Array<{ uid?: string; summary: string; description?: string | null; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string } }>
    >('GET', `/api/calendars/${entityId}?${q}`);
    return rows.map((r) => ({
      uid: r.uid,
      summary: r.summary,
      description: r.description,
      start: r.start.dateTime ?? r.start.date ?? '',
      end: r.end.dateTime ?? r.end.date ?? '',
    }));
  }

  // ── Writes (policy-checked) ────────────────────────────────────────────────

  async createCalendarEvent(entityId: string, ev: NewCalendarEvent): Promise<void> {
    this.checkCalendar(entityId);
    await this.request('POST', '/api/services/calendar/create_event', {
      entity_id: entityId,
      summary: ev.summary,
      description: ev.description ?? '',
      start_date_time: ev.start,
      end_date_time: ev.end,
    });
  }

  /** Delete one event by uid. HA has no REST or service call for this, only the websocket. */
  async deleteCalendarEvent(entityId: string, uid: string): Promise<void> {
    this.checkCalendar(entityId);
    await this.ws(this.baseUrl, this.token, { type: 'calendar/event/delete', entity_id: entityId, uid });
  }

  /** Call one service from the policy's allowlist, on explicit entities only. */
  async callService(service: string, entityIds: string[], data: Record<string, unknown> = {}): Promise<void> {
    if (!this.policy.services.includes(service)) {
      throw new HaPolicyError(`${this.policy.owner} may not call ${service}`);
    }
    if (entityIds.length === 0) throw new HaPolicyError(`${service} needs explicit entity ids`);
    entityIds.forEach((e) => this.checkEntity(e));
    const [domain, name] = service.split('.');
    await this.request('POST', `/api/services/${domain}/${name}`, { ...data, entity_id: entityIds });
  }
}
