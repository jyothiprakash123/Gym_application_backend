const test = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");

const { NotificationQueue, InMemoryQueueStore } = require("../src/services/notificationQueue");
const { EmailService } = require("../src/services/emailService");
const {
  SmsService,
  getSmsConfigStatus,
  MockSmsAdapter,
  SmsProviderAdapter,
} = require("../src/services/sms");

test("Email queue processes broadcast and transactional emails via EmailService", async () => {
  const queue = new NotificationQueue(new InMemoryQueueStore());
  const emailService = new EmailService();
  // Use simulated nodemailer jsonTransport so tests run offline without external SMTP
  emailService.setTransporter(nodemailer.createTransport({ jsonTransport: true }), false);

  const deliveredMessageIds = [];
  queue.registerHandler(
    "email",
    emailService.createQueueHandler({
      onBroadcastDelivered: async (messageId) => {
        deliveredMessageIds.push(messageId);
      },
    })
  );

  const broadcastJob = await queue.enqueue({
    channel: "email",
    type: "BROADCAST_NOTICE",
    gymId: "gym-1",
    memberId: "mem-1",
    recipient: "member@example.com",
    payload: {
      messageId: "msg-123",
      title: "Holiday Hours",
      content: "Gym opens at 8 AM tomorrow.",
      category: "Closure / Holiday",
      priority: "Normal",
      gymName: "FlexAura Test Gym",
      branchName: "Main Branch",
      memberName: "Alex",
    },
  });

  // Must start as 'queued', never 'sent' on enqueue
  assert.equal(broadcastJob.status, "queued");

  const welcomeJob = await queue.enqueue({
    channel: "email",
    type: "MEMBER_ADDED",
    gymId: "gym-1",
    memberId: "mem-1",
    recipient: "alex@example.com",
    payload: {
      title: "Welcome to FlexAura",
      subject: "Welcome to FlexAura!",
      memberName: "Alex",
      gymName: "FlexAura Test Gym",
      body: "Your membership is active.",
    },
  });

  const summary = await queue.processPending({ channel: "email" });
  assert.equal(summary.processed, 2);
  assert.equal(summary.sent, 2);
  assert.equal(summary.failed, 0);

  const updatedBroadcast = await queue.getJobById(broadcastJob.id);
  const updatedWelcome = await queue.getJobById(welcomeJob.id);

  assert.equal(updatedBroadcast.status, "sent");
  assert.ok(updatedBroadcast.provider_message_id);
  assert.ok(updatedBroadcast.sent_at);
  assert.deepEqual(deliveredMessageIds, ["msg-123"]);

  assert.equal(updatedWelcome.status, "sent");
  assert.ok(updatedWelcome.provider_message_id);
});

test("Email queue retries failed deliveries and marks failed after maxAttempts", async () => {
  const queue = new NotificationQueue(new InMemoryQueueStore());
  const emailService = new EmailService();
  emailService.setTransporter(
    {
      sendMail: async () => {
        throw new Error("SMTP connection timeout");
      },
    },
    true
  );

  queue.registerHandler("email", emailService.createQueueHandler());

  const job = await queue.enqueue({
    channel: "email",
    type: "MEMBER_ADDED",
    recipient: "fail@example.com",
    maxAttempts: 2,
    payload: { title: "Test", body: "Hello" },
  });

  // Attempt 1 -> rescheduled
  const firstRun = await queue.processPending({ channel: "email" });
  assert.equal(firstRun.rescheduled, 1);
  let stored = await queue.getJobById(job.id);
  assert.equal(stored.status, "queued");
  assert.equal(stored.attempts, 1);

  // Force next_attempt_at to now for immediate second attempt in test
  stored.next_attempt_at = new Date(Date.now() - 1000);
  queue.store.jobs.set(job.id, stored);

  // Attempt 2 -> exhausted maxAttempts -> failed
  const secondRun = await queue.processPending({ channel: "email" });
  assert.equal(secondRun.failed, 1);
  stored = await queue.getJobById(job.id);
  assert.equal(stored.status, "failed");
  assert.match(stored.last_error, /SMTP connection timeout/);
});

