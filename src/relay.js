// 临时调试通道：WebSocket <-> 固定目标 TCP 的桥。
// 仅用于让 PC 上的 ssh（ProxyCommand）在直连线路不稳时，经 Cloudflare 边缘连回服务器 22/8443。
// 用法：wss://<worker>/relay?token=<RELAY_TOKEN_SECRET>&port=22
// 口令从 Worker Secret 读取（RELAY_TOKEN_SECRET；旧变量名 RELAY_TOKEN 兼容保留，迁移后可删）
import { connect } from 'cloudflare:sockets';

const RELAY_HOST = '198.44.13.92';
const RELAY_PORTS = [22, 8443];

export async function handleRelay(request, env, url) {
  const expected = String((env && (env.RELAY_TOKEN_SECRET || env.RELAY_TOKEN)) || '').trim();
  const token = url.searchParams.get('token') || '';
  if (!expected || token !== expected) return new Response('forbidden', { status: 403 });
  const upgrade = String(request.headers.get('Upgrade') || '').toLowerCase();
  if (upgrade !== 'websocket') return new Response('upgrade required', { status: 426 });
  const port = Number(url.searchParams.get('port') || 22);
  if (!RELAY_PORTS.includes(port)) return new Response('bad port', { status: 400 });

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  let socket;
  try {
    socket = connect({ hostname: RELAY_HOST, port });
  } catch (err) {
    try { server.close(1011, 'connect failed'); } catch (e) { /* ignore */ }
    return new Response(null, { status: 101, webSocket: client });
  }

  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    try { server.close(1000, 'closed'); } catch (e) { /* ignore */ }
    try { writer.close(); } catch (e) { /* ignore */ }
    try { socket.close(); } catch (e) { /* ignore */ }
  };

  (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) server.send(value);
      }
    } catch (err) { /* ignore */ }
    closeAll();
  })();

  server.addEventListener('message', (event) => {
    if (closed) return;
    const data = event.data;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
    writer.write(bytes).catch(() => closeAll());
  });
  server.addEventListener('close', closeAll);
  server.addEventListener('error', closeAll);

  return new Response(null, { status: 101, webSocket: client });
}
