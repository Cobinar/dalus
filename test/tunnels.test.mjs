// test/tunnels.test.mjs — run with:  npm test
//
// The agent is exercised against MockGateway below: an executable reference for
// the GATEWAY side of tunnel protocol v1 (spec: header of src/commands/tunnels.mjs),
// including its own credit-based flow control. It is not Cloudflare. It proves
// the agent obeys the protocol; the Durable Object still has to be built and
// tested against the same rules.
//
//   TUNNEL_TEST_MIB=1024 npm test    → scales the large-transfer test (default 256)

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { PassThrough, Readable, pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  TunnelAgent,
  Target,
  parseTarget,
  parseTunnelArgs,
  normalizeApiBase,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
  validateRequestStart,
  computeBackoff,
  PROTOCOL_VERSION,
  SUBPROTOCOL,
  SESSION_PATH,
  FRAME_REQUEST_DATA,
  FRAME_RESPONSE_DATA,
  LIMITS,
} from '../src/commands/tunnels.mjs';

const MiB = 1024 * 1024;
const TOKEN = 'cbt_test_0123456789abcdefghijklmnopqrstuvwxyzABCDEF';
const BIN = fileURLToPath(new URL('../bin/dalus.mjs', import.meta.url));

// ─── helpers ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function waitFor(fn, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

async function readAll(readable) {
  const chunks = [];
  for await (const c of readable) chunks.push(c);
  return Buffer.concat(chunks);
}

class Deferred {
  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

/** Deterministic-ish incompressible byte source that hashes what it produces. */
function makeSource(total, hash) {
  const block = crypto.randomBytes(MiB);
  let produced = 0;
  return new Readable({
    highWaterMark: 64 * 1024,
    read() {
      if (produced >= total) return this.push(null);
      const n = Math.min(65536, total - produced);
      const off = produced % (block.length - 65536);
      const chunk = Buffer.from(block.subarray(off, off + n));
      if (n >= 4) chunk.writeUInt32BE((produced / 65536) >>> 0, 0);
      hash.update(chunk);
      produced += n;
      this.push(chunk);
    },
  });
}

// ─── mock gateway (reference implementation of the gateway side) ─────────────

const STATUS_FOR = {
  local_unavailable: 502,
  local_tls_error: 502,
  local_error: 502,
  local_timeout: 504,
  request_too_large: 413,
  too_many_streams: 429,
  bad_request: 400,
  headers_too_large: 431,
  unsupported_method: 405,
  unsupported_upgrade: 501,
  flow_control_error: 502,
  protocol_error: 502,
};

class VisitorStream {
  constructor(gw, conn, sid) {
    this.gw = gw;
    this.conn = conn;
    this.sid = sid;
    this.sendCredit = conn.agentReady.recv_window; // agent's request-body window
    this.waiters = [];
    this.sentBytes = 0;
    this.recvCredit = gw.recvWindow; // our response-body window
    this.consumedPending = 0;
    this.closed = false;
    this.started = false;
    this.violations = [];
    this.responded = new Deferred();
    this.body = new PassThrough({ highWaterMark: 64 * 1024 });
    this.body.on('error', () => {});
    this.source = null;
  }

  acquire(max) {
    if (this.closed) return Promise.reject(new Error('closed'));
    if (this.sendCredit > 0) {
      const n = Math.min(max, this.sendCredit);
      this.sendCredit -= n;
      return Promise.resolve(n);
    }
    return new Promise((resolve, reject) => this.waiters.push({ max, resolve, reject }));
  }

  onWindow(bytes) {
    this.sendCredit += bytes;
    while (this.waiters.length > 0 && this.sendCredit > 0) {
      const w = this.waiters.shift();
      const n = Math.min(w.max, this.sendCredit);
      this.sendCredit -= n;
      w.resolve(n);
    }
  }

  async pumpRequest(body) {
    try {
      if (body != null) {
        this.source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
        for await (const chunk of this.source) {
          for (let off = 0; off < chunk.length; ) {
            const n = await this.acquire(Math.min(65536, chunk.length - off));
            await this.conn.sendData(FRAME_REQUEST_DATA, this.sid, chunk.subarray(off, off + n));
            this.sentBytes += n;
            off += n;
          }
        }
      }
      if (!this.closed) this.conn.sendJson({ t: 'request.end', sid: this.sid });
    } catch {
      /* stream closed while sending */
    }
  }

  onResponseStart(msg) {
    this.started = true;
    this.responded.resolve({ status: msg.status, headers: msg.headers, body: this.body });
  }

  onResponseData(chunk) {
    if (this.closed) return;
    if (chunk.length > this.recvCredit) this.violations.push('response data exceeded the window');
    this.recvCredit -= chunk.length;
    const copy = Buffer.from(chunk);
    // Credit goes back only once the visitor-facing stream has taken the bytes.
    this.body.write(copy, (err) => {
      if (err || this.closed) return;
      this.consumedPending += copy.length;
      if (this.consumedPending >= this.gw.recvWindow / 4) {
        this.conn.sendJson({ t: 'stream.window', sid: this.sid, bytes: this.consumedPending });
        this.recvCredit += this.consumedPending;
        this.consumedPending = 0;
      }
    });
  }

  onResponseEnd() {
    this.finish();
    this.body.end();
  }

  onStreamError(msg) {
    this.errorCode = msg.code;
    if (!this.started) {
      this.started = true;
      this.responded.resolve({
        status: STATUS_FOR[msg.code] || 502,
        headers: [['x-tunnel-error', msg.code]],
        body: Readable.from([Buffer.from(String(msg.code))]),
        errorCode: msg.code,
      });
    } else {
      this.body.destroy(new Error(`stream error: ${msg.code}`));
    }
    this.finish();
  }

  onDisconnect() {
    if (this.closed) return;
    if (!this.started) {
      this.started = true;
      this.responded.resolve({ status: 502, headers: [['x-tunnel-error', 'agent_disconnected']], body: Readable.from([Buffer.from('agent_disconnected')]), errorCode: 'agent_disconnected' });
    } else {
      this.body.destroy(new Error('agent disconnected'));
    }
    this.finish();
  }

  /** The visitor went away. */
  abort() {
    if (this.closed) return;
    this.conn.sendJson({ t: 'stream.error', sid: this.sid, code: 'cancelled' });
    if (!this.started) {
      this.started = true;
      this.responded.resolve({ status: 499, headers: [], body: Readable.from([]), errorCode: 'cancelled' });
    }
    this.body.destroy();
    this.finish();
  }

  finish() {
    this.closed = true;
    if (this.source && typeof this.source.destroy === 'function') this.source.destroy();
    for (const w of this.waiters.splice(0)) w.reject(new Error('closed'));
    this.conn.streams.delete(this.sid);
  }
}

class MockGateway {
  constructor({ token = TOKEN, recvWindow = 256 * 1024, limits = {}, autoPong = true } = {}) {
    this.token = token;
    this.recvWindow = recvWindow;
    this.limits = limits;
    this.autoPong = autoPong;
    this.tickets = new Map();
    this.issued = 0;
    this.sessionRequests = 0;
    this.sessionOverride = null;
    this.connections = 0;
    this.upgradeRejections = 0;
    this.ticketReplays = 0;
    this.closeCodes = [];
    this.messages = [];
    this.upgradeUrls = [];
    this.upgradeHeaders = [];
    this.conn = null;
    this.nextSid = 1;
    this.readyVersion = PROTOCOL_VERSION;
    this.rejectUpgrades = 0;
    this.suppressReady = false;
  }

  async listen() {
    this.http = http.createServer((req, res) => this.onHttp(req, res));
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 1 << 20,
      autoPong: this.autoPong,
      handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
    this.http.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
    await new Promise((resolve) => this.http.listen(0, '127.0.0.1', resolve));
    this.port = this.http.address().port;
    this.apiBase = `http://127.0.0.1:${this.port}`;
    return this;
  }

