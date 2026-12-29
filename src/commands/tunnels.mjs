// ═══════════════════════════════════════════════════════════════════════════
//  src/commands/tunnels.mjs — `dalus tunnel`
//
//    dalus tunnel --start <TUNNEL_TOKEN> --port localhost:8080 [--api-base <url>]
//    dalus tunnel --status
//    dalus tunnel --stop
//
//  Cobinar Tunnel agent, v1: an HTTP/HTTPS reverse tunnel. The agent opens ONE
//  outbound WSS connection to Cobinar and serves visitor requests for the
//  tunnel's hostname by forwarding them to a loopback target configured here,
//  on this machine. It never listens on a port.
//
//  ── Control plane ───────────────────────────────────────────────────────────
//    POST {apiBase}/v1/tunnels/session
//    Authorization: Bearer <TUNNEL_TOKEN>      (permanent credential — sent
//                                               ONLY here, never to the local
//                                               service, never in a URL)
//    200 → { tunnelId, sessionId, hostname, ticket, wsUrl, expiresAt }
//    The ticket is single-use, short-lived and scoped to one tunnel. Every
//    (re)connect fetches a fresh one. 401/403 are fatal (revoked / disabled),
//    404/410 are fatal, 429 and 5xx retry with backoff.
//
//  ── Data plane: PROTOCOL v1 ─────────────────────────────────────────────────
//    GET {wsUrl}   Sec-WebSocket-Protocol: cobinar-tunnel.v1
//                  Authorization: Bearer <ticket>      (header, not the URL)
//
//    Text frames   JSON control messages  {"t": "<type>", ...}
//    Binary frames [u8 kind][u32 BE stream id][payload]
//                  kind 1 = request body chunk   (gateway → agent, HTTP mode)
//                  kind 2 = response body chunk  (agent → gateway, HTTP mode)
//                  kind 3 = WS text message      (either way, WS mode)
//                  kind 4 = WS binary message    (either way, WS mode)
//
//    agent → gw   agent.ready      { protocol_version, agent:{name,version},
//                                    recv_window, max_streams }
//    gw → agent   gateway.ready    { protocol_version, limits?:{ max_streams,
//                                    recv_window, max_header_bytes,
//                                    keepalive_ms (0 = no agent pings),
//                                    max_request_body_bytes } }
//                 The tunnel is "online" once gateway.ready arrives.
//    gw → agent   request.start    { sid, method, path, headers:[[k,v],…],
//                                    has_body, upgrade? }
//                 request.end      { sid }          (always sent, even w/o body;
//                                    not sent at all when upgrade was true)
//    agent → gw   response.start   { sid, status, headers:[[k,v],…] }
//                                   status 101 means the local service accepted
//                                   an upgrade: true request.start as a
//                                   WebSocket — the stream is now WS mode, and
//                                   kind 3/4 binary frames replace kind 1/2 for
//                                   it in both directions until a stream.close
//                                   or stream.error ends it. Any other status,
//                                   upgrade requested or not, is an ordinary
//                                   response (including the local service
//                                   DECLINING an upgrade, which is exactly that:
//                                   a normal status/headers/body).
//                 response.end     { sid }          (closes the stream; HTTP
//                                    mode only — a WS-mode stream ends via
//                                    stream.close instead, never this)
//    either way   stream.error     { sid, code, message? }  (closes the stream;
//                                    gw → agent with code "cancelled" means the
//                                    visitor went away)
//    either way   stream.close     { sid, code, reason? }  WS mode only: the
//                                    sender's own WebSocket (the visitor's, for
//                                    gw → agent; the local service's, for
//                                    agent → gw) closed cleanly with this
//                                    code/reason — closes the OTHER side's
//                                    paired socket with the same code/reason,
//                                    and the stream, without echoing a reply
//    either way   stream.window    { sid, bytes }   flow-control credit (HTTP
//                                    mode only — a WS-mode stream relies on
//                                    the two underlying WebSocket connections'
//                                    own buffering instead of a credit system)
//    agent → gw   agent.shutdown   { reason }       (then close 1000)
//
//    Flow control is credit based, per stream and per direction (like HTTP/2):
//    a sender may have at most `window` unacknowledged body bytes in flight and
//    gets credit back (stream.window) only after the receiver has really
//    consumed the bytes (written them to the local socket / to the visitor).
//    A slow or stalled stream therefore stalls only itself. Each side advertises
//    its receive window in its ready message (agent: recv_window; gateway:
//    limits.recv_window, clamped to 16 KiB–4 MiB, 64 KiB if absent). Binary frame
//    payloads are at most 256 KiB; larger frames are a protocol error.
//    Throughput of one stream is bounded by window / round-trip time.
//
//    Error codes the agent emits: bad_request, headers_too_large,
//    unsupported_method, unsupported_upgrade, too_many_streams,
//    request_too_large, flow_control_error, protocol_error, local_unavailable,
//    local_timeout, local_tls_error, local_error, response_headers_too_large.
//    Suggested gateway mapping: local_unavailable/local_tls_error/local_error →
//    502, local_timeout → 504, request_too_large → 413, too_many_streams → 429.
//
//    Close codes: 4002 tunnel disabled / credential revoked (agent exits),
//    4003 replaced by a newer agent session (agent exits), 4008 protocol error
//    (agent reconnects). Anything else: agent reconnects with backoff.
// ═══════════════════════════════════════════════════════════════════════════

import http from 'http';
import https from 'https';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { WebSocket } from 'ws';
import { loadCredentials, CREDENTIALS_PATH } from '../config.mjs';
import { getPackageVersion } from '../version.mjs';
import { dispatcherFor, wsAgentFor } from '../proxy.mjs';

// ─── protocol constants & limits ─────────────────────────────────────────────

const PROTOCOL_VERSION = 1;
const SUBPROTOCOL = 'cobinar-tunnel.v1';
const SESSION_PATH = '/tunnels/session'; // the dashboard worker's real routes are flat (no /v1 prefix) — confirmed against the actual repo

const FRAME_REQUEST_DATA = 0x01;
const FRAME_RESPONSE_DATA = 0x02;
// WS-mode only, once a stream's request.start carried upgrade: true and the
// local service accepted (response.start status 101): these replace
// FRAME_REQUEST_DATA/FRAME_RESPONSE_DATA for that stream and are genuinely
// bidirectional, carrying one WS message each rather than a continuous
// byte stream. Must match the gateway's own copy of these two values
// exactly (TunnelGateway.ts).
const FRAME_WS_TEXT = 0x03;
const FRAME_WS_BINARY = 0x04;
const FRAME_HEADER_BYTES = 5;

const CLOSE_NORMAL = 1000;
const CLOSE_REVOKED = 4002;
const CLOSE_REPLACED = 4003;
const CLOSE_PROTOCOL_ERROR = 4008;

const LIMITS = {
  maxStreams: 64,
  // Request-body bytes the gateway may have in flight, per stream. A single stream's
  // throughput is capped at window / round-trip-time, so this is the main knob to tune.
  recvWindow: 1024 * 1024,
  maxFramePayload: 256 * 1024, // largest binary frame payload we accept — HTTP-mode (FRAME_REQUEST_DATA) only; see onBinary
  maxChunk: 64 * 1024, // largest response-body frame we send
  maxHeaderBytes: 64 * 1024,
  maxHeaderCount: 100,
  maxPathLength: 8192,
  // WS-mode only (FRAME_WS_TEXT/FRAME_WS_BINARY), either direction — must
  // match the gateway's own copy of this value (TunnelGateway.ts); see its
  // comment for why this is a separate, much larger number than
  // maxFramePayload.
  maxWsMessageBytes: 8 * 1024 * 1024,
  // The `ws` package's own maxPayload for this agent's connection to the
  // gateway: the largest single incoming WS message (frame header +
  // payload) it will accept before auto-terminating the connection. Needs
  // headroom over the larger of the two frame limits above, not just the
  // HTTP-mode one, now that a WS-mode frame can legitimately be this large.
  maxMessageBytes: 8 * 1024 * 1024 + FRAME_HEADER_BYTES + 4096,
  maxWindowGrant: 64 * 1024 * 1024,
};
const CREDIT_BATCH = LIMITS.recvWindow / 4;

const TIMING = {
  sessionRequestMs: 15_000,
  handshakeMs: 15_000,
  readyMs: 15_000,
  localConnectMs: 10_000,
  streamIdleMs: 120_000,
  sweepMs: 5_000,
  keepaliveMs: 30_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  stableAfterMs: 30_000,
  stopGraceMs: 3_000,
  stopPollMs: 1_000,
};

const STATE_DIR = path.join(path.dirname(CREDENTIALS_PATH), 'tunnels');

const AGENT_VERSION = getPackageVersion();

