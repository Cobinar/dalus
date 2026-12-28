// config.mjs computes CREDENTIALS_DIR = path.join(os.homedir(), '.dalus')
// once, at module load — so HOME must be redirected to a scratch
// directory before the FIRST import of config.mjs anywhere in this
// process (directly, or transitively through proxy.mjs / commands/
// proxy.mjs), not just before each test. This must therefore run before
// any of this file's own imports below it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dalus-proxy-test-'));
process.env.HOME = scratchHome; // os.homedir() reads this on POSIX before falling back to the user database
process.env.USERPROFILE = scratchHome; // the Windows equivalent, for completeness

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, SETTINGS_PATH } from '../src/config.mjs';
import { resolveProxyUrl, envProxyFor } from '../src/proxy.mjs';
import { proxyCommand } from '../src/commands/proxy.mjs';

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) prev[k] = process.env[k];
  try {
    for (const k of Object.keys(vars)) {
      if (vars[k] === undefined) delete process.env[k];
      else process.env[k] = vars[k];
    }
    return fn();
  } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

// Every test starts from "nothing explicitly set" and clears whatever the
// four proxy-related env vars happened to be (this sandbox or CI's own
// environment might set one), so results depend only on what each test
// itself sets up.
const BASE_ENV = { HTTPS_PROXY: undefined, https_proxy: undefined, HTTP_PROXY: undefined, http_proxy: undefined, NO_PROXY: undefined, no_proxy: undefined };
function clearExplicitSetting() {
  if (fs.existsSync(SETTINGS_PATH)) fs.unlinkSync(SETTINGS_PATH);
}
function silenced(fn) {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.error = err;
  }
}

test('auto (nothing explicit): no env vars set means no proxy', () => {
  clearExplicitSetting();
  withEnv(BASE_ENV, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), null);
  });
});

test('auto: HTTPS_PROXY is used for an https:// (and wss://) target', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://envproxy:8080');
    assert.equal(resolveProxyUrl('wss://tunnels.cobinar.com/agent/ws'), 'http://envproxy:8080');
  });
});

test('auto: falls back to HTTP_PROXY when HTTPS_PROXY is not set', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTP_PROXY: 'http://plainproxy:3128' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://plainproxy:3128');
  });
});

test('auto: lowercase https_proxy/http_proxy are honoured too', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, https_proxy: 'http://lower:8080' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://lower:8080');
  });
});

test('auto: NO_PROXY bypasses an exact host match', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080', NO_PROXY: 'tunnels.cobinar.com' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), null);
  });
});

test('auto: NO_PROXY listing a parent domain bypasses its subdomains too', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080', NO_PROXY: 'cobinar.com' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), null, 'tunnels.cobinar.com is a subdomain of a NO_PROXY entry');
  });
});

test('auto: NO_PROXY does not bypass an unrelated host', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080', NO_PROXY: 'example.com' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://envproxy:8080');
  });
});

test('auto: NO_PROXY="*" bypasses everything', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080', NO_PROXY: '*' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), null);
  });
});

test('envProxyFor is the same thing resolveProxyUrl falls back to when nothing explicit is set', () => {
  clearExplicitSetting();
  withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080' }, () => {
    assert.equal(envProxyFor(new URL('https://tunnels.cobinar.com/')), resolveProxyUrl('https://tunnels.cobinar.com/'));
  });
});

test('"dalus proxy on <url>" always wins over the environment, NO_PROXY included', async () => {
  clearExplicitSetting();
  await withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080', NO_PROXY: '*' }, async () => {
    await silenced(() => proxyCommand(['on', 'http://explicit:9000']));
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://explicit:9000');
    assert.equal(loadSettings().proxy, 'http://explicit:9000');
  });
});

test('"dalus proxy off" always wins, even with HTTPS_PROXY set', async () => {
  clearExplicitSetting();
  await withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080' }, async () => {
    await silenced(() => proxyCommand(['off']));
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), null);
    assert.equal(loadSettings().proxy, false);
  });
});

test('"dalus proxy clear" removes the explicit setting — back to auto', async () => {
  await silenced(() => proxyCommand(['off']));
  assert.equal(loadSettings().proxy, false);
  await silenced(() => proxyCommand(['clear']));
  assert.equal('proxy' in loadSettings(), false);
  await withEnv({ ...BASE_ENV, HTTPS_PROXY: 'http://envproxy:8080' }, () => {
    assert.equal(resolveProxyUrl('https://tunnels.cobinar.com/'), 'http://envproxy:8080', 'cleared, so the environment applies again');
  });
});

test('"dalus proxy on" with no url is rejected and saves nothing', async () => {
  clearExplicitSetting();
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  await silenced(() => proxyCommand(['on']));
  assert.equal(process.exitCode, 1);
  assert.equal('proxy' in loadSettings(), false);
  process.exitCode = prevExitCode;
});

test('"dalus proxy on" rejects a non-URL and a non-http(s) scheme', async () => {
  clearExplicitSetting();
  const prevExitCode = process.exitCode;
  for (const bad of ['not a url', 'socks5://127.0.0.1:1080']) {
    process.exitCode = undefined;
    await silenced(() => proxyCommand(['on', bad]));
    assert.equal(process.exitCode, 1, `"${bad}" should be rejected`);
    assert.equal('proxy' in loadSettings(), false);
  }
  process.exitCode = prevExitCode;
});
