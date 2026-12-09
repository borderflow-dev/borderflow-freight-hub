import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeWhatsAppNumber,
  parseWebhookPayload,
  resolveCompanyRegistration,
  verifyWebhookSignature,
  webhookEventFingerprint,
} from "../supabase/functions/_shared/whatsapp-webhook.mjs";

test("normalizes WhatsApp sender numbers", () => {
  assert.equal(normalizeWhatsAppNumber("+263 77 123 4567"), "263771234567");
  assert.equal(normalizeWhatsAppNumber("12"), null);
  assert.equal(normalizeWhatsAppNumber(null), null);
});

test("parses inbound text and document webhook messages", () => {
  const payload = {
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: "phone-1" },
          contacts: [{ profile: { name: "Driver One" } }],
          messages: [
            { id: "wamid-1", from: "263771234567", type: "text", text: { body: "Check BF001" } },
            {
              id: "wamid-2",
              from: "263771234567",
              type: "document",
              document: { id: "media-1", mime_type: "application/pdf", filename: "invoice.pdf" },
            },
          ],
        },
      }],
    }],
  };

  const messages = parseWebhookPayload(payload);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, "Check BF001");
  assert.equal(messages[1].media.id, "media-1");
  assert.equal(webhookEventFingerprint(payload), "wamid-1:263771234567|wamid-2:263771234567");
});

test("verifies a valid HMAC signature and rejects tampering", async () => {
  const rawBody = JSON.stringify({ entry: [] });
  const subtle = globalThis.crypto.subtle;
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode("test-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(rawBody));
  const header = `sha256=${Array.from(new Uint8Array(signature))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("")}`;

  assert.equal(await verifyWebhookSignature({
    rawBody,
    signatureHeader: header,
    appSecret: "test-secret",
  }), true);
  assert.equal(await verifyWebhookSignature({
    rawBody: rawBody + " ",
    signatureHeader: header,
    appSecret: "test-secret",
  }), false);
  assert.equal(await verifyWebhookSignature({
    rawBody,
    signatureHeader: null,
    appSecret: "test-secret",
  }), false);
});

test("routes only uniquely registered company senders", () => {
  assert.deepEqual(resolveCompanyRegistration([]), {
    type: "unknown",
    companyId: null,
  });
  assert.deepEqual(resolveCompanyRegistration([
    { company_id: "company-a", active: true },
  ]), {
    type: "registered",
    companyId: "company-a",
  });
  assert.deepEqual(resolveCompanyRegistration([
    { company_id: "company-a", active: true },
    { company_id: "company-b", active: true },
  ]), {
    type: "ambiguous",
    companyId: null,
  });
});
