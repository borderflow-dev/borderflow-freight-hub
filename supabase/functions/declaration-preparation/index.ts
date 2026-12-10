import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { prepareZimbabweDeclarationDraft } from "../_shared/declaration-preparation.mjs";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return response({ success: false, error: "Only POST requests are supported." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return response({ success: false, error: "Server configuration is incomplete." }, 500);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return response({ success: false, error: "Authentication required." }, 401);
  }
  const token = authorization.replace("Bearer ", "");
  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) {
    return response({ success: false, error: "Invalid or expired session." }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return response({ success: false, error: "Valid JSON is required." }, 400);
  }

  const shipmentRef = typeof body.shipment_ref === "string" ? body.shipment_ref.trim() : "";
  if (!shipmentRef) return response({ success: false, error: "A shipment reference is required." }, 400);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: memberships, error: membershipError } = await supabase
    .from("company_members")
    .select("company_id, role")
    .eq("user_id", authData.user.id)
    .limit(2);
  if (membershipError) return response({ success: false, error: "Company membership could not be verified." }, 500);
  if (!memberships?.length || memberships.length !== 1 || !memberships[0].company_id) {
    return response({ success: false, error: "A unique company workspace is required." }, 403);
  }
  const { data: permission, error: permissionError } = await supabase
    .from("borderflow_permissions")
    .select("access_level")
    .eq("role", memberships[0].role)
    .eq("section", "customs_management")
    .maybeSingle();
  if (permissionError) {
    console.error("Customs preparation permission lookup failed:", permissionError);
    return response({ success: false, error: "Customs permissions could not be verified." }, 503);
  }
  if (permission?.access_level !== "full") {
    return response({ success: false, error: "Your company role does not allow customs draft preparation." }, 403);
  }
  const companyId = memberships[0].company_id;

  const [shipmentResult, documentResult, reportResult, existingResult] = await Promise.all([
    supabase
      .from("bf_shipments")
      .select("*")
      .eq("company_id", companyId)
      .eq("shipment_ref", shipmentRef)
      .maybeSingle(),
    supabase
      .from("bf_documents")
      .select("id,file_name,document_type,shipment_ref,source_channel")
      .eq("company_id", companyId)
      .eq("shipment_ref", shipmentRef),
    supabase
      .from("bf_document_checks")
      .select("id,document_id,overall_status,summary,findings,raw_result,created_at")
      .eq("company_id", companyId)
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("bf_customs_declarations")
      .select("*")
      .eq("company_id", companyId)
      .eq("shipment_ref", shipmentRef)
      .order("created_at", { ascending: false })
      .limit(1),
  ]);
  if (shipmentResult.error) return response({ success: false, error: "Shipment could not be loaded." }, 500);
  if (documentResult.error) return response({ success: false, error: "Shipment documents could not be loaded." }, 500);
  if (reportResult.error) return response({ success: false, error: "Document reports could not be loaded." }, 500);

  const documents = documentResult.data || [];
  const documentIds = new Set(documents.map(document => document.id));
  const reports = (reportResult.data || []).filter(report =>
    documentIds.has(report.document_id)
  );
  const shipment = shipmentResult.data;
  const existingDraft = existingResult.data?.[0] || null;

  const preparation = prepareZimbabweDeclarationDraft({
    shipment,
    documents,
    reports,
    existingDraft,
  });

  const row = {
    ...preparation.draft,
    user_id: authData.user.id,
    company_id: companyId,
    origin_country: preparation.draft.origin_country,
    destination_country: preparation.draft.destination_country,
    customs_office: preparation.draft.customs_office,
    goods_description: preparation.draft.goods_description,
    hs_code: preparation.draft.hs_code,
    hs_code_verified: false,
    package_count: preparation.draft.package_count,
    gross_weight_kg: preparation.draft.gross_weight_kg,
    net_weight_kg: preparation.draft.net_weight_kg,
    currency: preparation.draft.currency,
    goods_value: preparation.draft.goods_value,
    notes: preparation.review_flags.join("\n"),
    source_document_ids: documents.map(document => document.id),
    missing_fields: preparation.missing_fields,
    review_flags: preparation.review_flags,
    approval_status: "needs_review",
    status: "Draft",
  };

  const { data: saved, error: saveError } = await supabase
    .from("bf_customs_declarations")
    .upsert(row, { onConflict: "company_id,shipment_ref" })
    .select("*")
    .single();
  if (saveError || !saved) {
    return response({ success: false, error: "Declaration draft could not be saved." }, 500);
  }

  return response({
    success: true,
    draft: saved,
    missing_fields: preparation.missing_fields,
    review_flags: preparation.review_flags,
    legal_status: preparation.legal_status,
  });
});
