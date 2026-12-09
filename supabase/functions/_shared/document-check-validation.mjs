import { normalizeMissingFields } from "./document-evidence.mjs";

const FIELD_ALIASES = {
  shipment_reference: ["shipment_reference", "shipment_ref", "reference_no"],
  invoice_number: ["invoice_number", "invoice_no"],
  bill_of_lading_number: ["bill_of_lading_number", "bl_number", "bill_number"],
  declaration_number: ["declaration_number", "declaration_reference"],
  certificate_number: ["certificate_number", "certificate_no"],
  permit_number: ["permit_number", "permit_no"],
  currency: ["currency", "currency_code"],
  package_count: ["package_count", "packages", "total_packages", "cartons"],
  quantity: ["quantity", "qty"],
  gross_weight: ["gross_weight", "grossWeight"],
  net_weight: ["net_weight", "netWeight"],
  total_amount: ["total_invoice_value", "total_amount", "invoice_total"],
  subtotal: ["subtotal", "sub_total"],
  freight: ["freight", "freight_charges"],
  insurance: ["insurance"],
  taxes: ["taxes", "tax"],
  discount: ["discount"],
};

const REQUIRED_REVIEW_FIELDS = {
  invoice: ["invoice_number", "seller_name", "buyer_name", "currency", "total_amount"],
  "commercial invoice": ["invoice_number", "seller_name", "buyer_name", "currency", "total_amount"],
  "packing list": ["goods_description", "package_count"],
  "bill of lading": ["bill_of_lading_number", "shipper", "consignee"],
  "certificate of origin": ["certificate_number", "country_of_origin", "exporter", "importer"],
  "customs declaration": ["declaration_number", "exporter", "importer", "currency", "total_amount"],
  permit: ["permit_number"],
  "transport document": ["shipper", "consignee"],
  "delivery note": ["goods_description"],
};

const REPORT_FIELD_ALIASES = {
  seller_name: ["seller_name", "exporter", "exporter_name", "seller"],
  buyer_name: ["buyer_name", "importer", "importer_name", "buyer"],
  shipper: ["shipper", "shipper_name", "exporter"],
  consignee: ["consignee", "consignee_name", "importer"],
  exporter: ["exporter", "exporter_name", "seller_name"],
  importer: ["importer", "importer_name", "buyer_name"],
  goods_description: ["goods_description", "description", "items"],
  country_of_origin: ["country_of_origin", "origin_country"],
  ...FIELD_ALIASES,
};
const REPORT_FIELD_DEFINITIONS = Object.entries(REPORT_FIELD_ALIASES).map(
  ([key, aliases]) => ({ key, label: key, aliases }),
);

function unwrap(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Object.prototype.hasOwnProperty.call(value, "value")) return unwrap(value.value);
    if (Object.prototype.hasOwnProperty.call(value, "text")) return unwrap(value.text);
  }
  return value;
}

function firstValue(data, aliases) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  for (const key of aliases) {
    const raw = unwrap(data[key]);
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") return raw;
  }
  return null;
}

function firstRawValue(data, aliases) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  for (const key of aliases) {
    const raw = data[key];
    if (raw !== null && raw !== undefined && String(unwrap(raw)).trim() !== "") return raw;
  }
  return null;
}

function asText(value) {
  const raw = unwrap(value);
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string" || typeof raw === "number") return String(raw).trim();
  return "";
}

function decimalParts(coefficient, scale) {
  return { coefficient, scale };
}

