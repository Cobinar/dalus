// ═══════════════════════════════════════════════════════════════════════════
//  src/handlers/login-callback.js — dalus.cobinar.com's OAuth code exchange
//
//  Fully self-contained: this worker's own client_id/secret, its own copy of
//  the couple of small helpers it needs, nothing imported from cobinar-main's
//  project. The only thing shared with the rest of Cobinar Systems is the
//  identity provider itself (auth.cobinar.com — same one every Cobinar
//  product is a client of) and the SSO-code-handoff CONTRACT: the KV key
//  format cobinar-developers-worker's own /auth/redeem-code expects. That
//  contract is about whose identity just signed in, not which worker or
//  which OAuth client asked, so it needs no changes to work from here.
//
//  Frontend contract:
//    POST /api/login/callback
//      { "code": "<authorization code from ?code=>",
//        "redirect_uri": "<the exact redirect_uri used in /oauth/authorize>" }
//    → 200 { ok:true, user:{ uid, email, name, picture }, ssoCode:"..." }
//    → 4xx { ok:false, error:"human readable message" }
//
//  Required bindings (see wrangler.jsonc / .dev.vars.example):
//    DALUS_AUTH_CLIENT_ID, DALUS_AUTH_CLIENT_SECRET, DALUS_AUTH_BASE, SSO_KV
// ═══════════════════════════════════════════════════════════════════════════

import { corsHeaders } from '../cors.mjs';

const DEFAULT_AUTH_BASE = 'https://auth.cobinar.com';
const SSO_CODE_TTL_SECONDS = 120;

export async function handleLoginCallback(request, env) {
  const headers = { 'Content-Type': 'application/json', ...corsHeaders(request) };
  const fail = (message, status = 400) =>
    new Response(JSON.stringify({ ok: false, error: message }), { status, headers });

  const authBase = env.DALUS_AUTH_BASE || DEFAULT_AUTH_BASE;
  const clientId = env.DALUS_AUTH_CLIENT_ID;
  const clientSecret = env.DALUS_AUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return fail('Sign-in is not configured yet on the server.', 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('Malformed request.');
  }

  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!code) return fail('Missing authorization code.');

  const redirectUri = typeof body?.redirect_uri === 'string' ? body.redirect_uri.trim() : '';
  if (!/^https:\/\/[a-zA-Z0-9.-]+(\/[^\s]*)?$/.test(redirectUri)) {
    return fail('Missing or invalid redirect_uri.');
  }

  // ── Step 1: exchange the code for tokens (server-side only) ───────────────
  let tokenJson;
  try {
    const tokenRes = await fetch(`${authBase}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      }),
    });
    tokenJson = await safeJson(tokenRes);
    if (!tokenRes.ok || !tokenJson?.access_token) {
      console.error('[login-callback] token exchange rejected:', tokenRes.status, JSON.stringify(tokenJson), 'redirect_uri sent:', redirectUri);
      return fail(friendlyOAuthError(tokenJson), tokenRes.status === 401 ? 401 : 400);
    }
  } catch (err) {
    console.error('[login-callback] token fetch threw:', err?.name, err?.message);
    return fail('Could not reach the sign-in service. Please try again.', 502);
  }

  // ── Step 2: fetch the signed-in user's profile ─────────────────────────────
  let userInfo;
  try {
    const userRes = await fetch(`${authBase}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    userInfo = await safeJson(userRes);
    if (!userRes.ok || !userInfo) {
      console.error('[login-callback] userinfo rejected:', userRes.status, JSON.stringify(userInfo));
      return fail('Signed in, but could not load your profile. Please try again.', 502);
    }
  } catch (err) {
    console.error('[login-callback] userinfo fetch threw:', err?.name, err?.message);
    return fail('Signed in, but could not load your profile. Please try again.', 502);
  }

  const user = {
    uid: userInfo.uid || userInfo.sub || null,
    email: userInfo.email || userInfo.cobinarEmail || null,
    name: userInfo.name || null,
    picture: userInfo.picture || null,
  };
  if (!user.uid || !user.email) {
    return fail('Sign-in succeeded but the profile was incomplete.', 502);
  }

  // ── Step 3: hand off an SSO code — cobinar-developers-worker redeems this
  //    for the workerToken dalus actually needs; this handler never mints
  //    one itself. ─────────────────────────────────────────────────────────
  const ssoCode = crypto.randomUUID().replace(/-/g, '');
  try {
    await env.SSO_KV.put(
      `sso:${ssoCode}`,
      JSON.stringify({ uid: user.uid, email: user.email, name: user.name, picture: user.picture }),
      { expirationTtl: SSO_CODE_TTL_SECONDS },
    );
  } catch (err) {
    console.error('[login-callback] SSO_KV write failed:', err?.name, err?.message);
    return fail('Signed in, but could not finish preparing your credentials. Please try again.', 502);
  }

  return new Response(JSON.stringify({ ok: true, user, ssoCode }), { status: 200, headers });
}

async function safeJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function friendlyOAuthError(tokenJson) {
  switch (tokenJson?.error || '') {
    case 'invalid_grant':
      return 'That sign-in link expired or was already used. Please sign in again.';
    case 'invalid_client':
      return 'Sign-in is misconfigured on our end. Please try again later.';
    case 'access_denied':
      return 'Sign-in was cancelled.';
    default:
      return 'Could not complete sign-in. Please try again.';
  }
}
