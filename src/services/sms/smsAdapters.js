const { getSmsConfigStatus } = require("./smsConfig");

/**
 * Base contract for SMS provider adapters.
 */
class SmsProviderAdapter {
  constructor(name) {
    this.name = name;
  }

  isConfigured() {
    return false;
  }

  // eslint-disable-next-line no-unused-vars
  async send({ to, message, templateId = null, metadata = {} }) {
    throw new Error(`send() not implemented for SMS adapter '${this.name}'`);
  }
}

/**
 * Default safe adapter used whenever SMS is disabled, unconfigured, or non-compliant.
 * Guarantees no actual SMS is ever dispatched.
 */
class DisabledSmsAdapter extends SmsProviderAdapter {
  constructor(configStatus = getSmsConfigStatus()) {
    super(configStatus.provider || "none");
    this.configStatus = configStatus;
  }

  isConfigured() {
    return false;
  }

  async send({ to }) {
    const missing = this.configStatus.missingRequirements || [];
    const reason =
      missing.length > 0
        ? `SMS delivery disabled. Missing: ${missing.join(", ")}`
        : "SMS delivery is disabled by configuration.";

    return {
      delivered: false,
      status: "disabled",
      provider: this.name,
      reason,
      meta: {
        recipient: to,
        missingRequirements: missing,
      },
    };
  }
}

/**
 * MSG91 SMS Provider Adapter (ready for future activation via environment config).
 * Will refuse to send unless getSmsConfigStatus() confirms credentials, sender, and compliance.
 */
class Msg91SmsAdapter extends SmsProviderAdapter {
  constructor(env = process.env) {
    super("msg91");
    this.env = env;
  }

  isConfigured() {
    const status = getSmsConfigStatus(this.env);
    return status.isReady && status.provider === "msg91";
  }

  async send({ to, message, templateId = null }) {
    const status = getSmsConfigStatus(this.env);
    if (!status.isReady || status.provider !== "msg91") {
      return new DisabledSmsAdapter(status).send({ to, message, templateId });
    }

    const authKey = (this.env.MSG91_AUTH_KEY || this.env.SMS_API_KEY || "").trim();
    const senderId = status.senderId;
    const dltEntityId = (this.env.SMS_DLT_ENTITY_ID || this.env.SMS_COMPLIANCE_ID || "").trim();
    const resolvedTemplateId = templateId || (this.env.MSG91_DEFAULT_TEMPLATE_ID || "").trim();

    try {
      const response = await fetch("https://control.msg91.com/api/v5/flow/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          authkey: authKey,
        },
        body: JSON.stringify({
          template_id: resolvedTemplateId,
          sender: senderId,
          DLT_TE_ID: resolvedTemplateId,
          entity_id: dltEntityId,
          recipients: [{ mobiles: to, message }],
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.type === "error") {
        return {
          delivered: false,
          status: "failed",
          provider: this.name,
          error: data.message || `MSG91 HTTP ${response.status}`,
          retryable: response.status >= 500 || response.status === 429,
        };
      }

      return {
        delivered: true,
        status: "sent",
        provider: this.name,
        providerMessageId: data.request_id || `msg91_${Date.now()}`,
      };
    } catch (err) {
      return {
        delivered: false,
        status: "failed",
        provider: this.name,
        error: err.message,
        retryable: true,
      };
    }
  }
}

/**
 * Mock SMS Adapter for automated tests only.
 */
class MockSmsAdapter extends SmsProviderAdapter {
  constructor({ shouldFail = false, errorMessage = "Mock SMS failure", retryable = false } = {}) {
    super("mock_sms");
    this.shouldFail = shouldFail;
    this.errorMessage = errorMessage;
    this.retryable = retryable;
    this.sentMessages = [];
  }

  isConfigured() {
    return true;
  }

  async send({ to, message, templateId = null, metadata = {} }) {
    if (this.shouldFail) {
      return {
        delivered: false,
        status: "failed",
        provider: this.name,
        error: this.errorMessage,
        retryable: this.retryable,
      };
    }

    const record = {
      to,
      message,
      templateId,
      metadata,
      providerMessageId: `mock_sms_${this.sentMessages.length + 1}`,
      sentAt: new Date().toISOString(),
    };
    this.sentMessages.push(record);

    return {
      delivered: true,
      status: "sent",
      provider: this.name,
      providerMessageId: record.providerMessageId,
    };
  }
}

module.exports = {
  SmsProviderAdapter,
  DisabledSmsAdapter,
  Msg91SmsAdapter,
  MockSmsAdapter,
};
