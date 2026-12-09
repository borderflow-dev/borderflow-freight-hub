import test from "node:test";
import assert from "node:assert/strict";

import responseModule from "../document-check-response.js";

const { hasPersistedReport } = responseModule;

const report = { overall_status: "NEEDS HUMAN REVIEW" };

test("accepts explicit report confirmation only with a saved check for this document", () => {
  assert.equal(
    hasPersistedReport({
      success: true,
      report_saved: true,
      report,
      check: { id: "check-1", document_id: "document-1" },
    }, "document-1"),
    true,
  );
  assert.equal(
    hasPersistedReport({ success: true, report_saved: true, report }, "document-1"),
    false,
  );
  assert.equal(
    hasPersistedReport({
      success: true,
      report_saved: true,
      report,
      check: { id: "check-1", document_id: "another-document" },
    }, "document-1"),
    false,
  );
});

test("accepts the deployed legacy contract only with a saved check for this document", () => {
  assert.equal(
    hasPersistedReport({
      success: true,
      report,
      check: { id: "check-1", document_id: "document-1" },
    }, "document-1"),
    true,
  );
  assert.equal(
    hasPersistedReport({
      success: true,
      report,
      check: { id: "check-1", document_id: "another-document" },
    }, "document-1"),
    false,
  );
});

test("rejects responses without both a report and persistence confirmation", () => {
  assert.equal(
    hasPersistedReport({ success: true, report }, "document-1"),
    false,
  );
  assert.equal(
    hasPersistedReport({ success: true, report_saved: true }, "document-1"),
    false,
  );
  assert.equal(
    hasPersistedReport({
      success: true,
      report_saved: false,
      report,
      check: { id: "check-1", document_id: "document-1" },
    }, "document-1"),
    false,
  );
  assert.equal(
    hasPersistedReport({
      success: true,
      report,
      check: { id: "  ", document_id: "document-1" },
    }, "document-1"),
    false,
  );
  assert.equal(
    hasPersistedReport({
      success: false,
      report_saved: true,
      report,
      check: { id: "check-1", document_id: "document-1" },
    }, "document-1"),
    false,
  );
});
