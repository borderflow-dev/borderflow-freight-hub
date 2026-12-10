export function normalizeWhatsAppNumber(value) {
  if (typeof value !== "string") return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export function parseWebhookPayload(payload) {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const messages = [];

  for (const entry of entries) {
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      if (!value) continue;

      const metadata = value.metadata && typeof value.metadata === "object"
        ? value.metadata
        : {};
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const valueMessages = Array.isArray(value.messages) ? value.messages : [];

      for (const message of valueMessages) {
        messages.push({
          event_id: typeof message.id === "string" ? message.id : null,
          phone_number_id: typeof metadata.phone_number_id === "string"
            ? metadata.phone_number_id
            : null,
          sender_number: normalizeWhatsAppNumber(message.from),
          sender_name: typeof contacts[0]?.profile?.name === "string"
            ? contacts[0].profile.name
            : null,
          type: typeof message.type === "string" ? message.type : "unknown",
          text: typeof message.text?.body === "string" ? message.text.body : null,
          media: message.document ?? message.image ?? message.video ?? null,
        });
      }
    }
  }

  return messages;
}

export function parseWebhookStatuses(payload) {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const statuses = [];

  for (const entry of entries) {
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      if (!value) continue;

      const metadata = value.metadata && typeof value.metadata === "object"
        ? value.metadata
        : {};
      const valueStatuses = Array.isArray(value.statuses) ? value.statuses : [];
      for (const status of valueStatuses) {
        if (typeof status?.id !== "string" || typeof status?.status !== "string") {
          continue;
        }
        statuses.push({
          message_id: status.id,
          recipient_number: normalizeWhatsAppNumber(status.recipient_id),
          status: status.status.toLowerCase(),
          timestamp: typeof status.timestamp === "string" ? status.timestamp : null,
          phone_number_id: typeof metadata.phone_number_id === "string"
            ? metadata.phone_number_id
            : null,
          errors: Array.isArray(status.errors) ? status.errors : [],
        });
      }
    }
  }
  return statuses;
}

export function webhookEventFingerprint(payload) {
  const messages = parseWebhookPayload(payload);
  const statuses = parseWebhookStatuses(payload);
  if (!messages.length && !statuses.length) return null;
  return [
    ...messages.map(message =>
      `${message.event_id || "no-id"}:${message.sender_number || "unknown"}`
    ),
    ...statuses.map(status =>
      `status:${status.message_id}:${status.status}:${status.timestamp || "no-time"}`
    ),
  ]
    .join("|");
}

export function resolveCompanyRegistration(registrations) {
  const active = (Array.isArray(registrations) ? registrations : [])
    .filter(registration => registration?.active !== false);
  if (active.length === 0) return { type: "unknown", companyId: null };
  if (active.length !== 1) return { type: "ambiguous", companyId: null };
  return { type: "registered", companyId: active[0].company_id || null };
}

export async function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  appSecret,
  subtle = globalThis.crypto?.subtle,
}) {
  if (!appSecret) return false;
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(rawBody));
  const expected = `sha256=${Array.from(new Uint8Array(signature))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("")}`;

  const actual = signatureHeader.trim();
  if (actual.length !== expected.length) return false;

  let mismatch = 0;
  for (let index = 0; index < actual.length; index += 1) {
    mismatch |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}