function parseDecimal(input) {
  const raw = unwrap(input);
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return parseDecimal(String(raw));
  }
  if (typeof raw !== "string") return null;

  let value = raw.trim();
  if (!value) return null;
  value = value
    .replace(/^(?:[A-Z]{3}\s+)/i, "")
    .replace(/\s+(?:[A-Z]{3})$/i, "")
    .replace(/^[$€£¥]\s*/, "")
    .replace(/\s*[$€£¥]$/, "")
    .replace(/\s/g, "");

  let sign = 1n;
  if (value.startsWith("-") || value.startsWith("+")) {
    if (value[0] === "-") sign = -1n;
    value = value.slice(1);
  }
  if (!value || /[+-]/.test(value)) return null;

  let normalized = value;
  const hasComma = value.includes(",");
  const hasDot = value.includes(".");

  if (hasComma && hasDot) {
    if (/^\d{1,3}(,\d{3})+\.\d+$/.test(value)) {
      normalized = value.replace(/,/g, "");
    } else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(value)) {
      normalized = value.replace(/\./g, "").replace(",", ".");
    } else {
      return null;
    }
  } else if (hasComma) {
    if (!/^\d+,\d+$/.test(value)) return null;
    const decimalDigits = value.length - value.lastIndexOf(",") - 1;
    if (decimalDigits === 3) return null;
    normalized = value.replace(",", ".");
  } else if (hasDot) {
    if (!/^\d+\.\d+$/.test(value)) return null;
    const decimalDigits = value.length - value.lastIndexOf(".") - 1;
    if (decimalDigits === 3 && !value.startsWith("0.")) return null;
  } else if (!/^\d+$/.test(value)) {
    return null;
  }

  const [whole, fraction = ""] = normalized.split(".");
  if (!/^\d+$/.test(whole) || (fraction && !/^\d+$/.test(fraction))) return null;
  return decimalParts(sign * BigInt(whole + fraction), fraction.length);
}

function alignDecimals(left, right) {
  const scale = Math.max(left.scale, right.scale);
  return [
    left.coefficient * 10n ** BigInt(scale - left.scale),
    right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  ];
}

function decimalsEqual(left, right) {
  if (!left || !right) return false;
  const [a, b] = alignDecimals(left, right);
  return a === b;
}

function multiplyDecimals(left, right) {
  return decimalParts(
    left.coefficient * right.coefficient,
    left.scale + right.scale,
  );
}

function addDecimals(values) {
  if (!values.length) return null;
  const scale = Math.max(...values.map(value => value.scale));
  const coefficient = values.reduce(
    (total, value) =>
      total + value.coefficient * 10n ** BigInt(scale - value.scale),
    0n,
  );
  return decimalParts(coefficient, scale);
}

function finding(code, severity, message, metadata = {}) {
  return { code, severity, message, ...metadata };
}

function getItemValue(item, names) {
  return firstValue(item, names);
}

function normalizeUnit(value) {
  const unit = asText(value).toLowerCase().replace(/\s+/g, "");
  const aliases = {
    kg: "kg",
    kgs: "kg",
    kilogram: "kg",
    kilograms: "kg",
    g: "g",
    gram: "g",
    grams: "g",
    lb: "lb",
    lbs: "lb",
    pound: "lb",
    pounds: "lb",
    t: "t",
    ton: "t",
    tons: "t",
    tonne: "t",
    tonnes: "t",
  };
  return aliases[unit] || unit;
}

function weightValue(value, explicitUnit) {
  let numberValue = value;
  let unitValue = explicitUnit;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    numberValue = value.value ?? value.weight ?? value.text;
    unitValue = value.unit ?? value.unit_of_measure ?? explicitUnit;
  }
  if (typeof numberValue === "string" && !unitValue) {
    const match = numberValue.trim().match(/^(.+?)\s*([a-zA-Z]+)$/);
    if (match) {
      numberValue = match[1];
      unitValue = match[2];
    }
  }
  return {
    number: parseDecimal(numberValue),
    unit: normalizeUnit(unitValue),
  };
}

function normalizeReference(value) {
  return asText(value).toUpperCase().replace(/\s+/g, " ").trim();
}

function normalizeCurrency(value) {
  return asText(value).toUpperCase();
}

function compareScalarAcrossDocuments(documents, field, aliases, parser, normalize) {
  const values = documents
    .map(document => ({
      document,
      value: firstValue(document.extracted_data, aliases),
    }))
    .filter(entry => entry.value !== null);
  if (values.length < 2) return [];

  const parsed = values.map(entry => ({
    ...entry,
    normalized: normalize ? normalize(entry.value) : parser(entry.value),
  }));
  if (parsed.some(entry => entry.normalized === null || entry.normalized === "")) {
    return [finding(
      "cross_document_value_unclear",
      "NEEDS HUMAN REVIEW",
      `The ${field.replace(/_/g, " ")} values could not be compared reliably.`,
      { field },
    )];
  }

  const first = parsed[0].normalized;
  if (parsed.some(entry => {
    if (typeof first === "object") return !decimalsEqual(first, entry.normalized);
    return first !== entry.normalized;
  })) {
    return [finding(
      `cross_document_${field}_mismatch`,
      "ERROR",
      `The ${field.replace(/_/g, " ")} differs across documents.`,
      {
        field,
        values: parsed.map(entry => ({
          document_id: entry.document.id,
          document_type: entry.document.document_type,
          value: asText(entry.value),
        })),
      },
    )];
  }
  return [];
}

