function fieldValue(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value.value ?? value.text ?? null;
  }
  return value;
}

function isAddressLike(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const streetPattern =
    /\b(?:strasse|straße|street|road|avenue|boulevard|lane|gasse|platz)\b/i;
  const postalCityPattern = /\b\d{4,6}\s+[A-ZÄÖÜ][a-zäöüß-]+\b/;
  return (streetPattern.test(text) && /\b\d+[a-z]?\b/i.test(text)) ||
    postalCityPattern.test(text);
}

function evidenceFor(value, sourceText) {
  const search = String(fieldValue(value) ?? "").trim();
  if (!search || !sourceText) return null;

  const normalizedSource = sourceText.replace(/\s+/g, " ").trim();
  const index = normalizedSource.toLocaleLowerCase().indexOf(search.toLocaleLowerCase());
  if (index < 0) return null;
  const start = Math.max(0, index - 55);
  const end = Math.min(normalizedSource.length, index + search.length + 55);
  return normalizedSource.slice(start, end).trim();
}

function attachFieldEvidence(value, sourceText) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map(item => attachFieldEvidence(item, sourceText));
  }
  if (value && typeof value === "object") {
    if (
      !Object.prototype.hasOwnProperty.call(value, "value") &&
      !Object.prototype.hasOwnProperty.call(value, "text")
    ) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          ["status", "confidence", "evidence", "evidence_status", "source_document"]
            .includes(key)
            ? item
            : attachFieldEvidence(item, sourceText),
        ]),
      );
    }
  }
  const field = value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : { value };
  const raw = field.value ?? field.text;
  if (raw === null || raw === undefined) return field;
  const evidence = evidenceFor(raw, sourceText);
  field.evidence = evidence;
  field.evidence_status = evidence ? "verified_in_ocr" : "not_established_in_ocr";
  return field;
}

export function normalizeExtractedDocumentData(input, sourceText = "") {
  const extracted = input && typeof input === "object" && !Array.isArray(input)
    ? { ...input }
    : {};

  const partyNameKeys = [
    "buyer_name",
    "buyer",
    "importer",
    "importer_name",
  ];
  for (const key of partyNameKeys) {
    const value = fieldValue(extracted[key]);
    if (!isAddressLike(value)) continue;

    const addressKey = key === "importer" || key === "importer_name"
      ? "importer_address"
      : "buyer_address";
    if (!fieldValue(extracted.buyer_address) && !fieldValue(extracted.importer_address)) {
      extracted[addressKey] = value;
    }
    for (const nameKey of partyNameKeys) {
      if (fieldValue(extracted[nameKey]) === value) extracted[nameKey] = null;
    }
  }

  return Object.fromEntries(
    Object.entries(extracted).map(([key, value]) => [
      key,
      Array.isArray(value)
        ? value.map(item => attachFieldEvidence(item, sourceText))
        : attachFieldEvidence(value, sourceText),
    ]),
  );
}

export function normalizeMissingFields({
  missingFields = [],
  extractedData = {},
  canonicalFields = [],
}) {
  const canonicalize = value => {
    const key = String(value ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const exactMatch = canonicalFields.find(field =>
      [field.key, field.label].some(alias =>
        String(alias).trim().toLowerCase().replace(/[\s-]+/g, "_") === key
      )
    );
    if (exactMatch) return exactMatch.key;
    const match = canonicalFields.find(field =>
      [field.key, field.label, ...(field.aliases || [])].some(alias =>
        String(alias).trim().toLowerCase().replace(/[\s-]+/g, "_") === key
      )
    );
    return match?.key || key;
  };

  const hasValue = field => {
    const definition = canonicalFields.find(item => item.key === field);
    if (!definition) {
      const value = fieldValue(extractedData[field]);
      return value !== null && value !== undefined && String(value).trim() !== "";
    }
    return [definition.key, ...(definition.aliases || [])].some(key => {
      const value = fieldValue(extractedData[key]);
      return value !== null && value !== undefined && String(value).trim() !== "";
    });
  };

  const unique = new Set();
  for (const item of missingFields) {
    const label = typeof item === "string"
      ? item
      : item && typeof item === "object"
        ? item.field || item.name || item.key || item.label || item.description
        : "";
    if (!label) continue;
    const canonical = canonicalize(label);
    if (canonical && !hasValue(canonical)) unique.add(canonical);
  }
  return Array.from(unique);
}