  onHttp(req, res) {
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== SESSION_PATH) return json(404, { error: 'not found' });
    this.sessionRequests++;
    if (req.headers.authorization !== `Bearer ${this.token}`) return json(401, { error: 'invalid token' });
    if (this.sessionOverride) {
      const o = this.sessionOverride();
      if (o) return json(o.status, o.body ?? { error: 'forced' }, o.headers);
    }
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { used: false, expires: Date.now() + 30_000 });
    this.issued++;
    json(200, {
      tunnelId: 'tun_test1',
      sessionId: `ses_${this.issued}`,
      hostname: 't1.tunnel.test/marc/cobn', // path-shaped, matching the real server's tunnels.<base>/<username>/<name> address
      ticket,
      wsUrl: `ws://127.0.0.1:${this.port}/v1/tunnels/connect`,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
  }

  onUpgrade(req, socket, head) {
    this.upgradeUrls.push(req.url);
    this.upgradeHeaders.push(req.headers);
    if (this.rejectUpgrades > 0) {
      this.rejectUpgrades--;
      this.upgradeRejections++;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const entry = m && this.tickets.get(m[1]);
    if (!entry || entry.used || entry.expires < Date.now()) {
      if (entry && entry.used) this.ticketReplays++;
      this.upgradeRejections++;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    entry.used = true; // single use
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
  }

  onConnection(ws) {
    if (this.conn) this.conn.ws.close(4003, 'replaced');
    const conn = {
      ws,
      ready: false,
      agentReady: null,
      streams: new Map(),
      sendJson: (obj) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(obj));
      },
      sendData: (kind, sid, chunk) =>
        new Promise((resolve, reject) => {
          if (ws.readyState !== 1) return reject(new Error('closed'));
          const frame = Buffer.allocUnsafe(5 + chunk.length);
          frame[0] = kind;
          frame.writeUInt32BE(sid, 1);
          chunk.copy(frame, 5);
          ws.send(frame, { binary: true }, (err) => (err ? reject(err) : resolve()));
        }),
    };
    this.conn = conn;
    this.connections++;
    ws.on('message', (data, isBinary) => this.onMessage(conn, data, isBinary));
    ws.on('close', (code) => {
      this.closeCodes.push(code);
      if (this.conn === conn) this.conn = null;
      for (const vs of [...conn.streams.values()]) vs.onDisconnect();
    });
    ws.on('error', () => {});
  }

  onMessage(conn, data, isBinary) {
    if (isBinary) {
      const vs = conn.streams.get(data.readUInt32BE(1));
      if (vs && data[0] === FRAME_RESPONSE_DATA) vs.onResponseData(data.subarray(5));
      return;
    }
    const msg = JSON.parse(data.toString('utf8'));
    this.messages.push(msg);
    const vs = conn.streams.get(msg.sid);
    switch (msg.t) {
      case 'agent.ready':
        conn.agentReady = msg;
        if (this.suppressReady) break;
        conn.sendJson({ t: 'gateway.ready', protocol_version: this.readyVersion, limits: { recv_window: this.recvWindow, ...this.limits } });
        conn.ready = true;
        break;
      case 'response.start':
        if (vs) vs.onResponseStart(msg);
        break;
      case 'response.end':
        if (vs) vs.onResponseEnd();
        break;
      case 'stream.error':
        if (vs) vs.onStreamError(msg);
        break;
      case 'stream.window':
        if (vs) vs.onWindow(msg.bytes);
        break;
      case 'agent.shutdown':
        conn.shutdownReceived = true;
        break;
    }
  }

  /** Simulates a visitor request arriving at the public hostname. */
  request({ method = 'GET', path: urlPath = '/', headers = {}, body = null } = {}) {
    const conn = this.conn;
    assert.ok(conn && conn.ready, 'agent is not connected');
    const sid = this.nextSid++;
    const vs = new VisitorStream(this, conn, sid);
    conn.streams.set(sid, vs);
    const pairs = Object.entries({ host: 't1.tunnel.test', ...headers }).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
    conn.sendJson({ t: 'request.start', sid, method, path: urlPath, headers: pairs, has_body: body != null });
    vs.pumpRequest(body);
    return { sid, stream: vs, response: vs.responded.promise, abort: () => vs.abort() };
  }

  dropConnection() {
    if (this.conn) this.conn.ws.terminate();
  }

  closeAgent(code, reason) {
    if (this.conn) this.conn.ws.close(code, reason);
  }

  rawJson(obj) {
    this.conn.ws.send(JSON.stringify(obj));
  }

  rawBinary(buf) {
    this.conn.ws.send(buf, { binary: true });
  }

  async close() {
    for (const c of this.wss ? this.wss.clients : []) c.terminate();
    this.wss.close();
    if (this.http.closeAllConnections) this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }
}

async function visit(gw, opts) {
  const r = gw.request(opts);
  const resp = await r.response;
  const body = await readAll(resp.body);
  const headers = {};
  for (const [k, v] of resp.headers) (headers[k.toLowerCase()] ??= []).push(v);
  return { status: resp.status, headers, rawHeaders: resp.headers, body, errorCode: resp.errorCode };
}

// ─── local target used by the integration tests ──────────────────────────────

function routes(state = {}) {
  state.release = state.release || new Deferred();
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    switch (url.pathname) {
      case '/created':
        res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/']);
        res.setHeader('X-Multi', ['1', '2']);
        res.writeHead(201);
        return res.end('made');
      case '/missing':
        res.writeHead(404);
        return res.end('nope');
      case '/nocontent':
        res.writeHead(204);
        return res.end();
      case '/head':
        res.writeHead(200, { 'content-length': '5' });
        return res.end(req.method === 'HEAD' ? undefined : 'hello');
      case '/redirect':
        res.writeHead(302, { location: '/elsewhere' });
        return res.end();
      case '/stream':
        res.writeHead(200);
        res.write('one');
        return setTimeout(() => res.end('two'), 400);
      case '/hang':
        req.on('close', () => (state.hangClosed = true));
        return;
      case '/hold':
        state.holding = (state.holding || 0) + 1;
        req.on('close', () => (state.holdClosed = (state.holdClosed || 0) + 1));
        await state.release.promise;
        res.writeHead(200);
        return res.end('released');
      case '/slow-stream': {
        state.slowStarted = true;
        res.on('close', () => (state.slowClosed = true));
        res.writeHead(200);
        const timer = setInterval(() => res.write('tick\n'), 30);
        return res.on('close', () => clearInterval(timer));
      }
      case '/upload': {
        const h = crypto.createHash('sha256');
        let n = 0;
        for await (const c of req) {
          h.update(c);
          n += c.length;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ bytes: n, sha256: h.digest('hex') }));
      }
      case '/download': {
        const h = crypto.createHash('sha256');
        res.writeHead(200);
        return pipeline(makeSource(Number(url.searchParams.get('mib')) * MiB, h), res, () => {
          state.sentSha = h.digest('hex');
        });
      }
      case '/firehose': {
        const chunk = Buffer.alloc(65536, 0x61);
        state.firehoseWritten = 0;
        let closed = false;
        res.on('close', () => {
          closed = true;
          state.firehoseClosed = true;
        });
        res.writeHead(200);
        while (!closed && state.firehoseWritten < 400 * MiB) {
          state.firehoseWritten += chunk.length;
          if (!res.write(chunk)) await new Promise((resolve) => (res.once('drain', resolve), res.once('close', resolve)));
        }
        return closed ? undefined : res.end();
      }
      case '/slowread': {
        await sleep(1500); // not reading meanwhile: TCP backpressure must propagate to the gateway
        const h = crypto.createHash('sha256');
        let n = 0;
        for await (const c of req) {
          h.update(c);
          n += c.length;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ bytes: n, sha256: h.digest('hex') }));
      }
      default: {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        res.writeHead(200, { 'content-type': 'application/json', 'x-local': 'yes' });
        return res.end(
          JSON.stringify({ method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, bodyLength: body.length, bodySha256: sha256(body) }),
        );
      }
    }
  };
}