const USAGE = `Usage:
  dalus tunnel --start <TUNNEL_TOKEN> --port <target> [--api-base <url>]
  dalus tunnel --status
  dalus tunnel --stop
  dalus tunnel --tail [<hostname-or-pid>]

  <target> is where YOUR service listens, on this machine (loopback only):
    8080                       http://localhost:8080
    localhost:8080             http://localhost:8080
    127.0.0.1:8080             [::1]:8080
    https://localhost:8443     an HTTPS service (its certificate is verified)
  Forwards HTTP/HTTPS requests and WebSocket upgrades.
  --api-base defaults to the URL saved by "dalus login".

  --start runs in this terminal; stop it with Ctrl+C, or run
  "dalus tunnel --stop" from another terminal.
  --tail streams a running tunnel's log live, from another terminal — picks
  the one running tunnel automatically, or name one if several are running.
`;

class TunnelUsageError extends Error {}

class SessionError extends Error {
  constructor(message, { status = 0, fatal = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal;
    this.retryAfterMs = retryAfterMs;
  }
}

class StreamReject extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// ─── local target: explicit, loopback-only ───────────────────────────────────

function isLoopbackHost(hostname) {
  const h = String(hostname).toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || (net.isIPv4(h) && h.startsWith('127.'));
}

/** Parses the --port value into a validated loopback target. Accepts "8080",
 * "localhost:8080", "127.0.0.1:8080", "[::1]:8080", optionally with an
 * http:// or https:// prefix. Everything else (other hosts, private/LAN
 * addresses, 0.0.0.0, odd IPv4 spellings, userinfo, paths) is rejected — the
 * target is local configuration, never something the control plane or a
 * visitor can influence. */
function parseTarget(raw) {
  const fail = (why) => {
    throw new TunnelUsageError(
      `Unsupported --port target: ${why}\n` +
        'v1 only forwards to a loopback address: 8080, localhost:8080, 127.0.0.1:8080, [::1]:8080,\n' +
        'optionally prefixed with http:// or https://.',
    );
  };
  if (typeof raw !== 'string' || !raw.trim()) fail('a value is required.');

  let s = raw.trim();
  let scheme = 'http';
  const m = /^(https?):\/\/(.*)$/i.exec(s);
  if (m) {
    scheme = m[1].toLowerCase();
    s = m[2];
  }
  if (/^\d{1,5}$/.test(s)) s = `localhost:${s}`;
  s = s.replace(/\/$/, '');
  if (/[\s/?#@\\]/.test(s)) fail('paths, query strings, credentials and spaces are not allowed.');

  let host;
  let portStr;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end === -1 || s[end + 1] !== ':') fail('expected [::1]:<port>.');
    host = s.slice(1, end);
    portStr = s.slice(end + 2);
  } else {
    const idx = s.lastIndexOf(':');
    if (idx === -1 || s.indexOf(':') !== idx) fail('expected <host>:<port> (IPv6 needs brackets).');
    host = s.slice(0, idx);
    portStr = s.slice(idx + 1);
  }
  host = host.toLowerCase();

  if (!/^\d{1,5}$/.test(portStr) || Number(portStr) < 1 || Number(portStr) > 65535) fail('the port must be 1-65535.');
  const port = Number(portStr);

  let addrs;
  if (host === 'localhost') addrs = ['127.0.0.1', '::1'];
  else if (net.isIPv4(host) && host.startsWith('127.')) addrs = [host];
  else if (host === '::1') addrs = ['::1'];
  else fail('only localhost, 127.0.0.0/8 and ::1 are allowed (no LAN, private or public hosts).');

  return { scheme, hostname: host, port, addrs };
}

function tcpProbe(host, port, timeoutMs = 750) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

class Target {
  constructor(parsed) {
    this.scheme = parsed.scheme;
    this.hostname = parsed.hostname;
    this.port = parsed.port;
    this.addrs = parsed.addrs;
    this.active = parsed.addrs[0];
    this._probing = null;
  }

  get label() {
    const host = this.hostname.includes(':') ? `[${this.hostname}]` : this.hostname;
    return `${this.scheme}://${host}:${this.port}`;
  }

  /** `localhost` is pinned to a literal loopback address (never resolved via
   * DNS/hosts, so it can't be pointed elsewhere); this picks whichever of
   * 127.0.0.1 / ::1 the service is actually bound to. */
  async probe() {
    for (const addr of this.addrs) {
      if (await tcpProbe(addr, this.port)) {
        this.active = addr;
        return true;
      }
    }
    return false;
  }

  noteFailure(code) {
    if (this.addrs.length > 1 && code === 'ECONNREFUSED' && !this._probing) {
      this._probing = this.probe().finally(() => {
        this._probing = null;
      });
    }
  }
}

// ─── header handling ─────────────────────────────────────────────────────────

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BAD_VALUE_RE = /[\0\r\n]/;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function connectionListed(pairs) {
  const listed = new Set();
  for (const [name, value] of pairs) {
    if (name.toLowerCase() !== 'connection') continue;
    for (const part of value.split(',')) {
      const token = part.trim().toLowerCase();
      if (token) listed.add(token);
    }
  }
  return listed;
}

/** Validates and sanitizes the request headers the gateway sent. Strips
 * hop-by-hop headers (and anything named by Connection), `Expect` (no
 * 100-continue in v1) and any header carrying the tunnel token or session
 * ticket (defence in depth — the local service must never see them). Rejects
 * Upgrade requests, duplicate Host and conflicting Content-Length. */
function sanitizeRequestHeaders(pairs, { maxBytes = LIMITS.maxHeaderBytes, maxCount = LIMITS.maxHeaderCount, secrets = [] } = {}) {
  if (!Array.isArray(pairs) || pairs.length > maxCount) throw new StreamReject('bad_request', 'invalid header list');
  let bytes = 0;
  const norm = [];
  for (const p of pairs) {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || typeof p[1] !== 'string') {
      throw new StreamReject('bad_request', 'invalid header entry');
    }
    const [name, value] = p;
    if (!TOKEN_RE.test(name) || BAD_VALUE_RE.test(value)) throw new StreamReject('bad_request', 'invalid header');
    bytes += name.length + value.length + 4;
    if (bytes > maxBytes) throw new StreamReject('headers_too_large');
    norm.push([name, value]);
  }

  const listed = connectionListed(norm);
  const usable = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const out = [];
  const lengths = new Set();
  let hosts = 0;
  let upgrade = false;
  for (const [name, value] of norm) {
    const lower = name.toLowerCase();
    if (lower === 'upgrade') upgrade = true;
    if (HOP_BY_HOP.has(lower) || listed.has(lower) || lower === 'expect') continue;
    if (usable.some((s) => value.includes(s))) continue;
    if (lower === 'host') hosts++;
    if (lower === 'content-length') {
      if (!/^\d{1,15}$/.test(value.trim())) throw new StreamReject('bad_request', 'invalid content-length');
      lengths.add(Number(value.trim()));
      if (lengths.size > 1) throw new StreamReject('bad_request', 'conflicting content-length');
      if (lengths.size === 1 && out.some(([n]) => n.toLowerCase() === 'content-length')) continue;
    }
    out.push([name, value]);
  }
  if (upgrade) throw new StreamReject('unsupported_upgrade');
  if (hosts > 1) throw new StreamReject('bad_request', 'duplicate host header');
  return { headers: out, contentLength: lengths.size === 1 ? [...lengths][0] : null };
}

function sanitizeResponseHeaders(rawHeaders, { maxBytes = LIMITS.maxHeaderBytes, maxCount = LIMITS.maxHeaderCount } = {}) {
  const pairs = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) pairs.push([rawHeaders[i], rawHeaders[i + 1]]);
  const listed = connectionListed(pairs);
  const out = [];
  let bytes = 0;
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || listed.has(lower)) continue;
    bytes += name.length + value.length + 4;
    if (bytes > maxBytes || out.length >= maxCount) throw new StreamReject('response_headers_too_large');
    out.push([name, value]);
  }
  return out;
}

