// ═══════════════════════════════════════════════════════════════════════════
//  src/handlers/services.js — where do Cobinar's other workers live right now
//
//  One JSON endpoint, backed by KV instead of source code, specifically so
//  a worker's public URL can change WITHOUT redeploying whatever reads it —
//  today that's the dalus CLI (an npm package, the slowest thing in this
//  whole system to get everyone to update), so it looks this up once at the
//  start of `dalus login` instead of shipping a fixed URL in the package.
//
//  GET /api/services
//    → 200 { "dalus": "https://dalus.cobinar.com" }
//
//  Values live in SSO_KV under a `service:<name>` key (the same shared
//  namespace this worker already uses for the SSO code hand-off — reused
//  here for a second, unrelated-but-convenient purpose: a permanent value
//  instead of the hand-off's short-TTL ones, so give it its own key prefix
//  to keep the two apart). Set/update one with:
//
//    wrangler kv key put --binding=SSO_KV "service:dalus" "https://dalus.cobinar.com"
//
//  No redeploy of THIS worker needed either when a URL changes — that's the
//  whole point. FALLBACK below is only so this endpoint returns something
//  sane before that command has ever been run once.
// ═══════════════════════════════════════════════════════════════════════════

const FALLBACK = {
  dalus: 'https://dalus.cobinar.com',
};

export async function handleServices(request, env) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' };

  const result = {};
  for (const name of Object.keys(FALLBACK)) {
    let value = null;
    try {
      value = await env.SSO_KV.get(`service:${name}`);
    } catch (err) {
      console.error('[services] KV read failed for', name, ':', err?.message);
    }
    result[name] = value || FALLBACK[name];
  }

  return new Response(JSON.stringify(result), { status: 200, headers });
}