async function startLocal(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: server.address().port,
    close: async () => {
      if (server.closeAllConnections) server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function withTunnel(opts, fn) {
  if (typeof opts === 'function') {
    fn = opts;
    opts = {};
  }
  const gw = await new MockGateway(opts.gateway).listen();
  const state = opts.state || {};
  const local = await startLocal(opts.handler || routes(state));
  if (opts.setup) opts.setup({ gw, local, state });
  const logs = [];
  const states = [];
  const agent = new TunnelAgent({
    apiBase: gw.apiBase,
    token: opts.token || gw.token,
    target: new Target(parseTarget(opts.target || `127.0.0.1:${local.port}`)),
    log: (line) => logs.push(line),
    onState: (s) => states.push(s),
    timing: { backoffBaseMs: 20, backoffMaxMs: 80, sweepMs: 100, readyMs: 2000, stopGraceMs: 500, stableAfterMs: 60_000, ...opts.timing },
  });
  const running = agent.run();
  try {
    if (opts.waitOnline !== false) await waitFor(() => agent.status === 'online', 5000, 'agent online');
    await fn({ gw, local, agent, logs, states, running, state });
  } finally {
    agent.stop();
    await Promise.race([running, sleep(5000)]);
    await gw.close();
    await local.close();
  }
}

// ─── unit: target parsing ────────────────────────────────────────────────────

test('parseTarget accepts explicit loopback targets', () => {
  const ok = [
    ['8080', 'http://localhost:8080'],
    ['localhost:8080', 'http://localhost:8080'],
    ['LOCALHOST:8080', 'http://localhost:8080'],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000'],
    ['127.5.6.7:3000', 'http://127.5.6.7:3000'],
    ['[::1]:3000', 'http://[::1]:3000'],
    ['http://localhost:8080', 'http://localhost:8080'],
    ['https://localhost:8443/', 'https://localhost:8443'],
    ['  localhost:65535  ', 'http://localhost:65535'],
  ];
  for (const [input, label] of ok) assert.equal(new Target(parseTarget(input)).label, label, input);
  assert.deepEqual(parseTarget('localhost:80').addrs, ['127.0.0.1', '::1']);
});

test('parseTarget rejects everything that is not a loopback host:port', () => {
  const bad = [
    '', '   ', 'localhost', 'localhost:', '0', '65536', 'localhost:0', 'localhost:99999', 'localhost:abc', 'localhost:-1',
    '0.0.0.0:8080', '[::]:8080', '192.168.1.5:8080', '10.0.0.1:80', '172.16.0.1:80', '169.254.169.254:80', '8.8.8.8:80',
    'example.com:80', 'localhost.evil.com:80', 'evil.localhost:80', '127.0.0.1.nip.io:80', '127.1:80', '2130706433:80',
    '0x7f.0.0.1:80', '[::ffff:127.0.0.1]:80', '::1:80', 'user@localhost:80', 'user:pw@localhost:80', 'localhost:80/path',
    'localhost:80?x=1', 'localhost:80#f', 'ftp://localhost:80', 'http://localhost', 'localhost:8080:9', 'local host:80',
  ];
  for (const input of bad) assert.throws(() => parseTarget(input), /Unsupported --port target/, JSON.stringify(input));
});

// ─── unit: argument parsing ──────────────────────────────────────────────────

test('parseTunnelArgs', () => {
  const t = 'x'.repeat(32);
  assert.deepEqual(parseTunnelArgs(['--start', t, '--port', 'localhost:8080']), { start: t, port: 'localhost:8080', apiBase: null, status: false, stop: false, tail: null, help: false });
  assert.equal(parseTunnelArgs([`--start=${t}`, '--port=8080', '--api-base=https://a.b']).apiBase, 'https://a.b');
  assert.equal(parseTunnelArgs(['--status']).status, true);
  assert.equal(parseTunnelArgs(['--stop']).stop, true);
  assert.equal(parseTunnelArgs(['--help']).help, true);
  // --tail: bare (auto-pick the one running agent), with a value, and with
  // an inline =value — all three ways --start/--port already work above.
  assert.equal(parseTunnelArgs(['--tail']).tail, true);
  assert.equal(parseTunnelArgs(['--tail', 'my.host.example']).tail, 'my.host.example');
  assert.equal(parseTunnelArgs(['--tail=my.host.example']).tail, 'my.host.example');
  // A bare --tail followed by another flag (not a value for it) still
  // parses as the bare form, same as --status/--stop never needing one.
  assert.equal(parseTunnelArgs(['--tail', '--help']).tail, true);
  assert.throws(() => parseTunnelArgs(['--tail', '--start', t]), /only one/);
  assert.throws(() => parseTunnelArgs([]), /Choose one of/);
  assert.throws(() => parseTunnelArgs(['--start', t]), /needs --port/);
  assert.throws(() => parseTunnelArgs(['--start']), /--start needs a value/);
  assert.throws(() => parseTunnelArgs(['--start', '--port', '80']), /--start needs a value/);
  assert.throws(() => parseTunnelArgs(['--status', '--stop']), /only one/);
  assert.throws(() => parseTunnelArgs(['--status', '--port', '80']), /only apply to --start/);
  assert.throws(() => parseTunnelArgs(['--bogus']), /Unknown option: --bogus/);
  // A forgotten --start must never echo the token back.
  try {
    parseTunnelArgs([TOKEN, '--port', '80']);
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(!err.message.includes(TOKEN));
    assert.match(err.message, /forget --start/);
  }
});

test('normalizeApiBase', () => {
  assert.equal(normalizeApiBase('https://worker.example.com/'), 'https://worker.example.com');
  assert.equal(normalizeApiBase('https://worker.example.com/base//'), 'https://worker.example.com/base');
  assert.equal(normalizeApiBase('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeApiBase('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => normalizeApiBase('http://worker.example.com'), /https/);
  assert.throws(() => normalizeApiBase('https://u:p@worker.example.com'), /credentials/);
  assert.throws(() => normalizeApiBase('not a url'), /full URL/);
});

// ─── unit: headers & request validation ──────────────────────────────────────

test('sanitizeRequestHeaders strips hop-by-hop, Expect and secrets; rejects smuggling shapes', () => {
  const secrets = [TOKEN, 'ticket_abcdefghijkl'];
  const { headers, contentLength } = sanitizeRequestHeaders(
    [
      ['Host', 'app.example'], ['Connection', 'keep-alive, X-Drop'], ['X-Drop', '1'], ['Keep-Alive', 'timeout=5'], ['Transfer-Encoding', 'chunked'],
      ['TE', 'trailers'], ['Proxy-Authorization', 'Basic abc'], ['Expect', '100-continue'], ['Authorization', 'Bearer visitor'],
      ['X-Leak', `prefix-${TOKEN}-suffix`], ['X-Keep', 'a'], ['X-Keep', 'b'], ['Content-Length', '10'], ['content-length', '10'],
    ],
    { secrets },
  );
  assert.deepEqual(headers.map(([k]) => k), ['Host', 'Authorization', 'X-Keep', 'X-Keep', 'Content-Length']);
  assert.equal(contentLength, 10);

  const reject = (pairs, code) => assert.throws(() => sanitizeRequestHeaders(pairs, {}), (e) => e.code === code, JSON.stringify(pairs));
  reject([['Upgrade', 'websocket'], ['Connection', 'Upgrade']], 'unsupported_upgrade');
  reject([['Host', 'a'], ['Host', 'b']], 'bad_request');
  reject([['Content-Length', '5'], ['Content-Length', '6']], 'bad_request');
  reject([['Content-Length', '-1']], 'bad_request');
  reject([['Content-Length', '5, 5']], 'bad_request');
  reject([['Bad Name', 'x']], 'bad_request');
  reject([['X', 'a\r\nInjected: 1']], 'bad_request');
  reject([['X', 'a\0b']], 'bad_request');
  reject([[1, 2]], 'bad_request');
  reject('nope', 'bad_request');
  reject(Array.from({ length: LIMITS.maxHeaderCount + 1 }, (_, i) => [`x-${i}`, '1']), 'bad_request');
  assert.throws(() => sanitizeRequestHeaders([['x', 'y'.repeat(2000)]], { maxBytes: 1024 }), (e) => e.code === 'headers_too_large');
});

test('sanitizeResponseHeaders keeps duplicates, strips hop-by-hop', () => {
  const out = sanitizeResponseHeaders(['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Connection', 'close, X-Hop', 'X-Hop', '1', 'Keep-Alive', 'timeout=5', 'Transfer-Encoding', 'chunked', 'Content-Type', 'text/plain']);
  assert.deepEqual(out, [['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['Content-Type', 'text/plain']]);
  assert.throws(() => sanitizeResponseHeaders(['X', 'y'.repeat(5000)], { maxBytes: 1024 }), (e) => e.code === 'response_headers_too_large');
});

test('validateRequestStart only accepts origin-form requests', () => {
  const base = { method: 'GET', path: '/ok?x=1', headers: [['host', 'a']], has_body: false };
  const limits = { maxHeaderBytes: LIMITS.maxHeaderBytes };
  assert.equal(validateRequestStart(base, limits, []).path, '/ok?x=1');
  const rejects = (patch, code) => assert.throws(() => validateRequestStart({ ...base, ...patch }, limits, []), (e) => e.code === code, JSON.stringify(patch));
  rejects({ path: 'http://evil.example/' }, 'bad_request');
  rejects({ path: '*' }, 'bad_request');
  rejects({ path: 'evil.example:80' }, 'bad_request');
  rejects({ path: '' }, 'bad_request');
  rejects({ path: '/has space' }, 'bad_request');
  rejects({ path: '/frag#x' }, 'bad_request');
  rejects({ path: '/x'.repeat(5000) }, 'bad_request');
  rejects({ path: 5 }, 'bad_request');
  rejects({ method: 'CONNECT' }, 'unsupported_method');
  rejects({ method: 'connect' }, 'unsupported_method');
  rejects({ method: 'GE T' }, 'bad_request');
  rejects({ method: undefined }, 'bad_request');
});

test('computeBackoff: exponential, capped, jittered within [exp/2, exp]', () => {
  const opts = { baseMs: 1000, maxMs: 30000 };
  assert.equal(computeBackoff(1, opts, () => 1), 1000);
  assert.equal(computeBackoff(1, opts, () => 0), 500);
  assert.equal(computeBackoff(2, opts, () => 1), 2000);
  assert.equal(computeBackoff(5, opts, () => 1), 16000);
  assert.equal(computeBackoff(6, opts, () => 1), 30000);
  assert.equal(computeBackoff(50, opts, () => 1), 30000);
  assert.equal(computeBackoff(50, opts, () => 0), 15000);
  let prev = 0;
  for (let a = 1; a <= 10; a++) {
    const v = computeBackoff(a, opts, () => 0.5);
    assert.ok(v >= prev);
    prev = v;
  }
});

// ─── integration: proxying ───────────────────────────────────────────────────

test('GET proxies method, path, query, headers and response; handshake is header-authenticated', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw, agent }) => {
    const r = await visit(gw, {
      path: '/a/b?x=1&y=%20z',
      headers: {
        'x-visitor': 'hello', authorization: 'Bearer visitor-own-token-123', connection: 'keep-alive, x-secret-hop', 'x-secret-hop': 'drop-me',
        'keep-alive': 'timeout=5', 'x-forwarded-for': '203.0.113.9', 'x-dup': ['1', '2'],
      },
    });
    assert.equal(r.status, 200);
    const echo = JSON.parse(r.body);
    assert.equal(echo.method, 'GET');
    assert.equal(echo.url, '/a/b?x=1&y=%20z');
    assert.equal(echo.headers['x-visitor'], 'hello');
    assert.equal(echo.headers.authorization, 'Bearer visitor-own-token-123'); // the visitor's own credential is the app's business
    assert.equal(echo.headers['x-forwarded-for'], '203.0.113.9');
    assert.equal(echo.headers['x-secret-hop'], undefined);
    assert.equal(echo.headers['keep-alive'], undefined);
    assert.equal(echo.headers.host, 't1.tunnel.test'); // public Host passes through unchanged
    assert.equal(echo.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'x-dup').length, 2);
    assert.equal(r.headers['x-local'][0], 'yes');

    // control plane: bearer token in a header, nothing in the URL; WSS handshake: ticket in a header only
    assert.equal(gw.sessionRequests, 1);
    assert.deepEqual(gw.upgradeUrls, ['/v1/tunnels/connect']);
    assert.match(gw.upgradeHeaders[0].authorization, /^Bearer [\w-]{20,}$/);
    assert.notEqual(gw.upgradeHeaders[0].authorization, `Bearer ${TOKEN}`); // the permanent token never goes to the gateway socket
    // No subprotocol offered — see Connection.run()'s own comment: the `ws`
    // client library hard-errors a handshake whose 101 doesn't echo a
    // requested subprotocol, and Cloudflare's real gateway never echoes
    // one, so the agent stopped asking for one. agent.ready's
    // protocol_version (checked below) is the real compatibility check.
    assert.equal(gw.upgradeHeaders[0]['sec-websocket-protocol'], undefined);
    assert.equal(gw.upgradeHeaders[0]['sec-websocket-extensions'], undefined, 'permessage-deflate must not be offered');

    const ready = gw.messages.find((m) => m.t === 'agent.ready');
    assert.equal(ready.protocol_version, PROTOCOL_VERSION);
    assert.equal(ready.recv_window, LIMITS.recvWindow);
    assert.equal(ready.max_streams, LIMITS.maxStreams);
    assert.equal(ready.agent.name, 'dalus');
    assert.equal(agent.reconnects, 0);
  });
});

test('POST bodies arrive intact at every size, with and without Content-Length', { timeout: 30000 }, async () => {
  await withTunnel(async ({ gw }) => {
    for (const size of [0, 1, 65535, 65536, 65537, MiB, 3 * MiB + 17]) {
      const body = crypto.randomBytes(size);
      const r = await visit(gw, { method: 'POST', path: '/echo', headers: { 'content-length': String(size) }, body });
      const echo = JSON.parse(r.body);
      assert.equal(echo.bodyLength, size, `length ${size}`);
      assert.equal(echo.bodySha256, sha256(body), `sha ${size}`);
    }
    // no Content-Length → the agent frames it as chunked for the local service
    const chunks = Array.from({ length: 40 }, () => crypto.randomBytes(30_000));
    const whole = Buffer.concat(chunks);
    const r = await visit(gw, { method: 'PUT', path: '/echo', body: Readable.from(chunks) });
    const echo = JSON.parse(r.body);
    assert.equal(echo.bodyLength, whole.length);
    assert.equal(echo.bodySha256, sha256(whole));
    assert.equal(echo.headers['transfer-encoding'], 'chunked');
  });
});

test('statuses, duplicate headers, HEAD, 204 and redirects pass through unchanged', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw }) => {
    const created = await visit(gw, { path: '/created' });
    assert.equal(created.status, 201);
    assert.deepEqual(created.rawHeaders.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v), ['a=1; Path=/', 'b=2; Path=/']);
    assert.equal(created.body.toString(), 'made');
    assert.equal((await visit(gw, { path: '/missing' })).status, 404);
    const nc = await visit(gw, { path: '/nocontent' });
    assert.equal(nc.status, 204);
    assert.equal(nc.body.length, 0);
    const head = await visit(gw, { method: 'HEAD', path: '/head' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'][0], '5');
    assert.equal(head.body.length, 0);
    const redirect = await visit(gw, { path: '/redirect' });
    assert.equal(redirect.status, 302); // never followed
    assert.equal(redirect.headers.location[0], '/elsewhere');
  });
});

