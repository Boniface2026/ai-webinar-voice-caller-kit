import type { WorkerEnv } from "./env";
import { truthy } from "./env";
import type { CallFlowId } from "./flows";

export function isLiveMode(env: WorkerEnv): boolean {
  return truthy(env.VOICE_CALLER_LIVE);
}

export function isGoLive(env: WorkerEnv): boolean {
  return truthy(env.GO_LIVE);
}

export function isAutoCallsEnabled(env: WorkerEnv): boolean {
  return truthy(env.AUTO_CALLS_ENABLED);
}

export function isTestMode(env: WorkerEnv): boolean {
  return !isGoLive(env) || truthy(env.AUTO_CALLS_TEST_MODE);
}

export function normalizePhone(phone: string): string {
  const trimmed = (phone || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("+")) {
    const digits = trimmed.slice(1).replace(/\D/g, "");
    return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : "";
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : "";
}

export function getTestPhoneNumber(env: WorkerEnv): string {
  return normalizePhone(env.TEST_PHONE_NUMBER || "");
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (bytesA.byteLength !== bytesB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.byteLength; i++) diff |= bytesA[i] ^ bytesB[i];
  return diff === 0;
}

export async function verifyTwilioSignature(
  requestUrl: string,
  formParams: Record<string, string>,
  signatureHeader: string,
  authToken: string
): Promise<boolean> {
  if (!signatureHeader || !authToken) return false;
  const sortedKeys = Object.keys(formParams).sort();
  let data = requestUrl;
  for (const key of sortedKeys) data += key + formParams[key];
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  const bytes = new Uint8Array(sigBuf);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return timingSafeEqualStr(btoa(binary), signatureHeader);
}

function twilioAuthHeader(env: WorkerEnv): string | null {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return null;
  return `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`;
}

export async function fetchTwilioBalanceUsd(
  env: WorkerEnv
): Promise<{ ok: boolean; balanceUsd?: number; currency?: string; error?: string }> {
  const auth = twilioAuthHeader(env);
  if (!auth || !env.TWILIO_ACCOUNT_SID) return { ok: false, error: "Twilio credentials not configured" };
  try {
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Balance.json`,
      { headers: { Authorization: auth, Accept: "application/json" } }
    );
    if (!resp.ok) return { ok: false, error: `Twilio Balance HTTP ${resp.status}` };
    const data = (await resp.json()) as { balance?: string; currency?: string };
    const n = Number(data.balance);
    if (!Number.isFinite(n)) return { ok: false, error: "Invalid balance response" };
    return { ok: true, balanceUsd: n, currency: data.currency || "USD" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Balance fetch failed" };
  }
}

export async function fetchTwilioCallPriceUsd(
  env: WorkerEnv,
  callSid: string
): Promise<number | null> {
  const auth = twilioAuthHeader(env);
  if (!auth || !env.TWILIO_ACCOUNT_SID || !callSid) return null;
  try {
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Calls/${encodeURIComponent(callSid)}.json`,
      { headers: { Authorization: auth, Accept: "application/json" } }
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { price?: string | null };
    if (data.price === null || data.price === undefined || data.price === "") return null;
    const n = Math.abs(Number(data.price));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export async function redirectCallToTwiml(env: WorkerEnv, callSid: string, twiml: string): Promise<boolean> {
  const auth = twilioAuthHeader(env);
  if (!auth || !env.TWILIO_ACCOUNT_SID || !callSid || !isLiveMode(env)) return false;
  const form = new URLSearchParams({ Twiml: twiml });
  const resp = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Calls/${encodeURIComponent(callSid)}.json`,
    {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }
  );
  return resp.ok;
}

export interface SmsResult {
  ok: boolean;
  dryRun: boolean;
  simulated?: boolean;
  sid?: string;
  to: string;
  body: string;
  error?: string;
}

export async function sendTwilioSms(env: WorkerEnv, to: string, body: string): Promise<SmsResult> {
  const normalized = normalizePhone(to);
  if (!normalized) return { ok: false, dryRun: !isLiveMode(env), to, body, error: "Invalid destination phone number" };
  if (!isLiveMode(env)) return { ok: true, dryRun: true, simulated: true, to: normalized, body };

  const sid = env.TWILIO_ACCOUNT_SID || "";
  const token = env.TWILIO_AUTH_TOKEN || "";
  const messagingServiceSid = env.TWILIO_MESSAGING_SERVICE_SID || "";
  const from = env.TWILIO_VOICE_FROM || "";
  if (!sid || !token || (!messagingServiceSid && !from)) {
    return { ok: false, dryRun: false, to: normalized, body, error: "Twilio SMS credentials incomplete" };
  }

  const form = new URLSearchParams({ To: normalized, Body: body });
  if (messagingServiceSid) form.set("MessagingServiceSid", messagingServiceSid);
  else form.set("From", from);

  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const data = (await resp.json().catch(() => ({}))) as { sid?: string; message?: string; code?: number };
  if (!resp.ok || !data.sid) {
    return { ok: false, dryRun: false, to: normalized, body, error: `Twilio SMS error ${resp.status}: ${data.code ?? ""} ${data.message ?? ""}`.trim() };
  }
  return { ok: true, dryRun: false, sid: data.sid, to: normalized, body };
}

export interface TriggerCallRequest {
  flow: CallFlowId;
  to: string;
  firstName: string;
  email?: string;
  sessionId?: string;
  sessionLabel?: string;
  showStartIso?: string;
  joinUrl?: string;
  voiceConsent?: boolean;
  registrantId?: string;
}

export interface TriggerCallResult {
  ok: boolean;
  dryRun: boolean;
  live: boolean;
  to: string;
  flow: CallFlowId;
  callSid?: string;
  webhookUrl?: string;
  message?: string;
  error?: string;
}

export function publicBaseUrl(env: WorkerEnv, request?: Request): string {
  const configured = (env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  if (configured) return configured;
  if (request) {
    const url = new URL(request.url);
    return `${url.protocol}//${url.host}`;
  }
  return "";
}

export async function triggerOutboundCall(env: WorkerEnv, req: TriggerCallRequest): Promise<TriggerCallResult> {
  const normalized = normalizePhone(req.to);
  if (!normalized) {
    return { ok: false, dryRun: !isLiveMode(env), live: isLiveMode(env), to: req.to, flow: req.flow, error: "Invalid phone number" };
  }
  if (!req.voiceConsent) {
    return { ok: false, dryRun: !isLiveMode(env), live: isLiveMode(env), to: normalized, flow: req.flow, error: "Missing explicit voiceConsent=true" };
  }
  if (isTestMode(env)) {
    const testNumber = getTestPhoneNumber(env);
    if (!testNumber || normalized !== testNumber) {
      return {
        ok: false,
        dryRun: !isLiveMode(env),
        live: isLiveMode(env),
        to: normalized,
        flow: req.flow,
        error: "Test lock is on. Only TEST_PHONE_NUMBER can be called until GO_LIVE=true.",
      };
    }
  }

  const base = publicBaseUrl(env);
  if (!base) {
    return { ok: false, dryRun: !isLiveMode(env), live: isLiveMode(env), to: normalized, flow: req.flow, error: "PUBLIC_BASE_URL is not set" };
  }

  const qs = new URLSearchParams({
    flow: req.flow,
    firstName: req.firstName,
    phone: normalized,
  });
  if (req.joinUrl) qs.set("joinUrl", req.joinUrl);
  if (req.email) qs.set("email", req.email);
  if (req.sessionId) qs.set("sessionId", req.sessionId);
  if (req.sessionLabel) qs.set("sessionLabel", req.sessionLabel);
  if (req.showStartIso) qs.set("showStartIso", req.showStartIso);
  if (req.registrantId) qs.set("registrantId", req.registrantId);

  const webhookUrl = `${base}/twilio/voice/${encodeURIComponent(req.flow)}?${qs.toString()}`;

  if (!isLiveMode(env)) {
    return {
      ok: true,
      dryRun: true,
      live: false,
      to: normalized,
      flow: req.flow,
      webhookUrl,
      message: "VOICE_CALLER_LIVE is OFF — dry-run only, no outbound call placed.",
    };
  }

  const sid = env.TWILIO_ACCOUNT_SID || "";
  const token = env.TWILIO_AUTH_TOKEN || "";
  const from = env.TWILIO_VOICE_FROM || "";
  if (!sid || !token || !from) {
    return { ok: false, dryRun: false, live: true, to: normalized, flow: req.flow, error: "Twilio Voice credentials incomplete" };
  }

  const amdUrl = `${base}/twilio/amd/${encodeURIComponent(req.flow)}?${qs.toString()}`;
  const statusUrl = `${base}/twilio/status?${qs.toString()}`;
  const form = new URLSearchParams();
  form.set("To", normalized);
  form.set("From", from);
  form.set("Url", webhookUrl);
  form.set("Method", "POST");
  form.set("MachineDetection", "DetectMessageEnd");
  form.set("AsyncAmd", "true");
  form.set("AsyncAmdStatusCallback", amdUrl);
  form.set("AsyncAmdStatusCallbackMethod", "POST");
  form.set("StatusCallback", statusUrl);
  form.set("StatusCallbackMethod", "POST");
  form.append("StatusCallbackEvent", "answered");
  form.append("StatusCallbackEvent", "completed");

  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const data = (await resp.json().catch(() => ({}))) as { sid?: string; message?: string; code?: number };
  if (!resp.ok || !data.sid) {
    return {
      ok: false,
      dryRun: false,
      live: true,
      to: normalized,
      flow: req.flow,
      error: `Twilio Voice error ${resp.status}: ${data.code ?? ""} ${data.message ?? ""}`.trim(),
    };
  }
  return { ok: true, dryRun: false, live: true, to: normalized, flow: req.flow, callSid: data.sid, webhookUrl };
}
