import { computeNextShowStartIso, formatShowTime, getSession, getWebinarConfig, todayStartUtcIso } from "./config";
import { recordCallStart } from "./calls";
import { parseConsent } from "./csv";
import type { WorkerEnv } from "./env";
import type { CallFlowId } from "./flows";
import { checkQuietHours } from "./quiet-hours";
import {
  fetchTwilioBalanceUsd,
  getTestPhoneNumber,
  isAutoCallsEnabled,
  isGoLive,
  isLiveMode,
  isTestMode,
  normalizePhone,
  triggerOutboundCall,
} from "./twilio";

export type AutoCallStage = "welcome" | "pre_show" | "live_now";

const STAGE_FLOW: Record<AutoCallStage, CallFlowId> = {
  welcome: "registration_confirm",
  pre_show: "pre_webinar_reminder",
  live_now: "live_now_rescue",
};

export interface RegistrantRow {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_e164: string;
  voice_consent: number;
  session_id: string;
  session_label: string;
  show_start_iso: string;
  join_url: string;
  registered_at: string;
  joined_live: number;
  joined_at: string | null;
  is_test: number;
  skip_welcome: number;
}

export async function markPhoneDnc(env: WorkerEnv, phone: string, reason = "caller_requested", source = "voice_tool"): Promise<void> {
  const normalized = normalizePhone(phone);
  if (!normalized || !env.DB) return;
  try {
    await env.DB.prepare(`INSERT OR REPLACE INTO dnc_phones (phone_e164, reason, source, created_at) VALUES (?, ?, ?, ?)`)
      .bind(normalized, reason, source, new Date().toISOString())
      .run();
  } catch (e) {
    console.error("[dnc] failed to persist DNC", e instanceof Error ? e.message : e);
  }
}

export async function isPhoneDnc(env: WorkerEnv, phone: string): Promise<boolean> {
  const normalized = normalizePhone(phone);
  if (!normalized || !env.DB) return false;
  const row = await env.DB.prepare("SELECT phone_e164 FROM dnc_phones WHERE phone_e164 = ?").bind(normalized).first();
  return Boolean(row);
}

