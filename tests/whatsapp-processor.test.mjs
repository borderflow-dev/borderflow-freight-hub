import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDocumentReply,
  extractLabeledShipmentReference,
  isTrustedMetaMediaUrl,
  normalizeMetaDeliveryStatus,
  shouldUpdateDeliveryStatus,
  validateWhatsAppMedia,
  verifiedShipmentReferenceFromReport,
} from "../supabase/functions/_shared/whatsapp-processor.mjs";

test("validates WhatsApp PDF, JPEG and PNG bytes against declared MIME types", () => {
  assert.equal(validateWhatsAppMedia({
    mimeType: "application/pdf",
    bytes: new TextEncoder().encode("%PDF-1.7"),
  }).valid, true);
  assert.equal(validateWhatsAppMedia({
    mimeType: "image/jpeg",
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0x00]),
  }).valid, true);
  assert.equal(validateWhatsAppMedia({
    mimeType: "image/png",
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  }).valid, true);
  assert.equal(validateWhatsAppMedia({
    mimeType: "image/png",
    bytes: new TextEncoder().encode("%PDF-1.7"),
  }).valid, false);
  assert.equal(validateWhatsAppMedia({
    mimeType: "image/webp",
    bytes: new Uint8Array([1, 2, 3]),
  }).valid, false);
  assert.equal(validateWhatsAppMedia({
    mimeType: "application/pdf",
    bytes: new Uint8Array(11),
    maxBytes: 10,
  }).valid, false);
});

test("accepts only HTTPS media URLs on Meta's media hosts", () => {
  assert.equal(isTrustedMetaMediaUrl("https://lookaside.fbsbx.com/file?token=redacted"), true);
  assert.equal(isTrustedMetaMediaUrl("http://lookaside.fbsbx.com/file"), false);
  assert.equal(isTrustedMetaMediaUrl("https://evil.example/file"), false);
  assert.equal(isTrustedMetaMediaUrl("https://user@graph.facebook.com/file"), false);
});

test("processes delivery callbacks without regressing delivered or read status", () => {
  assert.equal(normalizeMetaDeliveryStatus("READ"), "read");
  assert.equal(normalizeMetaDeliveryStatus("unknown"), null);
  assert.equal(shouldUpdateDeliveryStatus("sent", "delivered"), true);
  assert.equal(shouldUpdateDeliveryStatus("read", "delivered"), false);
  assert.equal(shouldUpdateDeliveryStatus("failed", "sent"), false);
});

test("only uses explicitly labeled or OCR-evidenced shipment references", () => {
  assert.equal(extractLabeledShipmentReference(
    "Please check shipment reference: BF-1234",
  ), "BF-1234");
  assert.equal(extractLabeledShipmentReference("Invoice INV-1234"), null);
  assert.equal(verifiedShipmentReferenceFromReport({
    extracted_data: {
      shipment_reference: {
        value: "BF-1234",
        evidence_status: "verified_in_ocr",
      },
    },
  }), "BF-1234");
  assert.equal(verifiedShipmentReferenceFromReport({
    extracted_data: {
      shipment_reference: {
        value: "BF-1234",
        evidence_status: "not_established_in_ocr",
      },
    },
  }), null);
});

test("replies describe report findings without claiming customs clearance", () => {
  const reply = buildDocumentReply({
    documentType: "Commercial Invoice",
    shipmentReference: null,
    checkingStatus: "Needs Review",
    report: {
      summary: "Arithmetic requires review.",
      missing_fields: ["buyer_name"],
      findings: [{ message: "Invoice total does not reconcile." }],
    },
    declarationStatus: "Draft prepared for agent review; not submitted",
  });
  assert.match(reply, /Shipment reference: not identified/);
  assert.match(reply, /Missing information: buyer_name/);
  assert.match(reply, /Human review is required/);
  assert.match(reply, /not customs clearance or approval/);
});
