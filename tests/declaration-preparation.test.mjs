import test from "node:test";
import assert from "node:assert/strict";

import { prepareZimbabweDeclarationDraft } from "../supabase/functions/_shared/declaration-preparation.mjs";

test("builds a Zimbabwe preparation draft without inventing missing values", () => {
  const result = prepareZimbabweDeclarationDraft({
    shipment: { shipment_ref: "BF-001", border_post: "Beitbridge" },
    documents: [{ id: "doc-1", file_name: "invoice.pdf", document_type: "Commercial Invoice", shipment_ref: "BF-001" }],
    reports: [{
      created_at: "2026-12-09T12:00:00Z",
      raw_result: {
        extracted_data: {
          exporter_name: "Harare Supplier",
          importer_name: "Beira Buyer",
          country_of_origin: "Zimbabwe",
          destination_country: "Mozambique",
          goods_description: "Maize",
          currency: "USD",
          total_invoice_value: "1250.00",
        },
        findings: [{ message: "Quantity could not be confirmed." }],
      },
    }],
  });

  assert.equal(result.draft.country_profile, "Zimbabwe");
  assert.equal(result.draft.shipment_ref, "BF-001");
  assert.equal(result.draft.goods_description, "Maize");
  assert.equal(result.draft.hs_code, null);
  assert.equal(result.official_submission_allowed, false);
  assert.equal(result.legal_status, "PREPARATION_ONLY");
  assert.ok(result.missing_fields.includes("Country of destination") === false);
  assert.ok(result.review_flags.some(value => value.includes("HS code")));
  assert.equal(result.draft.supporting_document_references[0].document_id, "doc-1");
});

test("missing legally significant fields remain explicit review items", () => {
  const result = prepareZimbabweDeclarationDraft({
    shipment: { shipment_ref: "BF-002" },
    documents: [],
    reports: [],
  });

  assert.ok(result.missing_fields.includes("Exporter"));
  assert.ok(result.missing_fields.includes("Importer"));
  assert.ok(result.missing_fields.includes("Country of origin"));
  assert.ok(result.review_flags.some(value => value.includes("customs office")));
});
