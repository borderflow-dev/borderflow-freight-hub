import test from "node:test";
import assert from "node:assert/strict";
import {
  findVerifiedMetaPhoneNumber,
  inspectWhatsAppConfiguration,
  isWhatsAppAdministrator,
  isVerifiedMetaPhoneNumber,
} from "../supabase/functions/_shared/whatsapp-connection.mjs";

test("WhatsApp configuration reports API, webhook and processing readiness without secrets", () => {
  assert.deepEqual(inspectWhatsAppConfiguration({}), {
    apiCredentialsConfigured: false,
    webhookCredentialsConfigured: false,
    processingCredentialsConfigured: false,
  });

  const partial = inspectWhatsAppConfiguration({
    accessToken: "token",
    phoneNumberId: "123",
  });
  assert.equal(partial.apiCredentialsConfigured, false);

  const configured = inspectWhatsAppConfiguration({
    accessToken: "token",
    phoneNumberId: "123",
    businessAccountId: "456",
    appSecret: "secret",
    verifyToken: "verify",
    groqApiKey: "groq",
    internalSecret: "internal",
  });
  assert.equal(configured.apiCredentialsConfigured, true);
  assert.equal(configured.webhookCredentialsConfigured, true);
  assert.equal(configured.processingCredentialsConfigured, true);
  assert.equal(JSON.stringify(configured).includes("token"), false);
});

test("Meta API verification requires the response ID to match the configured phone number", () => {
  assert.equal(isVerifiedMetaPhoneNumber({ id: "123" }, "123"), true);
  assert.equal(isVerifiedMetaPhoneNumber({ id: "456" }, "123"), false);
  assert.equal(isVerifiedMetaPhoneNumber({ error: "invalid" }, "123"), false);
  assert.equal(
    findVerifiedMetaPhoneNumber({ data: [{ id: "456" }, { id: "123" }] }, "123").id,
    "123",
  );
  assert.equal(findVerifiedMetaPhoneNumber({ data: [] }, "123"), null);
});

test("WhatsApp setup access is limited to administrator roles", () => {
  assert.equal(isWhatsAppAdministrator("owner_admin"), true);
  assert.equal(isWhatsAppAdministrator("administrator"), true);
  assert.equal(isWhatsAppAdministrator("clearing_agent"), false);
});
