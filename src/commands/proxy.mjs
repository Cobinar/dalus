'use strict';
// `dalus proxy` — lets dalus's own outbound connections (the tunnel
// agent's own link to the gateway, and every control-plane API call) go
// through an HTTP(S) proxy, for a network that requires one. See
// ../proxy.mjs for how this setting actually gets used; this file is
// just the view/set/clear command over it.

import { loadSettings, saveSettings } from '../config.mjs';
import { envProxyFor } from '../proxy.mjs';

const HELP = `dalus proxy — control which HTTP(S) proxy dalus's own network calls use

Usage:
  dalus proxy             Show the current effective setting
  dalus proxy on <url>     Always use this proxy (e.g. http://127.0.0.1:8080)
  dalus proxy off          Never use a proxy, even if HTTPS_PROXY/HTTP_PROXY is set
  dalus proxy clear        Forget the explicit setting — back to auto (environment)

With nothing set either way ("auto"), dalus reads HTTPS_PROXY (falling
back to HTTP_PROXY) and NO_PROXY from your environment, the same
convention curl and git already follow.

This affects the tunnel agent's own connection to your Cobinar tunnel and
every other outbound call dalus makes. It is never used for the LOCAL
service a tunnel exposes (always loopback — see "dalus tunnel --help") —
a proxy is for reaching something outside this machine, and that
connection never leaves it.
`;

function describeCurrent(settings) {
  if (settings.proxy === false) return 'off — forced; dalus will not use a proxy even if HTTPS_PROXY/HTTP_PROXY is set';
  if (typeof settings.proxy === 'string' && settings.proxy) return `on — ${settings.proxy} (set via "dalus proxy on")`;
  const probe = envProxyFor(new URL('https://tunnels.cobinar.com/'));
  if (!probe) return 'auto — no proxy in use (HTTPS_PROXY/HTTP_PROXY is not set)';
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  return `auto — ${probe} (from your environment)${noProxy ? `, except hosts matching NO_PROXY: ${noProxy}` : ''}`;
}

async function proxyCommand(args) {
  const [sub, value] = args;
  const settings = loadSettings();

  if (!sub) {
    console.log(describeCurrent(settings));
    return;
  }

  switch (sub) {
    case 'on': {
      if (!value) {
        console.error('Usage: dalus proxy on <url>\n');
        process.exitCode = 1;
        return;
      }
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        console.error(`"${value}" is not a valid URL — expected something like http://127.0.0.1:8080.`);
        process.exitCode = 1;
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        console.error(`"${value}" must be http:// or https:// — other proxy schemes aren't supported yet.`);
        process.exitCode = 1;
        return;
      }
      saveSettings({ ...settings, proxy: value });
      console.log(`Proxy set: every dalus connection, including the tunnel agent, now goes through ${value}.`);
      break;
    }
    case 'off':
      saveSettings({ ...settings, proxy: false });
      console.log('Proxy disabled — dalus will not use a proxy, even if HTTPS_PROXY/HTTP_PROXY is set in your environment.');
      break;
    case 'clear': {
      const { proxy, ...rest } = settings;
      saveSettings(rest);
      console.log('Explicit proxy setting cleared — back to reading HTTPS_PROXY/HTTP_PROXY/NO_PROXY from your environment.');
      break;
    }
    case '--help':
    case '-h':
      console.log(HELP);
      break;
    default:
      console.error(`Unknown "dalus proxy ${sub}".\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

export { proxyCommand, HELP as PROXY_HELP };
