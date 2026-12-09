import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  normalizeWhatsAppNumber,
  parseWebhookPayload,
  verifyWebhookSignature,
  webhookEventFingerprint,
} from "../_shared/whatsapp-webhook.mjs";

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
    `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneNumberId)}/messages`,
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
  return { ok: true, data: parsed };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const appSecret = Deno.env.get("WHATSAPP_APP_SECRET");
  const verifyToken = Deno.env.get("WHATSAPP_VERIFY_TOKEN");
  const accessToken = Deno.env.get("WHATSAPP_ACCESS_TOKEN");

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ success: false, error: "Server configuration is incomplete." }, 500);
  }

  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const suppliedToken = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (mode === "subscribe" && verifyToken && suppliedToken === verifyToken && challenge) {
      return new Response(challenge, { status: 200, headers: corsHeaders });
    }
    return jsonResponse({ success: false, error: "Webhook verification failed." }, 403);
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Only GET and POST requests are supported." }, 405);
  }

  const rawBody = await req.text();
  if (!appSecret) {
    console.error("WHATSAPP_APP_SECRET is not configured.");
    return jsonResponse({ success: false, error: "Webhook signature validation is not configured." }, 500);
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

  const eventId = parseWebhookPayload(payload)[0]?.event_id || null;
  const { data: existingEvent, error: eventLookupError } = await supabase
    .from("bf_whatsapp_webhook_events")
    .select("id")
    .eq("event_fingerprint", fingerprint)
    .maybeSingle();
  if (eventLookupError) {
    console.error("Webhook event lookup failed.");
    return jsonResponse({ success: false, error: "Webhook event could not be recorded." }, 500);
  }
  if (existingEvent) {
    return jsonResponse({ success: true, acknowledged: true, duplicate: true });
  }

  const { data: event, error: eventError } = await supabase
    .from("bf_whatsapp_webhook_events")
    .insert({
      event_fingerprint: fingerprint,
      event_id: eventId,
      payload,
      signature_valid: true,
      processing_status: "received",
    })
    .select("id")
    .single();
  if (eventError || !event) {
    if (eventError?.code === "23505") {
      return jsonResponse({ success: true, acknowledged: true, duplicate: true });
    }
    console.error("Webhook event insert failed.");
    return jsonResponse({ success: false, error: "Webhook event could not be recorded." }, 500);
  }

  const messages = parseWebhookPayload(payload);
  for (const message of messages) {
    const senderNumber = normalizeWhatsAppNumber(message.sender_number);
    if (!senderNumber) continue;

    const { data: registrations, error: registrationError } = await supabase
      .from("bf_whatsapp_sender_registrations")
      .select("company_id, authorised_user_id, display_name")
      .eq("whatsapp_number", senderNumber)
      .eq("active", true);

    if (registrationError) {
      console.error("WhatsApp sender registration lookup failed.");
      continue;
    }

    if (!registrations?.length) {
      await sendWhatsAppText({
        phoneNumberId: message.phone_number_id,
        accessToken,
        recipient: senderNumber,
        text: "Welcome to BorderFlow. Your number is not registered. Please contact your company administrator to request access.",
      });
      continue;
    }

    if (registrations.length !== 1) {
      await sendWhatsAppText({
        phoneNumberId: message.phone_number_id,
        accessToken,
        recipient: senderNumber,
        text: "Your number is associated with multiple BorderFlow companies. Please contact your administrator or use the dashboard to select the correct company.",
      });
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
      console.error("WhatsApp conversation could not be saved.");
      continue;
    }

    const { data: savedMessage, error: messageError } = await supabase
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
      .select("id")
      .single();
    if (messageError || !savedMessage) {
      if (messageError?.code !== "23505") {
        console.error("WhatsApp message could not be saved.");
      }
      continue;
    }

    const jobType = message.media ? "document_received" : "text_message";
    const { data: job, error: jobError } = await supabase.from("bf_whatsapp_jobs").insert({
      company_id: registration.company_id,
      conversation_id: conversation.id,
      webhook_event_id: event.id,
      message_id: savedMessage.id,
      job_type: jobType,
      status: "Queued",
      attempts: 0,
      payload: {
        sender_number: senderNumber,
        message,
        registration,
      },
    }).select("id").single();
    if (!jobError && job?.id) {
      const processorUrl =
        `${supabaseUrl}/functions/v1/whatsapp-processor`;
      const trigger = fetch(processorUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ job_id: job.id }),
      }).catch(error => {
        console.error("WhatsApp processor dispatch failed:", error instanceof Error ? error.message : "unknown");
      });
      globalThis.EdgeRuntime?.waitUntil?.(trigger);
    }
  }

  await supabase
    .from("bf_whatsapp_webhook_events")
    .update({ processing_status: "processing" })
    .eq("id", event.id);

  return jsonResponse({ success: true, acknowledged: true, event_id: event.id });
});
