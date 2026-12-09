function asError(error, fallback) {
  if (error instanceof Error) return error;
  if (error && typeof error.message === "string") return new Error(error.message);
  return new Error(fallback);
}

async function markDocumentChecked({
  check,
  userId,
  documentId,
  extractedText,
  status = "Completed",
  updateDocument,
}) {
  if (
    typeof check?.id !== "string" ||
    !check.id.trim() ||
    check.document_id !== documentId ||
    check.user_id !== userId
  ) {
    return {
      documentStatusUpdated: false,
      documentStatusError: "A saved check for this document could not be confirmed.",
    };
  }

  try {
    const result = await updateDocument({
      userId,
      documentId,
      extractedText,
      status,
    });
    if (result.error) {
      return {
        documentStatusUpdated: false,
        documentStatusError: asError(
          result.error,
          "The document status could not be updated.",
        ).message,
      };
    }
    if (result.data?.id !== documentId || result.data.status !== status) {
      return {
        documentStatusUpdated: false,
        documentStatusError: `Supabase did not confirm the ${status} status.`,
      };
    }
    return { documentStatusUpdated: true, documentStatusError: null };
  } catch (error) {
    return {
      documentStatusUpdated: false,
      documentStatusError: asError(
        error,
        "The document status could not be updated.",
      ).message,
    };
  }
}

async function persistDocumentCheckAndDraft({
  repository,
  userId,
  requestId,
  document,
  extractedText,
  report,
  draftExtractedData,
  draftEditedData,
}) {
  const checkRow = {
    user_id: userId,
    document_id: document.id,
    company_id: document.company_id || null,
    request_id: requestId,
    overall_status: report.overall_status,
    summary: report.summary,
    findings: report.findings,
    raw_result: report,
  };

  let checkResult = await repository.findCheck(userId, requestId);
  if (checkResult.error) throw asError(checkResult.error, "The existing report could not be verified.");
  let savedCheck = checkResult.data;
  if (savedCheck && savedCheck.document_id !== document.id) {
    throw new Error("This request ID is already associated with another document.");
  }

  if (!savedCheck) {
    checkResult = await repository.insertCheck(checkRow);
    if (checkResult.error?.code === "23505") {
      checkResult = await repository.findCheck(userId, requestId);
      if (checkResult.error) throw asError(checkResult.error, "The saved report could not be retrieved.");
      savedCheck = checkResult.data;
      if (savedCheck && savedCheck.document_id !== document.id) {
        throw new Error("This request ID is already associated with another document.");
      }
    } else if (checkResult.error) {
      throw asError(checkResult.error, "The report could not be saved.");
    } else {
      savedCheck = checkResult.data;
    }
  }

  if (
    typeof savedCheck?.id !== "string" ||
    !savedCheck.id.trim() ||
    savedCheck.document_id !== document.id ||
    savedCheck.user_id !== userId
  ) {
    throw new Error("The database did not confirm that the document-check report was saved.");
  }

  const documentStatus = await markDocumentChecked({
    check: savedCheck,
    userId,
    documentId: document.id,
    extractedText,
    status: String(report.overall_status || "").toUpperCase() === "PASS"
      ? "Completed"
      : "Needs Review",
    updateDocument: repository.updateDocumentStatus,
  });

  let savedDraft = null;
  let draftError = null;
  try {
    let draftResult = await repository.findDraft(userId, document.id);
    if (draftResult.error) throw asError(draftResult.error, "The existing draft could not be verified.");
    savedDraft = draftResult.data;

    if (!savedDraft) {
      draftResult = await repository.insertDraft({
        user_id: userId,
        shipment_ref: document.shipment_ref,
        document_ids: [document.id],
        source_document_id: document.id,
        document_type: document.document_type,
        extracted_data: draftExtractedData,
        edited_data: draftEditedData,
        review_status: "needs_review",
      });
      if (draftResult.error?.code === "23505") {
        draftResult = await repository.findDraft(userId, document.id);
        if (draftResult.error) throw asError(draftResult.error, "The saved draft could not be retrieved.");
        savedDraft = draftResult.data;
      } else if (draftResult.error) {
        throw asError(draftResult.error, "The data-entry draft could not be saved.");
      } else {
        savedDraft = draftResult.data;
      }
    }
    if (!savedDraft?.id) {
      throw new Error("The database did not confirm the saved data-entry draft.");
    }
  } catch (error) {
    draftError = asError(error, "The data-entry draft could not be saved.").message;
  }

  return {
    check: savedCheck,
    draft: savedDraft,
    draftError,
    ...documentStatus,
  };
}

export { markDocumentChecked, persistDocumentCheckAndDraft };
