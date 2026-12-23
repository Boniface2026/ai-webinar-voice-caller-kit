import { getWebinarConfig } from "./config";
import { csvField, parseConsent, parseCsv, toCsv } from "./csv";
import type { WorkerEnv } from "./env";
import { ingestRegistration, markAttended, markPhoneDnc } from "./scheduler";
import { checkTwilioBalanceGuardrail } from "./scheduler";
import { isAutoCallsEnabled, isGoLive, isLiveMode, isTestMode, normalizePhone, timingSafeEqualStr } from "./twilio";

const COOKIE = "dashboard_session";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(value));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readCookie(request: Request, name: string): string {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

export async function dashboardAuthorized(request: Request, env: WorkerEnv): Promise<boolean> {
  const secret = (env.ADMIN_TOKEN || "").trim();
  if (!secret) return false;
  const header = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const alt = (request.headers.get("X-Admin-Token") || "").trim();
  if (header && (await timingSafeEqualStr(header, secret))) return true;
  if (alt && (await timingSafeEqualStr(alt, secret))) return true;
  const cookie = readCookie(request, COOKIE);
  if (!cookie) return false;
  const expected = await hmacHex(secret, "dashboard-ok");
  return timingSafeEqualStr(cookie, expected);
}

export async function handleDashboardLogin(request: Request, env: WorkerEnv): Promise<Response> {
  const secret = (env.ADMIN_TOKEN || "").trim();
  if (!secret) return json({ ok: false, error: "ADMIN_TOKEN is not configured" }, 503);
  const body = (await request.json().catch(() => ({}))) as { password?: string };
  const password = String(body.password || "");
  if (!(await timingSafeEqualStr(password, secret))) return json({ ok: false, error: "Invalid password" }, 401);
  const token = await hmacHex(secret, "dashboard-ok");
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure}`,
    },
  });
}

function parseFilters(url: URL): { from: string; to: string; sessionId: string } {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const sessionId = url.searchParams.get("sessionId") || "";
  return { from, to, sessionId };
}

function inRange(iso: string | null | undefined, from: string, to: string): boolean {
  if (!iso) return true;
  if (from && iso < from) return false;
  if (to && iso > `${to}T23:59:59.999Z` && iso > to) return false;
  return true;
}

export async function handleDashboardApi(request: Request, env: WorkerEnv, path: string): Promise<Response> {
  if (!(await dashboardAuthorized(request, env))) return json({ ok: false, error: "Unauthorized" }, 401);
  if (!env.DB) return json({ ok: false, error: "D1 database not bound" }, 500);

  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const filters = parseFilters(url);
  const cfg = getWebinarConfig(env);

  if (method === "GET" && path === "/api/dashboard/overview") {
    const balance = await checkTwilioBalanceGuardrail(env, url.searchParams.get("refresh") === "1");
    const calls = await env.DB.prepare("SELECT * FROM call_records ORDER BY created_at DESC LIMIT 2000").all<Record<string, unknown>>();
    const regs = await env.DB.prepare("SELECT * FROM registrants ORDER BY registered_at DESC LIMIT 2000").all<Record<string, unknown>>();
    const dnc = await env.DB.prepare("SELECT * FROM dnc_phones ORDER BY created_at DESC LIMIT 500").all<Record<string, unknown>>();
    const dispatches = await env.DB.prepare("SELECT * FROM call_dispatches ORDER BY id DESC LIMIT 500").all<Record<string, unknown>>();

    const callRows = (calls.results || []).filter((r) => {
      if (filters.sessionId && r.session_id !== filters.sessionId) return false;
      return inRange(String(r.created_at || ""), filters.from, filters.to);
    });
    const regRows = (regs.results || []).filter((r) => {
      if (filters.sessionId && r.session_id !== filters.sessionId) return false;
      return inRange(String(r.registered_at || r.show_start_iso || ""), filters.from, filters.to);
    });

    const placed = callRows.length;
    const answered = callRows.filter((r) => r.answered_by === "human" || r.status === "completed").length;
    const voicemails = callRows.filter((r) => Number(r.voicemail_left) === 1 || String(r.answered_by || "").startsWith("machine")).length;
    const failures = callRows.filter((r) => ["failed", "busy", "no-answer", "canceled"].includes(String(r.status || ""))).length;
    const duration = callRows.reduce((sum, r) => sum + Number(r.duration_seconds || 0), 0);
    const cost = callRows.reduce((sum, r) => sum + Number(r.estimated_total_cost_usd || r.twilio_price_usd || 0), 0);
    const attended = regRows.filter((r) => Number(r.joined_live) === 1).length;
    const calledPhones = new Set(callRows.map((r) => String(r.lead_phone || "")));

    const upcoming = [];
    const now = Date.now();
    for (const reg of regs.results || []) {
      if (filters.sessionId && reg.session_id !== filters.sessionId) continue;
      if (Number(reg.voice_consent) !== 1) continue;
      const showMs = Date.parse(String(reg.show_start_iso || ""));
      if (Number.isNaN(showMs) || showMs < now - 20 * 60_000 || showMs > now + 48 * 3600_000) continue;
      const dispatched = new Set(
        (dispatches.results || []).filter((d) => d.registrant_id === reg.id).map((d) => String(d.stage))
      );
      const stages: string[] = [];
      if (cfg.welcomeCallEnabled && !dispatched.has("welcome") && Number(reg.skip_welcome) !== 1) stages.push("welcome");
      if (!dispatched.has("pre_show")) stages.push("pre_show");
      if (!dispatched.has("live_now") && Number(reg.joined_live) !== 1) stages.push("live_now");
      if (!stages.length) continue;
      upcoming.push({
        registrantId: reg.id,
        name: `${reg.first_name || ""} ${reg.last_name || ""}`.trim(),
        phone: reg.phone_e164,
        sessionId: reg.session_id,
        sessionLabel: reg.session_label,
        showStartIso: reg.show_start_iso,
        pendingStages: stages,
        joinedLive: Number(reg.joined_live) === 1,
      });
    }

    const lastCron = (await env.DB.prepare("SELECT value FROM system_state WHERE key = 'last_cron_at'").first()) as { value: string } | null;

    return json({
      ok: true,
      config: {
        businessName: cfg.businessName,
        webinarName: cfg.webinarName,
        timezone: cfg.timezone,
        sessions: cfg.sessions,
      },
      status: {
        live: isLiveMode(env),
        autoCalls: isAutoCallsEnabled(env),
        testMode: isTestMode(env),
        goLive: isGoLive(env),
        lastCronAt: lastCron?.value || null,
      },
      balance: { usd: balance.balanceUsd, threshold: balance.threshold, ok: balance.ok, error: balance.error || null },
      stats: {
        registrants: regRows.length,
        consenting: regRows.filter((r) => Number(r.voice_consent) === 1).length,
        called: calledPhones.size,
        attended,
        placed,
        answered,
        voicemails,
        failures,
        durationSeconds: duration,
        estimatedCostUsd: Number(cost.toFixed(4)),
      },
      upcoming,
      dnc: dnc.results || [],
    });
  }

  if (method === "GET" && path === "/api/dashboard/calls") {
    const rows = await env.DB.prepare("SELECT * FROM call_records ORDER BY created_at DESC LIMIT 2000").all<Record<string, unknown>>();
    const filtered = (rows.results || []).filter((r) => {
      if (filters.sessionId && r.session_id !== filters.sessionId) return false;
      return inRange(String(r.created_at || ""), filters.from, filters.to);
    });
    return json({ ok: true, calls: filtered });
  }

  if (method === "GET" && path === "/api/dashboard/leads") {
    const regs = await env.DB.prepare("SELECT * FROM registrants ORDER BY registered_at DESC LIMIT 2000").all<Record<string, unknown>>();
    const calls = await env.DB.prepare("SELECT * FROM call_records ORDER BY created_at DESC LIMIT 4000").all<Record<string, unknown>>();
    const filtered = (regs.results || []).filter((r) => {
      if (filters.sessionId && r.session_id !== filters.sessionId) return false;
      return inRange(String(r.registered_at || ""), filters.from, filters.to);
    });
    const byPhone = new Map<string, Record<string, unknown>[]>();
    for (const call of calls.results || []) {
      const phone = String(call.lead_phone || "");
      if (!byPhone.has(phone)) byPhone.set(phone, []);
      byPhone.get(phone)!.push(call);
    }
    return json({
      ok: true,
      leads: filtered.map((r) => ({
        ...r,
        calls: byPhone.get(String(r.phone_e164 || "")) || [],
      })),
    });
  }

  if (method === "GET" && path === "/api/dashboard/export") {
    const type = url.searchParams.get("type") || "calls";
    if (type === "registrants") {
      const rows = await env.DB.prepare("SELECT * FROM registrants ORDER BY registered_at DESC").all<Record<string, unknown>>();
      const filtered = (rows.results || []).filter((r) => {
        if (filters.sessionId && r.session_id !== filters.sessionId) return false;
        return inRange(String(r.registered_at || ""), filters.from, filters.to);
      });
      const csv = toCsv(
        ["id", "first_name", "last_name", "email", "phone_e164", "voice_consent", "session_id", "show_start_iso", "joined_live", "registered_at"],
        filtered
      );
      return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=registrants.csv" } });
    }
    if (type === "dnc") {
      const rows = await env.DB.prepare("SELECT * FROM dnc_phones ORDER BY created_at DESC").all<Record<string, unknown>>();
      const csv = toCsv(["phone_e164", "reason", "source", "created_at"], rows.results || []);
      return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=dnc.csv" } });
    }
    const rows = await env.DB.prepare("SELECT * FROM call_records ORDER BY created_at DESC").all<Record<string, unknown>>();
    const filtered = (rows.results || []).filter((r) => {
      if (filters.sessionId && r.session_id !== filters.sessionId) return false;
      return inRange(String(r.created_at || ""), filters.from, filters.to);
    });
    const csv = toCsv(
      ["call_sid", "lead_name", "lead_phone", "flow", "stage", "session_id", "status", "answered_by", "duration_seconds", "estimated_total_cost_usd", "voicemail_left", "dnc_marked", "summary", "created_at"],
      filtered
    );
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=calls.csv" } });
  }

  if (method === "POST" && path === "/api/dashboard/dnc") {
    const body = (await request.json().catch(() => ({}))) as { phone?: string; reason?: string };
    const phone = normalizePhone(String(body.phone || ""));
    if (!phone) return json({ ok: false, error: "Valid phone required" }, 400);
    await markPhoneDnc(env, phone, body.reason || "manual_dashboard", "dashboard");
    return json({ ok: true, phone });
  }

  if (method === "POST" && path === "/api/registrants/import") {
    const text = await request.text();
    const rows = parseCsv(text);
    let imported = 0;
    const errors: string[] = [];
    for (const [idx, row] of rows.entries()) {
      const result = await ingestRegistration(env, {
        firstName: csvField(row, ["first_name", "firstName", "name"]),
        lastName: csvField(row, ["last_name", "lastName"]),
        email: csvField(row, ["email"]),
        phone: csvField(row, ["phone", "phone_e164", "mobile"]),
        voiceConsent: parseConsent(csvField(row, ["voice_consent", "voiceConsent", "consent"])),
        sessionId: csvField(row, ["session_id", "sessionId", "slot"]) || undefined,
        showStartIso: csvField(row, ["show_start_iso", "showStartIso"]) || undefined,
        joinUrl: csvField(row, ["join_url", "joinUrl"]) || undefined,
        isTest: parseConsent(csvField(row, ["is_test", "isTest"])),
      });
      if (result.ok) imported++;
      else errors.push(`row ${idx + 2}: ${result.error}`);
    }
    return json({ ok: errors.length === 0, imported, errors });
  }

  if (method === "POST" && path === "/api/attendance/import") {
    const text = await request.text();
    const rows = parseCsv(text);
    let updated = 0;
    for (const row of rows) {
      const attended = csvField(row, ["attended", "joined", "joined_live"]);
      if (attended && !parseConsent(attended) && attended !== "1") continue;
      updated += await markAttended(env, {
        email: csvField(row, ["email"]),
        phone: csvField(row, ["phone", "phone_e164"]),
        sessionId: csvField(row, ["session_id", "sessionId"]) || undefined,
        showStartIso: csvField(row, ["show_start_iso", "showStartIso"]) || undefined,
      });
    }
    return json({ ok: true, updated });
  }

  return json({ ok: false, error: "Not found" }, 404);
}