function validateRequestStart(msg, limits, secrets) {
  const { method, path: urlPath } = msg;
  if (typeof method !== 'string' || method.length > 32 || !TOKEN_RE.test(method)) {
    throw new StreamReject('bad_request', 'invalid method');
  }
  if (method.toUpperCase() === 'CONNECT') throw new StreamReject('unsupported_method');
  // Origin-form only. An absolute URL, "*" or an authority can never redirect the
  // request to another host: the connection target is local configuration.
  if (
    typeof urlPath !== 'string' ||
    urlPath.length === 0 ||
    urlPath.length > LIMITS.maxPathLength ||
    urlPath[0] !== '/' ||
    /[\x00-\x20\x7f#]/.test(urlPath)
  ) {
    throw new StreamReject('bad_request', 'invalid path');
  }
  const { headers, contentLength } = sanitizeRequestHeaders(msg.headers, {
    maxBytes: limits.maxHeaderBytes,
    secrets,
  });
  return { method, path: urlPath, headers, contentLength, hasBody: msg.has_body === true, upgrade: msg.upgrade === true };
}

function buildHeaderObject(pairs) {
  const byLower = new Map();
  for (const [name, value] of pairs) {
    const key = name.toLowerCase();
    const entry = byLower.get(key);
    if (entry) entry.values.push(value);
    else byLower.set(key, { name, values: [value] });
  }
  const obj = Object.create(null);
  for (const { name, values } of byLower.values()) obj[name] = values.length === 1 ? values[0] : values;
  return obj;
}

// ─── local errors → protocol error codes ─────────────────────────────────────

const ERROR_TEXT = {
  bad_request: 'The tunnel agent rejected the request.',
  headers_too_large: 'Request headers too large.',
  unsupported_method: 'Method not supported by the tunnel.',
  unsupported_upgrade: 'Upgrade requests are not supported in v1.',
  too_many_streams: 'The tunnel agent is at its concurrent request limit.',
  request_too_large: 'Request body too large.',
  flow_control_error: 'Flow-control violation.',
  protocol_error: 'Protocol violation.',
  local_unavailable: 'The local service is not accepting connections.',
  local_timeout: 'The local service did not respond in time.',
  local_tls_error: 'TLS verification of the local service failed.',
  local_error: 'The local service failed.',
  response_headers_too_large: 'The local service returned oversized headers.',
};

function classifyLocalError(err, responseStarted) {
  const c = (err && err.code) || '';
  if (responseStarted) return 'local_error';
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(c)) return 'local_unavailable';
  if (c === 'ETIMEDOUT' || c === 'LOCAL_TIMEOUT') return 'local_timeout';
  if (c.startsWith('ERR_TLS') || c.includes('CERT') || c === 'DEPTH_ZERO_SELF_SIGNED_CERT' || c === 'SELF_SIGNED_CERT_IN_CHAIN' || c === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return 'local_tls_error';
  }
  if (['ERR_INVALID_CHAR', 'ERR_UNESCAPED_CHARACTERS', 'ERR_INVALID_HTTP_TOKEN', 'ERR_HTTP_INVALID_HEADER_VALUE'].includes(c)) return 'bad_request';
  return 'local_error';
}

const DIAG_TEXT = {
  local_unavailable: (t) => `local service ${t.label} is not accepting connections — visitors get 502 until it is up`,
  local_timeout: (t) => `local service ${t.label} timed out — visitors get 504`,
  local_tls_error: (t) => `TLS verification of ${t.label} failed (is its certificate valid for "${t.hostname}"?) — visitors get 502`,
  local_error: (t) => `local service ${t.label} failed while handling a request`,
  response_headers_too_large: (t) => `local service ${t.label} returned oversized response headers`,
};

// ─── session request (control plane) ─────────────────────────────────────────

function normalizeApiBase(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new TunnelUsageError('--api-base must be a full URL, e.g. https://worker.example.com');
  }
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname)))) {
    throw new TunnelUsageError('The Cobinar API URL must use https:// (plain http:// is only accepted for loopback development).');
  }
  if (u.username || u.password) throw new TunnelUsageError('The Cobinar API URL must not contain credentials.');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.min(secs, 300)) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 300_000)) : 0;
}

function parseSession(body) {
  const bad = () => new SessionError('Cobinar returned an unexpected session response.');
  if (!body || typeof body !== 'object') throw bad();
  const { ticket, wsUrl, tunnelId, sessionId, hostname } = body;
  const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\s\x00-\x1f\x7f]/.test(v);
  if (!text(ticket, 4096) || !text(wsUrl, 2048) || !text(tunnelId, 128) || !text(sessionId, 128)) throw bad();
  let u;
  try {
    u = new URL(wsUrl);
  } catch {
    throw bad();
  }
  if (!(u.protocol === 'wss:' || (u.protocol === 'ws:' && isLoopbackHost(u.hostname))) || u.username || u.password) throw bad();
  return {
    ticket,
    wsUrl: u.toString(),
    tunnelId,
    sessionId,
    // host, optionally followed by /path/segments (Cobinar Tunnel addresses
    // a tunnel as tunnels.<base>/<username>/<name>, not a bare subdomain) —
    // still excludes whitespace, control characters, and query/fragment
    // markers, since this is a display string, not something ever parsed.
    hostname: typeof hostname === 'string' && /^[A-Za-z0-9.-]{1,253}(\/[A-Za-z0-9._-]{1,100}){0,8}$/.test(hostname) ? hostname : null,
  };
}

