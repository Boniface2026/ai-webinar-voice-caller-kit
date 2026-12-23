import { updateCallRecord } from "./calls";
import { getWebinarConfig } from "./config";
import { parseConsent } from "./csv";
import { handleDashboardApi, handleDashboardLogin, dashboardAuthorized } from "./dashboard";
import { DASHBOARD_HTML } from "./dashboard-page";
import type { WorkerEnv } from "./env";
import { getFlowConfig, isValidFlowId, renderTemplate, SUPPORTED_VOICES, type CallFlowId } from "./flows";
import { handleMediaStreamUpgrade } from "./media-stream";
import {
  checkTwilioBalanceGuardrail,
  ingestRegistration,
  markAttended,
  markPhoneDnc,
  registrationFromUnknown,
  runAutoCallCycle,
} from "./scheduler";
import {
  fetchTwilioCallPriceUsd,
  getTestPhoneNumber,
  isAutoCallsEnabled,
  isGoLive,
  isLiveMode,
  isTestMode,
  publicBaseUrl,
  redirectCallToTwiml,
  sendTwilioSms,
  timingSafeEqualStr,
  triggerOutboundCall,
  verifyTwilioSignature,
} from "./twilio";
import { computeZoomValidationToken, verifyZoomWebhookSignature } from "./zoom";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getStreamWsUrl(request: Request, env: WorkerEnv): string {
  const configured = publicBaseUrl(env, request);
  return configured.replace(/^http/, "ws") + "/twilio/media-stream";
}

async function parseFormParams(request: Request): Promise<Record<string, string>> {
  const ct = request.headers.get("Content-Type") || "";
  if (ct.includes("application/x-www-form-urlencoded")) {
    const text = await request.text();
    const sp = new URLSearchParams(text);
    const out: Record<string, string> = {};
    for (const [k, v] of sp.entries()) out[k] = v;
    return out;
  }
  return {};
}

async function verifyTwilioRequest(request: Request, formParams: Record<string, string>, env: WorkerEnv): Promise<boolean> {
  if (!env.TWILIO_AUTH_TOKEN) return false;
  const sig = request.headers.get("X-Twilio-Signature") || "";
  return verifyTwilioSignature(request.url, formParams, sig, env.TWILIO_AUTH_TOKEN);
}

async function verifyWebhookAuth(request: Request, env: WorkerEnv): Promise<boolean> {
  const secrets = [env.REGISTRATION_WEBHOOK_SECRET, env.ADMIN_TOKEN].filter((s): s is string => Boolean(s && s.trim()));
  if (!secrets.length) return false;
  const headerKey = (request.headers.get("X-Webhook-Secret") || request.headers.get("X-Admin-Token") || "").trim();
  const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  for (const secret of secrets) {
    if (headerKey && (await timingSafeEqualStr(headerKey, secret))) return true;
    if (bearer && (await timingSafeEqualStr(bearer, secret))) return true;
  }
  return false;
}

