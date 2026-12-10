export const MAX_WHATSAPP_MEDIA_BYTES = 10 * 1024 * 1024;

const MIME_SIGNATURES = {
  "application/pdf": bytes =>
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d,
  "image/jpeg": bytes =>
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff,
  "image/png": bytes =>
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a,
};

const MIME_EXTENSIONS = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};

export function validateWhatsAppMedia({ bytes, mimeType, maxBytes = MAX_WHATSAPP_MEDIA_BYTES }) {
  const normalizedMime = mimeType?.toLowerCase() === "image/jpg"
    ? "image/jpeg"
    : String(mimeType || "").toLowerCase().split(";")[0].trim();

  if (!MIME_SIGNATURES[normalizedMime]) {
    return { valid: false, error: "Unsupported attachment type. Send a PDF, JPG or PNG document." };
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { valid: false, error: "The attachment is empty or unreadable." };
  }
  if (bytes.byteLength > maxBytes) {
    return { valid: false, error: "The attachment exceeds the 10 MB limit." };
  }
  if (!MIME_SIGNATURES[normalizedMime](bytes)) {
    return { valid: false, error: "The attachment content does not match its reported file type." };
  }
  return {
    valid: true,
    mimeType: normalizedMime,
    extension: MIME_EXTENSIONS[normalizedMime],
  };
}

export function isTrustedMetaMediaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      ["lookaside.fbsbx.com", "lookaside.facebook.com", "graph.facebook.com"]
        .includes(url.hostname) &&
      (!url.port || url.port === "443") &&
      !url.username &&
      !url.password;
  } catch {
    return false;
  }
}

export function normalizeMetaDeliveryStatus(value) {
  const status = String(value || "").toLowerCase();
  return ["sent", "delivered", "read", "failed"].includes(status)
    ? status
    : null;
}

const DELIVERY_RANK = {
  received: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

export function shouldUpdateDeliveryStatus(current, next) {
  const normalizedNext = normalizeMetaDeliveryStatus(next);
  if (!normalizedNext) return false;
  const normalizedCurrent = String(current || "received").toLowerCase();
  if (normalizedCurrent === "failed" || normalizedCurrent === "read") return false;
  return (DELIVERY_RANK[normalizedNext] || 0) >
    (DELIVERY_RANK[normalizedCurrent] || 0);
}

export function extractLabeledShipmentReference(...sources) {
  const pattern =
    /\b(?:shipment|booking|consignment|transport)\s*(?:reference|ref(?:erence)?|number|no\.?|id)?(?:\s*[:#-]\s*|\s+)([A-Z0-9][A-Z0-9/_-]{2,39})\b/i;
  for (const source of sources) {
    if (typeof source !== "string") continue;
    const match = source.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export function verifiedShipmentReferenceFromReport(report) {
  const field = report?.extracted_data?.shipment_reference;
  if (!field || typeof field !== "object" || Array.isArray(field)) return null;
  if (field.evidence_status !== "verified_in_ocr") return null;
  const value = field.value ?? field.text;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const reference = String(value).trim();
  return reference || null;
}

export function normalizeSupportedDocumentType(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  const supported = {
    "commercial invoice": "Commercial Invoice",
    invoice: "Commercial Invoice",
    "packing list": "Packing List",
    "bill of lading": "Bill of Lading",
    "certificate of origin": "Certificate of Origin",
    "customs declaration": "Customs Declaration",
    permit: "Permit",
    "transport document": "Transport Document",
    "delivery note": "Delivery Note",
    "other supporting document": "Other Supporting Document",
  };
  return supported[normalized] || null;
}

export function buildDocumentReply({
  documentType,
  shipmentReference,
  checkingStatus,
  report,
  declarationStatus,
}) {
  const missingFields = Array.isArray(report?.missing_fields)
    ? report.missing_fields
        .map(item => typeof item === "string"
          ? item
          : item?.field || item?.name || item?.label)
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const findings = Array.isArray(report?.findings)
    ? report.findings.map(item =>
        typeof item === "string"
          ? item
          : item?.message || item?.description
      ).filter(Boolean).slice(0, 3)
    : [];
  const sections = [
    `Document received and checked: ${documentType || "Supporting document"}.`,
    `Shipment reference: ${shipmentReference || "not identified from the document or message"}.`,
    `Checking status: ${checkingStatus || "Needs Review"}.`,
    report?.summary || "The report is saved for clearing-agent review.",
  ];
  if (missingFields.length) sections.push(`Missing information: ${missingFields.join(", ")}.`);
  if (findings.length) sections.push(`Important findings: ${findings.join(" ")}`);
  if (declarationStatus) sections.push(`Declaration preparation: ${declarationStatus}.`);
  sections.push("Human review is required. This AI check is not customs clearance or approval.");
  return sections.join(" ").slice(0, 4000);
}