test('responses stream: the first chunk is not held until the end', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw }) => {
    const r = gw.request({ path: '/stream' });
    const resp = await r.response;
    const t0 = Date.now();
    const seen = [];
    for await (const c of resp.body) seen.push([c.toString(), Date.now() - t0]);
    assert.equal(seen.map(([s]) => s).join(''), 'onetwo');
    assert.ok(seen.length >= 2);
    assert.ok(seen[0][1] < 250, `first chunk after ${seen[0][1]}ms`);
    assert.ok(seen[seen.length - 1][1] >= 300, `last chunk after ${seen[seen.length - 1][1]}ms`);
  });
});

test('many concurrent streams stay isolated and are all released', { timeout: 30000 }, async () => {
  await withTunnel(async ({ gw, agent }) => {
    const jobs = [];
    for (let i = 0; i < 40; i++) {
      const body = crypto.randomBytes(200 * 1024 + i);
      jobs.push(visit(gw, { method: 'POST', path: `/echo?i=${i}`, headers: { 'content-length': String(body.length) }, body }).then((r) => ({ r, body, i })));
      if (i % 2 === 0) jobs.push(visit(gw, { path: `/echo?g=${i}` }).then((r) => ({ r, get: i })));
    }
    for (const { r, body, i, get } of await Promise.all(jobs)) {
      assert.equal(r.status, 200);
      const echo = JSON.parse(r.body);
      if (get === undefined) {
        assert.equal(echo.url, `/echo?i=${i}`);
        assert.equal(echo.bodySha256, sha256(body), `stream ${i} corrupted`);
      } else {
        assert.equal(echo.url, `/echo?g=${get}`);
      }
    }
    await waitFor(() => agent._current && agent._current.streams.size === 0 && gw.conn.streams.size === 0, 3000, 'all streams released');
  });
});