function compareWeightsAcrossDocuments(documents, field, aliases) {
  const values = documents
    .map(document => ({
      document,
      value: firstRawValue(document.extracted_data, aliases),
      unit: firstValue(document.extracted_data, ["weight_unit", "weight_unit_of_measure"]),
    }))
    .filter(entry => entry.value !== null);
  if (values.length < 2) return [];

  const parsed = values.map(entry => ({
    ...entry,
    normalized: weightValue(entry.value, entry.unit),
  }));
  if (parsed.some(entry => !entry.normalized.number || !entry.normalized.unit)) {
    return [finding(
      "cross_document_weight_unclear",
      "NEEDS HUMAN REVIEW",
      `The ${field.replace(/_/g, " ")} values have missing or unclear units and were not compared.`,
      { field },
    )];
  }
  const first = parsed[0].normalized;
  if (parsed.some(entry => entry.normalized.unit !== first.unit)) {
    return [finding(
      "cross_document_weight_units_differ",
      "NEEDS HUMAN REVIEW",
      `The ${field.replace(/_/g, " ")} uses different units across documents; no unit conversion was applied.`,
      {
        field,
        values: parsed.map(entry => ({
          document_id: entry.document.id,
          document_type: entry.document.document_type,
          value: asText(entry.value),
          unit: entry.normalized.unit,
        })),
      },
    )];
  }
  if (parsed.some(entry => !decimalsEqual(entry.normalized.number, first.number))) {
    return [finding(
      `cross_document_${field}_mismatch`,
      "ERROR",
      `The ${field.replace(/_/g, " ")} differs across documents; no unit conversion was applied.`,
      {
        field,
        values: parsed.map(entry => ({
          document_id: entry.document.id,
          document_type: entry.document.document_type,
          value: asText(entry.value),
          unit: entry.normalized.unit,
        })),
      },
    )];
  }
  return [];
}

function compareQuantitiesAcrossDocuments(documents) {
  const values = documents
    .map(document => ({
      document,
      value: firstRawValue(document.extracted_data, FIELD_ALIASES.quantity),
      unit: firstValue(document.extracted_data, ["unit_of_measure", "unit", "uom"]),
    }))
    .filter(entry => entry.value !== null);
  if (values.length < 2) return [];

  const parsed = values.map(entry => ({
    ...entry,
    normalized: weightValue(entry.value, entry.unit),
  }));
  if (parsed.some(entry => !entry.normalized.number || !entry.normalized.unit)) {
    return [finding(
      "cross_document_quantity_unclear",
      "NEEDS HUMAN REVIEW",
      "Top-level quantities have missing or unclear units and were not compared.",
      { field: "quantity" },
    )];
  }
  const first = parsed[0].normalized;
  if (parsed.some(entry => entry.normalized.unit !== first.unit)) {
    return [finding(
      "cross_document_quantity_units_differ",
      "NEEDS HUMAN REVIEW",
      "Top-level quantity units differ; no unit conversion was applied.",
      { field: "quantity" },
    )];
  }
  if (parsed.some(entry => !decimalsEqual(entry.normalized.number, first.number))) {
    return [finding(
      "cross_document_quantity_mismatch",
      "ERROR",
      "Top-level quantity differs across documents.",
      {
        field: "quantity",
        values: parsed.map(entry => ({
          document_id: entry.document.id,
          document_type: entry.document.document_type,
          value: asText(entry.value),
          unit: entry.normalized.unit,
        })),
      },
    )];
  }
  return [];
}

