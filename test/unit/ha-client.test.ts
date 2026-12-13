import { describe, expect, it, vi } from 'vitest';
import { HaClient, HaPolicyError, haAutomationConfig } from '../../src/integrations/home-assistant/client';
import { wsUrl } from '../../src/integrations/home-assistant/ws';
import { json, mockFetch } from '../helpers/fetch-mock';

const policy = { owner: 'recirc', calendars: ['calendar.recirc_preheat'], services: ['input_boolean.turn_on'] };
const client = (ws = vi.fn(async () => null)) => new HaClient('http://ha.test:8123', 'ha-token', policy, ws);

describe('HaClient policy', () => {
  it('refuses calendars and services outside the policy without any request', async () => {
    const calls = mockFetch([]);
    const c = client();
    await expect(c.createCalendarEvent('calendar.family', { summary: 'x', start: 'a', end: 'b' })).rejects.toThrow(HaPolicyError);
    await expect(c.deleteCalendarEvent('calendar.family', 'uid')).rejects.toThrow(HaPolicyError);
    await expect(c.callService('button.press', ['button.navien_hot_button'])).rejects.toThrow(/may not call button.press/);
    await expect(c.callService('input_boolean.turn_on', [])).rejects.toThrow(/explicit entity/);
    await expect(c.getState('../config')).rejects.toThrow(/Not an entity id/);
    expect(calls).toHaveLength(0);
  });

  it('creates calendar events through the calendar.create_event service with the token', async () => {
    const calls = mockFetch([{ method: 'POST', match: 'http://ha.test:8123/api/services/calendar/create_event', respond: () => json([]) }]);
    await client().createCalendarEvent('calendar.recirc_preheat', {
      summary: 'Preheat hot water',
      description: '[learned:recirc]',
      start: '2026-12-27T06:10:00-07:00',
      end: '2026-12-27T06:45:00-07:00',
    });
    expect(calls[0].headers.authorization).toBe('Bearer ha-token');
    expect(JSON.parse(calls[0].body!)).toEqual({
      entity_id: 'calendar.recirc_preheat',
      summary: 'Preheat hot water',
      description: '[learned:recirc]',
      start_date_time: '2026-12-27T06:10:00-07:00',
      end_date_time: '2026-12-27T06:45:00-07:00',
    });
  });

  it('deletes calendar events over the websocket', async () => {
    const ws = vi.fn(async () => null);
    await client(ws).deleteCalendarEvent('calendar.recirc_preheat', 'abc');
    expect(ws).toHaveBeenCalledWith('http://ha.test:8123', 'ha-token', { type: 'calendar/event/delete', entity_id: 'calendar.recirc_preheat', uid: 'abc' });
  });

  it('returns null for a missing entity and maps history by entity', async () => {
    mockFetch([
      { match: 'http://ha.test:8123/api/states/automation.none', respond: () => json({ message: 'Entity not found.' }, 404) },
      {
        match: /\/api\/history\/period\//,
        respond: () => json([[{ entity_id: 'binary_sensor.a', state: 'on', last_changed: 't1' }, { state: 'off', last_changed: 't2' }]]),
      },
    ]);
    const c = client();
    expect(await c.getState('automation.none')).toBeNull();
    expect(await c.history(['binary_sensor.a'], new Date('2026-12-26T00:00:00Z'), new Date('2026-12-27T00:00:00Z'))).toEqual({
      'binary_sensor.a': [{ state: 'on', last_changed: 't1' }, { state: 'off', last_changed: 't2' }],
    });
  });
});

describe('config', () => {
  it('needs its own token; the URL falls back to the experiment one', () => {
    expect(haAutomationConfig({ HOME_ASSISTANT_URL: 'http://ha:8123', HOME_ASSISTANT_ACCESS_TOKEN: 'admin' })).toBeNull();
    const saved = process.env.HOME_ASSISTANT_URL;
    process.env.HOME_ASSISTANT_URL = 'http://ha:8123/';
    try {
      expect(haAutomationConfig({ HA_AUTOMATION_TOKEN: 't' })).toEqual({ baseUrl: 'http://ha:8123', token: 't' });
    } finally {
      if (saved === undefined) delete process.env.HOME_ASSISTANT_URL;
      else process.env.HOME_ASSISTANT_URL = saved;
    }
    expect(haAutomationConfig({ HA_AUTOMATION_TOKEN: 't', HA_AUTOMATION_URL: 'https://ha.example/' })).toEqual({ baseUrl: 'https://ha.example', token: 't' });
  });

  it('builds the websocket URL', () => {
    expect(wsUrl('http://ha.test:8123')).toBe('ws://ha.test:8123/api/websocket');
    expect(wsUrl('https://ha.example/x?y=1')).toBe('wss://ha.example/api/websocket');
  });
});