async function requestSession({ apiBase, token, fetchImpl = fetch, timeoutMs = TIMING.sessionRequestMs, signal }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let res;
    let raw;
    try {
      res = await fetchImpl(`${apiBase}${SESSION_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal: ac.signal,
      });
      raw = (await res.text()).slice(0, 65536);
    } catch (err) {
      const why = (err && err.cause && err.cause.code) || (err && err.name === 'AbortError' ? 'timed out' : 'network error');
      throw new SessionError(`could not reach ${new URL(apiBase).host} (${why})`);
    }

    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      /* non-JSON body */
    }
    const serverMsg = json && typeof json.error === 'string' ? json.error.slice(0, 160) : '';

    if (res.status === 200) return parseSession(json);
    if (res.status === 401 || res.status === 403) {
      throw new SessionError(
        `Cobinar rejected this tunnel token${serverMsg ? ` (${serverMsg})` : ''} — it may be invalid, rotated or revoked, or the tunnel is disabled.`,
        { status: res.status, fatal: true },
      );
    }
    if (res.status === 404) {
      throw new SessionError(
        `Cobinar returned 404 for ${SESSION_PATH} — check that --api-base points at the Cobinar worker that serves tunnels.`,
        { status: 404, fatal: true },
      );
    }
    if (res.status === 410) throw new SessionError('This tunnel has been deleted.', { status: 410, fatal: true });
    if (res.status === 429 || res.status >= 500) {
      throw new SessionError(`Cobinar is unavailable right now (HTTP ${res.status})`, {
        status: res.status,
        retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
      });
    }
    throw new SessionError(`Unexpected response from Cobinar (HTTP ${res.status}).`, { status: res.status, fatal: true });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function computeBackoff(attempt, { baseMs = TIMING.backoffBaseMs, maxMs = TIMING.backoffMaxMs } = {}, random = Math.random) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2)); // "equal jitter": [exp/2, exp]
}

const clampInt = (v, lo, hi, dflt) => (Number.isInteger(v) ? Math.min(Math.max(v, lo), hi) : dflt);

// ─── one multiplexed HTTP exchange ───────────────────────────────────────────

class Stream {
  constructor(conn, sid, start) {
    this.conn = conn;
    this.sid = sid;
    this.start = start;
    this.req = null;
    this.res = null;
    this.localWs = null; // set instead of req/res when start.upgrade is true — see openWebSocket
    this.closed = false;
    this.finished = false;
    this.responseStarted = false;
    this.reqEnded = false;
    this.reqBytes = 0;
    this.recvCredit = LIMITS.recvWindow; // request-body bytes the gateway may still send
    this.consumed = 0; // bytes written locally but not yet credited back
    this.sendWindow = conn.limits.sendWindow; // response-body bytes we may still send
    this.waiters = [];
    this.lastActivity = Date.now();
  }

  touch() {
    this.lastActivity = Date.now();
  }

  open() {
    const { agent } = this.conn;
    const target = agent.target;
    const headers = buildHeaderObject(this.start.headers);
    const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === 'host');
    if (!hasHost) headers.host = `${target.hostname.includes(':') ? `[${target.hostname}]` : target.hostname}:${target.port}`;
    if (this.start.hasBody && this.start.contentLength === null) headers['transfer-encoding'] = 'chunked';
    // The visitor's own Accept-Encoding (gzip/br/...) got this far via
    // request.start's headers, same as any other header — but asking the
    // local service not to compress at all is simpler and safer than
    // relaying whatever it would otherwise pick: this proxy's response path
    // (gateway DO -> Workers Response -> Cloudflare's own edge, which does
    // its own compression handling for what a Worker returns) is an extra
    // hop a plain Content-Encoding pass-through has to survive unchanged to
    // not end up mismatched with the actual bytes — and a visitor is shown
    // the raw compressed bytes as text the moment it doesn't. For a local
    // dev/debug tunnel, the bandwidth saved by compressing isn't worth
    // that fragility.
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'accept-encoding') delete headers[k];
    }
    headers['accept-encoding'] = 'identity';

    if (this.start.upgrade) return this.openWebSocket(headers);

    const opts = {
      method: this.start.method,
      path: this.start.path,
      headers,
      host: target.active,
      port: target.port,
      setHost: false,
      agent: agent.httpAgent(target.scheme),
    };
    // A literal loopback address is dialled, but certificate verification still
    // happens against the name the user typed. Verification is never relaxed.
    if (target.scheme === 'https' && target.hostname === 'localhost') opts.servername = 'localhost';

    let req;
    try {
      req = (target.scheme === 'https' ? https : http).request(opts);
    } catch (err) {
      return this.fail(classifyLocalError(err, false) === 'bad_request' ? 'bad_request' : 'local_error', err);
    }
    this.req = req;
    req.setNoDelay(true);
    req.on('error', (err) => this.onLocalError(err));
    req.on('response', (res) => this.onResponse(res));
    req.on('socket', (socket) => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('connect timeout'), { code: 'LOCAL_TIMEOUT' })), agent.timing.localConnectMs);
      const clear = () => clearTimeout(timer);
      socket.once('connect', clear);
      socket.once('close', clear);
    });
  }

  /** start.upgrade is true: a visitor's own WebSocket upgrade, forwarded
   * here as a request.start same as any other — this is a SEPARATE
   * handshake against the local service (see TunnelGateway.ts's Routing
   * comment for why that's fine), done with the `ws` package already used
   * for this agent's own connection to the gateway rather than hand-rolling
   * the Upgrade handshake over raw http.request. */
  openWebSocket(headers) {
    const { agent } = this.conn;
    const target = agent.target;
    // A separate handshake gets a separate key the `ws` package generates
    // itself; none of the visitor's own negotiation (which the gateway
    // already stripped Upgrade/Connection from as hop-by-hop anyway)
    // carries over AS HEADERS. The one exception is the subprotocol,
    // captured below before it's deleted here along with the rest —
    // that one gets properly RE-REQUESTED, not forwarded as a header,
    // since this is a real, separate handshake with its own negotiation.
    let requestedProtocols;
    for (const k of Object.keys(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'sec-websocket-protocol') requestedProtocols = headers[k];
      if (lower.startsWith('sec-websocket-') || lower === 'connection' || lower === 'upgrade') delete headers[k];
    }
    const scheme = target.scheme === 'https' ? 'wss' : 'ws';
    const url = `${scheme}://${target.active}:${target.port}${this.start.path}`;
    const opts = { headers, agent: agent.httpAgent(target.scheme) };
    if (target.scheme === 'https' && target.hostname === 'localhost') opts.servername = 'localhost';

    let ws;
    try {
      // Request the SAME subprotocol(s) the visitor's own browser asked
      // for — confirmed against a real local ttyd, not assumed: without
      // this, ttyd's own handshake still completes (101, same as always),
      // but ttyd's backend never engages its terminal-streaming protocol
      // handler, so the connection just sits open and silent forever — no
      // error, no close, nothing, which is exactly "the websocket
      // connection passed but nothing arrived". A local service that
      // never requests one (confirmed separately against VS Code
      // Server's own actual browser bundle: no Sec-WebSocket-Protocol
      // anywhere in it) gets `requestedProtocols` undefined here, so this
      // is an exact no-op for it — nothing changes for anything that was
      // already working.
      ws = requestedProtocols
        ? new WebSocket(url, requestedProtocols.split(',').map((p) => p.trim()).filter(Boolean), opts)
        : new WebSocket(url, opts);
    } catch (err) {
      return this.fail('local_error', err);
    }
    this.localWs = ws;
    // One connect-timeout timer, mirroring the plain-HTTP path above
    // exactly, rather than also setting the `ws` package's own
    // handshakeTimeout and risking the two disagreeing about how long a
    // local handshake gets.
    const connectTimer = setTimeout(() => ws.terminate(), agent.timing.localConnectMs);
    const clearConnectTimer = () => clearTimeout(connectTimer);

    ws.on('unexpected-response', (_req, res) => {
      clearConnectTimer();
      // The local service answered but declined the upgrade (a plain HTTP
      // response, not 101) — relay it exactly like any other exchange;
      // onResponse doesn't know or care that this stream started as an
      // upgrade attempt.
      this.onResponse(res);
    });
    ws.on('open', () => {
      clearConnectTimer();
      if (this.closed) {
        ws.close();
        return;
      }
      this.responseStarted = true;
      this.touch();
      this.conn.send({ t: 'response.start', sid: this.sid, status: 101, headers: [] });
    });
    ws.on('message', (data, isBinary) => this.onWsData(data, isBinary));
    ws.on('close', (code, reasonBuf) => {
      clearConnectTimer();
      if (this.closed) return;
      this.conn.send({ t: 'stream.close', sid: this.sid, code, reason: Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8').slice(0, 120) : '' });
      this.destroy();
    });
    ws.on('error', (err) => {
      clearConnectTimer();
      if (this.closed) return;
      if (!this.responseStarted) return this.fail(classifyLocalError(err, false), err);
      this.onLocalError(err);
    });
  }

  // WS-mode only: a message from the local service, relay it to the
  // gateway as a FRAME_WS_TEXT/FRAME_WS_BINARY frame exactly as received —
  // text stays text, binary stays binary.
  onWsData(data, isBinary) {
    if (this.closed) return;
    this.touch();
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (chunk.length > LIMITS.maxWsMessageBytes) {
      // Scoped to just this stream (the gateway would reject it the same
      // way on arrival regardless, per its own maxWsMessageBytes check —
      // failing here first just skips transmitting a multi-megabyte frame
      // that would only be rejected on the other end anyway).
      this.conn.send({ t: 'stream.error', sid: this.sid, code: 'message_too_large' });
      if (this.localWs && this.localWs.readyState === WebSocket.OPEN) {
        try {
          this.localWs.close(1009, 'message too large');
        } catch {
          this.localWs.terminate();
        }
      }
      return this.destroy();
    }
    this.conn.sendData(isBinary ? FRAME_WS_BINARY : FRAME_WS_TEXT, this.sid, chunk).catch(() => this.destroy());
  }

  // WS-mode only: the gateway reports the visitor's WebSocket closed (its
  // own stream.close, sent from webSocketClose) — close the local
  // connection with that same code/reason rather than destroy()'s generic
  // teardown, then clean up without echoing another stream.close back.
  onCloseFromGateway(msg) {
    if (this.closed || !this.localWs) return;
    const code = Number.isInteger(msg.code) && msg.code >= 1000 && msg.code <= 4999 ? msg.code : 1000;
    const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 120) : '';
    if (this.localWs.readyState === WebSocket.OPEN) {
      try {
        this.localWs.close(code, reason);
      } catch {
        this.localWs.terminate();
      }
    } else {
      this.localWs.terminate();
    }
    this.destroy();
  }

  // request body: gateway → local service
  onRequestData(buf) {
    if (this.closed) return;
    if (this.reqEnded) return this.fail('protocol_error');
    const n = buf.length;
    if (n === 0) return;
    // An upgrade stream has no this.req at all — open() routed it straight
    // to openWebSocket() instead (see the constructor and onRequestEnd's
    // comment below). An upgrade handshake request body is always empty in
    // every real case this has ever been tested against, so this is
    // defensive rather than a known live path — but silently dropping it is
    // clearly safer than a null-deref crash on this.req.write() below if
    // some client out there ever does send one.
    if (!this.req) return;
    if (n > this.recvCredit) return this.fail('flow_control_error');
    this.recvCredit -= n;
    this.reqBytes += n;
    if (!this.start.hasBody || (this.start.contentLength !== null && this.reqBytes > this.start.contentLength)) {
      return this.fail('bad_request');
    }
    if (this.reqBytes > this.conn.limits.maxRequestBodyBytes) return this.fail('request_too_large');
    this.touch();
    this.req.write(buf, (err) => {
      if (err || this.closed) return;
      this.touch();
      this.consumed += n;
      if (!this.reqEnded && this.consumed >= CREDIT_BATCH) {
        this.conn.send({ t: 'stream.window', sid: this.sid, bytes: this.consumed });
        this.recvCredit += this.consumed;
        this.consumed = 0;
      }
    });
  }

  onRequestEnd() {
    if (this.closed) return;
    if (this.reqEnded) return this.fail('protocol_error');
    this.reqEnded = true;
    if (this.start.contentLength !== null && this.reqBytes !== this.start.contentLength) return this.fail('bad_request');
    // Every upgrade stream reaches exactly this point: the gateway relays
    // request.end for the original handshake request like any other
    // request (that request's body — always empty for a real WebSocket
    // upgrade — still formally "ends"), but open() sent this stream to
    // openWebSocket() instead of the this.req = req path, specifically
    // because it's an upgrade (see the constructor's comment on localWs).
    // There is no local HTTP request to end, so doing it unconditionally
    // crashed the whole agent process on the very first upgrade a tunnel
    // ever relayed — code-server's editor connection included.
    if (!this.req) return;
    this.req.end();
  }

  // response: local service → gateway
  onResponse(res) {
    if (this.closed) {
      res.destroy();
      return;
    }
    let headers;
    try {
      headers = sanitizeResponseHeaders(res.rawHeaders);
    } catch (err) {
      res.destroy();
      return this.fail(err.code || 'local_error', err);
    }
    this.res = res;
    this.responseStarted = true;
    this.touch();
    this.conn.send({ t: 'response.start', sid: this.sid, status: res.statusCode, headers });
    this.pump(res);
  }

  async pump(res) {
    try {
      for await (const chunk of res) {
        for (let off = 0; off < chunk.length; ) {
          const n = await this.acquire(Math.min(LIMITS.maxChunk, chunk.length - off));
          await this.conn.sendData(FRAME_RESPONSE_DATA, this.sid, chunk.subarray(off, off + n));
          off += n;
          this.touch();
        }
      }
      if (this.closed) return;
      this.finished = true;
      this.conn.send({ t: 'response.end', sid: this.sid });
      this.destroy();
    } catch (err) {
      if (!this.closed) this.fail('local_error', err);
    }
  }

  /** Waits for send credit (flow control) and takes up to `max` bytes of it. */
  acquire(max) {
    if (this.closed) return Promise.reject(new Error('stream closed'));
    if (this.sendWindow > 0) {
      const n = Math.min(max, this.sendWindow);
      this.sendWindow -= n;
      return Promise.resolve(n);
    }
    return new Promise((resolve, reject) => this.waiters.push({ max, resolve, reject }));
  }

  onWindow(bytes) {
    if (this.closed) return;
    if (!Number.isInteger(bytes) || bytes < 1 || this.sendWindow + bytes > LIMITS.maxWindowGrant) return this.fail('flow_control_error');
    this.sendWindow += bytes;
    this.touch();
    while (this.waiters.length > 0 && this.sendWindow > 0) {
      const w = this.waiters.shift();
      const n = Math.min(w.max, this.sendWindow);
      this.sendWindow -= n;
      w.resolve(n);
    }
  }

  onLocalError(err) {
    if (this.closed) return;
    const code = classifyLocalError(err, this.responseStarted);
    if (err && err.code === 'ECONNREFUSED') this.conn.agent.target.noteFailure(err.code);
    this.fail(code, err);
  }

  /** Visitor went away (gateway sent stream.error): stop quietly. */
  cancel() {
    this.destroy();
  }

  fail(code, err) {
    if (this.closed) return;
    this.conn.send({ t: 'stream.error', sid: this.sid, code, message: ERROR_TEXT[code] });
    this.conn.agent.diag(code, err);
    this.destroy();
  }

  sweep(now) {
    if (this.localWs) return; // a WS-mode stream is expected to idle far longer than a normal exchange; its own close/error ends it, not this
    if (!this.closed && now - this.lastActivity > this.conn.agent.timing.streamIdleMs) {
      this.fail('local_timeout', Object.assign(new Error('idle'), { code: 'LOCAL_TIMEOUT' }));
    }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.conn.streams.delete(this.sid);
    for (const w of this.waiters.splice(0)) w.reject(new Error('stream closed'));
    if (this.res && !this.res.destroyed && !this.finished) this.res.destroy();
    if (this.req && !this.req.destroyed) this.req.destroy();
    if (this.localWs && this.localWs.readyState !== WebSocket.CLOSED && this.localWs.readyState !== WebSocket.CLOSING) {
      try {
        this.localWs.close(1001, 'tunnel closing');
      } catch {
        try {
          this.localWs.terminate();
        } catch {
          /* already gone */
        }
      }
    }
  }
}

// ─── one WSS connection ──────────────────────────────────────────────────────

class Connection {
  constructor(agent, session) {
    this.agent = agent;
    this.session = session;
    this.streams = new Map();
    this.ws = null;
    this.ready = false;
    this.limits = null;
    this.finished = false;
    this.onlineAt = 0;
    this.lastRx = Date.now();
    // Tracked separately from lastRx: evidence the LOCAL write side of this
    // socket is alive and making progress, independent of whether the
    // gateway has sent anything back recently. A one-directional burst
    // (relaying a big response from a local service like code-server, where
    // almost everything flows agent -> gateway for a while) queues our own
    // ping behind that same backlog on this one ordered socket, so a pong
    // can legitimately lag far behind the 3x keepalive window below even
    // though the connection is completely healthy. See the keepalive check
    // in onGatewayReady for how this is used alongside lastRx.
    this.lastTx = Date.now();
    this.handshakeStatus = 0;
    this.protocolFault = null;
    this.lastError = null;
  }

  run() {
    return new Promise((resolve) => {
      this.resolve = resolve;
      // No subprotocol requested (previously [SUBPROTOCOL]): the `ws`
      // library's client hard-errors a handshake ("Server sent no
      // subprotocol") whenever the client offers one and the server's 101
      // doesn't echo it back — confirmed directly, not assumed — and
      // Cloudflare's own Durable Object WebSocket examples never echo one.
      // Requesting none sidesteps that failure mode entirely; the
      // agent.ready/gateway.ready protocol_version exchange right below is
      // the real, and more expressive, compatibility check.
      const ws = new WebSocket(this.session.wsUrl, {
        headers: { authorization: `Bearer ${this.session.ticket}` },
        handshakeTimeout: this.agent.timing.handshakeMs,
        maxPayload: LIMITS.maxMessageBytes,
        perMessageDeflate: false, // bodies are usually compressed already; don't burn CPU on either end
        followRedirects: false,
        // undefined when no proxy is configured — the `ws` package treats
        // a missing `agent` exactly like one that was never mentioned, so
        // this never changes behaviour for the common case. See
        // ../proxy.mjs: never applied to openWebSocket's OWN connection
        // below, which is to the local service, not the gateway.
        agent: wsAgentFor(this.session.wsUrl),
      });
      this.ws = ws;
      ws.on('open', () => this.onOpen());
      ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
      ws.on('pong', () => {
        this.lastRx = Date.now();
      });
      ws.on('unexpected-response', (_req, res) => {
        this.handshakeStatus = res.statusCode || 0;
        res.resume();
        ws.terminate();
      });
      ws.on('error', (err) => {
        this.lastError = err;
      });
      ws.on('close', (code, reason) => this.onClose(code, reason));
    });
  }

  onOpen() {
    // Requested via the `protocols` array below; not hard-required to be
    // echoed back. The real compatibility check is protocol_version in the
    // agent.ready/gateway.ready exchange that follows — a gateway that
    // doesn't echo the subprotocol but does speak the JSON handshake
    // correctly is still a correct gateway, just not one worth refusing
    // to talk to over an unconfirmed detail of a single upgrade header.
    this.send({
      t: 'agent.ready',
      protocol_version: PROTOCOL_VERSION,
      agent: { name: 'dalus', version: AGENT_VERSION },
      recv_window: LIMITS.recvWindow,
      max_streams: LIMITS.maxStreams,
    });
    this.readyTimer = setTimeout(() => this.protocolError('gateway.ready timeout'), this.agent.timing.readyMs);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  sendData(kind, sid, chunk) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error('socket closed'));
      const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + chunk.length);
      frame[0] = kind;
      frame.writeUInt32BE(sid, 1);
      chunk.copy(frame, FRAME_HEADER_BYTES);
      this.ws.send(frame, { binary: true }, (err) => {
        if (err) return reject(err);
        this.lastTx = Date.now();
        resolve();
      });
    });
  }

  protocolError(reason) {
    if (this.protocolFault || this.finished) return;
    this.protocolFault = reason;
    this.agent.logLine(`protocol error from gateway: ${reason}`);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(CLOSE_PROTOCOL_ERROR, reason.slice(0, 100));
    else this.ws.terminate();
  }

  onMessage(data, isBinary) {
    if (this.protocolFault) return;
    this.lastRx = Date.now();
    if (isBinary) return this.onBinary(data);

    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return this.protocolError('invalid JSON');
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return this.protocolError('invalid message');

    if (!this.ready) {
      if (msg.t !== 'gateway.ready') return this.protocolError(`unexpected ${msg.t.slice(0, 40)} before gateway.ready`);
      return this.onGatewayReady(msg);
    }
    switch (msg.t) {
      case 'request.start':
        return this.onRequestStart(msg);
      case 'request.end':
        return this.withStream(msg, (s) => s.onRequestEnd());
      case 'stream.window':
        return this.withStream(msg, (s) => s.onWindow(msg.bytes));
      case 'stream.error':
        return this.withStream(msg, (s) => s.cancel());
      case 'stream.close':
        // WS-mode only: the gateway reports the visitor's WebSocket closed.
        return this.withStream(msg, (s) => s.onCloseFromGateway(msg));
      default:
        return this.protocolError(`unknown message type ${msg.t.slice(0, 40)}`);
    }
  }

  withStream(msg, fn) {
    if (!Number.isInteger(msg.sid) || msg.sid < 0 || msg.sid > 0xffffffff) return this.protocolError('invalid stream id');
    const stream = this.streams.get(msg.sid);
    if (stream) fn(stream); // late frames for a stream that already finished are expected and ignored
  }

  onBinary(buf) {
    if (!this.ready || buf.length < FRAME_HEADER_BYTES) return this.protocolError('invalid binary frame');
    const kind = buf[0];
    if (kind !== FRAME_REQUEST_DATA && kind !== FRAME_WS_TEXT && kind !== FRAME_WS_BINARY) return this.protocolError('invalid binary frame');
    const payload = buf.subarray(FRAME_HEADER_BYTES);
    const stream = this.streams.get(buf.readUInt32BE(1));
    if (kind === FRAME_REQUEST_DATA) {
      // HTTP-mode: the gateway agreed to chunk at maxFramePayload, so a
      // frame over that means a confused or misbehaving gateway — worth
      // closing the whole connection over, same as any other protocol
      // violation.
      if (payload.length > LIMITS.maxFramePayload) return this.protocolError('frame too large');
      if (stream) stream.onRequestData(payload);
      return;
    }
    // FRAME_WS_TEXT/FRAME_WS_BINARY: a visitor's own WS message, relayed
    // here by the gateway. maxWsMessageBytes, not maxFramePayload — the
    // gateway's own check before ever sending this uses the same larger
    // limit (see TunnelGateway.ts's onVisitorMessage), so this is a
    // sanity check against a future gateway bug or version mismatch, not
    // an expected rejection path; failing just this one stream rather than
    // the whole connection either way.
    if (payload.length > LIMITS.maxWsMessageBytes) {
      if (!stream) return;
      this.send({ t: 'stream.error', sid: stream.sid, code: 'message_too_large' });
      if (stream.localWs && stream.localWs.readyState === WebSocket.OPEN) {
        try {
          stream.localWs.close(1009, 'message too large');
        } catch {
          stream.localWs.terminate();
        }
      }
      stream.destroy();
      return;
    }
    if (!stream || !stream.localWs || stream.localWs.readyState !== WebSocket.OPEN) return;
    try {
      stream.localWs.send(payload, { binary: kind === FRAME_WS_BINARY });
    } catch (err) {
      stream.fail('local_error', err);
    }
  }

  onGatewayReady(msg) {
    if (msg.protocol_version !== PROTOCOL_VERSION) {
      this.fatalReason = `The gateway speaks tunnel protocol ${String(msg.protocol_version).slice(0, 20)}, this dalus speaks ${PROTOCOL_VERSION}. Update dalus ("npm i -g @cobinar/dalus").`;
      return this.protocolError('unsupported protocol version');
    }
    const l = msg.limits && typeof msg.limits === 'object' ? msg.limits : {};
    this.limits = {
      maxStreams: clampInt(l.max_streams, 1, LIMITS.maxStreams, LIMITS.maxStreams),
      // If the gateway doesn't say, assume the smallest window anyone would pick, not ours.
      sendWindow: clampInt(l.recv_window, 16 * 1024, 4 * 1024 * 1024, 64 * 1024),
      maxHeaderBytes: clampInt(l.max_header_bytes, 1024, LIMITS.maxHeaderBytes, LIMITS.maxHeaderBytes),
      keepaliveMs: l.keepalive_ms === 0 ? 0 : clampInt(l.keepalive_ms, 1000, 300_000, this.agent.timing.keepaliveMs),
      maxRequestBodyBytes: Number.isFinite(l.max_request_body_bytes) && l.max_request_body_bytes > 0 ? l.max_request_body_bytes : Infinity,
    };
    this.ready = true;
    this.onlineAt = Date.now();
    clearTimeout(this.readyTimer);
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const s of [...this.streams.values()]) s.sweep(now);
    }, this.agent.timing.sweepMs);
    if (this.limits.keepaliveMs > 0) {
      this.pingTimer = setInterval(() => {
        // Dead only if BOTH directions have been quiet: a steady outbound
        // relay (this.lastTx) is just as much proof of a live socket as a
        // received byte (this.lastRx) is, and treating a one-directional
        // burst as silence is exactly what made large transfers (code-server
        // loading its editor UI, say) look dead mid-stream and get
        // reconnected out from under themselves.
        if (Date.now() - Math.max(this.lastRx, this.lastTx) > this.limits.keepaliveMs * 3) return this.ws.terminate();
        if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
      }, this.limits.keepaliveMs);
    }
    this.agent.onOnline(this);
  }

  onRequestStart(msg) {
    if (!Number.isInteger(msg.sid) || msg.sid < 0 || msg.sid > 0xffffffff) return this.protocolError('invalid stream id');
    if (this.streams.has(msg.sid)) return this.protocolError('duplicate stream id');
    if (this.streams.size >= this.limits.maxStreams) {
      return this.send({ t: 'stream.error', sid: msg.sid, code: 'too_many_streams', message: ERROR_TEXT.too_many_streams });
    }
    let start;
    try {
      start = validateRequestStart(msg, this.limits, this.agent.secrets());
    } catch (err) {
      if (!(err instanceof StreamReject)) throw err;
      return this.send({ t: 'stream.error', sid: msg.sid, code: err.code, message: ERROR_TEXT[err.code] });
    }
    const stream = new Stream(this, msg.sid, start);
    this.streams.set(msg.sid, stream);
    stream.open();
  }

  /** Graceful stop: tell the gateway, close with 1000, force after a grace period. */
  shutdown() {
    const ws = this.ws;
    if (!ws || this.finished) return;
    if (ws.readyState === WebSocket.OPEN) {
      this.send({ t: 'agent.shutdown', reason: 'user_stop' });
      ws.close(CLOSE_NORMAL, 'agent shutdown');
      this.shutdownTimer = setTimeout(() => ws.terminate(), this.agent.timing.stopGraceMs);
    } else if (ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  }

  onClose(code, reason) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.readyTimer);
    clearTimeout(this.shutdownTimer);
    clearInterval(this.sweepTimer);
    clearInterval(this.pingTimer);
    for (const s of [...this.streams.values()]) s.destroy();
    this.resolve({
      code,
      reason: reason ? reason.toString('utf8') : '',
      handshakeStatus: this.handshakeStatus,
      onlineMs: this.onlineAt ? Date.now() - this.onlineAt : 0,
      wasOnline: this.onlineAt > 0,
      protocolFault: this.protocolFault,
      fatalReason: this.fatalReason || null,
      error: this.lastError,
    });
  }
}

