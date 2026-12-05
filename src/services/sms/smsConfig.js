/**
 * Evaluates SMS provider configuration, credentials, sender setup, and compliance readiness.
 * Does NOT assume any SMS provider is configured by default.
 * SMS remains disabled unless explicitly enabled AND all required settings are present.
 */
function getSmsConfigStatus(env = process.env) {
  const enabled = String(env.SMS_ENABLED || "").toLowerCase() === "true";
  const rawProvider = (env.SMS_PROVIDER || "").trim().toLowerCase();
  const provider = rawProvider || null;

  const senderId = (
    env.SMS_SENDER_ID ||
    env.MSG91_SENDER_ID ||
    env.TWILIO_FROM_NUMBER ||
    ""
  ).trim();

  let hasCredentials = false;
  if (provider === "msg91") {
    hasCredentials = Boolean((env.MSG91_AUTH_KEY || env.SMS_API_KEY || "").trim());
  } else if (provider === "twilio") {
    hasCredentials = Boolean(
      (env.TWILIO_ACCOUNT_SID || "").trim() && (env.TWILIO_AUTH_TOKEN || "").trim()
    );
  } else if (provider) {
    // Generic / custom provider credential check
    hasCredentials = Boolean((env.SMS_API_KEY || "").trim() && (env.SMS_API_URL || "").trim());
  }

  const hasSenderConfig = Boolean(senderId);

  const complianceApproved = String(env.SMS_COMPLIANCE_APPROVED || "").toLowerCase() === "true";
  const complianceId = (env.SMS_DLT_ENTITY_ID || env.SMS_COMPLIANCE_ID || "").trim();
  const hasComplianceConfig = complianceApproved && Boolean(complianceId);

  const missingRequirements = [];
  if (!enabled) missingRequirements.push("SMS_ENABLED=true");
  if (!provider) missingRequirements.push("SMS_PROVIDER");
  if (!hasCredentials) missingRequirements.push("provider credentials");
  if (!hasSenderConfig) missingRequirements.push("sender configuration (SMS_SENDER_ID / provider sender)");
  if (!complianceApproved) missingRequirements.push("SMS_COMPLIANCE_APPROVED=true");
  if (!complianceId) missingRequirements.push("compliance identifier (SMS_DLT_ENTITY_ID / SMS_COMPLIANCE_ID)");

  const isReady =
    enabled &&
    Boolean(provider) &&
    hasCredentials &&
    hasSenderConfig &&
    hasComplianceConfig;

  return {
    enabled,
    provider,
    senderId: senderId || null,
    hasCredentials,
    hasSenderConfig,
    hasComplianceConfig,
    isReady,
    missingRequirements,
  };
}

module.exports = {
  getSmsConfigStatus,
};
