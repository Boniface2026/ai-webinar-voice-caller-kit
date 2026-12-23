import { updateCallRecord } from "./calls";
import { getWebinarConfig } from "./config";
import type { WorkerEnv } from "./env";
import {
  buildSystemInstructions,
  getFlowConfig,
  isValidFlowId,
  renderTemplate,
  resolveJoinUrl,
  type AllowedToolName,
  type CallFlowId,
  type CallStreamParams,
} from "./flows";
import { markPhoneDnc } from "./scheduler";
import { isLiveMode, sendTwilioSms } from "./twilio";

const TOOL_DEFINITIONS: Record<AllowedToolName, Record<string, unknown>> = {
  send_join_link_sms: {
    type: "function",
    name: "send_join_link_sms",
    description: "Immediately text the caller their webinar join link while still on the phone call. Deduplicated once per call.",
    parameters: {
      type: "object",
      properties: { note: { type: "string", description: "Optional short reason." } },
    },
  },
  resend_join_link_sms: {
    type: "function",
    name: "resend_join_link_sms",
    description: "Alias for send_join_link_sms: immediately text the caller their webinar join link.",
    parameters: { type: "object", properties: { note: { type: "string", description: "Optional short reason." } } },
  },
  send_vip_link_sms: {
    type: "function",
    name: "send_vip_link_sms",
    description: "Text the caller the optional VIP or bonus link, if one is configured.",
    parameters: { type: "object", properties: {} },
  },
  send_booking_link_sms: {
    type: "function",
    name: "send_booking_link_sms",
    description: "Text the caller the optional booking or next-step link, if one is configured.",
    parameters: { type: "object", properties: {} },
  },
  mark_dnc: {
    type: "function",
    name: "mark_dnc",
    description: "Immediately mark this phone number as Do-Not-Call when the caller asks not to be called or says stop.",
    parameters: { type: "object", properties: { reason: { type: "string", description: "Brief reason from the caller." } } },
  },
};

interface TwilioStreamEvent {
  event: "connected" | "start" | "media" | "stop" | "mark";
  streamSid?: string;
  start?: { streamSid: string; callSid: string; customParameters?: Record<string, string> };
  media?: { payload: string };
}

interface OpenAIRealtimeEvent {
  type: string;
  delta?: string;
  transcript?: string;
  name?: string;
  call_id?: string;
  arguments?: string;
  error?: { message?: string; code?: string };
}

interface CallSessionState {
  joinLinkSent: boolean;
  vipLinkSent: boolean;
  bookingLinkSent: boolean;
  dncMarked: boolean;
  callSid: string;
  smsLinkType?: string;
  transcriptParts: string[];
}

function parseStreamParams(raw?: Record<string, string>): CallStreamParams {
  const flowCandidate = raw?.flow || "registration_confirm";
  const flow: CallFlowId = isValidFlowId(flowCandidate) ? flowCandidate : "registration_confirm";
  return {
    flow,
    firstName: raw?.firstName || "there",
    sessionId: raw?.sessionId || "",
    sessionLabel: raw?.sessionLabel || undefined,
    showStartIso: raw?.showStartIso || undefined,
    joinUrl: raw?.joinUrl || undefined,
    phone: raw?.phone || "",
    email: raw?.email || undefined,
    registrantId: raw?.registrantId || undefined,
  };
}

