import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  requestGroqAnalysis,
  getGroqContent,
} from "../_shared/groq-response.mjs";
import {
  buildDocumentReply,
  extractLabeledShipmentReference,
  isTrustedMetaMediaUrl,
  MAX_WHATSAPP_MEDIA_BYTES,
  normalizeMetaDeliveryStatus,
  shouldUpdateDeliveryStatus,
  validateWhatsAppMedia,
  verifiedShipmentReferenceFromReport,
} from "../_shared/whatsapp-processor.mjs";
import {
  findVerifiedMetaPhoneNumber,
  inspectWhatsAppConfiguration,
  isWhatsAppAdministrator,
} from "../_shared/whatsapp-connection.mjs";
import { prepareZimbabweDeclarationDraft } from "../_shared/declaration-preparation.mjs";

declare const EdgeRuntime: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;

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
  const graphVersion = Deno.env.get("WHATSAPP_GRAPH_API_VERSION") || "v22.0";
  const response = await fetch(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`, {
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
  const body = await response.text();
  if (!response.ok) {
    return { ok: false, messageId: null, error: "Meta rejected the outbound message" };
  }
  let messageId = null;
  try {
    const parsed = JSON.parse(body);
    messageId = parsed?.messages?.[0]?.id || null;
  } catch {}
  if (typeof messageId !== "string" || !messageId) {
    return { ok: false, messageId: null, error: "Meta did not confirm an outbound message ID" };
  }
  return { ok: true, messageId, error: null };
}

async function getMediaMeta(accessToken: string, mediaId: string) {
  const graphVersion = Deno.env.get("WHATSAPP_GRAPH_API_VERSION") || "v22.0";
  const response = await fetch(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error("Meta could not provide the attachment download details.");
  const meta = await response.json();
  if (!meta || typeof meta.url !== "string" || !isTrustedMetaMediaUrl(meta.url)) {
    throw new Error("Meta returned an invalid attachment download location.");
  }
  const size = Number(meta.file_size);
  if (Number.isFinite(size) && size > MAX_WHATSAPP_MEDIA_BYTES) {
    throw new Error("The attachment exceeds the 10 MB limit.");
  }
  return meta;
}

async function downloadMedia(accessToken: string, mediaId: string) {
  const meta = await getMediaMeta(accessToken, mediaId);
  const response = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: "error",
  });
  if (!response.ok) throw new Error("The WhatsApp attachment could not be downloaded.");
  const advertisedLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertisedLength) && advertisedLength > MAX_WHATSAPP_MEDIA_BYTES) {
    throw new Error("The attachment exceeds the 10 MB limit.");
  }
  if (!response.body) throw new Error("Meta returned an empty attachment.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_WHATSAPP_MEDIA_BYTES) {
      await reader.cancel();
      throw new Error("The attachment exceeds the 10 MB limit.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    bytes,
    mimeType: typeof meta.mime_type === "string" ? meta.mime_type : "application/octet-stream",
    fileName: typeof meta.filename === "string" ? meta.filename : `whatsapp-${mediaId}`,
  };
}

async function extractPdfText(bytes: Uint8Array) {
  try {
    const pdfParse = (await import("npm:pdf-parse@1.1.1")).default;
    const result = await pdfParse(Buffer.from(bytes));
    const text = String(result.text || "").trim();
    if (!text) throw new Error("The PDF contained no selectable text.");
    return text;
  } catch (error) {
    if (error instanceof Error && error.message === "The PDF contained no selectable text.") {
      throw error;
    }
    throw new Error("PDF text extraction failed.");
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
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < media.bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...media.bytes.subarray(offset, offset + chunkSize));
  }
  const base64 = btoa(binary);
  const dataUrl = `data:${media.mimeType};base64,${base64}`;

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

async function authenticatedWorkspaceUser(
  authorization: string,
  supabaseUrl: string,
  anonKey: string,
) {
  if (!authorization.startsWith("Bearer ")) return null;
  const client = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser(authorization.slice(7));
  return error ? null : data.user || null;
}

function dispatchProcessorJob(supabaseUrl: string, serviceRoleKey: string, jobId: string) {
  const trigger = fetch(`${supabaseUrl}/functions/v1/whatsapp-processor`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ job_id: jobId }),
  }).then(response => {
    if (!response.ok) console.error("WhatsApp processor job dispatch returned a non-success status.");
  }).catch(() => {
    console.error("WhatsApp processor job dispatch failed.");
  });
  if (globalThis.EdgeRuntime?.waitUntil) {
    globalThis.EdgeRuntime.waitUntil(trigger);
  } else {
    return trigger;
  }
}

async function sendAndRecordWhatsAppText({
  supabase,
  companyId,
  conversationId,
  senderNumber,
  phoneNumberId,
  accessToken,
  text,
  jobId,
}) {
  const delivery = await sendWhatsAppText({
    phoneNumberId,
    accessToken,
    recipient: senderNumber,
    text,
  });
  const { error } = await supabase.from("bf_whatsapp_messages").insert({
    company_id: companyId,
    conversation_id: conversationId,
    sender_number: senderNumber,
    direction: "outbound",
    message_type: "text",
    text_content: text,
    meta_message_id: delivery.messageId,
    delivery_status: delivery.ok ? "sent" : "failed",
    raw_metadata: {
      job_id: jobId,
      ...(delivery.ok ? {} : { delivery_error: delivery.error }),
    },
  });
  if (error) console.error("Outbound WhatsApp message status could not be recorded.");
  return { ...delivery, recorded: !error };
}

async function resolveCompanyDocumentOwner(supabase, companyId, authorisedUserId) {
  if (authorisedUserId) {
    const { data: authorisedMember, error } = await supabase
      .from("company_members")
      .select("user_id")
      .eq("company_id", companyId)
      .eq("user_id", authorisedUserId)
      .maybeSingle();
    if (error) throw new Error("The sender's company membership could not be verified.");
    if (!authorisedMember) throw new Error("The registered sender is not linked to an active company user.");
    return authorisedMember.user_id;
  }

  const { data: administrators, error: administratorError } = await supabase
    .from("company_members")
    .select("user_id")
    .eq("company_id", companyId)
    .in("role", ["owner", "admin", "administrator"])
    .limit(1);
  if (administratorError) throw new Error("The company document owner could not be verified.");
  if (administrators?.[0]?.user_id) return administrators[0].user_id;

  const { data: members, error: memberError } = await supabase
    .from("company_members")
    .select("user_id")
    .eq("company_id", companyId)
    .limit(1);
  if (memberError || !members?.[0]?.user_id) {
    throw new Error("No authorized company user is available to own the document.");
  }
  return members[0].user_id;
}

function safeDecimalColumn(value: unknown) {
  const text = typeof value === "number" ? String(value) : String(value || "").trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) return Number(text.replace(/,/g, ""));
  return null;
}

function explicitKilograms(value: unknown) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d+(?:\.\d+)?)\s*kg(?:s)?$/i);
  return match ? Number(match[1]) : null;
}

async function prepareCompanyDeclaration({
  supabase,
  companyId,
  userId,
  shipmentReference,
}) {
  const { data: documents, error: documentError } = await supabase
    .from("bf_documents")
    .select("id,file_name,document_type,shipment_ref,source_channel,status")
    .eq("company_id", companyId)
    .eq("shipment_ref", shipmentReference);
  if (documentError) throw new Error("Shipment documents could not be loaded for declaration preparation.");
  if (!documents?.length) return { status: "Waiting for checked shipment documents." };

  const documentIds = documents.map(document => document.id);
  const { data: reports, error: reportError } = await supabase
    .from("bf_document_checks")
    .select("document_id,raw_result,created_at")
    .eq("company_id", companyId)
    .in("document_id", documentIds)
    .order("created_at", { ascending: false });
  if (reportError) throw new Error("Saved document-check reports could not be loaded for declaration preparation.");
  const checkedIds = new Set((reports || []).map(report => report.document_id));
  if (documents.some(document => !checkedIds.has(document.id))) {
    return { status: "Waiting for every shipment document to have a saved check." };
  }

  const { data: shipment, error: shipmentError } = await supabase
    .from("bf_shipments")
    .select("*")
    .eq("company_id", companyId)
    .eq("shipment_ref", shipmentReference)
    .maybeSingle();
  if (shipmentError) throw new Error("The matching company shipment could not be loaded.");
  const { data: existingDraft, error: draftLookupError } = await supabase
    .from("bf_customs_declarations")
    .select("*")
    .eq("company_id", companyId)
    .eq("shipment_ref", shipmentReference)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (draftLookupError) throw new Error("The existing company declaration draft could not be loaded.");

  const preparation = prepareZimbabweDeclarationDraft({
    shipment,
    documents,
    reports: reports || [],
    existingDraft,
  });
  const draft = preparation.draft;
  const grossWeight = explicitKilograms(draft.gross_weight_kg);
  const netWeight = explicitKilograms(draft.net_weight_kg);
  const row = {
    user_id: userId,
    company_id: companyId,
    shipment_ref: shipmentReference,
    declaration_type: draft.declaration_type,
    origin_country: draft.origin_country,
    destination_country: draft.destination_country,
    customs_office: draft.customs_office,
    exporter_name: draft.exporter_name,
    importer_name: draft.importer_name,
    consignee_name: draft.consignee_name,
    clearing_agent_name: draft.clearing_agent_name,
    invoice_number: draft.invoice_number,
    bill_of_lading_number: draft.bill_of_lading_number,
    container_number: draft.container_number,
    vehicle_registration: draft.vehicle_registration,
    port_of_loading: draft.port_of_loading,
    port_of_discharge: draft.port_of_discharge,
    goods_description: draft.goods_description,
    hs_code: draft.hs_code,
    hs_code_verified: false,
    quantity: draft.quantity,
    unit_of_measure: draft.unit_of_measure,
    package_count: safeDecimalColumn(draft.package_count),
    gross_weight_kg: grossWeight,
    net_weight_kg: netWeight,
    currency: draft.currency,
    goods_value: safeDecimalColumn(draft.goods_value),
    notes: preparation.review_flags.join("\n"),
    country_profile: "Zimbabwe",
    target_interface: "ASYCUDA World manual transfer or authorized import",
    submission_status: "NOT_SUBMITTED",
    approval_status: "needs_review",
    status: "Draft",
    source_document_ids: documents.map(document => document.id),
    missing_fields: preparation.missing_fields,
    review_flags: preparation.review_flags,
    draft_data: {
      ...draft,
      gross_weight_kg: draft.gross_weight_kg,
      net_weight_kg: draft.net_weight_kg,
      goods_value: draft.goods_value,
      official_submission_allowed: false,
    },
  };
  const { data: savedDraft, error: saveError } = await supabase
    .from("bf_customs_declarations")
    .upsert(row, { onConflict: "company_id,shipment_ref" })
    .select("id")
    .single();
  if (saveError || !savedDraft) {
    throw new Error("The customs declaration preparation draft could not be saved.");
  }
  return {
    status: `Draft prepared for clearing-agent review; not submitted. ${preparation.missing_fields.length} required field(s) still need review.`,
    draftId: savedDraft.id,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, error: "Only POST requests are supported." }, 405);

  let jobId: string | null = null;
  let supabase: ReturnType<typeof createClient> | null = null;
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ||
      Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
    const accessToken = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ success: false, error: "Server configuration is incomplete." }, 500);
    }

    const authorization = req.headers.get("Authorization") || "";
    const body = await req.json().catch(() => ({}));
    supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (body.action === "connection_status") {
      if (!anonKey) {
        return jsonResponse({
          success: true,
          connected: false,
          state: "verification_unavailable",
          reason: "Connection verification is not configured.",
        });
      }
      const user = await authenticatedWorkspaceUser(authorization, supabaseUrl, anonKey);
      if (!user) return jsonResponse({ success: false, error: "Authentication required." }, 401);
      const { data: memberships, error: membershipError } = await supabase
        .from("company_members")
        .select("company_id,role")
        .eq("user_id", user.id)
        .limit(2);
      if (
        membershipError ||
        memberships?.length !== 1 ||
        !isWhatsAppAdministrator(memberships?.[0]?.role)
      ) {
        return jsonResponse({ success: false, error: "Only a company administrator can verify WhatsApp setup." }, 403);
      }
      const { error: schemaError } = await supabase
        .from("bf_whatsapp_jobs")
        .select("id", { head: true, count: "exact" })
        .eq("company_id", memberships[0].company_id)
        .limit(1);
      const operationsSchemaReady = !schemaError;

      const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
      const businessAccountId = Deno.env.get("WHATSAPP_BUSINESS_ACCOUNT_ID");
      const configuration = inspectWhatsAppConfiguration({
        accessToken,
        phoneNumberId,
        businessAccountId,
        appSecret: Deno.env.get("META_APP_SECRET"),
        verifyToken: Deno.env.get("WHATSAPP_VERIFY_TOKEN"),
        groqApiKey: Deno.env.get("GROQ_API_KEY"),
        internalSecret: Deno.env.get("WHATSAPP_INTERNAL_SECRET"),
      });
      if (
        !configuration.apiCredentialsConfigured ||
        !accessToken ||
        !phoneNumberId ||
        !businessAccountId
      ) {
        return jsonResponse({
          success: true,
          connected: false,
          state: "not_configured",
          configuration,
          operations_schema_ready: operationsSchemaReady,
          reason: "Meta phone-number credentials are not configured.",
        });
      }

      const graphVersion = Deno.env.get("WHATSAPP_GRAPH_API_VERSION") || "v22.0";
      let verifyResponse: Response;
      try {
        verifyResponse = await fetch(
          `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(businessAccountId)}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
      } catch {
        return jsonResponse({
          success: true,
          connected: false,
          state: "verification_failed",
          configuration,
          operations_schema_ready: operationsSchemaReady,
          reason: "Meta could not be reached to verify the configured phone number.",
        });
      }
      if (!verifyResponse.ok) {
        return jsonResponse({
          success: true,
          connected: false,
          state: "verification_failed",
          configuration,
          operations_schema_ready: operationsSchemaReady,
          reason: "Meta could not verify the configured WhatsApp Business number.",
        });
      }
      const accountData = await verifyResponse.json().catch(() => null);
      const phone = findVerifiedMetaPhoneNumber(accountData, phoneNumberId);
      if (!phone) {
        return jsonResponse({
          success: true,
          connected: false,
          state: "verification_failed",
          configuration,
          operations_schema_ready: operationsSchemaReady,
          reason: "The configured phone number was not found in the verified Meta business account.",
        });
      }
      return jsonResponse({
        success: true,
        connected: true,
        state: "verified",
        verified_at: new Date().toISOString(),
        phone_number: phone.display_phone_number || null,
        verified_name: phone.verified_name || null,
        quality_rating: phone.quality_rating || null,
        configuration,
        operations_schema_ready: operationsSchemaReady,
        webhook_subscription_verified: false,
      });
    }

    if (body.action === "retry_job") {
      if (!anonKey) return jsonResponse({ success: false, error: "Authentication is not configured." }, 500);
      const user = await authenticatedWorkspaceUser(authorization, supabaseUrl, anonKey);
      if (!user) return jsonResponse({ success: false, error: "Authentication required." }, 401);
      const jobIdToRetry = typeof body.job_id === "string" ? body.job_id : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobIdToRetry)) {
        return jsonResponse({ success: false, error: "A valid processing job ID is required." }, 400);
      }
      const { data: memberships, error: membershipError } = await supabase
        .from("company_members")
        .select("company_id,role")
        .eq("user_id", user.id)
        .limit(2);
      if (
        membershipError ||
        memberships?.length !== 1 ||
        !isWhatsAppAdministrator(memberships?.[0]?.role)
      ) {
        return jsonResponse({ success: false, error: "Only a company administrator can retry WhatsApp jobs." }, 403);
      }
      const companyId = memberships[0].company_id;
      const { data: retryJob, error: retryLookupError } = await supabase
        .from("bf_whatsapp_jobs")
        .select("id,status,attempts,max_attempts,company_id,conversation_id,document_id,payload,result,job_type")
        .eq("id", jobIdToRetry)
        .eq("company_id", companyId)
        .maybeSingle();
      if (retryLookupError || !retryJob) {
        return jsonResponse({ success: false, error: "Processing job not found for this company." }, 404);
      }

      const savedResult = retryJob.result && typeof retryJob.result === "object"
        ? retryJob.result as Record<string, unknown>
        : {};
      let savedReportId = typeof savedResult.report_id === "string"
        ? savedResult.report_id
        : null;
      if (!savedReportId && retryJob.document_id) {
        const { data: savedCheck, error: savedCheckError } = await supabase
          .from("bf_document_checks")
          .select("id")
          .eq("company_id", companyId)
          .eq("document_id", retryJob.document_id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (savedCheckError) {
          return jsonResponse({ success: false, error: "The saved document report could not be checked." }, 500);
        }
        savedReportId = savedCheck?.id || null;
      }

      if (
        savedReportId &&
        savedResult.delivery_status !== "failed" &&
        !(retryJob.status === "Failed" && !savedResult.delivery_status)
      ) {
        return jsonResponse({
          success: false,
          error: savedResult.delivery_status === "sending"
            ? "Report delivery is still marked in progress. Verify the WhatsApp conversation before retrying."
            : "The saved report is not marked as undelivered; automatic resend was prevented.",
        }, 409);
      }

      if (savedReportId) {
        const [{ data: savedCheck, error: savedCheckError }, { data: savedDocument, error: documentError }] =
          await Promise.all([
            supabase
              .from("bf_document_checks")
              .select("id,document_id,overall_status,summary,findings,raw_result")
              .eq("id", savedReportId)
              .eq("company_id", companyId)
              .maybeSingle(),
            supabase
              .from("bf_documents")
              .select("id,shipment_ref,document_type")
              .eq("id", retryJob.document_id)
              .eq("company_id", companyId)
              .maybeSingle(),
          ]);
        if (savedCheckError || documentError || !savedCheck || !savedDocument) {
          return jsonResponse({ success: false, error: "The saved report or source document could not be verified." }, 404);
        }

        const payload = retryJob.payload && typeof retryJob.payload === "object"
          ? retryJob.payload as Record<string, unknown>
          : {};
        const originalMessage = payload.message && typeof payload.message === "object"
          ? payload.message as Record<string, unknown>
          : {};
        const report = savedCheck.raw_result && typeof savedCheck.raw_result === "object"
          ? savedCheck.raw_result as Record<string, unknown>
          : {};
        const reportText = buildDocumentReply({
          documentType: report.document_type || savedDocument.document_type,
          shipmentReference: savedDocument.shipment_ref,
          checkingStatus: savedCheck.overall_status,
          report: {
            ...report,
            summary: savedCheck.summary || report.summary,
            findings: savedCheck.findings || report.findings,
          },
        });
        const delivery = await sendAndRecordWhatsAppText({
          supabase,
          companyId,
          conversationId: retryJob.conversation_id,
          senderNumber: payload.sender_number,
          phoneNumberId: originalMessage.phone_number_id,
          accessToken,
          text: reportText,
          jobId: retryJob.id,
        });
        const { error: deliveryUpdateError } = await supabase
          .from("bf_whatsapp_jobs")
          .update({
            status: String(savedCheck.overall_status).toUpperCase() === "PASS"
              ? "Completed"
              : "Needs Review",
            result: {
              ...savedResult,
              report_id: savedReportId,
              delivery_status: delivery.ok ? "sent" : "failed",
              delivery_recorded: delivery.recorded,
              ...(delivery.ok ? {} : { delivery_error: delivery.error }),
              ...(delivery.ok && !delivery.recorded
                ? { delivery_error: "Message sent but delivery history could not be saved." }
                : {}),
            },
            error_message: delivery.ok ? null : delivery.error,
            completed_at: new Date().toISOString(),
          })
          .eq("id", retryJob.id)
          .eq("company_id", companyId);
        if (deliveryUpdateError) {
          return jsonResponse({ success: false, error: "Delivery was attempted but its status could not be saved." }, 500);
        }
        if (!delivery.ok) {
          return jsonResponse({ success: false, error: "The saved report could not be delivered. Review the delivery error and retry." }, 502);
        }
        return jsonResponse({
          success: true,
          delivered: true,
          delivery_recorded: delivery.recorded,
          job_id: retryJob.id,
        });
      }

      if (!["Failed", "Queued"].includes(retryJob.status)) {
        return jsonResponse({ success: false, error: "This job is not currently eligible for a retry." }, 409);
      }
      const { data: queuedJob, error: queueError } = await supabase
        .from("bf_whatsapp_jobs")
        .update({
          status: "Queued",
          next_retry_at: null,
          error_message: null,
          max_attempts: Math.max(Number(retryJob.max_attempts) || 3, (Number(retryJob.attempts) || 0) + 1),
        })
        .eq("id", jobIdToRetry)
        .eq("company_id", companyId)
        .in("status", ["Failed", "Needs Review", "Queued"])
        .select("id")
        .maybeSingle();
      if (queueError || !queuedJob) {
        return jsonResponse({ success: false, error: "The job could not be queued for retry." }, 500);
      }
      await dispatchProcessorJob(supabaseUrl, serviceRoleKey, queuedJob.id);
      return jsonResponse({ success: true, queued: true, job_id: queuedJob.id }, 202);
    }

    if (authorization !== `Bearer ${serviceRoleKey}`) {
      return jsonResponse({ success: false, error: "Internal processor authentication required." }, 401);
    }
    const groqApiKey = Deno.env.get("GROQ_API_KEY");
    jobId = typeof body.job_id === "string" ? body.job_id : null;
    if (!accessToken || !groqApiKey) {
      return jsonResponse({ success: false, error: "WhatsApp processing configuration is incomplete." }, 500);
    }

    if (!jobId) {
      const { data: pendingJobs, error: pendingError } = await supabase
        .from("bf_whatsapp_jobs")
        .select("id,status,attempts,max_attempts,next_retry_at")
        .in("status", ["Queued", "Failed"])
        .order("created_at", { ascending: true })
        .limit(20);
      if (pendingError) {
        return jsonResponse({ success: false, error: "Pending jobs could not be retrieved." }, 500);
      }
      const currentTime = Date.now();
      const dueJobs = (pendingJobs || []).filter(pendingJob =>
        Number(pendingJob.attempts || 0) < Number(pendingJob.max_attempts || 3) &&
        (!pendingJob.next_retry_at || Date.parse(pendingJob.next_retry_at) <= currentTime)
      ).slice(0, 5);
      for (const pendingJob of dueJobs) {
        await dispatchProcessorJob(supabaseUrl, serviceRoleKey, pendingJob.id);
      }
      return jsonResponse({
        success: true,
        dispatched_job_count: dueJobs.length,
      });
    }

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
      return jsonResponse({ success: false, error: "A valid processing job ID is required." }, 400);
    }

    const { data: storedJob, error: jobError } = await supabase
      .from("bf_whatsapp_jobs")
      .select("*")
      .eq("id", jobId)
      .single();
    if (jobError || !storedJob) return jsonResponse({ success: false, error: "Processing job not found." }, 404);
    if (["Completed", "Needs Review"].includes(storedJob.status)) {
      return jsonResponse({ success: true, already_processed: true, status: storedJob.status });
    }
    if (storedJob.status === "Processing") {
      return jsonResponse({ success: true, already_processing: true }, 202);
    }
    if (!["Queued", "Failed"].includes(storedJob.status)) {
      return jsonResponse({ success: false, error: "The processing job is not eligible to run." }, 409);
    }
    const attempts = Number(storedJob.attempts || 0);
    const maxAttempts = Number(storedJob.max_attempts || 3);
    if (attempts >= maxAttempts) {
      return jsonResponse({ success: false, error: "The processing job has reached its retry limit." }, 409);
    }
    if (storedJob.next_retry_at && Date.parse(storedJob.next_retry_at) > Date.now()) {
      return jsonResponse({ success: true, retry_scheduled: true, next_retry_at: storedJob.next_retry_at }, 202);
    }

    const { data: job, error: claimError } = await supabase.from("bf_whatsapp_jobs").update({
      status: "Processing",
      attempts: attempts + 1,
      started_at: new Date().toISOString(),
      completed_at: null,
    })
      .eq("id", jobId)
      .eq("status", storedJob.status)
      .eq("attempts", attempts)
      .select("*")
      .maybeSingle();
    if (claimError) {
      return jsonResponse({ success: false, error: "The processing job could not be claimed." }, 500);
    }
    if (!job) return jsonResponse({ success: true, already_processing: true }, 202);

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
        if (documentContext.error || checkContext.error) {
          throw new Error("Company workspace data could not be loaded.");
        }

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
        if (!ai.ok) throw new Error("BorderFlow's AI assistant is temporarily unavailable.");
        try {
          assistantReply = getGroqContent(ai.bodyData);
        } catch {
          throw new Error("BorderFlow's AI assistant returned an unusable answer.");
        }
      }

      const delivery = await sendAndRecordWhatsAppText({
        supabase,
        companyId: job.company_id,
        conversationId: job.conversation_id,
        senderNumber,
        phoneNumberId,
        accessToken,
        text: assistantReply,
        jobId,
      });
      if (!delivery.ok) throw new Error("WhatsApp could not deliver the assistant reply.");
      const { error: jobUpdateError } = await supabase.from("bf_whatsapp_jobs").update({
        status: "Completed",
        result: {
          acknowledged: true,
          delivery_status: "sent",
          delivery_recorded: delivery.recorded,
        },
        completed_at: new Date().toISOString(),
      }).eq("id", jobId);
      if (jobUpdateError) throw new Error("The assistant job status could not be saved.");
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

    await sendAndRecordWhatsAppText({
      supabase,
      companyId: job.company_id,
      conversationId: job.conversation_id,
      phoneNumberId,
      accessToken,
      senderNumber,
      text: `BorderFlow has received your document. Shipment ${shipmentRef} is being processed. It will remain in your company workspace.`,
      jobId,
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
      await sendAndRecordWhatsAppText({
        supabase,
        companyId: job.company_id,
        conversationId: job.conversation_id,
        phoneNumberId,
        accessToken,
        senderNumber,
        text: "BorderFlow received the document, but text extraction is not available for this file yet. A readable PDF or clear photo can be sent again for manual processing.",
        jobId,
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
    const { error: documentStatusError } = await supabase.from("bf_documents").update({
      status: finalStatus,
      extracted_text: extractedText,
    }).eq("id", document.id);
    if (documentStatusError) {
      throw new Error("The document-check status could not be saved.");
    }

    const { error: reportJobError } = await supabase.from("bf_whatsapp_jobs").update({
      status: finalStatus,
      result: {
        report_id: check.id,
        overall_status: report.overall_status,
        delivery_status: "sending",
      },
      error_message: null,
      completed_at: new Date().toISOString(),
    }).eq("id", jobId);
    if (reportJobError) {
      throw new Error("The saved document report could not be linked to its WhatsApp job.");
    }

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
    const delivery = await sendAndRecordWhatsAppText({
      supabase,
      companyId: job.company_id,
      conversationId: job.conversation_id,
      senderNumber,
      phoneNumberId,
      accessToken,
      text: buildDocumentReply({
        documentType: detectedType,
        shipmentReference: shipmentRef,
        checkingStatus: finalStatus,
        report: {
          ...report,
          summary: reportSummary,
          findings: importantFindings,
        },
      }),
      jobId,
    });

    const deliveryResult = {
      report_id: check.id,
      overall_status: report.overall_status,
      delivery_status: delivery.ok ? "sent" : "failed",
      delivery_recorded: delivery.recorded,
      ...(!delivery.ok
        ? { delivery_error: delivery.error }
        : !delivery.recorded
          ? { delivery_error: "Message sent but delivery history could not be saved." }
          : {}),
    };
    const { error: deliveryStatusError } = await supabase
      .from("bf_whatsapp_jobs")
      .update({
        result: deliveryResult,
        error_message: delivery.ok
          ? (delivery.recorded ? null : "Report sent, but delivery history could not be saved.")
          : delivery.error,
      })
      .eq("id", jobId);
    if (deliveryStatusError) {
      console.error("WhatsApp report delivery status could not be saved.");
    }

    return jsonResponse({
      success: true,
      processed: true,
      document_id: document.id,
      delivery_status: deliveryResult.delivery_status,
      delivery_recorded: delivery.recorded,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown processing failure";
    console.error("WhatsApp processor failed:", message);
    if (supabase && jobId) {
      const { data: failedJob } = await supabase
        .from("bf_whatsapp_jobs")
        .select("document_id,payload,company_id,conversation_id")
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
      await sendAndRecordWhatsAppText({
        supabase,
        companyId: failedJob?.company_id,
        conversationId: failedJob?.conversation_id,
        phoneNumberId: typeof failedMessage.phone_number_id === "string"
          ? failedMessage.phone_number_id
          : null,
        accessToken: Deno.env.get("WHATSAPP_ACCESS_TOKEN") || "",
        senderNumber: typeof failedPayload.sender_number === "string"
          ? failedPayload.sender_number
          : null,
        text: "BorderFlow could not process this document. Please send a clearer copy or a supported PDF, PNG, JPG or WEBP file.",
        jobId,
      });
    }
    return jsonResponse({ success: false, error: message }, 500);
  }
});
