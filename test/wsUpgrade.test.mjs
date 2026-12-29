// Targeted test for WebSocket pass-through: a request.start carrying
// upgrade: true, forwarded by the agent as a real WebSocket handshake
// against the local service, with FRAME_WS_TEXT/FRAME_WS_BINARY relayed
// both ways and a clean close propagating in either direction.
//
// The gateway side (TunnelGateway.ts, which pairs the visitor's own
// WebSocketPair and does the mirror-image relay) can't be exercised here —
// nothing outside a real Durable Object can run it. This covers exactly
// the half that can be: the agent's own request.start -> local WS
// handshake -> frame relay -> stream.close round trip, with a minimal
// hand-written gateway standing in for everything upstream of that
// boundary. Connection is driven directly rather than through
// TunnelAgent.run()'s full session/ticket HTTP flow, the same way
// bareUpgrade.test.mjs does for its own narrower handshake concern — that
// flow is already covered by tunnels.test.mjs and isn't what this file is
// about.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { TunnelAgent, Connection, Target, parseTarget, PROTOCOL_VERSION, FRAME_WS_TEXT, FRAME_WS_BINARY, LIMITS } from '../src/commands/tunnels.mjs';

async function waitFor(fn, ms = 3000, what = 'condition') {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Stands in for code-server or any other local service that accepts a
// WebSocket on some path.
class LocalWsServer {
  // requireProtocol: stands in for a local service like ttyd that only
  // engages once a specific subprotocol is negotiated — every other test
  // in this file omits it, leaving today's default (no protocol handling
  // at all) exactly as it was.
  constructor({ requireProtocol } = {}) {
    this.received = [];
    this.sockets = [];
    this.negotiatedProtocols = [];
    this.requireProtocol = requireProtocol;
  }
  async listen() {
    this.http = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer(
      this.requireProtocol
        ? { noServer: true, handleProtocols: (protocols) => (protocols.has(this.requireProtocol) ? this.requireProtocol : false) }
        : { noServer: true },
    );
    this.http.on('upgrade', (req, socket, head) => {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws);
        this.negotiatedProtocols.push(ws.protocol);
        ws.on('message', (data, isBinary) => this.received.push({ data, isBinary }));
      });
    });
    await new Promise((resolve) => this.http.listen(0, '127.0.0.1', resolve));
    this.port = this.http.address().port;
    return this;
  }
  async close() {
    for (const ws of this.sockets) ws.terminate();
    this.wss.close();
    await new Promise((resolve) => this.http.close(resolve));
  }
}

// A minimal stand-in for the gateway side of one WS-mode stream: completes
// the agent.ready/gateway.ready handshake, then lets a test drive
// request.start/binary frames/stream.close and observe what comes back —
// just enough plumbing for this file's concern, not the full MockGateway
// in tunnels.test.mjs (ticket replay, rejection counting, ...), which this
// doesn't need.
class MiniGateway {
  constructor() {
    this.messages = [];
    this.frames = []; // { kind, sid, payload }
    this.ws = null;
  }
  async listen() {
    this.http = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, socket, head) => this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws)));
    await new Promise((resolve) => this.http.listen(0, '127.0.0.1', resolve));
    this.port = this.http.address().port;
    return this;
  }
  onConnection(ws) {
    this.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.frames.push({ kind: data[0], sid: data.readUInt32BE(1), payload: data.subarray(5) });
        return;
      }
      const msg = JSON.parse(data.toString('utf8'));
      this.messages.push(msg);
      if (msg.t === 'agent.ready') {
        ws.send(JSON.stringify({ t: 'gateway.ready', protocol_version: PROTOCOL_VERSION, limits: { recv_window: 256 * 1024 } }));
      }
    });
  }
  sendJson(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  sendBinary(kind, sid, payload) {
    const buf = Buffer.allocUnsafe(5 + payload.length);
    buf[0] = kind;
    buf.writeUInt32BE(sid, 1);
    Buffer.from(payload).copy(buf, 5);
    this.ws.send(buf, { binary: true });
  }
  waitForMessage(predicate, ms) {
    return waitFor(() => this.messages.find(predicate), ms, 'a matching message');
  }
  waitForFrame(predicate, ms) {
    return waitFor(() => this.frames.find(predicate), ms, 'a matching frame');
  }
  async close() {
    this.ws?.terminate();
    this.wss.close();
    await new Promise((resolve) => this.http.close(resolve));
  }
}