// ─── integration: streaming at scale & backpressure ──────────────────────────

test('large upload + download stream with bounded memory and correct hashes', { timeout: 300000 }, async () => {
  const total = Number(process.env.TUNNEL_TEST_MIB || 256);
  const state = {};
  await withTunnel({ state }, async ({ gw }) => {
    if (global.gc) global.gc();
    const base = process.memoryUsage().rss;
    let peak = base;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
    try {
      // upload
      const up = crypto.createHash('sha256');
      const t0 = Date.now();
      const upRes = await visit(gw, { method: 'POST', path: '/upload', body: makeSource(total * MiB, up), headers: { 'content-length': String(total * MiB) } });
      const upJson = JSON.parse(upRes.body);
      assert.equal(upJson.bytes, total * MiB);
      assert.equal(upJson.sha256, up.digest('hex'));
      const upSecs = (Date.now() - t0) / 1000;

      // download
      const t1 = Date.now();
      const r = gw.request({ path: `/download?mib=${total}` });
      const resp = await r.response;
      const down = crypto.createHash('sha256');
      let n = 0;
      for await (const c of resp.body) {
        down.update(c);
        n += c.length;
      }
      assert.equal(n, total * MiB);
      await waitFor(() => state.sentSha, 3000, 'local digest');
      assert.equal(down.digest('hex'), state.sentSha);
      const downSecs = (Date.now() - t1) / 1000;
      assert.deepEqual(gw.conn.streams.size, 0);

      const growth = (peak - base) / MiB;
      console.log(`    ${total} MiB up in ${upSecs.toFixed(1)}s (${(total / upSecs).toFixed(0)} MiB/s), down in ${downSecs.toFixed(1)}s (${(total / downSecs).toFixed(0)} MiB/s); peak RSS growth ${growth.toFixed(0)} MiB (whole test process: agent + mock gateway + local server)`);
      assert.ok(growth < 160, `RSS grew ${growth.toFixed(0)} MiB moving ${total} MiB each way — something is buffering`);
    } finally {
      clearInterval(sampler);
    }
  });
});

test('a stalled visitor throttles only its own stream (bounded buffering, no head-of-line blocking)', { timeout: 30000 }, async () => {
  const state = {};
  await withTunnel({ state }, async ({ gw, agent }) => {
    const big = gw.request({ path: '/firehose' });
    const resp = await big.response;
    assert.equal(resp.status, 200);
    await sleep(1500); // the visitor never reads the body
    const written = state.firehoseWritten;
    assert.ok(written < 48 * MiB, `local service managed to write ${(written / MiB).toFixed(1)} MiB while the visitor stalled`);

    const t0 = Date.now();
    const small = await visit(gw, { path: '/echo?small' });
    assert.equal(small.status, 200);
    assert.ok(Date.now() - t0 < 1000, 'small request was blocked by the stalled stream');

    big.abort();
    await waitFor(() => state.firehoseClosed, 3000, 'local firehose to be cancelled');
    await waitFor(() => agent._current.streams.size === 0, 3000, 'stream released');
    assert.deepEqual(big.stream.violations, []);
  });
});

test('a slow local reader throttles the gateway; nothing is lost when it resumes', { timeout: 60000 }, async () => {
  await withTunnel(async ({ gw }) => {
    const total = 100 * MiB;
    const h = crypto.createHash('sha256');
    const r = gw.request({ method: 'POST', path: '/slowread', headers: { 'content-length': String(total) }, body: makeSource(total, h) });
    await sleep(1200); // local app is not reading yet
    assert.ok(r.stream.sentBytes < 24 * MiB, `gateway pushed ${(r.stream.sentBytes / MiB).toFixed(1)} MiB at a service that is not reading`);
    const resp = await r.response;
    const result = JSON.parse(await readAll(resp.body));
    assert.equal(result.bytes, total);
    assert.equal(result.sha256, h.digest('hex'));
  });
});

// ─── integration: local failures ─────────────────────────────────────────────

test('local service down → controlled 502, sanitized + rate-limited diagnostic', { timeout: 20000 }, async () => {
  const dead = await startLocal(() => {});
  const deadPort = dead.port;
  await dead.close();
  await withTunnel({ target: `127.0.0.1:${deadPort}` }, async ({ gw, logs }) => {
    const r = await visit(gw, { path: '/' });
    assert.equal(r.status, 502);
    assert.equal(r.errorCode, 'local_unavailable');
    const before = logs.filter((l) => /not accepting connections/.test(l));
    assert.equal(before.length, 1);
    assert.match(before[0], new RegExp(`127\\.0\\.0\\.1:${deadPort}`));
    await visit(gw, { path: '/again' });
    assert.equal(logs.filter((l) => /not accepting connections/.test(l)).length, 1, 'diagnostic should be rate-limited');
    assert.ok(!logs.join('\n').includes(TOKEN));
  });
});

test('local service that never answers → 504 after the idle timeout', { timeout: 20000 }, async () => {
  await withTunnel({ timing: { streamIdleMs: 300, sweepMs: 50 } }, async ({ gw, state }) => {
    const t0 = Date.now();
    const r = await visit(gw, { path: '/hang' });
    assert.equal(r.status, 504);
    assert.equal(r.errorCode, 'local_timeout');
    assert.ok(Date.now() - t0 < 3000);
    await waitFor(() => state.hangClosed, 2000, 'local request to be aborted');
  });
});

test('visitor abort cancels the local request and frees the stream', { timeout: 20000 }, async () => {
  const state = {};
  await withTunnel({ state }, async ({ gw, agent }) => {
    const r = gw.request({ path: '/slow-stream' });
    await r.response;
    await waitFor(() => state.slowStarted, 2000, 'stream to start');
    r.abort();
    await waitFor(() => state.slowClosed, 3000, 'local response to be closed');
    await waitFor(() => agent._current.streams.size === 0, 2000, 'agent stream released');
  });
});