// ─── the agent: session → connect → serve → reconnect ────────────────────────

class TunnelAgent {
  constructor({ apiBase, token, target, log = console.log, onState = () => {}, timing = {}, fetchImpl = fetch, random = Math.random }) {
    this.apiBase = apiBase;
    this.token = token;
    this.target = target;
    this.log = log;
    this.onState = onState;
    this.timing = { ...TIMING, ...timing };
    this.fetchImpl = fetchImpl;
    this.random = random;
    this.stopping = false;
    this.startedAt = new Date().toISOString();
    this.reconnects = 0;
    this.tunnelInfo = null;
    this.lastError = null;
    this.everOnline = false;
    this.stats = { sessions: 0 };
    this._tickets = []; // recent session tickets, kept only so they can be redacted from logs
    this._agents = {};
    this._current = null;
    this._wake = null;
    this._sessionAbort = null;
    this._lastDiag = {};
  }

  secrets() {
    return [this.token, ...this._tickets];
  }

  redact(text) {
    let out = String(text);
    for (const s of this.secrets()) if (s) out = out.split(s).join('[redacted]');
    return out;
  }

  logLine(text) {
    this.log(`[${new Date().toLocaleTimeString()}] ${this.redact(text)}`);
  }

  diag(code, err) {
    const text = DIAG_TEXT[code];
    if (!text) return;
    const now = Date.now();
    if (now - (this._lastDiag[code] || 0) < 5000) return;
    this._lastDiag[code] = now;
    this.logLine(`${text(this.target)}${err && err.code && err.code !== 'LOCAL_TIMEOUT' ? ` (${err.code})` : ''}`);
  }

