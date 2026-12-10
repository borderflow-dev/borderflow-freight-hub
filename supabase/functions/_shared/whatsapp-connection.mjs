export function inspectWhatsAppConfiguration({
  accessToken,
  phoneNumberId,
  businessAccountId,
  appSecret,
  verifyToken,
  groqApiKey,
  internalSecret,
}) {
  return {
    apiCredentialsConfigured: Boolean(
      accessToken && phoneNumberId && businessAccountId,
    ),
    webhookCredentialsConfigured: Boolean(appSecret && verifyToken),
    processingCredentialsConfigured: Boolean(groqApiKey && internalSecret),
  };
}

export function isVerifiedMetaPhoneNumber(response, configuredPhoneNumberId) {
  return Boolean(
    response &&
    typeof response === "object" &&
    !Array.isArray(response) &&
    typeof response.id === "string" &&
    response.id === configuredPhoneNumberId,
  );
}

export function findVerifiedMetaPhoneNumber(response, configuredPhoneNumberId) {
  if (!response || !Array.isArray(response.data)) return null;
  return response.data.find(phone =>
    isVerifiedMetaPhoneNumber(phone, configuredPhoneNumberId)
  ) || null;
}

export function isWhatsAppAdministrator(role) {
  return ["owner", "owner_admin", "admin", "administrator"].includes(
    String(role || "").toLowerCase(),
  );
}