test('request limits: Upgrade, CONNECT, absolute-URI and extra streams are rejected cleanly', { timeout: 30000 }, async () => {
  const state = {};
  await withTunnel({ state, gateway: { limits: { max_streams: 2 } } }, async ({ gw }) => {
    assert.equal((await visit(gw, { path: '/', headers: { upgrade: 'websocket', connection: 'Upgrade' } })).errorCode, 'unsupported_upgrade');
    assert.equal((await visit(gw, { method: 'CONNECT', path: '/' })).errorCode, 'unsupported_method');
    assert.equal((await visit(gw, { path: 'http://evil.example/steal' })).errorCode, 'bad_request');
    assert.equal((await visit(gw, { path: '*', method: 'OPTIONS' })).errorCode, 'bad_request');
    assert.equal((await visit(gw, { path: '/', headers: { 'x-big': 'y'.repeat(70_000) } })).errorCode, 'headers_too_large');

    // The mock does not enforce max_streams on purpose: the agent's own guard must hold.
    const a = gw.request({ path: '/hold' });
    const b = gw.request({ path: '/hold' });
    await waitFor(() => state.holding === 2, 3000, 'two held requests');
    const c = await visit(gw, { path: '/hold' });
    assert.equal(c.status, 429);
    assert.equal(c.errorCode, 'too_many_streams');
    state.release.resolve();
    assert.equal((await readAll((await a.response).body)).toString(), 'released');
    assert.equal((await readAll((await b.response).body)).toString(), 'released');
  });
});

// ─── integration: connection lifecycle ───────────────────────────────────────

test('connection drop aborts in-flight streams, then reconnects with a FRESH single-use ticket', { timeout: 30000 }, async () => {
  const state = {};
  await withTunnel({ state }, async ({ gw, agent, states, logs }) => {
    const r = gw.request({ path: '/slow-stream' });
    const resp = await r.response;
    await waitFor(() => state.slowStarted, 2000, 'stream to start');
    gw.dropConnection();
    await assert.rejects(readAll(resp.body), /agent disconnected/);
    await waitFor(() => state.slowClosed, 3000, 'local request to be aborted');
    await waitFor(() => gw.connections === 2 && agent.status === 'online', 5000, 'reconnect');
    assert.equal(gw.issued, 2);
    assert.equal(gw.ticketReplays, 0);
    assert.equal(agent.reconnects, 1);
    assert.ok(states.some((s) => s.status === 'reconnecting'));
    assert.ok(logs.some((l) => /Reconnecting in/.test(l)));
    assert.equal((await visit(gw, { path: '/after' })).status, 200);
  });
});

test('session endpoint failures: 5xx/429 retry, 401/404 are fatal', { timeout: 30000 }, async () => {
  // 503 twice, then healthy
  await withTunnel({ setup: ({ gw }) => { let n = 0; gw.sessionOverride = () => (n++ < 2 ? { status: 503, body: { error: 'maintenance' } } : null); } }, async ({ gw, logs }) => {
    assert.equal(gw.sessionRequests, 3);
    assert.equal(logs.filter((l) => /Reconnecting in/.test(l)).length, 2);
  });
  // malformed 200 is retried, not trusted
  await withTunnel({ setup: ({ gw }) => { let n = 0; gw.sessionOverride = () => (n++ < 1 ? { status: 200, body: '{"ticket":"x"}' } : null); } }, async ({ gw }) => {
    assert.equal(gw.sessionRequests, 2);
  });
  // Retry-After is honoured
  const t0 = Date.now();
  await withTunnel({ setup: ({ gw }) => { let n = 0; gw.sessionOverride = () => (n++ < 1 ? { status: 429, headers: { 'retry-after': '1' } } : null); } }, async ({ gw }) => {
    assert.equal(gw.sessionRequests, 2);
    assert.ok(Date.now() - t0 >= 900, 'Retry-After ignored');
  });
  // wrong/revoked token
  await withTunnel({ token: 'cbt_wrong_token_0123456789', waitOnline: false }, async ({ running, gw, logs }) => {
    const result = await running;
    assert.equal(result.reason, 'fatal');
    assert.match(result.message, /rejected this tunnel token/);
    assert.equal(gw.sessionRequests, 1, 'must not retry a rejected token');
    assert.ok(!logs.join('\n').includes('cbt_wrong_token'));
  });
  // wrong worker (route missing)
  await withTunnel({ waitOnline: false, setup: ({ gw }) => { gw.sessionOverride = () => ({ status: 404, body: { error: 'nope' } }); } }, async ({ running }) => {
    const result = await running;
    assert.equal(result.reason, 'fatal');
    assert.match(result.message, /serves tunnels/);
  });
});

test('gateway can end the session for good: revoked (4002) and replaced (4003)', { timeout: 30000 }, async () => {
  for (const [code, pattern] of [[4002, /disabled or its credential was revoked/], [4003, /replaced this session/]]) {
    await withTunnel(async ({ gw, running }) => {
      gw.closeAgent(code, 'bye');
      const result = await running;
      assert.equal(result.reason, 'fatal');
      assert.match(result.message, pattern);
      await sleep(200);
      assert.equal(gw.connections, 1, 'must not reconnect');
    });
  }
});

test('agent.stop() says goodbye (agent.shutdown + close 1000) and resolves', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw, agent, running }) => {
    agent.stop();
    assert.deepEqual(await running, { reason: 'stopped' });
    await waitFor(() => gw.closeCodes.length > 0, 2000, 'close');
    assert.deepEqual(gw.closeCodes, [1000]);
    assert.ok(gw.messages.some((m) => m.t === 'agent.shutdown'));
  });
});

test('keepalive: a silent gateway is detected; keepalive_ms=0 disables pings', { timeout: 30000 }, async () => {
  await withTunnel({ gateway: { autoPong: false, limits: { keepalive_ms: 1000 } }, timing: {} }, async ({ gw, logs }) => {
    await waitFor(() => gw.connections >= 2, 8000, 'dead-peer reconnect');
    assert.ok(logs.some((l) => /connection lost/.test(l)));
  });
  await withTunnel({ gateway: { autoPong: false, limits: { keepalive_ms: 0 } } }, async ({ gw }) => {
    await sleep(1500);
    assert.equal(gw.connections, 1);
  });
});

// ─── protocol hardening ──────────────────────────────────────────────────────

test('protocol violations: bad frames drop the connection (4008) and the agent recovers', { timeout: 30000 }, async () => {
  const state = {};
  await withTunnel({ state }, async ({ gw, agent }) => {
    const reconnected = async (n) => waitFor(() => gw.connections === n && agent.status === 'online', 5000, `connection #${n}`);

    gw.rawJson({ t: 'bogus.type' });
    await waitFor(() => gw.closeCodes.includes(4008), 3000, 'close 4008');
    await reconnected(2);

    gw.rawBinary(Buffer.from([9, 0, 0, 0, 1])); // unknown binary frame kind
    await waitFor(() => gw.closeCodes.filter((c) => c === 4008).length === 2, 3000, 'second 4008');
    await reconnected(3);

    const start = { t: 'request.start', sid: 77, method: 'GET', path: '/hold', headers: [['host', 'x']], has_body: false };
    gw.rawJson(start);
    gw.rawJson({ t: 'request.end', sid: 77 });
    await waitFor(() => state.holding === 1, 2000, 'held request');
    gw.rawJson(start); // duplicate stream id
    await waitFor(() => gw.closeCodes.filter((c) => c === 4008).length === 3, 3000, 'duplicate sid → 4008');
    state.release.resolve();
    await reconnected(4);
    assert.equal((await visit(gw, { path: '/ok' })).status, 200);
  });
});

test('flow-control violation fails only that stream; late frames for closed streams are ignored', { timeout: 20000 }, async () => {
  const savedWindow = LIMITS.recvWindow;
  LIMITS.recvWindow = 32 * 1024; // test-only: makes a single 64 KiB frame exceed the granted credit
  try {
    await flowControlViolationScenario();
  } finally {
    LIMITS.recvWindow = savedWindow;
  }
});