  httpAgent(scheme) {
    if (!this._agents[scheme]) {
      const Agent = scheme === 'https' ? https.Agent : http.Agent;
      // No connection pooling: loopback connects are ~free, and it avoids the classic race where the
      // local server closes an idle keep-alive socket just as we reuse it (spurious ECONNRESET → 502).
      this._agents[scheme] = new Agent({ keepAlive: false, maxSockets: LIMITS.maxStreams });
    }
    return this._agents[scheme];
  }

  setState(status) {
    this.status = status;
    this.onState({
      status,
      tunnelId: this.tunnelInfo ? this.tunnelInfo.tunnelId : null,
      hostname: this.tunnelInfo ? this.tunnelInfo.hostname : null,
      target: this.target.label,
      startedAt: this.startedAt,
      reconnects: this.reconnects,
      lastError: this.lastError,
    });
  }

  onOnline(conn) {
    const info = conn.session;
    if (this.everOnline) {
      this.reconnects++;
      this.logLine('Reconnected.');
    } else {
      this.everOnline = true;
      // setState first: it's what gives state.logFile its value (see
      // StateFile.update), so the very banner announcing the tunnel is
      // online is itself captured for "dalus tunnel --tail" rather than
      // lost before the log file exists to catch it.
      this.setState('online');
      this.log('');
      this.log('Tunnel online');
      this.log(`  Public URL : ${info.hostname ? `https://${info.hostname}` : '(hostname not reported)'}`);
      this.log(`  Forwarding : ${this.target.label}`);
      this.log('  Stop with Ctrl+C, or run "dalus tunnel --stop" from another terminal.');
      this.log('');
    }
    this.lastError = null;
    this.setState('online'); // harmless to repeat for the branch above — same status, just updates the file again
  }

  stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.setState('stopping');
    if (this._sessionAbort) this._sessionAbort.abort();
    if (this._current) this._current.shutdown();
    if (this._wake) this._wake();
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      this._wake = done;
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** Decides what a finished connection means. */
  _classify(outcome) {
    if (outcome.fatalReason) return { stop: true, message: outcome.fatalReason };
    if (outcome.code === CLOSE_REVOKED) return { stop: true, message: 'This tunnel was disabled or its credential was revoked.' };
    if (outcome.code === CLOSE_REPLACED) return { stop: true, message: 'Another dalus agent connected to this tunnel and replaced this session.' };
    return { stop: false };
  }

  async run() {
    let attempt = 0;
    try {
      while (!this.stopping) {
        this.setState(this.everOnline ? 'reconnecting' : 'connecting');
        let retryAfterMs = 0;
        let why;
        try {
          this._sessionAbort = new AbortController();
          const session = await requestSession({
            apiBase: this.apiBase,
            token: this.token,
            fetchImpl: this.fetchImpl,
            timeoutMs: this.timing.sessionRequestMs,
            signal: this._sessionAbort.signal,
          });
          this._sessionAbort = null;
          this._tickets.push(session.ticket);
          if (this._tickets.length > 8) this._tickets.shift();
          this.tunnelInfo = session;
          this.stats.sessions++;
          if (this.stopping) break;

          const conn = new Connection(this, session);
          this._current = conn;
          const outcome = await conn.run();
          this._current = null;
          if (this.stopping) break;

          const verdict = this._classify(outcome);
          if (verdict.stop) {
            this.lastError = verdict.message;
            this.logLine(verdict.message);
            return { reason: 'fatal', message: verdict.message };
          }
          if (outcome.onlineMs >= this.timing.stableAfterMs) attempt = 0;
          why = outcome.handshakeStatus
            ? `gateway refused the connection (HTTP ${outcome.handshakeStatus})`
            : outcome.protocolFault
              ? `protocol error (${outcome.protocolFault})`
              : outcome.wasOnline
                ? `connection lost (code ${outcome.code})`
                : `could not connect${outcome.error ? ` (${outcome.error.code || outcome.error.message})` : ''}`;
        } catch (err) {
          this._sessionAbort = null;
          if (this.stopping) break;
          if (err instanceof SessionError && err.fatal) {
            this.lastError = err.message;
            this.logLine(err.message);
            return { reason: 'fatal', message: err.message };
          }
          retryAfterMs = err instanceof SessionError ? err.retryAfterMs : 0;
          why = err instanceof SessionError ? err.message : `unexpected error: ${err && err.message}`;
        }

        attempt++;
        const delay = Math.max(computeBackoff(attempt, { baseMs: this.timing.backoffBaseMs, maxMs: this.timing.backoffMaxMs }, this.random), retryAfterMs);
        this.lastError = this.redact(why);
        this.setState('reconnecting');
        this.logLine(`${this.lastError}. Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${attempt})...`);
        await this._sleep(delay);
      }
      return { reason: 'stopped' };
    } finally {
      for (const a of Object.values(this._agents)) a.destroy();
    }
  }
}

// ─── local state (for --status / --stop) ─────────────────────────────────────
// A foreground agent can't be signalled portably (Windows has no graceful
// SIGTERM), so each running agent keeps a small advisory file under
// ~/.dalus/tunnels/ and polls for a sibling .stop marker. No secrets in here.

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

class StateFile {
  constructor(dir = STATE_DIR, pid = process.pid) {
    this.dir = dir;
    this.pid = pid;
    this.file = null;
    this.stopFile = null;
    this.logFile = null;
  }