export async function ingestRegistration(
  env: WorkerEnv,
  input: {
    registrationId?: string;
    firstName: string;
    lastName?: string;
    email?: string;
    phone: string;
    voiceConsent: boolean;
    sessionId?: string;
    showStartIso?: string;
    joinUrl?: string;
    registeredAt?: string;
    isTest?: boolean;
    skipWelcome?: boolean;
  }
): Promise<{ ok: boolean; registrantId?: string; showStartIso?: string; sessionId?: string; error?: string }> {
  if (!env.DB) return { ok: false, error: "D1 database not bound" };
  const phoneE164 = normalizePhone(input.phone);
  if (!phoneE164) return { ok: false, error: "Invalid phone number" };
  if (!input.firstName.trim()) return { ok: false, error: "firstName is required" };

  const cfg = getWebinarConfig(env);
  const session = getSession(cfg, input.sessionId);
  const now = new Date();
  const nowIso = now.toISOString();
  const showStartIso =
    input.showStartIso && !Number.isNaN(Date.parse(input.showStartIso))
      ? new Date(input.showStartIso).toISOString()
      : computeNextShowStartIso(session, cfg.timezone, now);
  const registeredAt =
    input.registeredAt && !Number.isNaN(Date.parse(input.registeredAt)) ? new Date(input.registeredAt).toISOString() : nowIso;
  const id = input.registrationId || `reg_${crypto.randomUUID().slice(0, 12)}`;
  const email = (input.email || "").trim().toLowerCase();
  const sessionLabel = session.label || formatShowTime(showStartIso, cfg.timezone);
  const joinUrl = (input.joinUrl || cfg.joinUrl || "").trim();

  const existing = (await env.DB.prepare(`SELECT id, voice_consent FROM registrants WHERE phone_e164 = ? AND show_start_iso = ?`)
    .bind(phoneE164, showStartIso)
    .first()) as { id: string; voice_consent: number } | null;

  if (existing) {
    await env.DB.prepare(
      `UPDATE registrants SET
        first_name = ?, last_name = ?, email = CASE WHEN ? != '' THEN ? ELSE email END,
        voice_consent = CASE WHEN ? = 1 THEN 1 ELSE voice_consent END,
        join_url = CASE WHEN ? != '' THEN ? ELSE join_url END,
        session_id = ?, session_label = ?, updated_at = ?
      WHERE id = ?`
    )
      .bind(
        input.firstName.trim(),
        (input.lastName || "").trim(),
        email,
        email,
        input.voiceConsent ? 1 : 0,
        joinUrl,
        joinUrl,
        session.id,
        sessionLabel,
        nowIso,
        existing.id
      )
      .run();
    return { ok: true, registrantId: existing.id, showStartIso, sessionId: session.id };
  }

  await env.DB.prepare(
    `INSERT INTO registrants
     (id, first_name, last_name, email, phone_e164, voice_consent, session_id, session_label, show_start_iso, join_url, registered_at, joined_live, is_test, skip_welcome, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
  )
    .bind(
      id,
      input.firstName.trim(),
      (input.lastName || "").trim(),
      email,
      phoneE164,
      input.voiceConsent ? 1 : 0,
      session.id,
      sessionLabel,
      showStartIso,
      joinUrl,
      registeredAt,
      input.isTest ? 1 : 0,
      input.skipWelcome ? 1 : 0,
      nowIso,
      nowIso
    )
    .run();

  return { ok: true, registrantId: id, showStartIso, sessionId: session.id };
}

export async function markAttended(
  env: WorkerEnv,
  input: { email?: string; phone?: string; sessionId?: string; showStartIso?: string }
): Promise<number> {
  if (!env.DB) return 0;
  const email = (input.email || "").trim().toLowerCase();
  const phone = input.phone ? normalizePhone(input.phone) : "";
  if (!email && !phone) return 0;
  const nowIso = new Date().toISOString();
  let changes = 0;

  if (input.showStartIso && !Number.isNaN(Date.parse(input.showStartIso))) {
    const showIso = new Date(input.showStartIso).toISOString();
    if (email) {
      const res = await env.DB.prepare(
        `UPDATE registrants SET joined_live = 1, joined_at = ?, updated_at = ? WHERE email = ? AND show_start_iso = ?`
      )
        .bind(nowIso, nowIso, email, showIso)
        .run();
      changes += res.meta.changes || 0;
    }
    if (phone) {
      const res = await env.DB.prepare(
        `UPDATE registrants SET joined_live = 1, joined_at = ?, updated_at = ? WHERE phone_e164 = ? AND show_start_iso = ?`
      )
        .bind(nowIso, nowIso, phone, showIso)
        .run();
      changes += res.meta.changes || 0;
    }
    return changes;
  }

  const windowStart = new Date(Date.now() - 3 * 3600_000).toISOString();
  const windowEnd = new Date(Date.now() + 2 * 3600_000).toISOString();
  if (email) {
    const res = await env.DB.prepare(
      `UPDATE registrants SET joined_live = 1, joined_at = ?, updated_at = ?
       WHERE email = ? AND show_start_iso >= ? AND show_start_iso <= ?`
    )
      .bind(nowIso, nowIso, email, windowStart, windowEnd)
      .run();
    changes += res.meta.changes || 0;
  }
  if (phone) {
    const res = await env.DB.prepare(
      `UPDATE registrants SET joined_live = 1, joined_at = ?, updated_at = ?
       WHERE phone_e164 = ? AND show_start_iso >= ? AND show_start_iso <= ?`
    )
      .bind(nowIso, nowIso, phone, windowStart, windowEnd)
      .run();
    changes += res.meta.changes || 0;
  }
  return changes;
}

export async function checkTwilioBalanceGuardrail(
  env: WorkerEnv,
  forceRefresh = false
): Promise<{ ok: boolean; balanceUsd: number | null; threshold: number; cached: boolean; error?: string }> {
  const threshold = Number(env.MIN_TWILIO_BALANCE_USD || "10") || 10;
  const nowMs = Date.now();

  if (!forceRefresh && env.DB) {
    try {
      const row = (await env.DB.prepare("SELECT value, updated_at FROM system_state WHERE key = 'twilio_balance_cache'").first()) as
        | { value: string; updated_at: string }
        | null;
      if (row) {
        const ageMs = nowMs - Date.parse(row.updated_at);
        if (ageMs >= 0 && ageMs < 5 * 60_000) {
          const parsed = JSON.parse(row.value) as { balanceUsd: number };
          if (Number.isFinite(parsed.balanceUsd)) {
            return { ok: parsed.balanceUsd >= threshold, balanceUsd: parsed.balanceUsd, threshold, cached: true };
          }
        }
      }
    } catch {
      /* ignore cache parse errors */
    }
  }

  const fetched = await fetchTwilioBalanceUsd(env);
  if (!fetched.ok || fetched.balanceUsd === undefined) {
    console.error(JSON.stringify({ event: "twilio_balance_check_failed", error: fetched.error }));
    return { ok: true, balanceUsd: null, threshold, cached: false, error: fetched.error };
  }

  const nowIso = new Date().toISOString();
  if (env.DB) {
    await env.DB.prepare(`INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES ('twilio_balance_cache', ?, ?)`)
      .bind(JSON.stringify({ balanceUsd: fetched.balanceUsd, currency: fetched.currency }), nowIso)
      .run();
  }

  if (fetched.balanceUsd < threshold) {
    const haltPayload = { event: "twilio_low_balance_halt", balanceUsd: fetched.balanceUsd, threshold, at: nowIso };
    console.error(JSON.stringify(haltPayload));
    if (env.DB) {
      await env.DB.prepare(`INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES ('twilio_low_balance_halt', ?, ?)`)
        .bind(JSON.stringify(haltPayload), nowIso)
        .run();
    }
    return { ok: false, balanceUsd: fetched.balanceUsd, threshold, cached: false, error: "balance_below_threshold" };
  }

  return { ok: true, balanceUsd: fetched.balanceUsd, threshold, cached: false };
}

export interface CycleAction {
  registrantId: string;
  stage: AutoCallStage;
  phone: string;
  action: "dispatched" | "skipped" | "failed" | "already_dispatched";
  callSid?: string;
  reason?: string;
}

export interface AutoCallCycleResult {
  ok: boolean;
  ranAt: string;
  enabled: boolean;
  live: boolean;
  testMode: boolean;
  goLive: boolean;
  testNumberConfigured: boolean;
  balanceUsd: number | null;
  haltedReason?: string;
  checkedRegistrants: number;
  actions: CycleAction[];
}

async function claimDispatch(
  env: WorkerEnv,
  reg: RegistrantRow,
  stage: AutoCallStage,
  status: "claimed" | "skipped",
  skipReason?: string
): Promise<boolean> {
  if (!env.DB) return false;
  const nowIso = new Date().toISOString();
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO call_dispatches
     (registrant_id, stage, flow, phone_e164, session_id, show_start_iso, status, skip_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(reg.id, stage, STAGE_FLOW[stage], reg.phone_e164, reg.session_id, reg.show_start_iso, status, skipReason || null, nowIso, nowIso)
    .run();
  return (res.meta.changes || 0) === 1;
}

async function finalizeDispatch(
  env: WorkerEnv,
  registrantId: string,
  stage: AutoCallStage,
  status: "dispatched" | "failed" | "skipped",
  callSid?: string,
  skipReason?: string
): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(
    `UPDATE call_dispatches SET status = ?, call_sid = ?, skip_reason = ?, updated_at = ?
     WHERE registrant_id = ? AND stage = ?`
  )
    .bind(status, callSid || null, skipReason || null, new Date().toISOString(), registrantId, stage)
    .run();
}

export async function runAutoCallCycle(
  env: WorkerEnv,
  opts?: { nowMs?: number; forceBalanceCheck?: boolean; minWelcomeDelaySec?: number }
): Promise<AutoCallCycleResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const ranAt = now.toISOString();
  const enabled = isAutoCallsEnabled(env);
  const live = isLiveMode(env);
  const testMode = isTestMode(env);
  const goLive = isGoLive(env);
  const testNumber = getTestPhoneNumber(env);
  const cfg = getWebinarConfig(env);

  const base = {
    ranAt,
    enabled,
    live,
    testMode,
    goLive,
    testNumberConfigured: Boolean(testNumber),
    balanceUsd: null as number | null,
    checkedRegistrants: 0,
    actions: [] as CycleAction[],
  };

  if (!enabled) return { ok: true, ...base, haltedReason: "AUTO_CALLS_ENABLED is OFF" };
  if (!live) return { ok: true, ...base, haltedReason: "VOICE_CALLER_LIVE is OFF" };
  if (!env.DB) return { ok: false, ...base, haltedReason: "D1 database not bound" };
  if (testMode && !testNumber) return { ok: true, ...base, haltedReason: "TEST_PHONE_NUMBER is not set; calls stay locked" };

  const balance = await checkTwilioBalanceGuardrail(env, Boolean(opts?.forceBalanceCheck));
  if (!balance.ok) {
    return {
      ok: false,
      ...base,
      balanceUsd: balance.balanceUsd,
      haltedReason: `Twilio balance $${balance.balanceUsd?.toFixed(2)} is below $${balance.threshold} guardrail`,
    };
  }

  const windowFrom = new Date(nowMs - 20 * 60_000).toISOString();
  const windowTo = new Date(nowMs + 48 * 3600_000).toISOString();
  const { results: regs } = await env.DB.prepare(
    `SELECT * FROM registrants
     WHERE voice_consent = 1
       AND show_start_iso >= ?
       AND show_start_iso <= ?
     ORDER BY registered_at ASC
     LIMIT 200`
  )
    .bind(windowFrom, windowTo)
    .all<RegistrantRow>();

  const dncRows = await env.DB.prepare("SELECT phone_e164 FROM dnc_phones").all<{ phone_e164: string }>();
  const dncSet = new Set((dncRows.results || []).map((r) => r.phone_e164));
  const todayStartIso = todayStartUtcIso(now, cfg.timezone);
  const todayStartMs = Date.parse(todayStartIso);
  const minWelcomeDelayMs = (opts?.minWelcomeDelaySec ?? 45) * 1000;
  const actions: CycleAction[] = [];

  for (const reg of regs || []) {
    const phone = normalizePhone(reg.phone_e164);
    if (!phone) continue;
    if (dncSet.has(phone)) continue;
    if (testMode && phone !== testNumber) continue;

    const showStartMs = Date.parse(reg.show_start_iso);
    const regAtMs = Date.parse(reg.registered_at);
    if (Number.isNaN(showStartMs) || Number.isNaN(regAtMs)) continue;

    const dueStages: AutoCallStage[] = [];
    const regAgeMs = nowMs - regAtMs;
    const leadTimeMs = showStartMs - regAtMs;

    if (cfg.welcomeCallEnabled && reg.skip_welcome === 0 && reg.joined_live === 0 && regAtMs >= todayStartMs) {
      if (leadTimeMs < 20 * 60_000) {
        const marked = await claimDispatch(env, reg, "welcome", "skipped", "registered_within_20m_of_show");
        if (marked) actions.push({ registrantId: reg.id, stage: "welcome", phone, action: "skipped", reason: "registered_within_20m_of_show" });
      } else if (regAgeMs >= minWelcomeDelayMs && regAgeMs <= 30 * 60_000 && nowMs < showStartMs - 18 * 60_000) {
        dueStages.push("welcome");
      }
    }

    const msUntilShow = showStartMs - nowMs;
    if (reg.joined_live === 0 && msUntilShow <= 18 * 60_000 && msUntilShow >= 5 * 60_000) dueStages.push("pre_show");
    const msSinceStart = nowMs - showStartMs;
    if (reg.joined_live === 0 && msSinceStart >= 4 * 60_000 && msSinceStart <= 15 * 60_000) dueStages.push("live_now");

    for (const stage of dueStages) {
      const qh = checkQuietHours(phone, now, {
        start: env.QUIET_HOURS_START,
        end: env.QUIET_HOURS_END,
        fallbackTz: cfg.timezone,
      });
      if (!qh.allowed) {
        const marked = await claimDispatch(env, reg, stage, "skipped", qh.reason || "quiet_hours");
        if (marked) actions.push({ registrantId: reg.id, stage, phone, action: "skipped", reason: qh.reason || "quiet_hours" });
        continue;
      }

      const claimed = await claimDispatch(env, reg, stage, "claimed");
      if (!claimed) continue;

      const flow = STAGE_FLOW[stage];
      const result = await triggerOutboundCall(env, {
        flow,
        to: phone,
        firstName: reg.first_name,
        email: reg.email || undefined,
        sessionId: reg.session_id,
        sessionLabel: reg.session_label || formatShowTime(reg.show_start_iso, cfg.timezone),
        showStartIso: reg.show_start_iso,
        joinUrl: reg.join_url || undefined,
        voiceConsent: true,
        registrantId: reg.id,
      });

      if (result.ok && result.callSid) {
        await finalizeDispatch(env, reg.id, stage, "dispatched", result.callSid);
        await recordCallStart(env, {
          callSid: result.callSid,
          registrantId: reg.id,
          leadName: `${reg.first_name} ${reg.last_name}`.trim(),
          leadEmail: reg.email || undefined,
          leadPhone: phone,
          flow,
          stage,
          sessionId: reg.session_id,
          sessionLabel: reg.session_label,
          showStartIso: reg.show_start_iso,
        });
        actions.push({ registrantId: reg.id, stage, phone, action: "dispatched", callSid: result.callSid });
      } else if (result.ok && result.dryRun) {
        await finalizeDispatch(env, reg.id, stage, "skipped", undefined, "dry_run");
        actions.push({ registrantId: reg.id, stage, phone, action: "skipped", reason: "dry_run" });
      } else {
        await finalizeDispatch(env, reg.id, stage, "failed", undefined, result.error || "twilio_failed");
        actions.push({ registrantId: reg.id, stage, phone, action: "failed", reason: result.error || "twilio_failed" });
      }
    }
  }

  return {
    ok: true,
    ...base,
    balanceUsd: balance.balanceUsd,
    checkedRegistrants: (regs || []).length,
    actions,
  };
}

export function registrationFromUnknown(body: Record<string, unknown>): {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  voiceConsent: boolean;
  sessionId?: string;
  showStartIso?: string;
  joinUrl?: string;
  registrationId?: string;
  isTest: boolean;
  skipWelcome: boolean;
} {
  return {
    firstName: String(body.firstName || body.first_name || "").trim(),
    lastName: String(body.lastName || body.last_name || "").trim(),
    email: String(body.email || "").trim().toLowerCase(),
    phone: String(body.phone || body.phone_e164 || "").trim(),
    voiceConsent: parseConsent(body.voiceConsent ?? body.voice_consent),
    sessionId: typeof body.sessionId === "string" ? body.sessionId : typeof body.session_id === "string" ? body.session_id : typeof body.slot === "string" ? body.slot : undefined,
    showStartIso: typeof body.showStartIso === "string" ? body.showStartIso : typeof body.show_start_iso === "string" ? body.show_start_iso : undefined,
    joinUrl: typeof body.joinUrl === "string" ? body.joinUrl : typeof body.join_url === "string" ? body.join_url : undefined,
    registrationId: typeof body.registrationId === "string" ? body.registrationId : typeof body.registration_id === "string" ? body.registration_id : undefined,
    isTest: Boolean(body.isTest || body.is_test),
    skipWelcome: Boolean(body.skipWelcome || body.skip_welcome),
  };
}