async function flowControlViolationScenario() {
  await withTunnel(async ({ gw }) => {
    gw.rawJson({ t: 'request.start', sid: 500, method: 'POST', path: '/echo', headers: [['host', 'x'], ['content-length', '400000']], has_body: true });
    const frame = Buffer.alloc(5 + 64 * 1024);
    frame[0] = FRAME_REQUEST_DATA;
    frame.writeUInt32BE(500, 1);
    gw.rawBinary(frame); // 64 KiB > the 32 KiB window the agent granted
    await waitFor(() => gw.messages.some((m) => m.t === 'stream.error' && m.sid === 500 && m.code === 'flow_control_error'), 3000, 'flow_control_error');

    // frames for streams that no longer exist are not an error
    const late = Buffer.alloc(5 + 10);
    late[0] = FRAME_REQUEST_DATA;
    late.writeUInt32BE(500, 1);
    gw.rawBinary(late);
    gw.rawJson({ t: 'request.end', sid: 500 });
    gw.rawJson({ t: 'stream.window', sid: 500, bytes: 10 });
    gw.rawJson({ t: 'stream.error', sid: 9999, code: 'cancelled' });
    await sleep(200);
    assert.equal(gw.connections, 1);
    assert.equal((await visit(gw, { path: '/still-fine' })).status, 200);
  });
}

test('content-length is enforced end to end', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw }) => {
    const short = await visit(gw, { method: 'POST', path: '/echo', headers: { 'content-length': '100' }, body: Buffer.alloc(10) });
    assert.equal(short.errorCode, 'bad_request');
    const long = await visit(gw, { method: 'POST', path: '/echo', headers: { 'content-length': '5' }, body: Buffer.alloc(50) });
    assert.equal(long.errorCode, 'bad_request');
    assert.equal((await visit(gw, { path: '/fine' })).status, 200);
  });
});

test('unsupported gateway protocol version is fatal with an actionable message', { timeout: 20000 }, async () => {
  await withTunnel({ waitOnline: false, setup: ({ gw }) => { gw.readyVersion = 2; } }, async ({ running, gw }) => {
    const result = await running;
    assert.equal(result.reason, 'fatal');
    assert.match(result.message, /Update dalus/);
    assert.equal(gw.connections, 1);
  });
});

// ─── secrets ─────────────────────────────────────────────────────────────────

test('the tunnel token and tickets never reach logs, state snapshots or the local service', { timeout: 30000 }, async () => {
  const seenByLocal = [];
  const handler = async (req, res) => {
    seenByLocal.push(req.rawHeaders.join('\n'), req.url);
    res.end('ok');
  };
  await withTunnel({ handler }, async ({ gw, logs, states, agent }) => {
    await visit(gw, { path: '/x?y=1', headers: { 'x-a': 'b' } });
    // provoke a few log lines, including reconnects
    gw.dropConnection();
    await waitFor(() => gw.connections === 2 && agent.status === 'online', 5000, 'reconnect');
    await visit(gw, { path: '/y' });
    const haystack = [logs.join('\n'), JSON.stringify(states), seenByLocal.join('\n')].join('\n');
    assert.ok(!haystack.includes(TOKEN), 'token leaked');
    for (const ticket of gw.tickets.keys()) assert.ok(!haystack.includes(ticket), 'ticket leaked');
    assert.equal(agent.redact(`oops ${TOKEN} and ${agent.secrets()[1]}`), 'oops [redacted] and [redacted]');
  });
});

test('the agent never listens on a port', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw, agent }) => {
    const original = net.Server.prototype.listen;
    const calls = [];
    net.Server.prototype.listen = function (...args) {
      calls.push(args);
      return original.apply(this, args);
    };
    try {
      gw.dropConnection(); // force a full reconnect cycle while watching
      await waitFor(() => gw.connections === 2 && agent.status === 'online', 5000, 'reconnect');
      await visit(gw, { path: '/x' });
      await visit(gw, { method: 'POST', path: '/echo', headers: { 'content-length': '3' }, body: Buffer.from('abc') });
    } finally {
      net.Server.prototype.listen = original;
    }
    assert.deepEqual(calls, []);
  });
});

// ─── HTTPS local target ──────────────────────────────────────────────────────

test('HTTPS target: certificates are verified (never silently relaxed) against the typed name', { timeout: 60000 }, async (t) => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    return t.skip('openssl not available');
  }
  if (typeof tls.setDefaultCACertificates !== 'function') return t.skip('needs tls.setDefaultCACertificates (Node >= 22.19)');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const key = fs.readFileSync(`${dir}/k.pem`);
  const cert = fs.readFileSync(`${dir}/c.pem`, 'utf8');
  const server = https.createServer({ key, cert }, (req, res) => res.end('secure-hello'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const original = tls.getCACertificates('default');
  try {
    await withTunnel({ target: `https://localhost:${server.address().port}` }, async ({ gw, logs }) => {
      const untrusted = await visit(gw, { path: '/' });
      assert.equal(untrusted.status, 502);
      assert.equal(untrusted.errorCode, 'local_tls_error');
      assert.ok(logs.some((l) => /TLS verification/.test(l)));

      tls.setDefaultCACertificates([...original, cert]);
      const trusted = await visit(gw, { path: '/' });
      assert.equal(trusted.status, 200);
      assert.equal(trusted.body.toString(), 'secure-hello');
    });
  } finally {
    tls.setDefaultCACertificates(original);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('handshake refusal (HTTP 401) is retried with a fresh ticket; gateway.ready timeout recovers', { timeout: 30000 }, async () => {
  await withTunnel({ setup: ({ gw }) => { gw.rejectUpgrades = 2; } }, async ({ gw, logs }) => {
    assert.equal(gw.upgradeRejections, 2);
    assert.equal(gw.sessionRequests, 3);
    assert.equal(logs.filter((l) => /gateway refused the connection \(HTTP 401\)/.test(l)).length, 2);
  });
  await withTunnel({ waitOnline: false, timing: { readyMs: 300 }, setup: ({ gw }) => { gw.suppressReady = true; } }, async ({ gw, agent, logs }) => {
    await waitFor(() => gw.closeCodes.includes(4008), 3000, 'agent to give up waiting for gateway.ready');
    gw.suppressReady = false;
    await waitFor(() => agent.status === 'online', 5000, 'recovery');
    assert.ok(logs.some((l) => /gateway\.ready timeout/.test(l)));
  });
});

test('oversized binary frames are a protocol error', { timeout: 20000 }, async () => {
  await withTunnel(async ({ gw, agent }) => {
    gw.rawJson({ t: 'request.start', sid: 1, method: 'POST', path: '/echo', headers: [['host', 'x']], has_body: true });
    const frame = Buffer.alloc(5 + LIMITS.maxFramePayload + 1);
    frame[0] = FRAME_REQUEST_DATA;
    frame.writeUInt32BE(1, 1);
    gw.rawBinary(frame);
    await waitFor(() => gw.closeCodes.includes(4008), 3000, 'close 4008');
    await waitFor(() => gw.connections === 2 && agent.status === 'online', 5000, 'recovery');
  });
});

test('"localhost" is pinned to a literal loopback address and follows the IPv4/IPv6 binding', { timeout: 20000 }, async () => {
  const v4 = await startLocal(routes());
  const target = new Target(parseTarget(`localhost:${v4.port}`));
  assert.equal(await target.probe(), true);
  assert.equal(target.active, '127.0.0.1');
  await withTunnel({ target: `localhost:${v4.port}` }, async ({ gw }) => {
    assert.equal((await visit(gw, { path: '/via-localhost' })).status, 200);
  });
  await v4.close();

  const v6 = http.createServer((req, res) => res.end('v6'));
  try {
    await new Promise((resolve, reject) => (v6.once('error', reject), v6.listen(0, '::1', resolve)));
  } catch {
    return; // no IPv6 loopback on this machine
  }
  const v6target = new Target(parseTarget(`localhost:${v6.address().port}`));
  assert.equal(await v6target.probe(), true);
  assert.equal(v6target.active, '::1');
  await new Promise((resolve) => v6.close(resolve));
});

// ─── the real CLI, as a child process ────────────────────────────────────────

function listeningPortsOf(pid) {
  // Linux only: sockets in LISTEN state owned by the process (via /proc fd inodes)
  const inodes = new Set();
  for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) inodes.add(m[1]);
    } catch {
      /* fd closed meanwhile */
    }
  }
  const out = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // e.g. IPv6 disabled
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] === '0A' && inodes.has(cols[9])) out.push(cols[1]);
    }
  }
  return out;
}

