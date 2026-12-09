import { createRequire as _createRequire } from 'module';
const require = _createRequire(import.meta.url);

'use strict';
import http from 'http';
import crypto from 'crypto';
import readline from 'readline';
import { execFile } from 'child_process';
import { saveCredentials, clearCredentials, loadCredentials, CREDENTIALS_PATH } from '../config.mjs';

// Where dalus's OWN worker (the login page this opens) currently lives is
// looked up here, not hardcoded — see cobinar's src/handlers/services.js.
// That's the one, deliberately-fixed anchor point everything else in this
// file is relative to; if IT ever needs to move, that's a cobinar.com
// redeploy, not a new npm release everyone has to go update.
const SERVICES_ENDPOINT = 'https://8bnk.dalus.cobinar.com/api/services';
// Only used if the discovery call above fails outright (a network hiccup,
// cobinar.com briefly unreachable) -- not the source of truth, just keeps
// `dalus login` from being completely dead during a transient outage of
// that one lookup. --web-base always wins over both.
const FALLBACK_DALUS_BASE = 'https://dalus.cobinar.com';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

function openBrowser(url) {
  const done = () => {};
  if (process.platform === 'darwin') execFile('open', [url], done);
  else if (process.platform === 'win32') execFile('rundll32', ['url.dll,FileProtocolHandler', url], done);
  else execFile('xdg-open', [url], done);
}

const REQUEST_TIMEOUT_MS = 8000;

function getJson(urlString) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = require(url.protocol === 'http:' ? 'http' : 'https')
      .get(url, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(out); } catch { /* leaves parsed null below */ }
          resolve({ status: res.statusCode, json: parsed });
        });
      })
      .on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('Request timed out')));
  });
}

async function discoverDalusBase() {
  try {
    const { status, json } = await getJson(SERVICES_ENDPOINT);
    if (status === 200 && json && typeof json.dalus === 'string' && json.dalus) {
      return json.dalus;
    }
  } catch {
    // Falls through to FALLBACK_DALUS_BASE below.
  }
  return FALLBACK_DALUS_BASE;
}

function browserLogin(webBase) {
  const ls = crypto.randomBytes(24).toString('hex');
  const allowedOrigin = new URL(webBase).origin;

  return new Promise((resolve, reject) => {
    let settled = false;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (url.pathname !== '/complete' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }

      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', async () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* falls through to the ok:false below */ }

        if (!parsed || parsed.ls !== ls || typeof parsed.code !== 'string' || !parsed.code) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }

        try {
          // 1. Acknowledge successful hand-off immediately
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));

          // 2. Allow proxy time to flush the HTTP response back to the browser before closing server
          setTimeout(() => {
            finish(null, {
              token: parsed.code,
              user: parsed.user
            });
          }, 500);
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
          finish(err);
        }
      });
    });

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (err) reject(err); else resolve(result);
    }

    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for sign-in (${LOGIN_TIMEOUT_MS / 1000}s). Run "dalus login" again.`));
    }, LOGIN_TIMEOUT_MS);

    server.on('error', (err) => finish(err));

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const loginUrl = `${webBase}/login/?d=${port}.${ls}`;
      console.log('Opening your browser to sign in with Cobinar...');
      console.log(`If it doesn't open automatically, visit:\n  ${loginUrl}\n`);
      openBrowser(loginUrl);
    });
  });
}

async function loginCommand(args) {
  if (args.includes('--logout')) {
    clearCredentials();
    console.log('Logged out.');
    return;
  }
  if (args.includes('--whoami')) {
    const creds = loadCredentials();
    if (!creds) { console.log('Not logged in.'); return; }
    console.log(`API base: ${creds.apiBase}`);
    if (creds.user && creds.user.email) console.log(`Signed in as: ${creds.user.email}`);
    console.log(`Token:    ${creds.token.slice(0, 8)}...${creds.token.slice(-4)} (stored in ${CREDENTIALS_PATH})`);
    console.log('Note: this token expires 2 hours after signing in — "dalus login" again once it does.');
    return;
  }

  const tokenArgIdx = args.indexOf('--token');
  const apiBaseArgIdx = args.indexOf('--api-base');

  if (tokenArgIdx !== -1) {
    const token = args[tokenArgIdx + 1];
    const apiBase = apiBaseArgIdx !== -1 ? args[apiBaseArgIdx + 1] : await ask('Cobinar dashboard-worker URL: ');
    if (!token || !apiBase) {
      console.error('Both a worker URL and a token are required.');
      process.exitCode = 1;
      return;
    }
    saveCredentials({ apiBase: apiBase.replace(/\/$/, ''), token });
    console.log(`Saved to ${CREDENTIALS_PATH}. Run "dalus forge" from a project directory to deploy.`);
    return;
  }

  const webBaseArgIdx = args.indexOf('--web-base');
  const webBase = (webBaseArgIdx !== -1 ? args[webBaseArgIdx + 1] : await discoverDalusBase()).replace(/\/$/, '');

  let result;
  try {
    result = await browserLogin(webBase);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const apiBase = apiBaseArgIdx !== -1
    ? args[apiBaseArgIdx + 1]
    : await ask('Cobinar dashboard-worker URL (e.g. https://worker.lobby.cobinar.com): ');
  if (!apiBase) {
    console.error('A dashboard-worker URL is required.');
    process.exitCode = 1;
    return;
  }

  saveCredentials({ apiBase: apiBase.replace(/\/$/, ''), token: result.token, user: result.user || null });
  console.log(`Signed in${result.user && result.user.email ? ' as ' + result.user.email : ''}. Saved to ${CREDENTIALS_PATH}.`);
  console.log('This session lasts 2 hours — "dalus login" again once it expires.');
  console.log('Run "dalus forge" from a project directory to deploy.');
}

export {  loginCommand, browserLogin, discoverDalusBase  };