export default {
  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        if (env.DB) {
          const ts = new Date().toISOString();
          await env.DB.prepare("INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES ('last_cron_at', ?, ?)").bind(ts, ts).run().catch(() => {});
        }
        const res = await runAutoCallCycle(env);
        if (res.actions.length > 0 || res.haltedReason) {
          console.log(JSON.stringify({ event: "auto_call_cron", ...res, testNumberConfigured: res.testNumberConfigured }));
        }
      })().catch((err) => {
        console.error(JSON.stringify({ event: "auto_call_cron_error", error: err instanceof Error ? err.message : String(err) }));
      })
    );
  },

  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "GET" && path === "/health") {
      const cfg = getWebinarConfig(env);
      return json({
        ok: true,
        service: "ai-webinar-voice-caller",
        live: isLiveMode(env),
        autoCalls: isAutoCallsEnabled(env),
        testMode: isTestMode(env),
        goLive: isGoLive(env),
        testNumberConfigured: Boolean(getTestPhoneNumber(env)),
        minBalanceUsd: Number(env.MIN_TWILIO_BALANCE_USD || "10") || 10,
        dbBound: Boolean(env.DB),
        voice: env.OPENAI_VOICE || "marin",
        model: env.OPENAI_REALTIME_MODEL || "gpt-realtime-2.1-mini",
        supportedVoices: SUPPORTED_VOICES,
        webinarName: cfg.webinarName,
        timezone: cfg.timezone,
        secretsConfigured: {
          openaiApiKey: Boolean(env.OPENAI_API_KEY),
          twilioAccountSid: Boolean(env.TWILIO_ACCOUNT_SID),
          twilioAuthToken: Boolean(env.TWILIO_AUTH_TOKEN),
          twilioFrom: Boolean(env.TWILIO_VOICE_FROM || env.TWILIO_MESSAGING_SERVICE_SID),
          adminToken: Boolean(env.ADMIN_TOKEN),
          webhookSecret: Boolean(env.REGISTRATION_WEBHOOK_SECRET),
        },
        timestamp: new Date().toISOString(),
      });
    }

    if (method === "GET" && (path === "/" || path === "/dashboard")) {
      return new Response(DASHBOARD_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (method === "POST" && path === "/api/dashboard/login") {
      return handleDashboardLogin(request, env);
    }

    if (path.startsWith("/api/dashboard/") || path === "/api/registrants/import" || path === "/api/attendance/import") {
      return handleDashboardApi(request, env, path);
    }

    if (method === "GET" && (path === "/twilio/media-stream" || path === "/media-stream")) {
      return handleMediaStreamUpgrade(request, env, ctx);
    }

    if (method === "POST" && (path === "/twilio/voice" || path.startsWith("/twilio/voice/"))) {
      const formParams = await parseFormParams(request);
      if (!(await verifyTwilioRequest(request, formParams, env))) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
      if (!isLiveMode(env)) {
        const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>The AI voice caller is currently in standby mode.</Say><Hangup/></Response>`;
        return new Response(twiml, { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } });
      }

      const pathFlow = path.startsWith("/twilio/voice/") ? decodeURIComponent(path.slice("/twilio/voice/".length)) : "";
      const flowCandidate = pathFlow || url.searchParams.get("flow") || formParams.flow || "registration_confirm";
      const flow: CallFlowId = isValidFlowId(flowCandidate) ? flowCandidate : "registration_confirm";
      const firstName = url.searchParams.get("firstName") || formParams.firstName || "there";
      const sessionId = url.searchParams.get("sessionId") || formParams.sessionId || "";
      const sessionLabel = url.searchParams.get("sessionLabel") || formParams.sessionLabel || "";
      const showStartIso = url.searchParams.get("showStartIso") || formParams.showStartIso || "";
      const joinUrl = url.searchParams.get("joinUrl") || formParams.joinUrl || "";
      const phone = url.searchParams.get("phone") || formParams.To || formParams.From || "";
      const email = url.searchParams.get("email") || formParams.email || "";
      const registrantId = url.searchParams.get("registrantId") || "";
      const streamUrl = getStreamWsUrl(request, env);
      const twiml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<Response>",
        "  <Connect>",
        `    <Stream url="${escapeXml(streamUrl)}">`,
        `      <Parameter name="flow" value="${escapeXml(flow)}" />`,
        `      <Parameter name="firstName" value="${escapeXml(firstName)}" />`,
        sessionId ? `      <Parameter name="sessionId" value="${escapeXml(sessionId)}" />` : "",
        sessionLabel ? `      <Parameter name="sessionLabel" value="${escapeXml(sessionLabel)}" />` : "",
        showStartIso ? `      <Parameter name="showStartIso" value="${escapeXml(showStartIso)}" />` : "",
        joinUrl ? `      <Parameter name="joinUrl" value="${escapeXml(joinUrl)}" />` : "",
        `      <Parameter name="phone" value="${escapeXml(phone)}" />`,
        email ? `      <Parameter name="email" value="${escapeXml(email)}" />` : "",
        registrantId ? `      <Parameter name="registrantId" value="${escapeXml(registrantId)}" />` : "",
        "    </Stream>",
        "  </Connect>",
        "</Response>",
      ]
        .filter(Boolean)
        .join("\n");
      return new Response(twiml, { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } });
    }

    if (method === "POST" && path.startsWith("/twilio/amd/")) {
      const formParams = await parseFormParams(request);
      if (!(await verifyTwilioRequest(request, formParams, env))) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
      const flowParam = decodeURIComponent(path.slice("/twilio/amd/".length));
      if (!isValidFlowId(flowParam)) return json({ ok: false, error: "Invalid flow" }, 400);

      const callSid = formParams.CallSid || "";
      const answeredBy = formParams.AnsweredBy || "";
      const firstName = url.searchParams.get("firstName") || "there";
      const sessionLabel = url.searchParams.get("sessionLabel") || "";
      const showStartIso = url.searchParams.get("showStartIso") || "";
      const joinUrl = url.searchParams.get("joinUrl") || undefined;
      const phone = url.searchParams.get("phone") || formParams.To || "";

      if (!answeredBy.startsWith("machine")) {
        if (callSid) {
          ctx.waitUntil(updateCallRecord(env, callSid, { answeredBy, fallbackLeadPhone: phone, fallbackFlow: flowParam, fallbackLeadName: firstName }));
        }
        return json({ ok: true, answeredBy, action: "human_continues_on_media_stream" });
      }

      const flow = getFlowConfig(flowParam);
      const voicemailText = renderTemplate(flow.voicemailDrop, { firstName, sessionLabel, showStartIso, joinUrl }, env);
      const smsText = renderTemplate(flow.smsFallback, { firstName, sessionLabel, showStartIso, joinUrl }, env);
      if (callSid) {
        const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(voicemailText)}</Say><Hangup/></Response>`;
        ctx.waitUntil(redirectCallToTwiml(env, callSid, twiml));
      }
      const smsResult = phone ? await sendTwilioSms(env, phone, smsText) : null;
      if (callSid) {
        ctx.waitUntil(
          updateCallRecord(env, callSid, {
            answeredBy,
            voicemailLeft: true,
            smsLinkSent: Boolean(smsResult?.ok),
            smsLinkType: smsResult?.ok ? "voicemail_fallback" : undefined,
            fallbackLeadPhone: phone,
            fallbackFlow: flowParam,
            fallbackLeadName: firstName,
          })
        );
      }
      return json({ ok: true, answeredBy, action: "voicemail_fallback_dispatched", smsResult });
    }

    if (method === "POST" && path === "/twilio/status") {
      const formParams = await parseFormParams(request);
      if (!(await verifyTwilioRequest(request, formParams, env))) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
      const callSid = formParams.CallSid || "";
      const callStatus = formParams.CallStatus || "";
      const durationRaw = formParams.CallDuration || formParams.Duration || "";
      const durationSeconds = durationRaw ? Number(durationRaw) : undefined;
      if (callSid) {
        let price: number | null = null;
        if (callStatus === "completed") price = await fetchTwilioCallPriceUsd(env, callSid);
        await updateCallRecord(env, callSid, {
          status: callStatus,
          answeredBy: formParams.AnsweredBy || undefined,
          durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : undefined,
          twilioPriceUsd: price,
          fallbackLeadPhone: url.searchParams.get("phone") || formParams.To || "",
          fallbackFlow: isValidFlowId(url.searchParams.get("flow") || "") ? (url.searchParams.get("flow") as CallFlowId) : "registration_confirm",
          fallbackLeadName: url.searchParams.get("firstName") || undefined,
        });
      }
      return json({ ok: true });
    }

    if (method === "POST" && path === "/twilio/sms") {
      const formParams = await parseFormParams(request);
      if (!(await verifyTwilioRequest(request, formParams, env))) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
      const body = (formParams.Body || "").trim().toLowerCase();
      const from = formParams.From || "";
      if (["stop", "stopall", "unsubscribe", "cancel", "end", "quit"].includes(body) && from) {
        await markPhoneDnc(env, from, "sms_stop", "sms");
      }
      return new Response("<Response></Response>", { headers: { "Content-Type": "text/xml; charset=utf-8" } });
    }

    if (method === "POST" && path === "/webhooks/register") {
      if (!(await verifyWebhookAuth(request, env))) return json({ ok: false, error: "Unauthorized" }, 401);
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const parsed = registrationFromUnknown(body);
      if (!parsed.firstName || !parsed.phone) return json({ ok: false, error: "Required: firstName, phone" }, 400);
      const result = await ingestRegistration(env, parsed);
      return json({ ...result, voiceConsent: parsed.voiceConsent, willCall: parsed.voiceConsent }, result.ok ? 200 : 400);
    }

    if (method === "POST" && path === "/webhooks/attendance") {
      if (!(await verifyWebhookAuth(request, env))) return json({ ok: false, error: "Unauthorized" }, 401);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const updated = await markAttended(env, {
        email: String(body.email || ""),
        phone: String(body.phone || ""),
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        showStartIso: typeof body.showStartIso === "string" ? body.showStartIso : undefined,
      });
      return json({ ok: true, updated });
    }

    if (method === "POST" && path === "/webhooks/zoom") {
      const rawBody = await request.text();
      let body: { event?: string; payload?: { plainToken?: string; object?: Record<string, unknown> } };
      try {
        body = JSON.parse(rawBody);
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const secret = env.ZOOM_WEBHOOK_SECRET_TOKEN || "";
      if (body?.event === "endpoint.url_validation") {
        const plainToken = String(body.payload?.plainToken || "");
        if (!secret || !plainToken) return json({ ok: false, error: "Missing ZOOM_WEBHOOK_SECRET_TOKEN or plainToken" }, 400);
        return json({ plainToken, encryptedToken: await computeZoomValidationToken(plainToken, secret) });
      }
      if (secret) {
        const valid = await verifyZoomWebhookSignature(
          rawBody,
          request.headers.get("x-zm-request-timestamp") || "",
          request.headers.get("x-zm-signature") || "",
          secret
        );
        if (!valid) return json({ ok: false, error: "Invalid Zoom webhook signature" }, 401);
      }
      let updatedAttendance = 0;
      if (body?.event === "webinar.participant_joined" || body?.event === "meeting.participant_joined") {
        const obj = (body.payload?.object || {}) as Record<string, unknown>;
        const participant = (obj.participant || {}) as Record<string, unknown>;
        updatedAttendance = await markAttended(env, {
          email: String(participant.email || participant.user_email || ""),
          phone: String(participant.phone_number || ""),
        });
      }
      return json({ ok: true, event: body?.event || "unknown", updatedAttendance });
    }

    if (method === "GET" && path === "/api/auto-calls/status") {
      if (!(await verifyWebhookAuth(request, env)) && !(await dashboardAuthorized(request, env))) {
        return json({ ok: false, error: "Unauthorized" }, 401);
      }
      const balance = await checkTwilioBalanceGuardrail(env, url.searchParams.get("refresh") === "1");
      return json({
        ok: true,
        enabled: isAutoCallsEnabled(env),
        live: isLiveMode(env),
        testMode: isTestMode(env),
        goLive: isGoLive(env),
        testNumberConfigured: Boolean(getTestPhoneNumber(env)),
        balance,
      });
    }

    if (method === "POST" && path === "/api/auto-calls/run") {
      if (!(await verifyWebhookAuth(request, env))) return json({ ok: false, error: "Unauthorized" }, 401);
      const res = await runAutoCallCycle(env, { forceBalanceCheck: true });
      return json(res, res.ok ? 200 : 500);
    }

    if (method === "POST" && path === "/api/trigger-call") {
      if (!(await verifyWebhookAuth(request, env))) return json({ ok: false, error: "Unauthorized" }, 401);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const flow = String(body.flow || "");
      if (!isValidFlowId(flow)) return json({ ok: false, error: "Invalid or missing flow" }, 400);
      const result = await triggerOutboundCall(env, {
        flow,
        to: String(body.to || ""),
        firstName: String(body.firstName || "there"),
        email: typeof body.email === "string" ? body.email : undefined,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        sessionLabel: typeof body.sessionLabel === "string" ? body.sessionLabel : undefined,
        showStartIso: typeof body.showStartIso === "string" ? body.showStartIso : undefined,
        joinUrl: typeof body.joinUrl === "string" ? body.joinUrl : undefined,
        voiceConsent: parseConsent(body.voiceConsent),
      });
      return json(result, result.ok ? 200 : 403);
    }

    return json({ ok: false, error: "Not found" }, 404);
  },
} satisfies ExportedHandler<WorkerEnv>;