test("SMS remains disabled unless enabled, provider, credentials, sender, and compliance are all configured", async () => {
  // 1. Empty env
  const emptyStatus = getSmsConfigStatus({});
  assert.equal(emptyStatus.isReady, false);
  assert.equal(emptyStatus.enabled, false);
  assert.equal(emptyStatus.provider, null);

  // 2. Enabled + provider + credentials + sender, but missing compliance
  const noComplianceStatus = getSmsConfigStatus({
    SMS_ENABLED: "true",
    SMS_PROVIDER: "msg91",
    MSG91_AUTH_KEY: "secret_key",
    SMS_SENDER_ID: "FLZORA",
  });
  assert.equal(noComplianceStatus.isReady, false);
  assert.equal(noComplianceStatus.hasComplianceConfig, false);

  // 3. All required settings present
  const readyStatus = getSmsConfigStatus({
    SMS_ENABLED: "true",
    SMS_PROVIDER: "msg91",
    MSG91_AUTH_KEY: "secret_key",
    SMS_SENDER_ID: "FLZORA",
    SMS_COMPLIANCE_APPROVED: "true",
    SMS_DLT_ENTITY_ID: "1234567890",
  });
  assert.equal(readyStatus.isReady, true);

  // 4. SmsService with default unconfigured env never sends SMS
  const smsService = new SmsService();
  const result = await smsService.sendSMS({
    to: "+919876543210",
    message: "Test SMS",
  });
  assert.equal(result.delivered, false);
  assert.equal(result.status, "disabled");
});

test("Queue supports Email and SMS independently and never marks SMS sent on enqueue", async () => {
  const queue = new NotificationQueue(new InMemoryQueueStore());
  const emailService = new EmailService();
  emailService.setTransporter(nodemailer.createTransport({ jsonTransport: true }), false);

  const smsService = new SmsService(); // No mock override -> disabled by default

  queue.registerHandler("email", emailService.createQueueHandler());
  queue.registerHandler("sms", smsService.createQueueHandler());

  const emailJob = await queue.enqueue({
    channel: "email",
    type: "MEMBER_ADDED",
    recipient: "member@example.com",
    payload: { title: "Welcome", body: "Welcome aboard" },
  });

  const smsJob = await queue.enqueue({
    channel: "sms",
    type: "MEMBER_ADDED",
    recipient: "+919876543210",
    payload: { message: "Welcome aboard" },
  });

  // Requirement 8: Neither is marked sent upon enqueue
  assert.equal(emailJob.status, "queued");
  assert.equal(smsJob.status, "queued");

  // Process ONLY email channel
  const emailSummary = await queue.processPending({ channel: "email" });
  assert.equal(emailSummary.sent, 1);

  assert.equal((await queue.getJobById(emailJob.id)).status, "sent");
  // SMS job must still be queued (independent channels)
  assert.equal((await queue.getJobById(smsJob.id)).status, "queued");

  // Process ONLY sms channel while SMS is disabled
  const smsSummary = await queue.processPending({ channel: "sms" });
  assert.equal(smsSummary.disabled, 1);
  assert.equal(smsSummary.sent, 0);

  const finalSmsJob = await queue.getJobById(smsJob.id);
  assert.equal(finalSmsJob.status, "disabled");
  assert.equal(finalSmsJob.sent_at, null);
});

test("SMS can be activated via MockSmsAdapter / future provider without modifying core queue engine", async () => {
  const queue = new NotificationQueue(new InMemoryQueueStore());
  const smsService = new SmsService();
  const mockAdapter = new MockSmsAdapter();

  smsService.setAdapter(mockAdapter);
  queue.registerHandler("sms", smsService.createQueueHandler());

  const smsJob = await queue.enqueue({
    channel: "sms",
    type: "SUBSCRIPTION_ADDED",
    recipient: "+919876543210",
    payload: { message: "Subscription activated!" },
  });

  assert.equal(smsJob.status, "queued");

  const summary = await queue.processPending({ channel: "sms" });
  assert.equal(summary.sent, 1);
  assert.equal(mockAdapter.sentMessages.length, 1);
  assert.equal(mockAdapter.sentMessages[0].to, "+919876543210");

  const updatedJob = await queue.getJobById(smsJob.id);
  assert.equal(updatedJob.status, "sent");
  assert.equal(updatedJob.provider, "mock_sms");
  assert.equal(updatedJob.provider_message_id, "mock_sms_1");

  // Also verify a new provider can be registered on SmsService dynamically
  class CustomFutureAdapter extends SmsProviderAdapter {
    constructor() {
      super("custom_future");
    }
    isConfigured() {
      return true;
    }
    async send({ to }) {
      return {
        delivered: true,
        status: "sent",
        provider: this.name,
        providerMessageId: `custom_${to}`,
      };
    }
  }

  const futureSmsService = new SmsService();
  futureSmsService.registerProvider("custom_future", () => new CustomFutureAdapter());
  const resolved = futureSmsService.resolveAdapter({
    SMS_ENABLED: "true",
    SMS_PROVIDER: "custom_future",
    SMS_API_KEY: "key",
    SMS_API_URL: "https://sms.example.com/send",
    SMS_SENDER_ID: "FLZORA",
    SMS_COMPLIANCE_APPROVED: "true",
    SMS_COMPLIANCE_ID: "COMP-123",
  });
  assert.equal(resolved.name, "custom_future");
  const customRes = await resolved.send({ to: "+15550001111", message: "Hi" });
  assert.equal(customRes.delivered, true);
  assert.equal(customRes.status, "sent");
});
