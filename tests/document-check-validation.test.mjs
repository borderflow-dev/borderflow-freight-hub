import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDeterministicReport,
  checkInvoiceArithmetic,
  compareShipmentDocuments,
  parseDecimal,
  sha256Hex,
} from "../supabase/functions/_shared/document-check-validation.mjs";
import { normalizeExtractedDocumentData } from "../supabase/functions/_shared/document-evidence.mjs";

test("invoice line arithmetic uses exact parsed values", () => {
  const findings = checkInvoiceArithmetic({
    items: [{
      quantity: "2",
      unit_price: "10.00",
      line_total: "25.00",
    }],
  });

  assert.equal(findings[0]?.code, "invoice_line_arithmetic_mismatch");
  assert.equal(findings[0]?.severity, "ERROR");
});

test("ambiguous number formatting is not guessed", () => {
  assert.equal(parseDecimal("1,234"), null);
  assert.equal(parseDecimal("1.234"), null);
  assert.equal(parseDecimal("1,234.56")?.coefficient, 123456n);
  assert.equal(parseDecimal("1.234,56")?.coefficient, 123456n);
});

test("invoice subtotal and full total arithmetic are checked", () => {
  const findings = checkInvoiceArithmetic({
    subtotal: "31.00",
    freight: "5.00",
    insurance: "1.00",
    taxes: "4.00",
    discount: "0.00",
    total_amount: "39.00",
    items: [
      { quantity: "1", unit_price: "10.00", line_total: "10.00" },
      { quantity: "2", unit_price: "10.00", line_total: "20.00" },
    ],
  });

  assert.ok(findings.some(item => item.code === "invoice_total_mismatch"));
  assert.ok(findings.some(item => item.code === "invoice_subtotal_mismatch"));
});

test("matching item descriptions with different quantities are flagged", () => {
  const findings = compareShipmentDocuments([
    {
      id: "invoice",
      document_type: "Commercial Invoice",
      extracted_data: {
        items: [{ description: "Steel bolts", quantity: "100", unit: "pieces" }],
      },
    },
    {
      id: "packing",
      document_type: "Packing List",
      extracted_data: {
        items: [{ description: "Steel bolts", quantity: "90", unit: "pieces" }],
      },
    },
  ]);

  assert.ok(findings.some(item => item.code === "item_quantity_mismatch"));
});

test("gross weight mismatch is checked only when units match", () => {
  const mismatch = compareShipmentDocuments([
    { extracted_data: { gross_weight: "150 kg" } },
    { extracted_data: { gross_weight: "140 kg" } },
  ]);
  assert.ok(mismatch.some(item => item.code === "cross_document_gross_weight_mismatch"));

  const differentUnits = compareShipmentDocuments([
    { extracted_data: { gross_weight: "150 kg" } },
    { extracted_data: { gross_weight: "330 lb" } },
  ]);
  assert.ok(differentUnits.some(item => item.severity === "NEEDS HUMAN REVIEW"));
  assert.ok(!differentUnits.some(item => item.severity === "ERROR"));
});

test("top-level quantity mismatch is checked only with matching units", () => {
  const mismatch = compareShipmentDocuments([
    { extracted_data: { quantity: "100 pieces" } },
    { extracted_data: { quantity: "90 pieces" } },
  ]);
  assert.ok(mismatch.some(item => item.code === "cross_document_quantity_mismatch"));

  const differentUnits = compareShipmentDocuments([
    { extracted_data: { quantity: "100 pieces" } },
    { extracted_data: { quantity: "90 boxes" } },
  ]);
  assert.ok(differentUnits.some(item => item.code === "cross_document_quantity_units_differ"));
  assert.ok(!differentUnits.some(item => item.code === "cross_document_quantity_mismatch"));
});

