import test from "node:test";
import assert from "node:assert/strict";

import {
  markDocumentChecked,
  persistDocumentCheckAndDraft,
} from "../supabase/functions/_shared/persist-document-check.mjs";

function createRepository({ failDraftOnce = false } = {}) {
  const checks = [];
  const drafts = [];
  const statusUpdates = [];
  let shouldFailDraft = failDraftOnce;

  return {
    checks,
    drafts,
    statusUpdates,
    async findCheck(userId, requestId) {
      return {
        data: checks.find(row => row.user_id === userId && row.request_id === requestId) || null,
        error: null,
      };
    },
    async insertCheck(row) {
      if (checks.some(existing =>
        existing.user_id === row.user_id && existing.request_id === row.request_id
      )) {
        return { data: null, error: { code: "23505", message: "duplicate request" } };
      }
      const saved = { id: `check-${checks.length + 1}`, ...row };
      checks.push(saved);
      return { data: saved, error: null };
    },
    async findDraft(userId, documentId) {
      return {
        data: drafts.find(row =>
          row.user_id === userId && row.source_document_id === documentId
        ) || null,
        error: null,
      };
    },
    async insertDraft(row) {
      if (shouldFailDraft) {
        shouldFailDraft = false;
        return { data: null, error: { code: "XX000", message: "draft storage unavailable" } };
      }
      if (drafts.some(existing => existing.source_document_id === row.source_document_id)) {
        return { data: null, error: { code: "23505", message: "duplicate source document" } };
      }
      const saved = { id: `draft-${drafts.length + 1}`, ...row };
      drafts.push(saved);
      return { data: saved, error: null };
    },
    async updateDocumentStatus({ userId, documentId, extractedText, status }) {
      statusUpdates.push({ userId, documentId, extractedText, status });
      return { data: { id: documentId, status }, error: null };
    },
  };
}

const request = {
  userId: "user-1",
  requestId: "request-1",
  extractedText: "verified OCR text",
  document: {
    id: "document-1",
    shipment_ref: "BF-8",
    document_type: "Commercial Invoice",
  },
  report: {
    overall_status: "NEEDS HUMAN REVIEW",
    summary: "Review required.",
    findings: [],
  },
  draftExtractedData: { invoice_number: "INV-8" },
  draftEditedData: { invoice_number: "INV-8" },
};

test("replayed request reuses the saved report and draft", async () => {
  const repository = createRepository();
  const first = await persistDocumentCheckAndDraft({ repository, ...request });
  const replay = await persistDocumentCheckAndDraft({ repository, ...request });

  assert.equal(first.check.id, replay.check.id);
  assert.equal(first.draft.id, replay.draft.id);
  assert.equal(repository.checks.length, 1);
  assert.equal(repository.drafts.length, 1);
  assert.equal(repository.statusUpdates.length, 2);
  assert.ok(repository.statusUpdates.every(update => update.status === "Needs Review"));
  assert.equal(replay.draftError, null);
});

test("failed report persistence returns no success-shaped result and creates no draft", async () => {
  const repository = createRepository();
  repository.insertCheck = async () => ({
    data: null,
    error: { code: "XX000", message: "report storage unavailable" },
  });

  await assert.rejects(
    persistDocumentCheckAndDraft({ repository, ...request }),
    /report storage unavailable/,
  );
  assert.equal(repository.drafts.length, 0);
  assert.equal(repository.statusUpdates.length, 0);
});

test("a draft-save failure preserves the report and retries without duplicating it", async () => {
  const repository = createRepository({ failDraftOnce: true });
  const first = await persistDocumentCheckAndDraft({ repository, ...request });

  assert.ok(first.check.id);
  assert.equal(first.draft, null);
  assert.match(first.draftError, /draft storage unavailable/);
  assert.equal(repository.checks.length, 1);
  assert.equal(first.documentStatusUpdated, true);

  const retry = await persistDocumentCheckAndDraft({ repository, ...request });
  assert.equal(retry.check.id, first.check.id);
  assert.ok(retry.draft.id);
  assert.equal(repository.checks.length, 1);
  assert.equal(repository.drafts.length, 1);
  assert.equal(repository.statusUpdates.length, 2);
});

test("a request ID cannot be replayed for another document", async () => {
  const repository = createRepository();
  await persistDocumentCheckAndDraft({ repository, ...request });

  await assert.rejects(
    persistDocumentCheckAndDraft({
      repository,
      ...request,
      document: { ...request.document, id: "document-2" },
    }),
    /associated with another document/,
  );
});

test("a mismatched saved check cannot mark another document as checked", async () => {
  let updateCalls = 0;
  const result = await markDocumentChecked({
    check: { id: "check-1", user_id: "user-1", document_id: "another-document" },
    userId: "user-1",
    documentId: "document-1",
    extractedText: "verified OCR text",
    updateDocument: async () => {
      updateCalls += 1;
      return { data: { id: "document-1", status: "Completed" }, error: null };
    },
  });

  assert.equal(result.documentStatusUpdated, false);
  assert.equal(updateCalls, 0);
});

test("status-save failure does not invalidate a persisted report", async () => {
  const repository = createRepository();
  repository.updateDocumentStatus = async () => ({
    data: null,
    error: { code: "XX000", message: "document status unavailable" },
  });

  const result = await persistDocumentCheckAndDraft({ repository, ...request });

  assert.ok(result.check.id);
  assert.equal(result.documentStatusUpdated, false);
  assert.match(result.documentStatusError, /document status unavailable/);
  assert.equal(repository.checks.length, 1);
});
