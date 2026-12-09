// Targeted regression test for a production bug: the agent used to request
// a WebSocket subprotocol it then required the server to echo. Cloudflare's
// own Durable Object WebSocket examples never echo one back — confirmed by
// searching their current docs, not assumed — and the `ws` client library
// hard-errors ("Server sent no subprotocol") any handshake where the
// client offered one and the server's 101 didn't pick one, before the
// agent's own onOpen() ever runs. The fix was to stop asking for one at
// all; agent.ready/gateway.ready's protocol_version is the real check.
//
// This constructs the 101 response by hand with raw http/crypto rather
// than through the `ws` library's own server, specifically so the
// response is guaranteed to have NO Sec-WebSocket-Protocol header at all —
// exactly byte-for-byte what the real TunnelGateway sends on the wire.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { TunnelAgent, Connection, Target, parseTarget } from '../src/commands/tunnels.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

test('a bare 101 response (no Sec-WebSocket-Protocol) completes the handshake cleanly end to end', { timeout: 10000 }, async () => {
  let rawSocket = null;
  let serverSawMessage = null;
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    rawSocket = socket;
    assert.equal(req.headers['sec-websocket-protocol'], undefined, 'sanity check: the agent must not be offering a subprotocol either');
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Minimal RFC 6455 client-frame unmask, just enough to read one
      // small text frame (agent.ready easily fits the 7-bit length form).
      if (buf.length < 6 || serverSawMessage !== null) return;
      const len = buf[1] & 0x7f;
      if (buf.length < 6 + len) return;
      const mask = buf.subarray(2, 6);
      const payload = Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4]));
      try {
        serverSawMessage = JSON.parse(payload.toString('utf8'));
      } catch {
        /* not the frame we're looking for yet */
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const agent = new TunnelAgent({ apiBase: 'http://unused.invalid', token: 'cbtn_unused', target: new Target(parseTarget('8080')), log: () => {}, onState: () => {} });
  const conn = new Connection(agent, { wsUrl: `ws://127.0.0.1:${port}/`, ticket: 'irrelevant' });
  const runPromise = conn.run();

  const deadline = Date.now() + 3000;
  while (serverSawMessage === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));

  assert.ok(serverSawMessage, 'the agent should have completed the handshake and sent agent.ready');
  assert.equal(serverSawMessage.t, 'agent.ready');
  assert.equal(conn.ws.protocol, '', 'no subprotocol should have been negotiated on either side');

  rawSocket?.destroy();
  await Promise.race([runPromise, new Promise((r) => setTimeout(r, 500))]);
  await new Promise((resolve) => server.close(resolve));
});