function compareItemQuantities(documents) {
  const findings = [];
  for (let leftIndex = 0; leftIndex < documents.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < documents.length; rightIndex += 1) {
      const left = documents[leftIndex];
      const right = documents[rightIndex];
      const leftItems = Array.isArray(left.extracted_data?.items) ? left.extracted_data.items : [];
      const rightItems = Array.isArray(right.extracted_data?.items) ? right.extracted_data.items : [];

      for (const leftItem of leftItems) {
        const leftDescription = normalizeReference(getItemValue(leftItem, [
          "description", "goods_description", "item_description",
        ]));
        if (!leftDescription) continue;

        const matches = rightItems.filter(item =>
          normalizeReference(getItemValue(item, [
            "description", "goods_description", "item_description",
          ])) === leftDescription
        );
        if (matches.length !== 1) continue;

        const leftQuantity = parseDecimal(getItemValue(leftItem, FIELD_ALIASES.quantity));
        const rightQuantity = parseDecimal(getItemValue(matches[0], FIELD_ALIASES.quantity));
        if (!leftQuantity || !rightQuantity) {
          if (
            getItemValue(leftItem, FIELD_ALIASES.quantity) !== null ||
            getItemValue(matches[0], FIELD_ALIASES.quantity) !== null
          ) {
            findings.push(finding(
              "item_quantity_unclear",
              "NEEDS HUMAN REVIEW",
              `Quantity for "${leftDescription}" could not be compared reliably.`,
              { field: "quantity", description: leftDescription },
            ));
          }
          continue;
        }

        const leftUnit = normalizeUnit(getItemValue(leftItem, ["unit", "unit_of_measure", "uom"]));
        const rightUnit = normalizeUnit(getItemValue(matches[0], ["unit", "unit_of_measure", "uom"]));
        if (!leftUnit || !rightUnit) {
          findings.push(finding(
            "item_quantity_unit_missing",
            "NEEDS HUMAN REVIEW",
            `Quantity units for "${leftDescription}" are missing; the values were not compared.`,
            { field: "quantity", description: leftDescription },
          ));
          continue;
        }
        if (leftUnit !== rightUnit || !decimalsEqual(leftQuantity, rightQuantity)) {
          findings.push(finding(
            "item_quantity_mismatch",
            "ERROR",
            `Quantity or unit for "${leftDescription}" differs across documents.`,
            {
              field: "quantity",
              description: leftDescription,
              values: [
                { document_id: left.id, quantity: asText(getItemValue(leftItem, FIELD_ALIASES.quantity)), unit: leftUnit },
                { document_id: right.id, quantity: asText(getItemValue(matches[0], FIELD_ALIASES.quantity)), unit: rightUnit },
              ],
            },
          ));
        }
      }
    }
  }
  return findings;
}

function compareShipmentDocuments(documents) {
  const findings = [];
  const referenceFields = [
    ["shipment_reference", FIELD_ALIASES.shipment_reference],
    ["invoice_number", FIELD_ALIASES.invoice_number],
    ["bill_of_lading_number", FIELD_ALIASES.bill_of_lading_number],
    ["declaration_number", FIELD_ALIASES.declaration_number],
    ["certificate_number", FIELD_ALIASES.certificate_number],
    ["permit_number", FIELD_ALIASES.permit_number],
  ];
  for (const [field, aliases] of referenceFields) {
    findings.push(...compareScalarAcrossDocuments(
      documents,
      field,
      aliases,
      null,
      normalizeReference,
    ));
  }
  findings.push(...compareScalarAcrossDocuments(
    documents, "currency", FIELD_ALIASES.currency, null, normalizeCurrency,
  ));
  findings.push(...compareScalarAcrossDocuments(
    documents, "package_count", FIELD_ALIASES.package_count, parseDecimal,
  ));
  findings.push(...compareWeightsAcrossDocuments(
    documents, "gross_weight", FIELD_ALIASES.gross_weight,
  ));
  findings.push(...compareWeightsAcrossDocuments(
    documents, "net_weight", FIELD_ALIASES.net_weight,
  ));
  findings.push(...compareQuantitiesAcrossDocuments(documents));
  const amounts = documents.filter(document =>
    firstValue(document.extracted_data, FIELD_ALIASES.total_amount) !== null
  );
  if (amounts.length > 1) {
    const currencies = amounts.map(document =>
      normalizeCurrency(firstValue(document.extracted_data, FIELD_ALIASES.currency))
    );
    if (currencies.some(currency => !currency) || currencies.some(currency => currency !== currencies[0])) {
      findings.push(finding(
        "cross_document_amount_not_comparable",
        "NEEDS HUMAN REVIEW",
        "Invoice values were not compared because currencies were missing or differed; no currency conversion was applied.",
        { field: "total_amount" },
      ));
    } else {
      findings.push(...compareScalarAcrossDocuments(
        amounts, "total_amount", FIELD_ALIASES.total_amount, parseDecimal,
      ));
    }
  }
  findings.push(...compareItemQuantities(documents));
  return findings;
}

