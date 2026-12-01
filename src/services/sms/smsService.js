const { getSmsConfigStatus } = require("./smsConfig");
const { DisabledSmsAdapter, Msg91SmsAdapter } = require("./smsAdapters");

class SmsService {
  constructor() {
    this.providers = new Map();
    this.overrideAdapter = null;

    // Register built-in provider adapters (inactive until env config & compliance are ready)
    this.registerProvider("msg91", (env) => new Msg91SmsAdapter(env));
  }

  /**
   * Register a new SMS provider adapter factory without touching the core queue engine.
   */
  registerProvider(name, factoryFn) {
    if (!name || typeof factoryFn !== "function") {
      throw new Error("Provider name and factory function are required");
    }
    this.providers.set(String(name).toLowerCase(), factoryFn);
  }

  /**
   * Override adapter (intended for automated tests using MockSmsAdapter).
   */
  setAdapter(adapter) {
    this.overrideAdapter = adapter || null;
  }

  getConfigStatus(env = process.env) {
    return getSmsConfigStatus(env);
  }

  resolveAdapter(env = process.env) {
    if (this.overrideAdapter) {
      return this.overrideAdapter;
    }

    const status = this.getConfigStatus(env);
    if (!status.isReady) {
      return new DisabledSmsAdapter(status);
    }

    const factory = this.providers.get(status.provider);
    if (!factory) {
      return new DisabledSmsAdapter({
        ...status,
        isReady: false,
        missingRequirements: [
          ...status.missingRequirements,
          `registered adapter for provider '${status.provider}'`,
        ],
      });
    }

    const adapter = factory(env);
    if (!adapter || !adapter.isConfigured()) {
      return new DisabledSmsAdapter(status);
    }

    return adapter;
  }

  async sendSMS({ to, message, templateId = null, metadata = {} }) {
    if (!to || !message) {
      return {
        delivered: false,
        status: "failed",
        provider: "none",
        error: "Recipient phone number and message are required",
        retryable: false,
      };
    }

    const adapter = this.resolveAdapter();
    return adapter.send({ to, message, templateId, metadata });
  }

  /**
   * Creates a channel handler for the notificationQueue engine.
   */
  createQueueHandler(customAdapter = null) {
    return async (job) => {
      const payload = job.payload || {};
      const message = payload.message || payload.body || payload.content;
      const templateId = payload.templateId || null;

      if (customAdapter) {
        return customAdapter.send({
          to: job.recipient,
          message,
          templateId,
          metadata: { jobId: job.id, type: job.type, gymId: job.gym_id, memberId: job.member_id },
        });
      }

      return this.sendSMS({
        to: job.recipient,
        message,
        templateId,
        metadata: { jobId: job.id, type: job.type, gymId: job.gym_id, memberId: job.member_id },
      });
    };
  }
}

module.exports = new SmsService();
module.exports.SmsService = SmsService;
