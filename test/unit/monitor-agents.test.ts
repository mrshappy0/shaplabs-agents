/**
 * The five monitor agents' senses: rules over API data (pure) and the API
 * calls themselves (mocked HTTP).
 */
import { describe, expect, it, vi } from 'vitest';
import { findIgnore } from '../../src/autonomy/ignores';
import { backupFindings } from '../../src/autonomy/monitors/backup-verifier';
import { haBaseUrl, haFindings, mobileAppEntities, type HaState } from '../../src/autonomy/monitors/ha-experiment';
import { fetchMedia, mediaFindings } from '../../src/autonomy/monitors/media-doctor';
import { fetchNetwork, networkFindings } from '../../src/autonomy/monitors/network-watcher';
import { fetchTower, hoursToFull, towerFindings, towerSentinel, type TowerData } from '../../src/autonomy/monitors/tower-sentinel';
import { json, mockFetch } from '../helpers/fetch-mock';

const now = new Date('2026-12-02T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
const ids = (r: { findings: Array<{ id: string }> }) => r.findings.map((f) => f.id);

// ── Tower sentinel ────────────────────────────────────────────────────────────

const disk = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  status: 'DISK_OK',
  temp: 35,
  numErrors: '0',
  fsSize: '1000',
  fsUsed: '500',
  warning: null,
  critical: null,
  rotational: true,
  ...extra,
});

const tower = (over: Partial<NonNullable<TowerData['array']>> = {}, rest: Partial<TowerData> = {}): TowerData => ({
  array: { state: 'STARTED', parityCheckStatus: null, parities: [disk('parity')], disks: [disk('disk1'), disk('disk2')], caches: [disk('cache', { rotational: false })], ...over },
  parityHistory: [],
  notifications: [],
  ups: [{ name: 'ups', status: 'Online', battery: { chargeLevel: 100, health: 'Good' } }],
  ...rest,
});