async function connected(localPort, fn) {
  const gw = await new MiniGateway().listen();
  const agent = new TunnelAgent({ apiBase: 'http://unused.invalid', token: 'cbtn_unused', target: new Target(parseTarget(String(localPort))), log: () => {}, onState: () => {} });
  const conn = new Connection(agent, { wsUrl: `ws://127.0.0.1:${gw.port}/`, ticket: 'irrelevant' });
  const runPromise = conn.run();
  await waitFor(() => gw.messages.some((m) => m.t === 'agent.ready'), 3000, 'agent.ready');
  await waitFor(() => conn.ready, 3000, 'connection ready');
  try {
    await fn(gw, conn);
  } finally {
    try {
      conn.ws?.terminate();
    } catch {
      /* already gone */
    }
    await Promise.race([runPromise, new Promise((r) => setTimeout(r, 500))]);
    await gw.close();
  }
}

test('a visitor WebSocket upgrade is relayed to the local service and back, both ways, with a clean close', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw) => {
      const sid = 7;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });

      const start = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid);
      assert.equal(start.status, 101, 'local service accepted the upgrade, so the agent should report 101');
      assert.deepEqual(start.headers, [], 'no headers on an upgrade response — see upgradeToWebSocket/openWebSocket');

      // visitor -> local, relayed by the agent
      gw.sendBinary(FRAME_WS_TEXT, sid, Buffer.from('hello from visitor'));
      await waitFor(() => local.received.length > 0, 3000, 'local service received the relayed message');
      assert.equal(local.received[0].data.toString('utf8'), 'hello from visitor');
      assert.equal(local.received[0].isBinary, false);

      // local -> visitor, relayed by the agent
      await waitFor(() => local.sockets.length > 0, 3000, 'local WS accepted');
      local.sockets[0].send(Buffer.from([1, 2, 3, 4]), { binary: true });
      const f = await gw.waitForFrame((fr) => fr.sid === sid, 3000);
      assert.equal(f.kind, FRAME_WS_BINARY);
      assert.deepEqual([...f.payload], [1, 2, 3, 4]);

      // local service closes cleanly -> the agent reports stream.close, not stream.error
      local.sockets[0].close(1000, 'bye');
      const closeMsg = await gw.waitForMessage((m) => m.t === 'stream.close' && m.sid === sid, 3000);
      assert.equal(closeMsg.code, 1000);
    });
  } finally {
    await local.close();
  }
});

test('request.end for an upgrade stream (the handshake request itself has no body) does not crash the agent', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw, conn) => {
      const sid = 31;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      // A real gateway sends request.end right behind request.start for a
      // bodyless request — which every real-world upgrade handshake is.
      // open() routes an upgrade stream to openWebSocket() instead of the
      // this.req = req path (see the constructor's comment on localWs), so
      // onRequestEnd used to call this.req.end() on a null this.req here
      // and take the whole agent process down with an uncaught TypeError —
      // this is what "it closes once code-server finished loading" turned
      // out to be: the very first upgrade any tunnel ever relayed crashed
      // it outright, no race or load required.
      gw.sendJson({ t: 'request.end', sid });

      const start = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid, 3000);
      assert.equal(start.status, 101, 'the upgrade still completes normally after request.end');
      assert.equal(conn.ws.readyState, WebSocket.OPEN, "the agent's connection to the gateway must survive request.end on an upgrade stream");

      // and the stream itself still works, both ways, afterward
      gw.sendBinary(FRAME_WS_TEXT, sid, Buffer.from('still alive'));
      await waitFor(() => local.received.length > 0, 3000, 'local service received the relayed message');
      assert.equal(local.received[0].data.toString('utf8'), 'still alive');
    });
  } finally {
    await local.close();
  }
});

test('the agent closes the local WebSocket when the gateway reports the visitor left', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw) => {
      const sid = 9;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid);
      await waitFor(() => local.sockets.length > 0, 3000, 'local WS accepted');

      const closedCode = new Promise((resolve) => local.sockets[0].on('close', (code) => resolve(code)));
      gw.sendJson({ t: 'stream.close', sid, code: 4000, reason: 'visitor left' });
      assert.equal(await closedCode, 4000);
    });
  } finally {
    await local.close();
  }
});

