import test from "node:test";
import assert from "node:assert/strict";

import {
  persistDocumentCheckAndDraft,
} from "../supabase/functions/_shared/persist-document-check.mjs";

function createRepository({ failDraftOnce = false } = {}) {
  const checks = [];
  const drafts = [];
  let shouldFailDraft = failDraftOnce;

  return {
    checks,
    drafts,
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
  };
}

const request = {
  userId: "user-1",
  requestId: "request-1",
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
});

test("a draft-save failure preserves the report and retries without duplicating it", async () => {
  const repository = createRepository({ failDraftOnce: true });
  const first = await persistDocumentCheckAndDraft({ repository, ...request });

  assert.ok(first.check.id);
  assert.equal(first.draft, null);
  assert.match(first.draftError, /draft storage unavailable/);
  assert.equal(repository.checks.length, 1);

  const retry = await persistDocumentCheckAndDraft({ repository, ...request });
  assert.equal(retry.check.id, first.check.id);
  assert.ok(retry.draft.id);
  assert.equal(repository.checks.length, 1);
  assert.equal(repository.drafts.length, 1);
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
