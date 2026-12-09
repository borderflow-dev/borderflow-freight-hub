(function (root) {
  function hasPersistedReport(data, documentId) {
    const report = data?.report ?? data?.result;
    const check = data?.check;
    const persistedCheckMatches =
      typeof check?.id === "string" &&
      check.id.trim().length > 0 &&
      typeof documentId === "string" &&
      documentId.trim().length > 0 &&
      check.document_id === documentId;

    return Boolean(
      data?.success === true &&
      (data.report_saved === undefined || data.report_saved === true) &&
      persistedCheckMatches &&
      report &&
      typeof report === "object" &&
      !Array.isArray(report)
    );
  }

  const api = Object.freeze({ hasPersistedReport });
  root.BorderFlowDocumentCheckResponse = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(globalThis);