test("package counts and shipment references are compared", () => {
  const findings = compareShipmentDocuments([
    {
      extracted_data: {
        shipment_reference: "BF-123",
        package_count: "20",
      },
    },
    {
      extracted_data: {
        shipment_ref: "BF-123",
        package_count: "18",
      },
    },
  ]);

  assert.ok(findings.some(item => item.code === "cross_document_package_count_mismatch"));
  assert.ok(!findings.some(item => item.code === "cross_document_shipment_reference_mismatch"));
});

test("currency differences prevent numeric invoice-value comparison", () => {
  const findings = compareShipmentDocuments([
    { extracted_data: { currency: "USD", total_amount: "100.00" } },
    { extracted_data: { currency: "KES", total_amount: "100.00" } },
  ]);

  assert.ok(findings.some(item => item.code === "cross_document_currency_mismatch"));
  assert.ok(findings.some(item => item.code === "cross_document_amount_not_comparable"));
  assert.ok(!findings.some(item => item.code === "cross_document_total_amount_mismatch"));
});

test("missing review fields require a human review outcome", () => {
  const report = buildDeterministicReport(
    { extracted_data: { invoice_number: "INV-4" }, findings: [] },
    { id: "doc-1", document_type: "Commercial Invoice" },
    [],
    [],
  );

  assert.equal(report.overall_status, "NEEDS HUMAN REVIEW");
  assert.equal(report.human_review_required, true);
  assert.ok(report.missing_fields.includes("currency"));
  assert.equal(report.missing_field_count, report.missing_fields.length);
});

test("address text is not accepted as a buyer name and evidence is OCR-backed", () => {
  const address = "Hafenstrasse 12 20457 Hamburg Germany";
  const extracted = normalizeExtractedDocumentData({
    buyer_name: address,
    invoice_number: "INV-4",
    buyer_email: "buyer@example.test",
  }, `Buyer\n${address}\nInvoice No. INV-4`);

  assert.equal(extracted.buyer_name, null);
  assert.equal(extracted.buyer_address.value, address);
  assert.match(extracted.buyer_address.evidence, /Hafenstrasse 12 20457 Hamburg Germany/);
  assert.equal(extracted.invoice_number.evidence_status, "verified_in_ocr");
  assert.equal(extracted.buyer_email.evidence, null);
  assert.equal(extracted.buyer_email.evidence_status, "not_established_in_ocr");

  const companyName = normalizeExtractedDocumentData(
    { buyer_name: "Road Freight Ltd" },
    "Buyer: Road Freight Ltd",
  );
  assert.equal(companyName.buyer_name.value, "Road Freight Ltd");
});

test("missing aliases are canonicalized and counted once", () => {
  const report = buildDeterministicReport(
    {
      extracted_data: {
        invoice_number: "INV-4",
        buyer_name: null,
        buyer_address: "Hafenstrasse 12 20457 Hamburg Germany",
      },
      missing_fields: ["buyer_name", "Importer name", "buyer"],
    },
    { id: "doc-1", document_type: "Commercial Invoice" },
    [],
    [],
  );

  assert.equal(report.missing_fields.filter(field => field === "buyer_name").length, 1);
  assert.equal(report.missing_field_count, report.missing_fields.length);
  assert.equal(report.human_review_required, true);
});

test("identical file bytes produce a duplicate warning without blocking the report", async () => {
  const bytes = new TextEncoder().encode("same uploaded file");
  const firstHash = await sha256Hex(bytes);
  const secondHash = await sha256Hex(new Uint8Array(bytes));
  assert.equal(firstHash, secondHash);
  assert.equal(firstHash.length, 64);

  const report = buildDeterministicReport(
    { extracted_data: { goods_description: "Beans" }, findings: [] },
    { id: "doc-new", document_type: "Delivery Note" },
    [],
    [{ id: "doc-old", file_name: "prior.pdf", document_type: "Delivery Note" }],
  );
  assert.ok(report.findings.some(item => item.code === "duplicate_file_detected"));
  assert.equal(report.overall_status, "WARNING");
});
