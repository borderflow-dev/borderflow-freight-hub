import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  requestGroqAnalysis,
} from "../_shared/groq-response.mjs";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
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
    return { ok: false, messageId: null, error: "outbound configuration missing" };
  }
  const response = await fetch(`https://graph.facebook.com/v22.0/${encodeURIComponent(phoneNumberId)}/messages`, {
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
  });
  if (!response.ok) {
    return { ok: false, messageId: null, error: "Meta rejected the outbound message" };
  }
  const body = await response.text();
  let messageId = null;
  try {
    const parsed = JSON.parse(body);
    messageId = parsed?.messages?.[0]?.id || null;
  } catch {}
  return { ok: true, messageId, error: null };
}

async function getMediaMeta(accessToken: string, mediaId: string) {
  const response = await fetch(`https://graph.facebook.com/v22.0/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return null;
  return await response.json();
}

async function downloadMedia(accessToken: string, mediaId: string) {
  const meta = await getMediaMeta(accessToken, mediaId);
  if (!meta?.url) throw new Error("Meta did not return a media download URL.");
  const response = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error("The WhatsApp attachment could not be downloaded.");
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 10 * 1024 * 1024) {
    throw new Error("The attachment exceeds the 10 MB limit.");
  }
  return {
    bytes: new Uint8Array(bytes),
    mimeType: typeof meta.mime_type === "string" ? meta.mime_type : "application/octet-stream",
    fileName: typeof meta.filename === "string" ? meta.filename : `whatsapp-${mediaId}`,
  };
}

async function extractPdfText(bytes: Uint8Array) {
  try {
    const pdfParse = (await import("npm:pdf-parse@1.1.1")).default;
    const result = await pdfParse(Buffer.from(bytes));
    return String(result.text || "").trim();
  } catch {
    return "";
  }
}

async function extractText(media: { bytes: Uint8Array; mimeType: string }) {
  if (media.mimeType === "application/pdf") {
    return await extractPdfText(media.bytes);
  }
  if (media.mimeType.startsWith("image/")) {
    return await extractImageText(media);
  }
  return "";
}

async function extractImageText(media: { bytes: Uint8Array; mimeType: string }) {
  const groqApiKey = Deno.env.get("GROQ_API_KEY");
  if (!groqApiKey) throw new Error("Groq OCR configuration is missing.");

  const visionModel = Deno.env.get("GROQ_VISION_MODEL") ||
    "meta-llama/llama-4-scout-17b-16e-instruct";
  const base64 = Array.from(media.bytes)
    .reduce((encoded, byte) => encoded + String.fromCharCode(byte), "");
  const dataUrl = `data:${media.mimeType};base64,${btoa(base64)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: visionModel,
        temperature: 0,
        max_tokens: 4000,
        messages: [
          {
            role: "system",
            content: "Extract every readable freight-document text field from this image. Preserve labels and values. Do not invent missing text.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: "Extract the document text and line items." },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    });
    if (!response.ok) {
      throw new Error(`Groq vision OCR rejected the image with HTTP ${response.status}.`);
    }
    const body = await response.json();
    const text = body?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("Groq vision OCR returned no readable text.");
    }
    return text.trim();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Image OCR timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, error: "Only POST requests are supported." }, 405);

  let jobId: string | null = null;
  let supabase: ReturnType<typeof createClient> | null = null;
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const accessToken = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
    const groqApiKey = Deno.env.get("GROQ_API_KEY");
    if (!supabaseUrl || !serviceRoleKey || !accessToken || !groqApiKey) {
      return jsonResponse({ success: false, error: "WhatsApp processing configuration is incomplete." }, 500);
    }

    const authorization = req.headers.get("Authorization") || "";
    if (authorization !== `Bearer ${serviceRoleKey}`) {
      return jsonResponse({ success: false, error: "Internal processor authentication required." }, 401);
    }

    const body = await req.json().catch(() => ({}));
    jobId = typeof body.job_id === "string" ? body.job_id : null;

    supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (!jobId) {
      const { data: pendingJobs, error: pendingError } = await supabase
        .from("bf_whatsapp_jobs")
        .select("id")
        .in("status", ["Queued", "Failed"])
        .or("next_retry_at.is.null,next_retry_at.lte.now()")
        .lt("attempts", 3)
        .order("created_at", { ascending: true })
        .limit(5);
      if (pendingError) {
        return jsonResponse({ success: false, error: "Pending jobs could not be retrieved." }, 500);
      }
      return jsonResponse({
        success: true,
        pending_job_ids: (pendingJobs || []).map(job => job.id),
      });
    }

    const { data: job, error: jobError } = await supabase
      .from("bf_whatsapp_jobs")
      .select("*")
      .eq("id", jobId)
      .single();
    if (jobError || !job) return jsonResponse({ success: false, error: "Processing job not found." }, 404);
    if (job.status === "Completed") return jsonResponse({ success: true, already_completed: true });

    await supabase.from("bf_whatsapp_jobs").update({
      status: "Processing",
      attempts: (job.attempts || 0) + 1,
      started_at: new Date().toISOString(),
    }).eq("id", jobId);

    const payload = job.payload || {};
    const message = payload.message || {};
    const registration = payload.registration || {};
    const senderNumber = typeof payload.sender_number === "string" ? payload.sender_number : null;
    const phoneNumberId = typeof message.phone_number_id === "string" ? message.phone_number_id : null;

    if (job.job_type === "text_message") {
      const text = typeof message.text === "string" ? message.text : "";
      let assistantReply =
        "BorderFlow received your message. Upload a supported freight document or ask about an existing shipment.";

      if (text) {
        const [documentContext, checkContext] = await Promise.all([
          supabase
            .from("bf_documents")
            .select("id,file_name,shipment_ref,document_type,status,extracted_text,created_at")
            .eq("company_id", job.company_id)
            .order("created_at", { ascending: false })
            .limit(20),
          supabase
            .from("bf_document_checks")
            .select("id,document_id,overall_status,summary,findings,raw_result,created_at")
            .eq("company_id", job.company_id)
            .order("created_at", { ascending: false })
            .limit(20),
        ]);

        const workspaceContext = {
          documents: (documentContext.data || []).map((document: Record<string, unknown>) => ({
            id: document.id,
            file_name: document.file_name,
            shipment_ref: document.shipment_ref,
            document_type: document.document_type,
            status: document.status,
            created_at: document.created_at,
            extracted_text: String(document.extracted_text || "").slice(0, 4000),
          })),
          reports: (checkContext.data || []).map((check: Record<string, unknown>) => ({
            id: check.id,
            document_id: check.document_id,
            overall_status: check.overall_status,
            summary: check.summary,
            findings: check.findings,
            created_at: check.created_at,
          })),
        };

        const ai = await requestGroqAnalysis({
          apiKey: groqApiKey,
          body: JSON.stringify({
            model: "openai/gpt-oss-20b",
            temperature: 0.3,
            max_completion_tokens: 1800,
            messages: [
              {
                role: "system",
                content: "You are BorderFlow Assistant. Use only this company's supplied workspace context. Never claim access to another company or invent shipment facts.",
              },
              {
                role: "user",
                content: `USER QUESTION:\n${text.slice(0, 5000)}\n\nCOMPANY WORKSPACE CONTEXT:\n${JSON.stringify(workspaceContext).slice(0, 30000)}`,
              },
            ],
          }),
        });
        if (ai.ok) {
          try {
            assistantReply = getGroqContent(ai.bodyData);
          } catch {
            assistantReply = "BorderFlow could not produce a reliable answer from the available workspace context.";
          }
        } else {
          assistantReply = "BorderFlow's AI assistant is temporarily unavailable. Please try again later.";
        }
      }

      const delivery = await sendWhatsAppText({
        phoneNumberId,
        accessToken,
        recipient: senderNumber,
        text: assistantReply,
      });
      await supabase.from("bf_whatsapp_messages").insert({
        company_id: job.company_id,
        conversation_id: job.conversation_id,
        sender_number: senderNumber,
        direction: "outbound",
        message_type: "text",
        text_content: assistantReply,
        meta_message_id: delivery.messageId,
        delivery_status: delivery.ok ? "sent" : "failed",
        raw_metadata: delivery.ok ? {} : { error: delivery.error },
      });
      await supabase.from("bf_whatsapp_jobs").update({
        status: "Completed",
        result: { acknowledged: true },
        completed_at: new Date().toISOString(),
      }).eq("id", jobId);
      return jsonResponse({ success: true, processed: true });
    }

    const mediaId = typeof message.media?.id === "string" ? message.media.id : null;
    if (!mediaId) throw new Error("The WhatsApp message did not contain a readable document attachment.");

    let media;
    try {
      media = await downloadMedia(accessToken, mediaId);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : "Media download failed.");
    }

    const allowedTypes = new Set([
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
    ]);
    if (!allowedTypes.has(media.mimeType)) {
      throw new Error("Unsupported attachment type. Send a PDF, PNG, JPG or WEBP document.");
    }

    const { data: messageRow } = await supabase
      .from("bf_whatsapp_messages")
      .select("external_message_id")
      .eq("id", job.message_id)
      .maybeSingle();

    const safeName = media.fileName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 150);
    const storagePath = `${job.company_id}/${senderNumber}/${crypto.randomUUID()}-${safeName}`;
    const { error: uploadError } = await supabase.storage
      .from("freight-documents")
      .upload(storagePath, media.bytes, {
        contentType: media.mimeType,
        upsert: false,
      });
    if (uploadError) throw new Error("The original document could not be stored securely.");

    const shipmentMatch = typeof message.text === "string"
      ? message.text.match(/\b[A-Z]{1,4}[0-9][A-Z0-9_-]{2,29}\b/i)
      : null;
    const shipmentRef = shipmentMatch?.[0] || "WHATSAPP-" + crypto.randomUUID().slice(0, 8).toUpper();

    let document: Record<string, unknown> | null = null;
    const { data: existingDocument } = await supabase
      .from("bf_documents")
      .select("id,shipment_ref,file_name,document_type")
      .eq("company_id", job.company_id)
      .eq("source_external_id", mediaId)
      .maybeSingle();

    if (existingDocument) {
      document = existingDocument;
      await supabase.storage
        .from("freight-documents")
        .remove([storagePath]);
    } else {
      const { data: insertedDocument, error: documentError } = await supabase
        .from("bf_documents")
        .insert({
          user_id: registration.authorised_user_id,
          company_id: job.company_id,
          shipment_ref: shipmentRef,
          document_type: "Other Supporting Document",
          file_name: safeName,
          storage_path: storagePath,
          extracted_text: "",
          status: "Processing",
          source_channel: "whatsapp",
          source_external_id: mediaId,
          source_metadata: {
            sender_number: senderNumber,
            whatsapp_message_id: messageRow?.external_message_id || message.id,
            mime_type: media.mimeType,
          },
        })
        .select("id,shipment_ref")
        .single();
      if (documentError || !insertedDocument) {
        throw new Error("The uploaded document record could not be created.");
      }
      document = insertedDocument;
    }

    await supabase.from("bf_whatsapp_jobs").update({ document_id: document.id }).eq("id", jobId);

    await sendWhatsAppText({
      phoneNumberId,
      accessToken,
      recipient: senderNumber,
      text: `BorderFlow has received your document. Shipment ${shipmentRef} is being processed. It will remain in your company workspace.`,
    });

    const extractedText = await extractText(media);
    if (!extractedText) {
      await supabase.from("bf_documents").update({
        status: "Needs Review",
      }).eq("id", document.id);
      await supabase.from("bf_whatsapp_jobs").update({
        status: "Needs Review",
        result: { reason: "OCR unavailable for this file type" },
        completed_at: new Date().toISOString(),
      }).eq("id", jobId);
      await sendWhatsAppText({
        phoneNumberId,
        accessToken,
        recipient: senderNumber,
        text: "BorderFlow received the document, but text extraction is not available for this file yet. A readable PDF or clear photo can be sent again for manual processing.",
      });
      return jsonResponse({ success: true, needs_review: true });
    }

    await supabase.from("bf_documents").update({ extracted_text: extractedText }).eq("id", document.id);

    const requestId = crypto.randomUUID();
    const internalSecret = Deno.env.get("WHATSAPP_INTERNAL_SECRET");
    if (!internalSecret) {
      throw new Error("WhatsApp internal processor authentication is not configured.");
    }

    const checkResponse = await fetch(`${supabaseUrl}/functions/v1/document-intelligence`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        "x-borderflow-internal-secret": internalSecret,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "check_document",
        document_id: document.id,
        request_id: requestId,
        shipment_ref: shipmentRef,
        extracted_text: extractedText,
      }),
    });
    const checkBody = await checkResponse.text();
    let checkData: Record<string, unknown> = {};
    try {
      checkData = JSON.parse(checkBody);
    } catch {
      throw new Error("The document-intelligence service returned an unreadable response.");
    }
    if (!checkResponse.ok || checkData.success !== true) {
      throw new Error(
        typeof checkData.error === "string"
          ? checkData.error
          : "The document-intelligence service rejected the check.",
      );
    }

    const report = checkData.report && typeof checkData.report === "object"
      ? checkData.report as Record<string, unknown>
      : null;
    const check = checkData.check && typeof checkData.check === "object"
      ? checkData.check as Record<string, unknown>
      : null;
    if (!report || !check?.id) {
      throw new Error("The document-intelligence service did not return a persisted report.");
    }

    const finalStatus = String(report.overall_status).toUpperCase() === "PASS"
      ? "Completed"
      : "Needs Review";
    await supabase.from("bf_documents").update({
      status: finalStatus,
      extracted_text: extractedText,
    }).eq("id", document.id);

    await supabase.from("bf_whatsapp_jobs").update({
      status: finalStatus,
      result: { report_id: check.id, overall_status: report.overall_status },
      completed_at: new Date().toISOString(),
    }).eq("id", jobId);

    const reportSummary = typeof report.summary === "string"
      ? report.summary
      : "The document check was completed.";
    const findings = Array.isArray(report.findings) ? report.findings : [];
    const importantFindings = findings
      .slice(0, 3)
      .map((finding: unknown) => {
        if (typeof finding === "string") return finding;
        if (finding && typeof finding === "object") {
          const item = finding as Record<string, unknown>;
          if (typeof item.message === "string") return item.message;
          if (typeof item.description === "string") return item.description;
        }
        return null;
      })
      .filter((finding: string | null): finding is string => Boolean(finding));
    const detectedType = typeof report.document_type === "string"
      ? report.document_type
      : "Other Supporting Document";
    const findingText = importantFindings.length
      ? ` Important findings: ${importantFindings.join(" ")}`.slice(0, 1800)
      : "";

    await sendWhatsAppText({
      phoneNumberId,
      accessToken,
      recipient: senderNumber,
      text:
        `Document: ${detectedType}. Shipment: ${shipmentRef}. ` +
        `Checking status: ${finalStatus}. ${reportSummary}${findingText} ` +
        "Human review is required where findings are flagged. This is an AI document check, not customs clearance approval.",
    });

    return jsonResponse({ success: true, processed: true, document_id: document.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown processing failure";
    console.error("WhatsApp processor failed:", message);
    if (supabase && jobId) {
      const { data: failedJob } = await supabase
        .from("bf_whatsapp_jobs")
        .select("document_id,payload")
        .eq("id", jobId)
        .maybeSingle();
      await supabase.from("bf_whatsapp_jobs").update({
        status: "Failed",
        error_message: message.slice(0, 1000),
        next_retry_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        completed_at: new Date().toISOString(),
      }).eq("id", jobId);
      if (failedJob?.document_id) {
        await supabase.from("bf_documents").update({
          status: "Failed",
        }).eq("id", failedJob.document_id);
      }
      const failedPayload = failedJob?.payload || {};
      const failedMessage = failedPayload.message || {};
      await sendWhatsAppText({
        phoneNumberId: typeof failedMessage.phone_number_id === "string"
          ? failedMessage.phone_number_id
          : null,
        accessToken: Deno.env.get("WHATSAPP_ACCESS_TOKEN") || "",
        recipient: typeof failedPayload.sender_number === "string"
          ? failedPayload.sender_number
          : null,
        text: "BorderFlow could not process this document. Please send a clearer copy or a supported PDF, PNG, JPG or WEBP file.",
      });
    }
    return jsonResponse({ success: false, error: message }, 500);
  }
});