async function executeRealtimeTool(
  name: string,
  argsJson: string,
  params: CallStreamParams,
  state: CallSessionState,
  env: WorkerEnv
): Promise<Record<string, unknown>> {
  let args: Record<string, unknown> = {};
  try {
    args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
  } catch {
    args = {};
  }
  const cfg = getWebinarConfig(env);

  if (name === "mark_dnc") {
    state.dncMarked = true;
    const reason = typeof args.reason === "string" ? args.reason : "verbal_opt_out";
    if (params.phone) await markPhoneDnc(env, params.phone, reason, "voice_tool");
    if (state.callSid) await updateCallRecord(env, state.callSid, { dncMarked: true, fallbackLeadPhone: params.phone, fallbackFlow: params.flow });
    return { ok: true, dnc: true, message: "Number marked Do-Not-Call. Apologize briefly and end the call." };
  }

  if (name === "send_join_link_sms" || name === "resend_join_link_sms") {
    const url = resolveJoinUrl(env, params.joinUrl);
    if (state.joinLinkSent) {
      return { ok: true, alreadySent: true, dryRun: !isLiveMode(env), url, message: "Join link was already texted earlier on this call." };
    }
    state.joinLinkSent = true;
    const body = renderTemplate(getFlowConfig(params.flow).smsFallback, { ...params, joinUrl: url }, env);
    const res = await sendTwilioSms(env, params.phone, body);
    if (res.ok) {
      state.smsLinkType = "join";
      if (state.callSid) await updateCallRecord(env, state.callSid, { smsLinkSent: true, smsLinkType: "join", fallbackLeadPhone: params.phone, fallbackFlow: params.flow });
    }
    return { ok: res.ok, dryRun: res.dryRun, alreadySent: false, url, error: res.error };
  }

  if (name === "send_vip_link_sms") {
    if (!cfg.vipUrl) return { ok: false, error: "No VIP link is configured." };
    if (state.vipLinkSent) return { ok: true, alreadySent: true, url: cfg.vipUrl };
    state.vipLinkSent = true;
    const body = `${cfg.businessName}: Hi ${params.firstName}, here is the extra link from ${cfg.webinarName}: ${cfg.vipUrl} Reply STOP to opt out.`;
    const res = await sendTwilioSms(env, params.phone, body);
    if (res.ok && state.callSid) await updateCallRecord(env, state.callSid, { smsLinkSent: true, smsLinkType: "vip", fallbackLeadPhone: params.phone });
    return { ok: res.ok, dryRun: res.dryRun, url: cfg.vipUrl, error: res.error };
  }

  if (name === "send_booking_link_sms") {
    if (!cfg.bookingUrl) return { ok: false, error: "No booking link is configured." };
    if (state.bookingLinkSent) return { ok: true, alreadySent: true, url: cfg.bookingUrl };
    state.bookingLinkSent = true;
    const body = `${cfg.businessName}: Hi ${params.firstName}, here is the next-step link from ${cfg.webinarName}: ${cfg.bookingUrl} Reply STOP to opt out.`;
    const res = await sendTwilioSms(env, params.phone, body);
    if (res.ok && state.callSid) await updateCallRecord(env, state.callSid, { smsLinkSent: true, smsLinkType: "booking", fallbackLeadPhone: params.phone });
    return { ok: res.ok, dryRun: res.dryRun, url: cfg.bookingUrl, error: res.error };
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}

export async function handleMediaStreamUpgrade(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const upgrade = request.headers.get("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    return new Response("Expected Upgrade: websocket", { status: 426 });
  }

  const pair = new WebSocketPair();
  const [client, twilioWs] = Object.values(pair);
  twilioWs.accept();

  let streamSid = "";
  let openaiWs: WebSocket | null = null;
  let params: CallStreamParams = parseStreamParams();
  let greetingSent = false;
  const sessionState: CallSessionState = {
    joinLinkSent: false,
    vipLinkSent: false,
    bookingLinkSent: false,
    dncMarked: false,
    callSid: "",
    transcriptParts: [],
  };

  async function persistTranscript(): Promise<void> {
    if (!sessionState.callSid || !sessionState.transcriptParts.length) return;
    await updateCallRecord(env, sessionState.callSid, {
      transcript: sessionState.transcriptParts.join("\n"),
      fallbackLeadPhone: params.phone,
      fallbackFlow: params.flow,
      fallbackLeadName: params.firstName,
      fallbackLeadEmail: params.email,
    });
  }

  async function connectOpenAI(callParams: CallStreamParams): Promise<void> {
    if (!env.OPENAI_API_KEY) {
      console.error(JSON.stringify({ event: "openai_key_missing", flow: callParams.flow }));
      twilioWs.close(1011, "OPENAI_API_KEY not configured");
      return;
    }

    const model = env.OPENAI_REALTIME_MODEL || "gpt-realtime-2.1-mini";
    const voice = env.OPENAI_VOICE || "marin";
    const flowConfig = getFlowConfig(callParams.flow);
    const toolNames = Array.from(new Set<AllowedToolName>(["send_join_link_sms", "mark_dnc", ...flowConfig.allowedTools]));
    const tools = toolNames.map((t) => TOOL_DEFINITIONS[t]).filter(Boolean);

    const resp = await fetch(`https://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    });
    const ws = resp.webSocket;
    if (!ws) {
      console.error(JSON.stringify({ event: "openai_ws_upgrade_failed", status: resp.status, model }));
      twilioWs.close(1011, "OpenAI Realtime upgrade failed");
      return;
    }

    ws.accept();
    openaiWs = ws;

    ws.addEventListener("message", (event) => {
      let msg: OpenAIRealtimeEvent;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : "") as OpenAIRealtimeEvent;
      } catch {
        return;
      }

      if (msg.type === "session.updated" && !greetingSent) {
        greetingSent = true;
        ws.send(JSON.stringify({ type: "response.create", response: { output_modalities: ["audio"] } }));
        return;
      }

      if ((msg.type === "response.output_audio.delta" || msg.type === "response.audio.delta") && msg.delta && streamSid) {
        if (twilioWs.readyState === WebSocket.READY_STATE_OPEN) {
          twilioWs.send(JSON.stringify({ event: "media", streamSid, media: { payload: msg.delta } }));
        }
        return;
      }

      if (msg.type === "input_audio_buffer.speech_started" && streamSid) {
        if (twilioWs.readyState === WebSocket.READY_STATE_OPEN) {
          twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
        }
        return;
      }

      if (msg.type === "conversation.item.input_audio_transcription.completed" && msg.transcript) {
        sessionState.transcriptParts.push(`Lead: ${msg.transcript}`);
        return;
      }
      if ((msg.type === "response.output_audio_transcript.done" || msg.type === "response.audio_transcript.done") && msg.transcript) {
        sessionState.transcriptParts.push(`Assistant: ${msg.transcript}`);
        return;
      }

      if (msg.type === "response.function_call_arguments.done" && msg.name && msg.call_id) {
        const callId = msg.call_id;
        const toolName = msg.name;
        const toolArgs = msg.arguments || "{}";
        ctx.waitUntil(
          executeRealtimeTool(toolName, toolArgs, callParams, sessionState, env)
            .then((result) => {
              if (ws.readyState === WebSocket.READY_STATE_OPEN) {
                ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) } }));
                ws.send(JSON.stringify({ type: "response.create" }));
              }
            })
            .catch((err) => {
              console.error(JSON.stringify({ event: "tool_exec_error", toolName, error: String(err) }));
            })
        );
        return;
      }

      if (msg.type === "error") {
        console.error(JSON.stringify({ event: "openai_realtime_error", error: msg.error }));
      }
    });

    ws.addEventListener("close", () => {
      ctx.waitUntil(persistTranscript());
      if (twilioWs.readyState === WebSocket.READY_STATE_OPEN) twilioWs.close(1000, "OpenAI stream closed");
    });

    ws.send(
      JSON.stringify({
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["audio"],
          audio: {
            input: {
              format: { type: "audio/pcmu" },
              transcription: { model: "gpt-4o-mini-transcribe" },
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 450,
                create_response: true,
                interrupt_response: true,
              },
            },
            output: { format: { type: "audio/pcmu" }, voice },
          },
          instructions: buildSystemInstructions(callParams, env),
          tools,
        },
      })
    );
  }

  twilioWs.addEventListener("message", (event) => {
    let evt: TwilioStreamEvent;
    try {
      evt = JSON.parse(typeof event.data === "string" ? event.data : "") as TwilioStreamEvent;
    } catch {
      return;
    }

    if (evt.event === "start" && evt.start) {
      streamSid = evt.start.streamSid;
      sessionState.callSid = evt.start.callSid || "";
      params = parseStreamParams(evt.start.customParameters);
      ctx.waitUntil(connectOpenAI(params));
      return;
    }

    if (evt.event === "media" && evt.media?.payload && openaiWs && openaiWs.readyState === WebSocket.READY_STATE_OPEN) {
      openaiWs.send(JSON.stringify({ type: "input_audio_buffer.append", audio: evt.media.payload }));
      return;
    }

    if (evt.event === "stop") {
      ctx.waitUntil(persistTranscript());
      if (openaiWs && openaiWs.readyState === WebSocket.READY_STATE_OPEN) openaiWs.close(1000, "Twilio stream stopped");
    }
  });

  twilioWs.addEventListener("close", () => {
    ctx.waitUntil(persistTranscript());
    if (openaiWs && openaiWs.readyState === WebSocket.READY_STATE_OPEN) openaiWs.close(1000, "Twilio WS closed");
  });

  return new Response(null, { status: 101, webSocket: client });
}