test('a WS message well over the old HTTP-mode frame cap, but under maxWsMessageBytes, still gets through both ways', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw) => {
      const sid = 13;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid);
      await waitFor(() => local.sockets.length > 0, 3000, 'local WS accepted');

      // 1 MiB — comfortably over the old 256 KiB maxFramePayload cap this
      // used to be checked against for WS frames too, comfortably under
      // maxWsMessageBytes (8 MiB). This is the actual regression case: a
      // real app's protocol message this size used to take the whole
      // tunnel down, not just fail cleanly.
      const big = Buffer.alloc(1024 * 1024, 0x5a);
      gw.sendBinary(FRAME_WS_BINARY, sid, big);
      await waitFor(() => local.received.length > 0, 5000, 'local service received the large message');
      assert.equal(local.received[0].data.length, big.length);
      assert.ok(big.equals(local.received[0].data));

      local.sockets[0].send(big, { binary: true });
      const f = await gw.waitForFrame((fr) => fr.sid === sid, 5000);
      assert.equal(f.payload.length, big.length);
      assert.ok(big.equals(Buffer.from(f.payload)));
    });
  } finally {
    await local.close();
  }
});

test('a WS message over maxWsMessageBytes fails only that stream, not the whole agent connection', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw, conn) => {
      const sidA = 21;
      gw.sendJson({ t: 'request.start', sid: sidA, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sidA);
      await waitFor(() => local.sockets.length > 0, 3000, 'local WS accepted');

      const tooBig = Buffer.alloc(LIMITS.maxWsMessageBytes + 1, 0x01);
      local.sockets[0].send(tooBig, { binary: true });

      const err = await gw.waitForMessage((m) => m.t === 'stream.error' && m.sid === sidA, 5000);
      assert.equal(err.code, 'message_too_large');
      // The agent's own connection to the (mock) gateway must still be
      // alive and usable — this is the actual regression: it used to take
      // the whole connection down, which looked like "another agent
      // connected and replaced this session" once the agent reconnected.
      assert.equal(conn.ws.readyState, WebSocket.OPEN, "the agent's connection to the gateway must survive one oversized WS message");

      const sidB = 22;
      gw.sendJson({ t: 'request.start', sid: sidB, method: 'GET', path: '/ws2', headers: [['host', 'x']], has_body: false, upgrade: true });
      const start2 = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sidB, 3000);
      assert.equal(start2.status, 101, 'a second, unrelated stream opens normally on the same still-alive connection');
    });
  } finally {
    await local.close();
  }
});

test('the local service declining the upgrade is relayed as an ordinary (non-101) response', { timeout: 10000 }, async () => {
  const local = http.createServer((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('nope');
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  const localPort = local.address().port;
  try {
    await connected(localPort, async (gw) => {
      const sid = 11;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      const start = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid);
      assert.equal(start.status, 403);
      await gw.waitForMessage((m) => m.t === 'response.end' && m.sid === sid);
    });
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
});

test('the visitor\'s requested subprotocol is re-requested against the local service — a ttyd-shaped local service that requires one', { timeout: 10000 }, async () => {
  // Stands in for ttyd specifically: confirmed against a real local ttyd
  // instance that without this, the handshake still completes (101) but
  // the service never streams anything afterward — which is exactly what
  // handleProtocols returning false here would otherwise produce (a
  // rejected upgrade), making this the regression guard for that failure
  // mode, not just a "does it still connect" smoke test.
  const local = await new LocalWsServer({ requireProtocol: 'tty' }).listen();
  try {
    await connected(local.port, async (gw) => {
      const sid = 41;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x'], ['sec-websocket-protocol', 'tty']], has_body: false, upgrade: true });
      const start = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid, 3000);
      assert.equal(start.status, 101, 'the local service only accepts when "tty" is actually offered — 101 here means it was');
      await waitFor(() => local.negotiatedProtocols.length > 0, 3000, 'local WS accepted');
      assert.equal(local.negotiatedProtocols[0], 'tty');

      // and data actually flows — the symptom this fixes wasn't a failed
      // handshake, it was a silent one
      gw.sendBinary(FRAME_WS_BINARY, sid, Buffer.from([1, 2, 3]));
      await waitFor(() => local.received.length > 0, 3000, 'local service received the relayed message');
    });
  } finally {
    await local.close();
  }
});

test('a visitor request with no subprotocol at all (VS Code Server\'s own shape) is unaffected — no protocol is requested either', { timeout: 10000 }, async () => {
  const local = await new LocalWsServer().listen();
  try {
    await connected(local.port, async (gw) => {
      const sid = 42;
      gw.sendJson({ t: 'request.start', sid, method: 'GET', path: '/ws', headers: [['host', 'x']], has_body: false, upgrade: true });
      const start = await gw.waitForMessage((m) => m.t === 'response.start' && m.sid === sid, 3000);
      assert.equal(start.status, 101);
      await waitFor(() => local.negotiatedProtocols.length > 0, 3000, 'local WS accepted');
      assert.equal(local.negotiatedProtocols[0], '', 'nothing was offered, so nothing should be negotiated');
    });
  } finally {
    await local.close();
  }
});