  update(snapshot) {
    if (!snapshot.tunnelId) return;
    const id = String(snapshot.tunnelId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
    this.file = path.join(this.dir, `${id}.${this.pid}.json`);
    this.stopFile = path.join(this.dir, `${id}.${this.pid}.stop`);
    this.logFile = path.join(this.dir, `${id}.${this.pid}.log`);
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: this.pid, ...snapshot, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      /* advisory only */
    }
  }

  // Written to by startCommand's log wrapper, so "dalus tunnel --tail" in
  // another terminal has something to follow — see listAgents/tailCommand.
  // this.logFile only exists from the same moment this.file first does
  // (both derived together, above), so there's no window where --tail can
  // find the agent via --status's own listAgents() but has no log yet.
  appendLog(line) {
    if (!this.logFile) return;
    try {
      fs.appendFileSync(this.logFile, line + '\n', { mode: 0o600 });
    } catch {
      /* advisory only, same as update() */
    }
  }

  stopRequested() {
    return Boolean(this.stopFile) && fs.existsSync(this.stopFile);
  }

  remove() {
    for (const f of [this.file, this.stopFile, this.logFile]) {
      try {
        if (f) fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  }
}

function listAgents(dir = STATE_DIR) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      out.push({ file, data, alive: Number.isInteger(data.pid) && pidAlive(data.pid) });
    } catch {
      /* partial write or junk — ignore */
    }
  }
  return out;
}

function formatUptime(iso) {
  const secs = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
}

// Shared by statusCommand and tailCommand: a dead agent's .json, plus
// whichever of its .stop/.log siblings happened to still be lying around
// (an agent that never got that far never made a .log in the first place,
// so unlinking one that doesn't exist is just a no-op, same as the others).
function cleanupDeadAgent(jsonFile) {
  for (const f of [jsonFile, jsonFile.replace(/\.json$/, '.stop'), jsonFile.replace(/\.json$/, '.log')]) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
}