test('CLI: usage errors are clear and never echo the token', () => {
  const run = (...args) => spawnSync(process.execPath, [BIN, 'tunnel', ...args], { encoding: 'utf8' });
  let r = run('--start', TOKEN, '--port', '192.168.1.5:80');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unsupported --port target/);
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
  r = run(TOKEN);
  assert.equal(r.status, 1);
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
  r = run('--start', 'short', '--port', '80');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not look like a tunnel token/);
  r = run('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /dalus tunnel --start/);
  r = run('--start', TOKEN, '--port', '8080'); // no saved credentials, no --api-base
  assert.equal(r.status, 1);
  assert.match(r.stderr, /dalus login|--api-base/);
});

test('CLI: --start / --status / --stop end to end', { timeout: 60000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const gw = await new MockGateway().listen();
  const local = await startLocal(routes());
  const child = spawn(process.execPath, [BIN, 'tunnel', '--start', gw.token, '--port', `127.0.0.1:${local.port}`, '--api-base', gw.apiBase], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  try {
    await waitFor(() => out.includes('Tunnel online'), 10000, 'CLI to come online');
    assert.match(out, /Public URL : https:\/\/t1\.tunnel\.test/);
    assert.match(out, new RegExp(`Forwarding : http://127\\.0\\.0\\.1:${local.port}`));

    const r = await visit(gw, { path: '/via-cli?x=1' });
    assert.equal(JSON.parse(r.body).url, '/via-cli?x=1');

    if (process.platform === 'linux') assert.deepEqual(listeningPortsOf(child.pid), [], 'agent must not listen on any port');

    const status = execFileSync(process.execPath, [BIN, 'tunnel', '--status'], { env, encoding: 'utf8' });
    assert.match(status, /https:\/\/t1\.tunnel\.test/);
    assert.match(status, /status online/);
    assert.ok(!status.includes(gw.token));

    const stopped = execFileSync(process.execPath, [BIN, 'tunnel', '--stop'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(stopped, /Stopped t1\.tunnel\.test\/marc\/cobn\./);
    assert.equal(await exited, 0);
    assert.match(out, /Tunnel stopped\./);
    assert.ok(gw.messages.some((m) => m.t === 'agent.shutdown'));
    await waitFor(() => gw.closeCodes.length > 0, 2000, 'server-side close event');
    assert.deepEqual(gw.closeCodes, [1000]);

    assert.ok(!out.includes(gw.token), 'token leaked to CLI output');
    for (const ticket of gw.tickets.keys()) assert.ok(!out.includes(ticket), 'ticket leaked to CLI output');
    assert.deepEqual(fs.readdirSync(path.join(home, '.dalus', 'tunnels')), []);
    assert.match(execFileSync(process.execPath, [BIN, 'tunnel', '--status'], { env, encoding: 'utf8' }), /No tunnel agents are running/);
  } finally {
    child.kill();
    await gw.close();
    await local.close();
  }
});

test('CLI: Ctrl+C (SIGINT) stops the agent cleanly', { timeout: 60000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('SIGINT cannot be delivered gracefully to a child on Windows');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-home-'));
  const gw = await new MockGateway().listen();
  const local = await startLocal(routes());
  const child = spawn(process.execPath, [BIN, 'tunnel', '--start', gw.token, '--port', String(local.port), '--api-base', gw.apiBase], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await waitFor(() => out.includes('Tunnel online'), 10000, 'CLI to come online');
    child.kill('SIGINT');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.match(out, /Stopping tunnel/);
    assert.match(out, /Tunnel stopped\./);
    await waitFor(() => gw.closeCodes.length > 0, 2000, 'server-side close event');
    assert.deepEqual(gw.closeCodes, [1000]);
    assert.ok(gw.messages.some((m) => m.t === 'agent.shutdown'));
    assert.deepEqual(fs.readdirSync(path.join(home, '.dalus', 'tunnels')), []);
  } finally {
    child.kill();
    await gw.close();
    await local.close();
  }
});

test('CLI: --tail streams a running tunnel log live, from another process', { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const gw = await new MockGateway().listen();
  const local = await startLocal(routes());
  const child = spawn(process.execPath, [BIN, 'tunnel', '--start', gw.token, '--port', `127.0.0.1:${local.port}`, '--api-base', gw.apiBase], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));

  let tailChild;
  try {
    await waitFor(() => out.includes('Tunnel online'), 10000, 'CLI to come online');

    tailChild = spawn(process.execPath, [BIN, 'tunnel', '--tail'], { env });
    let tailOut = '';
    tailChild.stdout.on('data', (d) => (tailOut += d));
    tailChild.stderr.on('data', (d) => (tailOut += d));
    // Wait for the LATER of the two things --tail prints at attach time
    // (the header, then the replayed history) — waiting on the header
    // alone would be a race, since it can arrive over the pipe before the
    // history that's printed right after it in the same synchronous call.
    await waitFor(() => tailOut.includes('Tunnel online'), 10000, '--tail to attach and replay the existing "Tunnel online" banner');
    assert.match(tailOut, /Tailing https:\/\/t1\.tunnel\.test/);

    // Something genuinely new, written only after --tail attached, to prove
    // this is a live follow and not a one-time dump of what was there already.
    gw.closeAgent(1000, 'test reconnect');
    await waitFor(() => tailOut.includes('Reconnected.'), 15000, '--tail to show a line appended after it attached');

    assert.ok(!tailOut.includes(gw.token), 'token leaked to --tail output');
  } finally {
    if (tailChild) tailChild.kill();
    child.kill();
    await gw.close();
    await local.close();
  }
});

test('CLI: --tail with nothing running says so, and --tail <selector> narrows among several', { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  assert.match(execFileSync(process.execPath, [BIN, 'tunnel', '--tail'], { env, encoding: 'utf8' }), /No tunnel agents are running/);

  const gwA = await new MockGateway({ token: `${TOKEN}a` }).listen();
  const gwB = await new MockGateway({ token: `${TOKEN}b` }).listen();
  const localA = await startLocal(routes());
  const localB = await startLocal(routes());
  const childA = spawn(process.execPath, [BIN, 'tunnel', '--start', gwA.token, '--port', `127.0.0.1:${localA.port}`, '--api-base', gwA.apiBase], { env });
  const childB = spawn(process.execPath, [BIN, 'tunnel', '--start', gwB.token, '--port', `127.0.0.1:${localB.port}`, '--api-base', gwB.apiBase], { env });
  let outA = '';
  let outB = '';
  childA.stdout.on('data', (d) => (outA += d));
  childB.stdout.on('data', (d) => (outB += d));
  try {
    await waitFor(() => outA.includes('Tunnel online') && outB.includes('Tunnel online'), 10000, 'both CLIs to come online');
    const ambiguous = execFileSync(process.execPath, [BIN, 'tunnel', '--tail'], { env, encoding: 'utf8' });
    assert.match(ambiguous, /More than one tunnel is running/);
    // Both mock tunnels share one fixed test hostname (t1.tunnel.test), so
    // the listing disambiguates by pid here — exactly why matchAgents
    // checks pid first, before falling back to hostname/tunnelId matching.
    assert.match(ambiguous, new RegExp(`pid ${childA.pid}`));
    assert.match(ambiguous, new RegExp(`pid ${childB.pid}`));

    const tailChild = spawn(process.execPath, [BIN, 'tunnel', '--tail', String(childB.pid)], { env });
    let tailOut = '';
    tailChild.stdout.on('data', (d) => (tailOut += d));
    try {
      await waitFor(() => tailOut.includes(`pid ${childB.pid}`), 10000, '--tail <pid> to pick the one asked for, not the other');
    } finally {
      tailChild.kill();
    }

    assert.match(execFileSync(process.execPath, [BIN, 'tunnel', '--tail', 'no-such-host'], { env, encoding: 'utf8' }), /No running tunnel matches/);
  } finally {
    childA.kill();
    childB.kill();
    await gwA.close();
    await gwB.close();
    await localA.close();
    await localB.close();
  }
});
