import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  normalizeWhatsAppNumber,
  parseWebhookPayload,
  parseWebhookStatuses,
  verifyWebhookSignature,
  webhookEventFingerprint,
} from "../_shared/whatsapp-webhook.mjs";
import {
  normalizeMetaDeliveryStatus,
  shouldUpdateDeliveryStatus,
} from "../_shared/whatsapp-processor.mjs";

declare const EdgeRuntime: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-hub-signature-256",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sendWhatsAppText({
  phoneNumberId,
  accessToken,
  recipient,
  text,
}) {
  if (!phoneNumberId || !accessToken) {
    console.error("WhatsApp outbound configuration is missing.");
    return { ok: false, error: "outbound configuration missing" };
  }

  const response = await fetch(
    `https://graph.facebook.com/${Deno.env.get("WHATSAPP_GRAPH_API_VERSION") || "v22.0"}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        type: "text",
        text: { preview_url: false, body: text.slice(0, 4096) },
      }),
    },
  );
  const body = await response.text();
  if (!response.ok) {
    console.error("WhatsApp outbound message failed:", {
      status: response.status,
    });
    return { ok: false, error: "Meta rejected the outbound message" };
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, error: "Meta returned an unreadable response" };
  }
  const messageId = (parsed.messages as Array<Record<string, unknown>> | undefined)?.[0]?.id;
  if (typeof messageId !== "string" || !messageId) {
    return { ok: false, error: "Meta did not confirm an outbound message ID" };
  }
  return { ok: true, data: parsed };
}

function constantTimeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] || 0) ^ (rightBytes[index] || 0);
  }
  return difference === 0;
}

function dispatchProcessor(supabaseUrl: string, serviceRoleKey: string, jobId: string) {
  const trigger = fetch(`${supabaseUrl}/functions/v1/whatsapp-processor`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ job_id: jobId }),
  }).then(response => {
    if (!response.ok) {
      console.error("WhatsApp processor dispatch returned a non-success status.");
    }
  }).catch(() => {
    console.error("WhatsApp processor dispatch failed.");
  });
  if (globalThis.EdgeRuntime?.waitUntil) {
    globalThis.EdgeRuntime.waitUntil(trigger);
  } else {
    return trigger;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const appSecret = Deno.env.get("META_APP_SECRET");
  const verifyToken = Deno.env.get("WHATSAPP_VERIFY_TOKEN");
  const accessToken = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const configuredPhoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ success: false, error: "Server configuration is incomplete." }, 500);
  }

  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const suppliedToken = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (
      mode === "subscribe" &&
      verifyToken &&
      suppliedToken &&
      constantTimeEqual(suppliedToken, verifyToken) &&
      challenge
    ) {
      return new Response(challenge, { status: 200, headers: corsHeaders });
    }
    return jsonResponse({ success: false, error: "Webhook verification failed." }, 403);
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Only GET and POST requests are supported." }, 405);
  }

  const rawBody = await req.text();
  if (!appSecret) {
    console.error("META_APP_SECRET is not configured.");
    return jsonResponse({ success: false, error: "Webhook signature validation is not configured." }, 500);
  }
  if (!configuredPhoneNumberId) {
    return jsonResponse({ success: false, error: "WhatsApp phone-number configuration is incomplete." }, 500);
  }

  const signatureValid = await verifyWebhookSignature({
    rawBody,
    signatureHeader: req.headers.get("x-hub-signature-256"),
    appSecret,
  });
  if (!signatureValid) {
    return jsonResponse({ success: false, error: "Invalid webhook signature." }, 403);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ success: false, error: "The webhook body must be valid JSON." }, 400);
  }

  const fingerprint = webhookEventFingerprint(payload);
  if (!fingerprint) {
    return jsonResponse({ success: true, acknowledged: true, ignored: true });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const messages = parseWebhookPayload(payload);
  const statuses = parseWebhookStatuses(payload);
  const eventId = messages[0]?.event_id || statuses[0]?.message_id || null;
  const { data: existingEvent, error: eventLookupError } = await supabase
    .from("bf_whatsapp_webhook_events")
    .select("id,processing_status,updated_at")
    .eq("event_fingerprint", fingerprint)
    .maybeSingle();
  if (eventLookupError) {
    console.error("Webhook event lookup failed.");
    return jsonResponse({ success: false, error: "Webhook event could not be recorded." }, 500);
  }
  if (existingEvent) {
    const updatedAt = Date.parse(existingEvent.updated_at || "");
    const recentProcessing =
      existingEvent.processing_status === "processing" &&
      Number.isFinite(updatedAt) &&
      Date.now() - updatedAt < 60_000;
    if (existingEvent.processing_status === "completed" || recentProcessing) {
      return jsonResponse({ success: true, acknowledged: true, duplicate: true });
    }
  }

  const eventWrite = existingEvent
    ? await supabase
        .from("bf_whatsapp_webhook_events")
        .update({
          event_id: eventId,
          payload,
          processing_status: "processing",
          error_message: null,
        })
        .eq("id", existingEvent.id)
        .select("id")
        .single()
    : await supabase
        .from("bf_whatsapp_webhook_events")
        .insert({
          event_fingerprint: fingerprint,
          event_id: eventId,
          payload,
          signature_valid: true,
          processing_status: "processing",
        })
        .select("id")
        .single();
  const { data: event, error: eventError } = eventWrite;
  if (eventError || !event) {
    if (eventError?.code === "23505") {
      return jsonResponse({ success: true, acknowledged: true, duplicate: true });
    }
    console.error("Webhook event insert failed.");
    return jsonResponse({ success: false, error: "Webhook event could not be recorded." }, 500);
  }

  const markEventFailed = async () => {
    await supabase.from("bf_whatsapp_webhook_events")
      .update({
        processing_status: "failed",
        error_message: "Webhook event persistence or queueing failed.",
      })
      .eq("id", event.id);
  };
  let eventProcessingFailed = false;

  for (const status of statuses) {
    if (status.phone_number_id !== configuredPhoneNumberId) continue;
    const deliveryStatus = normalizeMetaDeliveryStatus(status.status);
    if (!deliveryStatus) continue;
    const { data: outbound, error: outboundError } = await supabase
      .from("bf_whatsapp_messages")
      .select("id,delivery_status,raw_metadata")
      .eq("meta_message_id", status.message_id)
      .maybeSingle();
    if (outboundError) {
      eventProcessingFailed = true;
      break;
    }
    if (!outbound || !shouldUpdateDeliveryStatus(outbound.delivery_status, deliveryStatus)) {
      continue;
    }
    const { error: deliveryError } = await supabase
      .from("bf_whatsapp_messages")
      .update({
        delivery_status: deliveryStatus,
        raw_metadata: deliveryStatus === "failed" && status.errors.length
          ? {
              ...(outbound.raw_metadata || {}),
              meta_delivery_errors: status.errors.map((item: Record<string, unknown>) => ({
                code: item.code,
                title: item.title,
                message: item.message,
              })),
            }
          : outbound.raw_metadata || {},
      })
      .eq("id", outbound.id);
    if (deliveryError) {
      eventProcessingFailed = true;
      break;
    }
  }

  for (const message of messages) {
    if (eventProcessingFailed) break;
    const senderNumber = normalizeWhatsAppNumber(message.sender_number);
    if (!senderNumber || !message.event_id) {
      eventProcessingFailed = true;
      break;
    }
    if (message.phone_number_id !== configuredPhoneNumberId) continue;

    const { data: registrations, error: registrationError } = await supabase
      .from("bf_whatsapp_sender_registrations")
      .select("company_id,authorised_user_id,display_name")
      .eq("whatsapp_number", senderNumber)
      .eq("active", true);

    if (registrationError) {
      eventProcessingFailed = true;
      break;
    }

    if (!registrations?.length) {
      const delivery = await sendWhatsAppText({
        phoneNumberId: configuredPhoneNumberId,
        accessToken,
        recipient: senderNumber,
        text: "Welcome to BorderFlow. Your number is not registered. Please contact your company administrator to request access.",
      });
      if (!delivery.ok) console.error("Could not send unregistered-sender response.");
      continue;
    }

    if (registrations.length !== 1) {
      const delivery = await sendWhatsAppText({
        phoneNumberId: configuredPhoneNumberId,
        accessToken,
        recipient: senderNumber,
        text: "Your number is associated with multiple BorderFlow companies. Please contact your company administrator to resolve the registration.",
      });
      if (!delivery.ok) console.error("Could not send ambiguous-sender response.");
      continue;
    }

    const registration = registrations[0];
    const { data: conversation, error: conversationError } = await supabase
      .from("bf_whatsapp_conversations")
      .upsert({
        company_id: registration.company_id,
        sender_number: senderNumber,
        sender_name: message.sender_name,
        authorised_user_id: registration.authorised_user_id,
        last_message_at: new Date().toISOString(),
        active: true,
      }, { onConflict: "company_id,sender_number" })
      .select("id")
      .single();
    if (conversationError || !conversation) {
      eventProcessingFailed = true;
      break;
    }

    let savedMessage: { id: string; company_id: string | null } | null = null;
    const { data: previousMessage, error: previousMessageError } = await supabase
      .from("bf_whatsapp_messages")
      .select("id,company_id")
      .eq("external_message_id", message.event_id)
      .maybeSingle();
    if (previousMessageError) {
      eventProcessingFailed = true;
      break;
    }
    if (previousMessage) {
      if (previousMessage.company_id !== registration.company_id) {
        console.error("Inbound message ID was previously routed to another company.");
        eventProcessingFailed = true;
        break;
      }
      savedMessage = previousMessage;
    } else {
      const { data: insertedMessage, error: messageError } = await supabase
        .from("bf_whatsapp_messages")
        .insert({
          company_id: registration.company_id,
          conversation_id: conversation.id,
          sender_number: senderNumber,
          direction: "inbound",
          message_type: message.type,
          external_message_id: message.event_id,
          text_content: message.text,
          raw_metadata: {
            phone_number_id: message.phone_number_id,
            media: message.media
              ? {
                  id: message.media.id,
                  mime_type: message.media.mime_type,
                  filename: message.media.filename,
                  sha256: message.media.sha256,
                  size: message.media.file_size,
                }
              : null,
          },
        })
        .select("id,company_id")
        .single();
      if (messageError || !insertedMessage) {
        eventProcessingFailed = true;
        break;
      }
      savedMessage = insertedMessage;
    }

    let job: { id: string; status: string } | null = null;
    const { data: existingJob, error: existingJobError } = await supabase
      .from("bf_whatsapp_jobs")
      .select("id,status")
      .eq("message_id", savedMessage.id)
      .maybeSingle();
    if (existingJobError) {
      eventProcessingFailed = true;
      break;
    }
    if (existingJob) {
      job = existingJob;
    } else {
      const { data: insertedJob, error: jobError } = await supabase
        .from("bf_whatsapp_jobs")
        .insert({
          company_id: registration.company_id,
          conversation_id: conversation.id,
          webhook_event_id: event.id,
          message_id: savedMessage.id,
          job_type: message.media ? "document_received" : "text_message",
          status: "Queued",
          attempts: 0,
          payload: {
            sender_number: senderNumber,
            message,
            registration,
          },
        })
        .select("id,status")
        .single();
      if (jobError || !insertedJob) {
        eventProcessingFailed = true;
        break;
      }
      job = insertedJob;
    }

    if (job.status === "Queued" || job.status === "Failed") {
      await dispatchProcessor(supabaseUrl, serviceRoleKey, job.id);
    }
  }

  if (eventProcessingFailed) {
    await markEventFailed();
    return jsonResponse({
      success: false,
      error: "The webhook was verified but its event could not be fully queued. Meta may retry it.",
    }, 500);
  }

  const { error: completeError } = await supabase
    .from("bf_whatsapp_webhook_events")
    .update({ processing_status: "completed", error_message: null })
    .eq("id", event.id);
  if (completeError) {
    await markEventFailed();
    return jsonResponse({ success: false, error: "The webhook event could not be finalized." }, 500);
  }

  return jsonResponse({ success: true, acknowledged: true, event_id: event.id });
});