function checkInvoiceArithmetic(extractedData) {
  const findings = [];
  const items = Array.isArray(extractedData?.items) ? extractedData.items : [];
  let completeLineTotals = items.length > 0;
  const lineTotals = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    const quantity = parseDecimal(getItemValue(item, FIELD_ALIASES.quantity));
    const unitPrice = parseDecimal(getItemValue(item, [
      "unit_value", "unit_price", "unitPrice", "price_per_unit",
    ]));
    const lineTotalValue = getItemValue(item, [
      "line_value", "line_amount", "line_total", "total_price",
    ]);
    const lineTotal = parseDecimal(lineTotalValue);

    if (lineTotalValue !== null) {
      if (lineTotal) lineTotals.push(lineTotal);
      else completeLineTotals = false;
    } else {
      completeLineTotals = false;
    }

    if (quantity && unitPrice && lineTotal) {
      if (!decimalsEqual(multiplyDecimals(quantity, unitPrice), lineTotal)) {
        findings.push(finding(
          "invoice_line_arithmetic_mismatch",
          "ERROR",
          `Invoice line ${index + 1} quantity multiplied by unit price does not equal its line total.`,
          { line: index + 1 },
        ));
      }
    } else if (quantity || unitPrice || lineTotalValue !== null) {
      findings.push(finding(
        "invoice_line_arithmetic_unclear",
        "NEEDS HUMAN REVIEW",
        `Invoice line ${index + 1} does not contain clearly interpretable quantity, unit price, and line total values.`,
        { line: index + 1 },
      ));
    }
  }

  const subtotalValue = firstValue(extractedData, FIELD_ALIASES.subtotal);
  const subtotal = parseDecimal(subtotalValue);
  if (items.length && completeLineTotals && subtotalValue !== null && subtotal) {
    if (!decimalsEqual(addDecimals(lineTotals), subtotal)) {
      findings.push(finding(
        "invoice_subtotal_mismatch",
        "ERROR",
        "The sum of invoice line totals does not equal the stated subtotal.",
      ));
    }
  } else if (subtotalValue !== null && !subtotal) {
    findings.push(finding(
      "invoice_subtotal_unclear",
      "NEEDS HUMAN REVIEW",
      "The stated invoice subtotal could not be interpreted reliably.",
    ));
  }

  const totalValue = firstValue(extractedData, FIELD_ALIASES.total_amount);
  const total = parseDecimal(totalValue);
  const componentValues = [
    firstValue(extractedData, FIELD_ALIASES.subtotal),
    firstValue(extractedData, FIELD_ALIASES.freight),
    firstValue(extractedData, FIELD_ALIASES.insurance),
    firstValue(extractedData, FIELD_ALIASES.taxes),
    firstValue(extractedData, FIELD_ALIASES.discount),
  ];
  if (componentValues.every(value => value !== null) && totalValue !== null) {
    const components = componentValues.map(parseDecimal);
    if (components.every(Boolean) && total) {
      const calculated = addDecimals([
        components[0],
        components[1],
        components[2],
        components[3],
        decimalParts(-components[4].coefficient, components[4].scale),
      ]);
      if (!decimalsEqual(calculated, total)) {
        findings.push(finding(
          "invoice_total_mismatch",
          "ERROR",
          "Subtotal plus stated charges and taxes, less the stated discount, does not equal the invoice total.",
        ));
      }
    } else {
      findings.push(finding(
        "invoice_total_arithmetic_unclear",
        "NEEDS HUMAN REVIEW",
        "The invoice total components could not all be interpreted reliably.",
      ));
    }
  }

  if (items.length === 0 && totalValue !== null && subtotalValue === null) {
    findings.push(finding(
      "invoice_arithmetic_not_verifiable",
      "NEEDS HUMAN REVIEW",
      "No line totals or complete charge breakdown were available to independently verify the invoice total.",
    ));
  }
  return findings;
}

function requiredFieldsForDocumentType(documentType) {
  const type = asText(documentType).toLowerCase().replace(/[_-]+/g, " ");
  return REQUIRED_REVIEW_FIELDS[type] || [];
}

function isPresent(data, field) {
  const aliases = REPORT_FIELD_ALIASES[field] || [field];
  const value = firstValue(data, aliases);
  return Array.isArray(value) ? value.length > 0 : value !== null;
}

