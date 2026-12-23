import type { WorkerEnv } from "./env";
import type { CallFlowId } from "./flows";

const VALID_STATUSES = new Set(["queued", "ringing", "in-progress", "completed", "no-answer", "busy", "failed", "canceled"]);
const VALID_ANSWERED_BY = new Set(["human", "machine_start", "machine_end_beep", "machine_end_silence", "fax", "unknown"]);

function normalizeTwilioStatus(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  return VALID_STATUSES.has(s) ? s : undefined;
}

function normalizeAnsweredBy(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (VALID_ANSWERED_BY.has(s)) return s;
  if (s.startsWith("machine")) return "machine_start";
  return "unknown";
}

export function estimateCosts(
  env: WorkerEnv,
  durationSeconds: number,
  twilioPriceUsd?: number | null
): { twilio: number; ai: number; total: number } {
  const minutes = Math.max(0, durationSeconds) / 60;
  const twilioRate = Number(env.ESTIMATED_TWILIO_USD_PER_MINUTE || "0.014") || 0.014;
  const aiRate = Number(env.ESTIMATED_AI_USD_PER_MINUTE || "0.06") || 0.06;
  const twilio = twilioPriceUsd !== null && twilioPriceUsd !== undefined && Number.isFinite(twilioPriceUsd) ? twilioPriceUsd : minutes * twilioRate;
  const ai = minutes * aiRate;
  return { twilio, ai, total: twilio + ai };
}

export function buildCallSummary(input: {
  status?: string;
  answeredBy?: string;
  durationSeconds?: number;
  voicemailLeft?: boolean;
  dncMarked?: boolean;
  smsLinkSent?: boolean;
}): string {
  const parts: string[] = [];
  if (input.dncMarked) parts.push("Caller asked not to be called again.");
  if (input.answeredBy?.startsWith("machine") || input.voicemailLeft) parts.push("Reached voicemail; fallback message/SMS sent.");
  else if (input.answeredBy === "human") parts.push("A person answered.");
  if (input.status) parts.push(`Final status: ${input.status}.`);
  if (input.durationSeconds) parts.push(`Duration: ${input.durationSeconds}s.`);
  if (input.smsLinkSent) parts.push("Join link was texted.");
  return parts.join(" ") || "Call recorded.";
}

export async function recordCallStart(
  env: WorkerEnv,
  input: {
    callSid: string;
    registrantId?: string;
    leadName?: string;
    leadEmail?: string;
    leadPhone: string;
    flow: CallFlowId;
    stage?: string;
    sessionId?: string;
    sessionLabel?: string;
    showStartIso?: string;
  }
): Promise<void> {
  if (!env.DB || !input.callSid) return;
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO call_records
       (call_sid, registrant_id, lead_name, lead_email, lead_phone, flow, stage, session_id, session_label, show_start_iso, status, duration_seconds, sms_link_sent, voicemail_left, dnc_marked, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, 0, 0, ?, ?)`
    )
      .bind(
        input.callSid,
        input.registrantId || null,
        input.leadName || null,
        input.leadEmail || null,
        input.leadPhone,
        input.flow,
        input.stage || null,
        input.sessionId || null,
        input.sessionLabel || null,
        input.showStartIso || null,
        now,
        now
      )
      .run();
  } catch (e) {
    console.error("[call_records] insert failed", e instanceof Error ? e.message : e);
  }
}

export async function updateCallRecord(
  env: WorkerEnv,
  callSid: string,
  patch: {
    status?: string;
    answeredBy?: string;
    durationSeconds?: number;
    twilioPriceUsd?: number | null;
    smsLinkSent?: boolean;
    smsLinkType?: string;
    voicemailLeft?: boolean;
    dncMarked?: boolean;
    transcript?: string;
    summary?: string;
    fallbackLeadPhone?: string;
    fallbackFlow?: CallFlowId;
    fallbackLeadName?: string;
    fallbackLeadEmail?: string;
    fallbackSessionId?: string;
    fallbackShowStartIso?: string;
  }
): Promise<void> {
  if (!env.DB || !callSid) return;
  const now = new Date().toISOString();
  const normStatus = normalizeTwilioStatus(patch.status);
  const normAnswered = normalizeAnsweredBy(patch.answeredBy);

  try {
    let row = (await env.DB.prepare("SELECT * FROM call_records WHERE call_sid = ?").bind(callSid).first()) as Record<string, unknown> | null;
    if (!row && patch.fallbackLeadPhone) {
      await recordCallStart(env, {
        callSid,
        leadName: patch.fallbackLeadName,
        leadEmail: patch.fallbackLeadEmail,
        leadPhone: patch.fallbackLeadPhone,
        flow: patch.fallbackFlow || "registration_confirm",
        sessionId: patch.fallbackSessionId,
        showStartIso: patch.fallbackShowStartIso,
      });
      row = (await env.DB.prepare("SELECT * FROM call_records WHERE call_sid = ?").bind(callSid).first()) as Record<string, unknown> | null;
    }
    if (!row) return;

    const duration =
      patch.durationSeconds !== undefined ? Math.max(0, Math.round(patch.durationSeconds)) : Number(row.duration_seconds || 0);
    const twilioPrice =
      patch.twilioPriceUsd !== undefined && patch.twilioPriceUsd !== null
        ? patch.twilioPriceUsd
        : row.twilio_price_usd !== null && row.twilio_price_usd !== undefined
          ? Number(row.twilio_price_usd)
          : null;
    const costs = estimateCosts(env, duration, twilioPrice);
    const voicemailLeft = patch.voicemailLeft || Boolean(row.voicemail_left) || Boolean(normAnswered?.startsWith("machine"));
    const dncMarked = patch.dncMarked || Boolean(row.dnc_marked);
    const smsLinkSent = patch.smsLinkSent || Boolean(row.sms_link_sent);
    const summary =
      patch.summary ||
      (row.summary as string) ||
      buildCallSummary({
        status: normStatus || (row.status as string),
        answeredBy: normAnswered || (row.answered_by as string),
        durationSeconds: duration,
        voicemailLeft,
        dncMarked,
        smsLinkSent,
      });

    await env.DB.prepare(
      `UPDATE call_records SET
        status = COALESCE(?, status),
        answered_by = COALESCE(?, answered_by),
        duration_seconds = ?,
        twilio_price_usd = ?,
        estimated_ai_cost_usd = ?,
        estimated_total_cost_usd = ?,
        sms_link_sent = CASE WHEN ? = 1 THEN 1 ELSE sms_link_sent END,
        sms_link_type = COALESCE(?, sms_link_type),
        voicemail_left = CASE WHEN ? = 1 THEN 1 ELSE voicemail_left END,
        dnc_marked = CASE WHEN ? = 1 THEN 1 ELSE dnc_marked END,
        transcript = COALESCE(?, transcript),
        summary = ?,
        updated_at = ?
      WHERE call_sid = ?`
    )
      .bind(
        normStatus || null,
        normAnswered || null,
        duration,
        twilioPrice,
        costs.ai,
        costs.total,
        smsLinkSent ? 1 : 0,
        patch.smsLinkType || null,
        voicemailLeft ? 1 : 0,
        dncMarked ? 1 : 0,
        patch.transcript || null,
        summary,
        now,
        callSid
      )
      .run();
  } catch (e) {
    console.error("[call_records] update failed", e instanceof Error ? e.message : e);
  }
}
