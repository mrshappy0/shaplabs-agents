/**
 * One-shot Home Assistant WebSocket command: connect, authenticate, send one
 * command, wait for its result, close. Only for what the REST API can't do
 * (deleting a calendar event). Node 22's global WebSocket, no dependency.
 */

export type WsCommand = (baseUrl: string, token: string, command: Record<string, unknown>) => Promise<unknown>;

interface HaWsMessage {
  type: string;
  id?: number;
  success?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
  message?: string;
}

export function wsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/api/websocket';
  u.search = '';
  return u.toString();
}

export const haWsCommand: WsCommand = (baseUrl, token, command) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(baseUrl));
    const host = new URL(baseUrl).host;
    const timer = setTimeout(() => finish(new Error(`${host} websocket timed out`)), 15_000);
    let done = false;
    const finish = (err: Error | null, value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      if (err) reject(err);
      else resolve(value);
    };
    ws.addEventListener('error', () => finish(new Error(`${host} websocket error`)));
    ws.addEventListener('close', () => finish(new Error(`${host} websocket closed early`)));
    ws.addEventListener('message', (ev: MessageEvent) => {
      let msg: HaWsMessage;
      try {
        msg = JSON.parse(String(ev.data)) as HaWsMessage;
      } catch {
        return finish(new Error(`${host} sent invalid JSON`));
      }
      if (msg.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      else if (msg.type === 'auth_invalid') finish(new Error(`${host} rejected the token`));
      else if (msg.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, ...command }));
      else if (msg.type === 'result' && msg.id === 1) {
        if (msg.success) finish(null, msg.result);
        else finish(new Error(`${host}: ${msg.error?.code ?? 'error'} ${msg.error?.message ?? ''}`.trim()));
      }
    });
  });
