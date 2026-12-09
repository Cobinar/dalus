// ═══════════════════════════════════════════════════════════════════════════
//  src/index.js — dalus.cobinar.com · Entry Point
//
//  Everything about the dalus CLI that lives on the web: the landing page,
//  docs, and the browser-based sign-in flow it opens (see public/login/).
//  A standalone Worker, independent of cobinar-main — the only thing it
//  shares with the rest of Cobinar Systems is auth.cobinar.com (the identity
//  provider every product is a client of) and the SSO_KV binding used to
//  hand a signed-in identity off to cobinar-developers-worker.
//
//  Routes:
//    POST   /api/login/callback   — OAuth code exchange (public — a visitor
//                                    has no session yet, this is what
//                                    creates the SSO code for one)
//    (anything else)              — env.ASSETS (index.html, docs, login
//                                    pages, css)
// ═══════════════════════════════════════════════════════════════════════════

import { handleCors } from './cors.mjs';
import { handleLoginCallback } from './handlers/login-callback.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const { method } = request;

    if (method === 'OPTIONS') return handleCors(request);

    if (pathname === '/api/login/callback' && method === 'POST') {
      return handleLoginCallback(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