describe('Tower sentinel rules', () => {
  it('is quiet for a healthy server', () => {
    expect(towerFindings(tower(), {}, now).findings).toEqual([]);
  });

  it('flags a stopped array, a disabled disk and a hot disk', () => {
    const r = towerFindings(
      tower({ state: 'STOPPED', disks: [disk('disk1', { status: 'DISK_DSBL' }), disk('disk2', { temp: 56 })] }),
      {},
      now,
    );
    expect(ids(r)).toEqual(['array:STOPPED', 'disk:disk1:status:DISK_DSBL', 'disk:disk2:temp:crit']);
  });

  it('flags I/O errors only when the count goes up from the last check', () => {
    const mem = {};
    expect(towerFindings(tower({ disks: [disk('disk3', { numErrors: '4' })] }), mem, now).findings).toEqual([]);
    const r = towerFindings(tower({ disks: [disk('disk3', { numErrors: '9' })] }), mem, now);
    expect(r.findings[0]).toMatchObject({ id: 'disk:disk3:errors:9', detail: 'Error count went from 4 to 9.' });
  });

  it('flags a cache over 80 / 90 %', () => {
    expect(ids(towerFindings(tower({ caches: [disk('cache', { fsUsed: '850', rotational: false })] }), {}, now))).toEqual(['cache:cache:80']);
    expect(ids(towerFindings(tower({ caches: [disk('cache', { fsUsed: '950', rotational: false })] }), {}, now))).toEqual(['cache:cache:90']);
  });

  it('projects cache fill from the trend', () => {
    const samples = Array.from({ length: 13 }, (_, i) => ({ at: hoursAgo(24 - i * 2), pct: 50 + i * 2 })); // +1 %/h
    expect(hoursToFull(samples, 90)).toBeCloseTo(16, 0);
    expect(hoursToFull(samples.map((s) => ({ ...s, pct: 50 })), 90)).toBeNull();
  });

  it('flags parity errors and an unusually slow check', () => {
    const history = [
      { date: '2026-12-01T00:00:00Z', duration: 30 * 3600, errors: 3, status: 'COMPLETED' },
      ...['11-01', '10-01', '09-01', '08-01'].map((d) => ({ date: `2026-${d}T00:00:00Z`, duration: 18 * 3600, errors: 0, status: 'COMPLETED' })),
    ];
    expect(ids(towerFindings(tower({}, { parityHistory: history }), {}, now))).toEqual([
      'parity:2026-12-01T00:00:00Z:errors',
      'parity:2026-12-01T00:00:00Z:slow',
    ]);
  });

  it('reports recent warning/alert notifications but not info or an old backlog', () => {
    const r = towerFindings(
      tower({}, {
        notifications: [
          { id: 'n1', title: 't', subject: 'Disk 3 SMART warning', description: 'reallocated sectors', importance: 'WARNING', timestamp: hoursAgo(2) },
          { id: 'n2', title: 't', subject: 'Plugin updated', description: '', importance: 'INFO', timestamp: hoursAgo(1) },
          { id: 'n3', title: 't', subject: 'Old', description: '', importance: 'ALERT', timestamp: hoursAgo(24 * 30) },
        ],
      }),
      {},
      now,
    );
    expect(ids(r)).toEqual(['notification:n1']);
  });

  it('drops a warning Unraid has since said is back to normal (docker.img during an update)', () => {
    const desc = 'Docker utilization of image file /mnt/cache/system/docker/docker.img';
    const r = towerFindings(
      tower({}, {
        notifications: [
          { id: 'ok', title: 'Docker image disk utilization', subject: 'Notice [TOWER] - Docker image disk utilization returned to normal level', description: desc, importance: 'INFO', timestamp: hoursAgo(1.9) },
          { id: 'hi', title: 'Docker high image disk utilization', subject: 'Warning [TOWER] - Docker image disk utilization of 80%', description: desc, importance: 'WARNING', timestamp: hoursAgo(2) },
          { id: 'old', title: 'Docker high image disk utilization', subject: 'Warning [TOWER] - Docker image disk utilization of 71%', description: desc, importance: 'WARNING', timestamp: hoursAgo(26) },
        ],
      }),
      {},
      now,
    );
    expect(r.findings).toEqual([]);
    expect(r.context?.join('\n')).toMatch(/utilization of 80%.*back to normal/);
  });

  it('still reports a warning that has not cleared, once it has had a few minutes to', () => {
    const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
    const warn = (ts: string) => ({ id: 'hi', title: 'Docker high image disk utilization', subject: 'Warning [TOWER] - Docker image disk utilization of 80%', description: 'docker.img', importance: 'WARNING', timestamp: ts });
    expect(ids(towerFindings(tower({}, { notifications: [warn(minsAgo(2))] }), {}, now))).toEqual([]);
    expect(ids(towerFindings(tower({}, { notifications: [warn(minsAgo(10))] }), {}, now))).toEqual(['notification:hi']);
    // Alerts don't wait.
    expect(ids(towerFindings(tower({}, { notifications: [{ ...warn(minsAgo(1)), importance: 'ALERT' }] }), {}, now))).toEqual(['notification:hi']);
  });

  it('holds an Appdata Backup error until the run ends, then says whether it finished', () => {
    const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
    const error = (ts: string) => ({ id: 'ab-err', title: 'Appdata Backup', subject: '[AppdataBackup] Error!', description: 'Please check the backup log!', importance: 'ALERT', timestamp: ts });
    const done = (ts: string) => ({ id: 'ab-done', title: 'Appdata Backup', subject: 'Appdata Backup', description: 'Backup done [0h, 32m]!', importance: 'INFO', timestamp: ts });

    // Mid-run: the error alone waits.
    expect(ids(towerFindings(tower({}, { notifications: [error(minsAgo(1))] }), {}, now))).toEqual([]);

    // Run ended: one finding that says it still finished.
    const r = towerFindings(tower({}, { notifications: [done(minsAgo(1)), error(minsAgo(4))] }), {}, now);
    expect(ids(r)).toEqual(['notification:ab-err']);
    expect(r.findings[0].detail).toMatch(/still finished \("Backup done \[0h, 32m\]!"/);

    // No end notice for hours: report it as possibly unfinished.
    const late = towerFindings(tower({}, { notifications: [error(minsAgo(200))] }), {}, now);
    expect(ids(late)).toEqual(['notification:ab-err']);
    expect(late.findings[0].detail).toMatch(/may not have finished/);
  });

  it("reports each Fix Common Problems warning from its last scan, once, without the update nags", () => {
    const fcpNote = { id: 'Fix_Common_Problems___Tower_1.notify', title: 'Fix Common Problems - Tower', subject: 'Warnings have been found with your server.(Tower)', description: 'Investigate at Settings / User Utilities / Fix Common Problems', importance: 'WARNING', timestamp: hoursAgo(2) };
    const fcp = {
      errors: null,
      warnings: [
        {
          error: 'Share <b>backups</b> is an implied <em>array-only</em> share, but files / folders exist on the cache',
          suggestion: "Set <b><em>Use Cache</em></b> appropriately, then rerun this analysis. <input type='button' value='backups Settings' onclick='x'>&nbsp;&nbsp;<a href='https://forums.unraid.net/x' target='_blank'>More Information</a>",
        },
        { error: 'Plugin <b>tailscale.plg</b> is not up to date', suggestion: "Upgrade the plugin here: <input type='button' value='Plugins'>" },
        { error: 'Docker Application <b>radarr</b> has an update available for it', suggestion: 'x' },
      ],
      scannedAt: '2026-12-06T11:30:00.000Z',
    };
    const r = towerFindings(tower({}, { notifications: [fcpNote], fcp }), {}, now);
    expect(r.findings).toEqual([
      {
        id: 'fcp:Share backups is an implied array-only share, but files / folders exist on the cache',
        severity: 'warn',
        title: 'Fix Common Problems: Share backups is an implied array-only share, but files / folders exist on the cache',
        detail: 'Suggested fix: Set Use Cache appropriately, then rerun this analysis.',
        once: true,
      },
    ]);
    expect(r.context?.join('\n')).toMatch(/2 plugin\/container update\(s\).*left out/);

    // No scan to read (not mounted): the generic notification, reported once.
    const plain = towerFindings(tower({}, { notifications: [fcpNote], fcp: null }), {}, now);
    expect(plain.findings.map((f) => [f.id, f.once])).toEqual([[`notification:${fcpNote.id}`, true]]);
  });

  it('flags a UPS on battery', () => {
    const r = towerFindings(tower({}, { ups: [{ name: 'ups', status: 'On Battery', battery: { chargeLevel: 80, health: 'Good' } }] }), {}, now);
    expect(r.findings[0]).toMatchObject({ severity: 'alert', title: 'UPS: On Battery' });
  });

  it('keeps going when one query is not supported by this Unraid version', async () => {
    mockFetch([
      {
        match: 'http://unraid.test/graphql',
        respond: (c) => {
          const q = JSON.parse(c.body!).query as string;
          if (q.includes('upsDevices')) return json({ errors: [{ message: 'Cannot query field "upsDevices"' }] });
          if (q.includes('parityHistory')) return json({ data: { parityHistory: [] } });
          if (q.includes('notifications')) return json({ data: { notifications: { list: [] } } });
          return json({ data: { array: tower().array } });
        },
      },
    ]);
    const { data, blind } = await fetchTower();
    expect(data.array?.state).toBe('STARTED');
    expect(blind).toEqual(['ups: Unraid API: Cannot query field "upsDevices"']);
  });

  it('does not tell the brain about a failed UPS read (no UPS), but does about other gaps', async () => {
    mockFetch([
      {
        match: 'http://unraid.test/graphql',
        respond: (c) => {
          const q = JSON.parse(c.body!).query as string;
          if (q.includes('upsDevices')) return json({ errors: [{ message: 'No UPS' }] });
          if (q.includes('parityHistory')) return json({ errors: [{ message: 'Cannot query field "parityHistory"' }] });
          if (q.includes('notifications')) return json({ data: { notifications: { list: [] } } });
          return json({ data: { array: tower().array } });
        },
      },
    ]);
    const r = await towerSentinel.sense({ now, memory: {} } as Parameters<typeof towerSentinel.sense>[0]);
    expect(r.context?.join('\n')).not.toMatch(/ups/i);
    expect(r.context).toEqual([expect.stringMatching(/^Couldn't read parity history: .*not a fault on Tower\)$/)]);
  });
});

// ── Media doctor ──────────────────────────────────────────────────────────────

describe('Media doctor rules', () => {
  it('reports health warnings and queue items with warnings', () => {
    const r = mediaFindings(
      {
        arr: {
          radarr: {
            health: [
              { source: 'IndexerStatusCheck', type: 'warning', message: 'Indexers unavailable: NZBgeek' },
              { source: 'UpdateCheck', type: 'notice', message: 'update available' },
            ],
            queue: [
              { id: 7, title: 'Dune', status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked', statusMessages: [{ title: 'x', messages: ['No files found are eligible for import'] }] },
            ],
          },
        },
      },
      {},
      now,
    );
    expect(ids(r)).toEqual(['radarr:health:IndexerStatusCheck:Indexers unavailable: NZBgeek', 'radarr:queue:7:importBlocked']);
    expect(r.findings[1].detail).toBe('importBlocked: No files found are eligible for import');
  });

  it('flags a download that has not moved for 6 hours, and forgets items that left the queue', () => {
    const mem: Record<string, unknown> = {};
    const q = (sizeleft: number) => ({ arr: { sonarr: { health: [], queue: [{ id: 3, title: 'Show S01E01', status: 'downloading', sizeleft }] } } });
    expect(mediaFindings(q(5e9), mem, new Date(now.getTime() - 7 * 3600_000)).findings).toEqual([]);
    expect(ids(mediaFindings(q(5e9), mem, now))).toEqual(['sonarr:stalled:3']);
    expect(mediaFindings(q(4e9), mem, now).findings).toEqual([]);
    mediaFindings({ arr: { sonarr: { health: [], queue: [] } } }, mem, now);
    expect(mem.queue).toEqual({});
  });

  it('reports Jellyfin errors', () => {
    const r = mediaFindings({ arr: {}, jellyfin: [{ Id: 1, Name: 'Transcode failed', Severity: 'Error', Date: hoursAgo(1) }, { Id: 2, Name: 'x', Severity: 'Information', Date: hoursAgo(1) }] }, {}, now);
    expect(ids(r)).toEqual(['jellyfin:1']);
  });

  it('reads only the configured apps', async () => {
    vi.stubEnv('RADARR_URL', 'http://radarr.test/');
    vi.stubEnv('RADARR_API_KEY', 'rk');
    vi.stubEnv('JELLYFIN_URL', '');
    const calls = mockFetch([
      { match: 'http://radarr.test/api/v3/health', respond: () => json([]) },
      { match: 'http://radarr.test/api/v3/queue', respond: () => json({ records: [{ id: 1, title: 'A' }] }) },
    ]);
    const { data } = await fetchMedia(now);
    expect(data.arr.radarr?.queue).toHaveLength(1);
    expect(calls.every((c) => c.headers['x-api-key'] === 'rk')).toBe(true);
  });
});

// ── Network watcher ───────────────────────────────────────────────────────────

describe('Network watcher rules', () => {
  const clients = (...macs: string[]) => macs.map((m) => ({ id: m, macAddress: m, name: `dev-${m}`, type: 'WIRELESS', ipAddress: '192.168.1.9' }));

  it('learns the current clients quietly, then reports each new one once', () => {
    const mem: Record<string, unknown> = {};
    expect(networkFindings({ devices: [], clients: clients('aa', 'bb') }, mem, now).findings).toEqual([]);
    const r = networkFindings({ devices: [], clients: clients('aa', 'bb', 'CC') }, mem, now);
    expect(ids(r)).toEqual(['client:cc']);
    expect(networkFindings({ devices: [], clients: clients('aa', 'bb', 'CC') }, mem, now).findings).toEqual([]);
  });

  it('flags a device only after it has been offline for 10 minutes', () => {
    const mem: Record<string, unknown> = {};
    const devices = [{ id: 'ap1', name: 'Garage AP', model: 'U6 Lite', state: 'OFFLINE' }];
    expect(networkFindings({ devices, clients: [] }, mem, now).findings).toEqual([]);
    const later = new Date(now.getTime() + 11 * 60_000);
    expect(networkFindings({ devices, clients: [] }, mem, later).findings[0]).toMatchObject({ id: 'device:ap1:offline', title: 'Garage AP is offline' });
    networkFindings({ devices: [{ ...devices[0], state: 'ONLINE' }], clients: [] }, mem, later);
    expect(mem.offlineSince).toEqual({});
  });

  it('reads the site, devices and all pages of clients with the API key', async () => {
    vi.stubEnv('UNIFI_URL', 'https://unifi.test');
    vi.stubEnv('UNIFI_API_KEY', 'uk');
    const page = (n: number, offset: number) => Array.from({ length: n }, (_, i) => ({ id: `c${offset + i}`, macAddress: `m${offset + i}` }));
    const calls = mockFetch([
      { match: 'https://unifi.test/proxy/network/integration/v1/sites', respond: (c) => {
        const u = new URL(c.url);
        if (u.pathname.endsWith('/sites')) return json({ data: [{ id: 's1', name: 'Default' }] });
        if (u.pathname.endsWith('/devices')) return json({ data: [{ id: 'd1', state: 'ONLINE' }], totalCount: 1 });
        const offset = Number(u.searchParams.get('offset'));
        return json({ data: offset === 0 ? page(200, 0) : page(5, 200), totalCount: 205 });
      } },
    ]);
    const data = await fetchNetwork();
    expect(data.devices).toHaveLength(1);
    expect(data.clients).toHaveLength(205);
    expect(calls.every((c) => c.headers['x-api-key'] === 'uk')).toBe(true);
  });
});

// ── Backup verifier ───────────────────────────────────────────────────────────

describe('Backup verifier rules', () => {
  const shares = ['appdata', 'ab_20261101_040002', 'ab_20261115_040002', 'ab_20261201_040002', 'data'];

  it('is quiet when the newest backup is recent', () => {
    const r = backupFindings(shares, now);
    expect(r.findings).toEqual([]);
    expect(r.context).toEqual(['3 backups; newest ab_20261201_040002.']);
  });

  it('allows the 17 days from the 15th to the 1st after a 31-day month, but not a missed run', () => {
    const december = ['ab_20261201_040002', 'ab_20261215_040002'];
    // 4 AM in Denver on Jan 1, as the run starts.
    expect(backupFindings(december, new Date('2027-01-01T11:30:00Z')).findings).toEqual([]);
    expect(ids(backupFindings(december, new Date('2027-01-02T11:30:00Z')))).toEqual(['backup:stale:ab_20261215_040002']);
  });

  it('alerts when the newest backup is too old', () => {
    const r = backupFindings(shares, new Date('2026-12-20T12:00:00Z'));
    expect(r.findings[0]).toMatchObject({ id: 'backup:stale:ab_20261201_040002', title: 'Last appdata backup is 19 days old' });
  });

  it('alerts when there are no backups at all', () => {
    expect(ids(backupFindings(['appdata', 'data'], now))).toEqual(['backup:none']);
  });
});

// ── Home Assistant experiment ─────────────────────────────────────────────────

describe('Home Assistant experiment rules', () => {
  const st = (entity_id: string, state: string, changedHoursAgo = 2, attributes: Record<string, unknown> = {}): HaState => ({
    entity_id,
    state,
    last_changed: hoursAgo(changedHoursAgo),
    attributes,
  });

  it('learns what is already unavailable, then reports newly unavailable entities after an hour', () => {
    const mem: Record<string, unknown> = {};
    expect(haFindings([st('sensor.old', 'unavailable')], 'UTC', mem, now).findings).toEqual([]);
    const r = haFindings(
      [st('sensor.old', 'unavailable'), st('automation.lights', 'unavailable'), st('sensor.fresh', 'unavailable', 0.2), st('button.x', 'unavailable')],
      'UTC',
      mem,
      now,
    );
    expect(r.findings.map((f) => [f.id, f.severity])).toEqual([['unavailable:automation.lights', 'alert']]);
  });

  it('groups many newly unavailable entities into one finding', () => {
    const mem: Record<string, unknown> = { baselined: true };
    const r = haFindings(Array.from({ length: 8 }, (_, i) => st(`sensor.z${i}`, 'unavailable')), 'UTC', mem, now);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].title).toBe('8 entities went unavailable');
  });

  it('flags low batteries and a lock left open at night', () => {
    const night = new Date('2026-12-02T23:30:00Z');
    const r = haFindings(
      [
        st('sensor.door_battery', '9', 5, { device_class: 'battery', friendly_name: 'Front door sensor' }),
        { ...st('lock.front', 'unlocked', 0, { friendly_name: 'Front door' }), last_changed: '2026-12-02T19:30:00Z' },
        { ...st('cover.garage', 'open', 0, { device_class: 'garage' }), last_changed: '2026-12-02T23:00:00Z' },
      ],
      'UTC',
      { baselined: true },
      night,
    );
    expect(r.findings.map((f) => f.title)).toEqual(['Front door sensor battery at 9%', 'Front door has been unlocked for 4 h at night']);
  });

  it("leaves out phone batteries (the Companion app's entities)", () => {
    const r = haFindings(
      [
        st('sensor.ivoris_iphone_battery_level', '5', 1, { device_class: 'battery' }),
        st('sensor.door_battery', '9', 1, { device_class: 'battery', friendly_name: 'Front door sensor' }),
      ],
      'UTC',
      { baselined: true },
      now,
      { skipBattery: new Set(['sensor.ivoris_iphone_battery_level']) },
    );
    expect(r.findings.map((f) => f.id)).toEqual(['battery:sensor.door_battery']);
  });

  it('reads the Companion app entities with a template, and carries on without them if that fails', async () => {
    const calls = mockFetch([
      { method: 'POST', match: 'http://ha.test/api/template', respond: () => json(['sensor.iphone_battery_level', 'sensor.iphone_battery_state']) },
    ]);
    expect([...(await mobileAppEntities('http://ha.test', { Authorization: 'Bearer t' }))]).toEqual(['sensor.iphone_battery_level', 'sensor.iphone_battery_state']);
    expect(JSON.parse(calls[0].body!).template).toMatch(/integration_entities\('mobile_app'\)/);

    mockFetch([{ method: 'POST', match: 'http://ha.test/api/template', respond: () => new Response('nope', { status: 401 }) }]);
    expect((await mobileAppEntities('http://ha.test', {})).size).toBe(0);
  });

  it('can be ignored by the name the owner uses, even after the lock reconnects', () => {
    const night = new Date('2026-12-02T23:30:00Z');
    const remotes = (last_changed: string) =>
      haFindings(
        [{ ...st('lock.ratgdo32_b1e6a4_lock_remotes', 'unlocked', 0, { friendly_name: 'Garage Door Lock remotes' }), last_changed }],
        'UTC',
        { baselined: true },
        night,
      ).findings[0];
    // The pattern the chat agent really saved on 2026-12-08, which never matched the id.
    const ignore = { id: 'i2', agent: 'all' as const, pattern: 'night:*garage*remote*:*', reason: '', createdAt: '' };
    for (const f of [remotes('2026-12-02T19:30:00Z'), remotes('2026-12-02T21:00:00Z')]) {
      expect(findIgnore([ignore], 'ha-experiment', [f.id, f.title])).toBeUndefined();
      expect(findIgnore([ignore], 'ha-experiment', [f.id, f.title, ...f.aliases!])).toBe(ignore);
    }
  });

  it('does not report a weather service that drops out', () => {
    const r = haFindings([st('weather.nws', 'unavailable'), st('sensor.x', 'unavailable')], 'UTC', { baselined: true }, now);
    expect(r.findings.map((f) => f.id)).toEqual(['unavailable:sensor.x']);
  });

  it('does not flag an unlocked door during the day', () => {
    expect(haFindings([st('lock.front', 'unlocked', 3)], 'UTC', { baselined: true }, now).findings).toEqual([]);
  });

  it('finds Home Assistant from the MCP URL when HOME_ASSISTANT_URL is not set', () => {
    vi.stubEnv('HOME_ASSISTANT_URL', '');
    vi.stubEnv('HOME_ASSISTANT_MCP_URL', 'http://192.168.1.50:8123/mcp_server/sse');
    expect(haBaseUrl()).toBe('http://192.168.1.50:8123');
  });
});
