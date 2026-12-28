'use strict';
// Resolves which HTTP(S) proxy, if any, dalus should use for an outbound
// connection, and builds the matching object for whichever client is
// asking — fetch() (undici, which wants a Dispatcher) and the `ws`
// package (which wants a classic http.Agent, the same interface
// http.request/https.request use) have two different proxy interfaces,
// so one resolved URL turns into two different kinds of object depending
// on who's asking. Nothing here is specific to tunnels — anything dalus
// does over the network goes through this.
//
// Precedence, three states, not two: an explicit `dalus proxy on <url>`
// or `dalus proxy off` (../commands/proxy.mjs) always wins, since it's a
// deliberate action; with neither ever set, HTTPS_PROXY (or HTTP_PROXY,
// read as a fallback since some setups only export one) and NO_PROXY are
// honoured, the same convention curl, git and most other CLIs already
// follow — so most people behind a proxy need nothing from dalus at all.
//
// Deliberately NEVER consulted for the agent's own connection to the
// local service a tunnel exposes (tunnels.mjs's openWebSocket) — that
// target is loopback-only by this tool's own design (see `dalus tunnel
// --help`), and a proxy is for reaching something OUTSIDE this machine's
// network, not a connection that never leaves it.

import { ProxyAgent } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { loadSettings } from './config.mjs';

function matchesNoProxy(host, noProxyList) {
  return noProxyList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((pattern) => {
      if (pattern === '*') return true;
      const p = pattern.replace(/^\./, ''); // ".example.com" and "example.com" both mean "this host or any subdomain"
      return host === p || host.endsWith(`.${p}`);
    });
}

/** The proxy a plain environment would imply for `targetUrl` — never
 * consults the explicit on/off setting; exported mainly so `dalus proxy`
 * (with nothing else on the command line) can show it as "what auto would
 * currently pick", distinct from whatever's actually in effect. */
function envProxyFor(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (noProxy && matchesNoProxy(targetUrl.hostname, noProxy)) return null;
  const isSecure = targetUrl.protocol === 'https:' || targetUrl.protocol === 'wss:';
  const fromEnv = (isSecure && (process.env.HTTPS_PROXY || process.env.https_proxy)) || process.env.HTTP_PROXY || process.env.http_proxy;
  return fromEnv || null;
}

/** The proxy URL to actually use for a connection to `targetUrl` (a URL
 * or URL-parseable string), or null for none. This is the one function
 * everything else in this file, and everyone outside it, should call —
 * it's the only place the on/off override and the environment fallback
 * are combined. */
function resolveProxyUrl(targetUrl) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const settings = loadSettings();
  if (settings.proxy === false) return null; // "dalus proxy off" — forced, environment ignored entirely
  if (typeof settings.proxy === 'string' && settings.proxy) return settings.proxy; // "dalus proxy on <url>"
  return envProxyFor(url);
}

/** A fetch() `dispatcher` for a request to `targetUrl`, or undefined (so
 * callers can always spread `{ dispatcher: dispatcherFor(url) }` into
 * fetch's options without an `if` of their own, and undici's default
 * dispatcher is used exactly as if the property were absent). */
function dispatcherFor(targetUrl) {
  const proxyUrl = resolveProxyUrl(targetUrl);
  return proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
}

/** A `ws`-compatible `agent` for a connection to `targetUrl`, or
 * undefined (same reasoning as dispatcherFor — always spreadable). */
function wsAgentFor(targetUrl) {
  const proxyUrl = resolveProxyUrl(targetUrl);
  return proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
}

export { resolveProxyUrl, envProxyFor, dispatcherFor, wsAgentFor };
