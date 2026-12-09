// Minimal, self-contained — this worker doesn't import anything from
// cobinar-main's project. The only cross-origin call this API ever needs to
// allow is the browser's own /login/callback page posting to itself, which
// is same-origin anyway; this exists mainly so a misconfigured or future
// caller gets a clear CORS response instead of a silent browser block.
export function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = origin.endsWith('.cobinar.com') || origin === 'https://cobinar.com';
  return {
    'Access-Control-Allow-Origin': allowed ? origin : 'https://dalus.cobinar.com',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

export function handleCors(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}