function statusCommand() {
  const agents = listAgents();
  const live = agents.filter((a) => a.alive);
  for (const a of agents.filter((x) => !x.alive)) cleanupDeadAgent(a.file);
  if (live.length === 0) {
    console.log('No tunnel agents are running on this machine.');
    return;
  }
  for (const { data } of live) {
    console.log(`${data.hostname ? `https://${data.hostname}` : data.tunnelId}  ->  ${data.target}`);
    console.log(`  status ${data.status}  |  pid ${data.pid}  |  up ${formatUptime(data.startedAt)}  |  reconnects ${data.reconnects}`);
    if (data.lastError) console.log(`  last issue: ${data.lastError}`);
  }
}

async function stopCommand() {
  const live = listAgents().filter((a) => a.alive);
  if (live.length === 0) {
    console.log('No tunnel agents are running on this machine.');
    return;
  }
  for (const { file, data } of live) {
    const label = data.hostname || data.tunnelId;
    try {
      fs.writeFileSync(file.replace(/\.json$/, '.stop'), '');
    } catch (err) {
      console.error(`Could not signal ${label}: ${err.message}`);
      process.exitCode = 1;
      continue;
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && pidAlive(data.pid) && fs.existsSync(file)) await new Promise((r) => setTimeout(r, 200));
    if (pidAlive(data.pid) && fs.existsSync(file)) {
      try {
        process.kill(data.pid, 'SIGTERM');
      } catch {
        /* already exiting */
      }
      console.log(`Stopped ${label} (forced after 10s).`);
    } else {
      console.log(`Stopped ${label}.`);
    }
  }
}

// Matches one running agent against what the person typed for --tail: its
// pid exactly, its hostname exactly, or a case-insensitive substring of
// either its hostname or its raw tunnelId (hostnames are the normal case;
// tunnelId is there for the rare moment a tunnel is up but not yet assigned
// one). Exact pid/hostname first, so a tunnelId that happens to contain
// another live tunnel's hostname as a substring can never steal the match.
function matchAgents(live, selector) {
  const exact = live.filter((a) => String(a.data.pid) === selector || a.data.hostname === selector);
  if (exact.length) return exact;
  const needle = selector.toLowerCase();
  return live.filter((a) => (a.data.hostname || '').toLowerCase().includes(needle) || String(a.data.tunnelId).toLowerCase().includes(needle));
}

function describeAgent({ data }) {
  return `${data.hostname ? `https://${data.hostname}` : data.tunnelId}  (pid ${data.pid})`;
}

async function tailCommand(selector) {
  const agents = listAgents();
  for (const a of agents.filter((x) => !x.alive)) cleanupDeadAgent(a.file);
  const live = agents.filter((a) => a.alive);
  if (live.length === 0) {
    console.log('No tunnel agents are running on this machine.');
    return;
  }

  let chosen;
  if (selector === true) {
    if (live.length > 1) {
      console.log('More than one tunnel is running — say which with --tail <hostname-or-pid>:');
      for (const a of live) console.log(`  ${describeAgent(a)}`);
      return;
    }
    chosen = live[0];
  } else {
    const matches = matchAgents(live, selector);
    if (matches.length === 0) {
      console.log(`No running tunnel matches "${selector}". Currently running:`);
      for (const a of live) console.log(`  ${describeAgent(a)}`);
      return;
    }
    if (matches.length > 1) {
      console.log(`"${selector}" matches more than one running tunnel — be more specific:`);
      for (const a of matches) console.log(`  ${describeAgent(a)}`);
      return;
    }
    [chosen] = matches;
  }

  const logFile = chosen.file.replace(/\.json$/, '.log');
  console.log(`Tailing ${describeAgent(chosen)} — Ctrl+C to stop.`);

  // The replayed history below can legitimately include the exact "Tunnel
  // online" banner text that --start itself prints — that's the point, it's
  // real history, from whenever this tunnel actually came online — but
  // without a clear marker it reads exactly like a fresh --start just ran
  // in THIS terminal. These two lines exist only so that never happens.
  let lastSize = 0;
  try {
    const existing = fs.readFileSync(logFile, 'utf8');
    const lines = existing.split('\n').filter(Boolean);
    if (lines.length > 0) {
      console.log('--- history (already happened before --tail attached) ---');
      for (const line of lines.slice(-40)) console.log(line);
    }
    lastSize = Buffer.byteLength(existing, 'utf8');
  } catch {
    /* no log yet (agent just started, or hasn't logged anything this run) — that's fine, keep polling below */
  }
  console.log('--- live — watching for anything new ---');

  let stopped = false;
  const onSignal = () => {
    stopped = true;
    console.log('\nStopped watching.');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    while (!stopped) {
      await new Promise((r) => setTimeout(r, 300));
      let size;
      try {
        ({ size } = fs.statSync(logFile));
      } catch {
        // The log is gone — either the tunnel stopped cleanly (remove()
        // deletes it, same as the .json we already confirmed with
        // pidAlive below) or it just hasn't been created yet.
        if (!pidAlive(chosen.data.pid)) {
          console.log(`\n${describeAgent(chosen)} is no longer running.`);
          return;
        }
        continue;
      }
      if (size < lastSize) lastSize = 0; // defensive only — nothing truncates this file in normal operation
      if (size > lastSize) {
        const fd = fs.openSync(logFile, 'r');
        try {
          const buf = Buffer.alloc(size - lastSize);
          fs.readSync(fd, buf, 0, buf.length, lastSize);
          for (const line of buf.toString('utf8').split('\n').filter(Boolean)) console.log(line);
        } finally {
          fs.closeSync(fd);
        }
        lastSize = size;
      }
      if (!pidAlive(chosen.data.pid)) {
        console.log(`\n${describeAgent(chosen)} is no longer running.`);
        return;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

// ─── command entry ───────────────────────────────────────────────────────────

function parseTunnelArgs(args) {
  const opts = { start: null, port: null, apiBase: null, status: false, stop: false, tail: null, help: false };
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    let inline = null;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq !== -1) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const value = (flag) => {
      if (inline !== null) return inline;
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new TunnelUsageError(`${flag} needs a value.`);
      i++;
      return next;
    };
    switch (arg) {
      case '--start':
        opts.start = value('--start');
        break;
      case '--port':
        opts.port = value('--port');
        break;
      case '--api-base':
        opts.apiBase = value('--api-base');
        break;
      case '--status':
        opts.status = true;
        break;
      case '--stop':
        opts.stop = true;
        break;
      case '--tail': {
        // Optional value, unlike --start/--port/--api-base: bare --tail
        // auto-picks the one running agent, a value picks among several.
        // true (not a string) is how tailCommand tells "bare" apart from
        // an actual id — a bare flag can't collide with one, since every
        // real hostname/tunnelId/pid is a string once parsed.
        if (inline !== null) {
          opts.tail = inline;
        } else {
          const next = args[i + 1];
          opts.tail = next !== undefined && !next.startsWith('--') ? (i++, next) : true;
        }
        break;
      }
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        // Never echo the argument: a user who forgot "--start" would print their token.
        throw new TunnelUsageError(arg.startsWith('--') ? `Unknown option: ${arg}` : 'Unexpected argument (did you forget --start before the token?).');
    }
  }
  const modes = [opts.start !== null, opts.status, opts.stop, opts.tail !== null].filter(Boolean).length;
  if (!opts.help) {
    if (modes === 0) throw new TunnelUsageError('Choose one of --start, --status, --stop or --tail.');
    if (modes > 1) throw new TunnelUsageError('Use only one of --start, --status, --stop or --tail.');
    if (opts.start !== null && opts.port === null) throw new TunnelUsageError('--start needs --port <target>, e.g. --port localhost:8080');
    if (opts.start === null && (opts.port !== null || opts.apiBase !== null)) throw new TunnelUsageError('--port and --api-base only apply to --start.');
  }
  return opts;
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 2048 || /[\s\x00-\x1f\x7f]/.test(token)) {
    throw new TunnelUsageError('That does not look like a tunnel token. Copy the full command from the Cobinar Tunnels page.');
  }
}

async function startCommand(opts) {
  validateToken(opts.start);
  const target = new Target(parseTarget(opts.port));

  let apiBase = opts.apiBase;
  if (!apiBase) {
    const creds = loadCredentials();
    apiBase = creds && creds.apiBase;
  }
  if (!apiBase) throw new TunnelUsageError('No Cobinar API URL known. Run "dalus login" once, or pass --api-base <url>.');
  apiBase = normalizeApiBase(apiBase);

  const reachable = await target.probe();
  console.log(`Forwarding to ${target.label}`);
  if (!reachable) console.log(`Warning: nothing is listening on ${target.label} yet — visitors will get 502 until it is up.`);

  const state = new StateFile();
  // Every line this prints to the terminal also lands in state.logFile, so
  // "dalus tunnel --tail" in another terminal has the same thing to follow
  // (see StateFile.appendLog and tailCommand).
  const agent = new TunnelAgent({
    apiBase,
    token: opts.start,
    target,
    onState: (s) => state.update(s),
    log: (line) => {
      console.log(line);
      state.appendLog(line);
    },
    // TunnelAgent's own default (fetchImpl = fetch) is left alone for
    // tests to keep injecting their own mock; this is the one real place
    // that needs to care whether a proxy is configured at all. See
    // ../proxy.mjs.
    fetchImpl: (url, init) => fetch(url, { ...init, dispatcher: dispatcherFor(url) }),
  });

  let signals = 0;
  const onSignal = () => {
    if (++signals > 1) process.exit(130);
    console.log('\nStopping tunnel...');
    agent.stop();
  };
  const signalNames = ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];
  for (const name of signalNames) process.on(name, onSignal);
  const stopPoll = setInterval(() => {
    if (state.stopRequested()) agent.stop();
  }, TIMING.stopPollMs);

  // A bug we haven't found yet (like onRequestEnd's null this.req, once)
  // should cost the current connection, not the whole tunnel. Node's own
  // docs are right that resuming after an uncaughtException isn't safe in
  // general — we don't actually know what state the throw left things in —
  // so this doesn't try to paper over anything: it logs the real error,
  // force-closes the one connection so run()'s existing reconnect-with-
  // backoff path picks it up exactly like any ordinary disconnect, and if
  // that keeps happening in a tight loop (a real structural bug, not a
  // one-off), it gives up loudly instead of reconnect-looping forever.
  const uncaughtWindowMs = 60_000;
  const uncaughtLimit = 5;
  let uncaughtTimes = [];
  const onUncaught = (err) => {
    agent.logLine(`Unexpected internal error, reconnecting: ${err && err.stack ? err.stack : err}`);
    const now = Date.now();
    uncaughtTimes = uncaughtTimes.filter((t) => now - t < uncaughtWindowMs);
    uncaughtTimes.push(now);
    if (uncaughtTimes.length > uncaughtLimit) {
      agent.logLine(`Too many internal errors in the last ${uncaughtWindowMs / 1000}s — stopping instead of keeping that up.`);
      process.exitCode = 1;
      agent.stop();
      return;
    }
    const ws = agent._current && agent._current.ws;
    if (ws) {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
  };
  process.on('uncaughtException', onUncaught);

  try {
    const result = await agent.run();
    if (result.reason === 'fatal') process.exitCode = 1;
    else console.log('Tunnel stopped.');
  } finally {
    clearInterval(stopPoll);
    for (const name of signalNames) process.removeListener(name, onSignal);
    process.removeListener('uncaughtException', onUncaught);
    state.remove();
  }
}

async function tunnelCommand(args) {
  let opts;
  try {
    opts = parseTunnelArgs(args);
    if (opts.help) {
      console.log(USAGE);
      return;
    }
    if (opts.status) return statusCommand();
    if (opts.stop) return await stopCommand();
    if (opts.tail !== null) return await tailCommand(opts.tail);
    await startCommand(opts);
  } catch (err) {
    if (!(err instanceof TunnelUsageError)) throw err;
    console.error(err.message);
    if (!/^(Unsupported --port|No Cobinar API|The Cobinar API|--api-base|That does not)/.test(err.message)) console.error(`\n${USAGE}`);
    process.exitCode = 1;
  }
}

export {
  tunnelCommand,
  // exported for tests
  TunnelAgent,
  Connection,
  Target,
  StateFile,
  matchAgents,
  parseTarget,
  parseTunnelArgs,
  normalizeApiBase,
  requestSession,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
  validateRequestStart,
  computeBackoff,
  listAgents,
  PROTOCOL_VERSION,
  SUBPROTOCOL,
  SESSION_PATH,
  FRAME_REQUEST_DATA,
  FRAME_RESPONSE_DATA,
  FRAME_WS_TEXT,
  FRAME_WS_BINARY,
  CLOSE_NORMAL,
  CLOSE_REVOKED,
  CLOSE_REPLACED,
  CLOSE_PROTOCOL_ERROR,
  LIMITS,
};