function calculateOutcome(findings) {
  if (findings.some(item => item.severity === "ERROR")) return "ERROR";
  if (findings.some(item => item.severity === "NEEDS HUMAN REVIEW")) {
    return "NEEDS HUMAN REVIEW";
  }
  if (findings.some(item => item.severity === "WARNING")) return "WARNING";
  return "PASS";
}

function buildDeterministicReport(rawReport, currentDocument, relatedDocuments, duplicateDocuments) {
  const extractedData = rawReport?.extracted_data && typeof rawReport.extracted_data === "object"
    ? rawReport.extracted_data
    : {};
  const documents = [
    {
      id: currentDocument.id,
      document_type: currentDocument.document_type,
      extracted_data: extractedData,
    },
    ...relatedDocuments.filter(document =>
      document && document.extracted_data && typeof document.extracted_data === "object"
    ),
  ];
  const findings = [];

  if (String(currentDocument.document_type || "").toLowerCase().includes("invoice")) {
    findings.push(...checkInvoiceArithmetic(extractedData));
  }
  if (relatedDocuments.length) findings.push(...compareShipmentDocuments(documents));

  const missing = [];
  for (const field of requiredFieldsForDocumentType(currentDocument.document_type)) {
    if (!isPresent(extractedData, field)) missing.push(field);
  }
  const normalizedMissing = normalizeMissingFields({
    missingFields: [
      ...missing,
      ...(Array.isArray(rawReport?.missing_fields) ? rawReport.missing_fields : []),
    ],
    extractedData,
    canonicalFields: REPORT_FIELD_DEFINITIONS,
  });
  if (normalizedMissing.length) {
    findings.push(finding(
      "document_fields_missing",
      "NEEDS HUMAN REVIEW",
      `Review fields not extracted or supplied: ${normalizedMissing.join(", ")}.`,
      { fields: normalizedMissing },
    ));
  }

  if (relatedDocuments.some(document => !document.extracted_data)) {
    findings.push(finding(
      "related_document_unchecked",
      "NEEDS HUMAN REVIEW",
      "At least one related shipment document has no saved structured extraction to compare.",
    ));
  }
  if (duplicateDocuments.length) {
    findings.push(finding(
      "duplicate_file_detected",
      "WARNING",
      "An identical file was uploaded previously. The upload was retained; review the earlier record before continuing.",
      {
        documents: duplicateDocuments.map(document => ({
          id: document.id,
          file_name: document.file_name,
          document_type: document.document_type,
          created_at: document.created_at,
        })),
      },
    ));
  }

  const aiFindings = [
    ...(Array.isArray(rawReport?.findings) ? rawReport.findings : []),
    ...(Array.isArray(rawReport?.warnings) ? rawReport.warnings : []),
  ];
  for (const item of aiFindings) {
    const description = typeof item === "string"
      ? item
      : item && typeof item === "object"
        ? item.description || item.message
        : "";
    if (typeof description === "string" && description.trim()) {
      findings.push(finding(
        "ai_observation",
        "NEEDS HUMAN REVIEW",
        description.trim(),
        { source: "AI observation; verify against the document." },
      ));
    }
  }

  const outcome = calculateOutcome(findings);
  const deterministicSummary = {
    ERROR: "Deterministic checks found one or more inconsistencies that require correction.",
    WARNING: "A possible duplicate or review warning was identified; check the findings.",
    "NEEDS HUMAN REVIEW": "Some information is missing or could not be compared reliably; human review is required.",
    PASS: "No deterministic inconsistencies were identified in the information available.",
  }[outcome];
  const consistencyChecks = findings
    .filter(item => item.code !== "ai_observation")
    .map(item => ({
      status: item.severity,
      title: item.code.replace(/_/g, " "),
      description: item.message,
    }));
  return {
    ...rawReport,
    extracted_data: extractedData,
    summary: deterministicSummary,
    findings,
    consistency_checks: consistencyChecks,
    missing_fields: normalizedMissing,
    missing_field_count: normalizedMissing.length,
    overall_status: outcome,
    human_review_required: true,
    deterministic_checks: {
      invoice_arithmetic: String(currentDocument.document_type || "").toLowerCase().includes("invoice")
        ? "completed where values were unambiguous"
        : "not applicable",
      related_documents_compared: relatedDocuments.length,
      duplicate_files_found: duplicateDocuments.length,
    },
  };
}

async function sha256Hex(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export {
  buildDeterministicReport,
  checkInvoiceArithmetic,
  compareShipmentDocuments,
  parseDecimal,
  sha256Hex,
};
