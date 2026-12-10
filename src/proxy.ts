import { NextResponse, type NextRequest } from "next/server";
import { rateLimit } from "@/lib/ratelimit";
import { configuredAppHost, trustedClientIp } from "@/lib/requestSecurity";

// Run on the API surface + the private HQ console.
export const config = { matcher: ["/api/:path*", "/hq", "/hq/:path*"] };

const WINDOW_MS = 60_000;
const API_LIMIT = 30; // per IP/min for browser-facing API
const VOICE_LIMIT = 120; // /api/voice-lookup is secret-gated → allow more
const AGENTS_LIMIT = 600; // the Mission Control console ticks the loop frequently (same-origin)
// AI drafting routes call a paid model on every request. Portfolio-demo limits (Sun, 2026-12-10).
const AI_PATHS = ["/api/letter", "/api/grant-application", "/api/voice-letter"];
const AI_PER_MIN = 3;
const AI_PER_DAY_PER_IP = 10;
const AI_PER_DAY_GLOBAL = 100;
const DAY_MS = 86_400_000;

function forbidden(reason: string) {
  return new NextResponse(JSON.stringify({ error: reason }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The HQ console and the agent API are PRIVATE — gated by HTTP Basic auth with a
 * shared operator password (HQ_PASSWORD). The public scanner (`/`, /api/biz-*,
 * /api/voice-*) stays open. If HQ_PASSWORD is unset (local dev) the gate is off.
 */
function authOk(req: NextRequest): boolean {
  const pw = process.env.HQ_PASSWORD;
  if (!pw) return true; // gate disabled (e.g. local dev)
  const header = req.headers.get("authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  try {
    const decoded = atob(header.slice(6));
    const supplied = decoded.slice(decoded.indexOf(":") + 1);
    return supplied === pw;
  } catch {
    return false;
  }
}

function authRequired() {
  return new NextResponse("Authentication required.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Stella HQ", charset="UTF-8"' },
  });
}

export function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  // Both voice webhooks (/api/voice-lookup, /api/voice-letter) are server-to-
  // server calls from ElevenLabs, gated by their own X-Tool-Secret header and
  // carrying no Origin — exempt them from the same-origin check.
  const isVoice = path.startsWith("/api/voice-");
  const isAgents = path.startsWith("/api/agents");
  // The cron worker is machine-to-machine — it guards itself with CRON_SECRET,
  // so it's exempt from the operator (Basic-auth) gate.
  const isCron = path === "/api/agents/cron";
  const isHq = path === "/hq" || path.startsWith("/hq/");
  const isPrivate = isHq || (isAgents && !isCron);
  const ip = trustedClientIp(req);

  // 1) Rate limit per IP.
  const bucket = isVoice ? "voice" : isAgents ? "agents" : "api";
  const limit = isVoice ? VOICE_LIMIT : isAgents ? AGENTS_LIMIT : API_LIMIT;
  const rl = rateLimit(`${ip}:${bucket}`, limit, WINDOW_MS);
  if (!rl.ok) {
    return new NextResponse(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(rl.retryAfterSec) },
    });
  }

  // 1b) Paid AI drafts: tighter per-IP limits plus a global daily cap.
  // ponytail: in-memory per serverless instance, so the global cap is per instance;
  // move the counter to Supabase or Vercel KV if traffic ever spreads across many instances.
  if (AI_PATHS.includes(path) && req.method === "POST") {
    const checks = [
      rateLimit(`${ip}:ai:min`, AI_PER_MIN, WINDOW_MS),
      rateLimit(`${ip}:ai:day`, AI_PER_DAY_PER_IP, DAY_MS),
      rateLimit(`global:ai:day`, AI_PER_DAY_GLOBAL, DAY_MS),
    ];
    const hit = checks.find((c) => !c.ok);
    if (hit) {
      return new NextResponse(JSON.stringify({ error: "rate_limited", detail: "Daily demo limit for AI drafts reached. Try again later." }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": String(hit.retryAfterSec) },
      });
    }
  }

  // 2) Private console + agent API → operator auth.
  if (isPrivate && !authOk(req)) return authRequired();

  // 3) Same-origin enforcement for browser-facing mutating routes.
  //    /api/voice-lookup is a server-to-server webhook (no Origin) authenticated
  //    by its own X-Tool-Secret header — exempt it here.
  if (!isVoice && req.method === "POST") {
    const origin = req.headers.get("origin");
    const host = configuredAppHost() || req.headers.get("host");
    if (!origin) return forbidden("cross_origin_blocked");
    try {
      if (new URL(origin).host !== host) return forbidden("cross_origin_blocked");
    } catch {
      return forbidden("cross_origin_blocked");
    }
  }

  return NextResponse.next();
}
