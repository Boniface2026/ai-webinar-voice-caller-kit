import callFlowsData from "../config/call-flows.json" with { type: "json" };
import { formatShowTime, getWebinarConfig } from "./config";
import type { WorkerEnv } from "./env";

export type CallFlowId = "registration_confirm" | "pre_webinar_reminder" | "live_now_rescue";

export type AllowedToolName = "send_join_link_sms" | "resend_join_link_sms" | "send_vip_link_sms" | "send_booking_link_sms" | "mark_dnc";

export interface CallFlowConfig {
  id: CallFlowId;
  stage: string;
  trigger: string;
  allowedTools: AllowedToolName[];
  openingLine: string;
  systemPrompt: string;
  voicemailDrop: string;
  smsFallback: string;
}

export interface CallStreamParams {
  flow: CallFlowId;
  firstName: string;
  sessionId: string;
  sessionLabel?: string;
  showStartIso?: string;
  joinUrl?: string;
  phone: string;
  email?: string;
  registrantId?: string;
}

export const SUPPORTED_VOICES = ["marin", "sage", "coral"] as const;

export function isValidFlowId(value: string): value is CallFlowId {
  return Object.prototype.hasOwnProperty.call(callFlowsData.flows, value);
}

export function getFlowConfig(flowId: CallFlowId): CallFlowConfig {
  return (callFlowsData.flows as Record<string, unknown>)[flowId] as CallFlowConfig;
}

export function getGlobalRules() {
  return callFlowsData.globalRules;
}

export function resolveJoinUrl(env: WorkerEnv, fallbackJoinUrl?: string): string {
  if (fallbackJoinUrl && fallbackJoinUrl.trim()) return fallbackJoinUrl.trim();
  return getWebinarConfig(env).joinUrl;
}

export function renderTemplate(
  template: string,
  params: {
    firstName: string;
    sessionLabel?: string;
    showStartIso?: string;
    joinUrl?: string;
  },
  env: WorkerEnv
): string {
  const cfg = getWebinarConfig(env);
  const slotLabel =
    (params.sessionLabel && params.sessionLabel.trim()) ||
    (params.showStartIso ? formatShowTime(params.showStartIso, cfg.timezone) : "") ||
    "the scheduled time";
  const replacements: Record<string, string> = {
    "{{first_name}}": params.firstName || "there",
    "{{slot_label}}": slotLabel,
    "{{join_url}}": resolveJoinUrl(env, params.joinUrl),
    "{{vip_url}}": cfg.vipUrl,
    "{{booking_url}}": cfg.bookingUrl,
    "{{business_name}}": cfg.businessName,
    "{{brand_name}}": cfg.businessName,
    "{{event_name}}": cfg.webinarName,
    "{{webinar_name}}": cfg.webinarName,
    "{{host_name}}": cfg.hostName,
    "{{assistant_name}}": cfg.assistantName,
    "{{registration_url}}": cfg.registrationUrl,
  };
  let out = template;
  for (const [token, value] of Object.entries(replacements)) {
    out = out.split(token).join(value);
  }
  return out;
}

export function buildSystemInstructions(params: CallStreamParams, env: WorkerEnv): string {
  const cfg = getWebinarConfig(env);
  const flow = getFlowConfig(params.flow);
  const renderedPrompt = renderTemplate(flow.systemPrompt, params, env);
  const renderedOpening = renderTemplate(flow.openingLine, params, env);
  return [
    callFlowsData.globalRules.complianceInstructions,
    renderedPrompt,
    `Always identify yourself clearly as ${cfg.assistantName}, an AI assistant calling on behalf of ${cfg.hostName} at ${cfg.businessName}.`,
    `If the caller asks for their webinar join link while on the phone, immediately call send_join_link_sms. Once it returns, confirm live: "Just sent it to your phone right now. Let me know if you see it."`,
    `Opening greeting to deliver naturally once connected: "${renderedOpening}"`,
  ].join("\n\n");
}
