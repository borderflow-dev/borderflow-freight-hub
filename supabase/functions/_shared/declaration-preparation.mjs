function cleanValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") {
    value = value.value ?? value.text ?? null;
  }
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  return text || null;
}

function first(extracted, names) {
  for (const name of names) {
    const value = cleanValue(extracted?.[name]);
    if (value !== null) return value;
  }
  return null;
}

export function prepareZimbabweDeclarationDraft({
  shipment,
  documents = [],
  reports = [],
  existingDraft = null,
}) {
  const latestReport = reports
    .slice()
    .sort((left, right) =>
      String(right.created_at || "").localeCompare(String(left.created_at || ""))
    )[0];
  const raw = latestReport?.raw_result && typeof latestReport.raw_result === "object"
    ? latestReport.raw_result
    : {};
  const extracted = raw.extracted_data && typeof raw.extracted_data === "object"
    ? raw.extracted_data
    : {};

  const draft = {
    country_profile: "Zimbabwe",
    target_interface: "ASYCUDA World manual transfer or authorized import",
    submission_status: "NOT_SUBMITTED",
    shipment_ref: cleanValue(shipment?.shipment_ref) ||
      cleanValue(existingDraft?.shipment_ref),
    declaration_type: cleanValue(existingDraft?.declaration_type) || "Import",
    exporter_name: first(extracted, ["exporter_name", "exporter", "seller_name"]),
    importer_name: first(extracted, ["importer_name", "importer", "buyer_name"]),
    consignee_name: first(extracted, ["consignee", "notify_party"]),
    clearing_agent_name: null,
    origin_country: first(extracted, ["country_of_origin", "origin_country"]),
    destination_country: first(extracted, ["country_of_destination", "destination_country"]),
    customs_office: cleanValue(shipment?.border_post),
    invoice_number: first(extracted, ["invoice_number", "invoice_no"]),
    bill_of_lading_number: first(extracted, ["bill_of_lading_number", "bol_number"]),
    container_number: first(extracted, ["container_number", "container_no"]),
    vehicle_registration: first(extracted, [
      "vehicle_registration",
      "truck_registration",
      "vehicle_reg",
    ]),
    port_of_loading: first(extracted, ["port_of_loading", "loading_port"]),
    port_of_discharge: first(extracted, ["port_of_discharge", "discharge_port"]),
    goods_description: first(extracted, ["goods_description", "cargo_description"]),
    hs_code: first(extracted, ["hs_code", "harmonized_system_code"]),
    hs_code_verified: false,
    quantity: first(extracted, ["quantity", "qty"]),
    unit_of_measure: first(extracted, ["unit_of_measure", "unit", "uom"]),
    package_count: first(extracted, ["package_count", "packages", "cartons"]),
    gross_weight_kg: first(extracted, ["gross_weight", "gross_weight_kg"]),
    net_weight_kg: first(extracted, ["net_weight", "net_weight_kg"]),
    goods_value: first(extracted, [
      "total_invoice_value",
      "total_amount",
      "invoice_total",
    ]),
    currency: first(extracted, ["currency", "currency_code"]),
    duty_and_tax_information: null,
    supporting_document_references: documents.map(document => ({
      document_id: document.id,
      file_name: document.file_name,
      document_type: document.document_type,
      shipment_ref: document.shipment_ref,
      source_channel: document.source_channel || "manual",
    })),
    status: "Draft",
  };

  const missingFields = [];
  const reviewFlags = [];
  const required = [
    ["exporter_name", "Exporter"],
    ["importer_name", "Importer"],
    ["origin_country", "Country of origin"],
    ["destination_country", "Country of destination"],
    ["goods_description", "Goods description"],
    ["currency", "Currency"],
    ["goods_value", "Goods value"],
  ];
  for (const [field, label] of required) {
    if (!draft[field]) missingFields.push(label);
  }
  if (!draft.hs_code) {
    reviewFlags.push("HS code must be verified against the applicable official tariff.");
  } else {
    reviewFlags.push("The extracted HS code is a suggestion only and has not been officially verified.");
  }
  if (!draft.customs_office) {
    reviewFlags.push("Zimbabwe customs office must be verified.");
  }
  if (!draft.importer_name || !draft.exporter_name) {
    reviewFlags.push("Party names require confirmation against source documents.");
  }
  if (Array.isArray(raw.findings)) {
    for (const finding of raw.findings) {
      if (finding && typeof finding === "object") {
        reviewFlags.push(String(finding.message || finding.description || "Unspecified review finding"));
      }
    }
  }

  return {
    draft,
    missing_fields: missingFields,
    review_flags: Array.from(new Set(reviewFlags)),
    legal_status: "PREPARATION_ONLY",
    official_submission_allowed: false,
  };
}
