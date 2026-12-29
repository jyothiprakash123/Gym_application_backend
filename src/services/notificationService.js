const pool = require("../config/db");
const notificationQueue = require("./notificationQueue");
const emailService = require("./emailService");
const { smsService } = require("./sms");

class NotificationService {
  constructor() {
    this.handlersRegistered = false;
  }

  /**
   * Registers Email and SMS channel handlers on the core queue engine.
   * Each channel operates independently and can be enabled/configured via its adapter.
   */
  registerQueueHandlers(queue = notificationQueue) {
    if (this.handlersRegistered && queue === notificationQueue) return;

    queue.registerHandler(
      "email",
      emailService.createQueueHandler({
        onBroadcastDelivered: async (messageId) => {
          try {
            await pool.query(
              `UPDATE messages
               SET last_sent_at = NOW(),
                   sent_count = COALESCE(sent_count, 0) + 1,
                   updated_at = NOW()
               WHERE id = $1`,
              [messageId]
            );
          } catch (err) {
            console.warn("[NotificationService] Failed to update message sent_count:", err.message);
          }
        },
      })
    );

    queue.registerHandler("sms", smsService.createQueueHandler());

    if (queue === notificationQueue) {
      this.handlersRegistered = true;
    }
  }

  /**
   * Delegates SMS sending to SmsService.
   * Remains disabled until provider credentials, sender config, and compliance settings are ready.
   */
  async sendSMS(recipient, message, options = {}) {
    return smsService.sendSMS({
      to: recipient,
      message,
      templateId: options.templateId || null,
      metadata: options.metadata || {},
    });
  }

  /**
   * Logs notification in the database
   */
  async logNotification(data) {
    const { gymId, memberId, type, channel, message, status, title } = data;

    try {
      await pool.query(
        `INSERT INTO notifications
         (id, gym_id, member_id, channel, status, type, title, body, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, NOW())`,
        [
          gymId,
          memberId || null,
          channel || "email",
          status === "SENT" ? "read" : "unread",
          type,
          title || `${channel || "Notification"} Alert`,
          message,
        ]
      );
    } catch (error) {
      console.error("Error logging notification:", error);
    }
  }

  /**
   * Enqueue broadcast notice emails for independent queue processing.
   */
  async enqueueBroadcastEmails({ message, recipients }) {
    this.registerQueueHandlers();

    const jobs = recipients
      .filter((r) => r && r.email)
      .map((recipient) => ({
        channel: "email",
        type: "BROADCAST_NOTICE",
        gymId: message.gym_id,
        memberId: recipient.id && recipient.id !== "test" ? recipient.id : null,
        recipient: recipient.email,
        payload: {
          messageId: message.id,
          title: message.title,
          content: message.content,
          category: message.category,
          priority: message.priority,
          gymName: message.gym_name,
          branchName: message.branch_name,
          memberName: recipient.name,
        },
      }));

    if (jobs.length === 0) return [];

    return notificationQueue.enqueueBatch(jobs, { autoProcess: true });
  }

  /**
   * 1. Member Added Notification (Email prioritized via queue; SMS enqueued safely without marking sent)
   */
  async sendMemberWelcome({ gymId, memberId, email = null, phone = null, name, gymName = "FlexAura" }) {
    this.registerQueueHandlers();
    const message = `Hi ${name}, welcome to ${gymName}! Your membership profile has been successfully created.`;
    const jobs = {};

    if (email) {
      jobs.email = await notificationQueue.enqueue({
        channel: "email",
        type: "MEMBER_ADDED",
        gymId,
        memberId,
        recipient: email,
        payload: {
          title: `Welcome to ${gymName}`,
          subject: `Welcome to ${gymName}!`,
          memberName: name,
          gymName,
          body: message,
        },
        autoProcess: true,
      });

      await this.logNotification({
        gymId,
        memberId,
        type: "MEMBER_ADDED",
        channel: "email",
        recipient: email,
        message,
        status: "QUEUED",
        title: "Welcome Email Queued",
      });
    }

    if (phone) {
      // Enqueue SMS job as 'queued' — NEVER mark as sent just because it was enqueued.
      jobs.sms = await notificationQueue.enqueue({
        channel: "sms",
        type: "MEMBER_ADDED",
        gymId,
        memberId,
        recipient: phone,
        payload: {
          message,
          memberName: name,
          gymName,
        },
        autoProcess: true,
      });

      await this.logNotification({
        gymId,
        memberId,
        type: "MEMBER_ADDED",
        channel: "sms",
        recipient: phone,
        message,
        status: "QUEUED",
        title: "SMS Notification Queued",
      });
    }

    return jobs;
  }

  /**
   * 2. Subscription Added Notification (Email prioritized via queue; SMS enqueued safely without marking sent)
   */
  async sendSubscriptionActivated({ gymId, memberId, email = null, phone = null, name, gymName = "FlexAura" }) {
    this.registerQueueHandlers();
    const message = `Hi ${name}, your ${gymName} subscription has been successfully activated. Thank you!`;
    const jobs = {};

    if (email) {
      jobs.email = await notificationQueue.enqueue({
        channel: "email",
        type: "SUBSCRIPTION_ADDED",
        gymId,
        memberId,
        recipient: email,
        payload: {
          title: "Subscription Activated",
          subject: `Your ${gymName} Subscription is Active`,
          memberName: name,
          gymName,
          body: message,
        },
        autoProcess: true,
      });

      await this.logNotification({
        gymId,
        memberId,
        type: "SUBSCRIPTION_ADDED",
        channel: "email",
        recipient: email,
        message,
        status: "QUEUED",
        title: "Subscription Email Queued",
      });
    }

    if (phone) {
      // Enqueue SMS job as 'queued' — NEVER mark as sent just because it was enqueued.
      jobs.sms = await notificationQueue.enqueue({
        channel: "sms",
        type: "SUBSCRIPTION_ADDED",
        gymId,
        memberId,
        recipient: phone,
        payload: {
          message,
          memberName: name,
          gymName,
        },
        autoProcess: true,
      });

      await this.logNotification({
        gymId,
        memberId,
        type: "SUBSCRIPTION_ADDED",
        channel: "sms",
        recipient: phone,
        message,
        status: "QUEUED",
        title: "SMS Notification Queued",
      });
    }

    return jobs;
  }

  /**
   * 3. Gym Onboarding Credentials Notification (sent when System Admin converts an access request)
   */
  async sendGymOnboardingCredentials({
    gymId,
    email,
    fullName,
    gymName,
    branchName,
    temporaryPassword,
    loginUrl,
  }) {
    if (!email) return null;
    this.registerQueueHandlers();

    const portalUrl = loginUrl || process.env.CLIENT_URL || "http://localhost:5173";
    const body = [
      `Hi ${fullName || "Gym Owner"},`,
      ``,
      `Your FlexAura portal for "${gymName}" (${branchName || "Main Branch"}) is now ready!`,
      ``,
      `Login URL: ${portalUrl}/login`,
      `Login Email: ${email}`,
      `Temporary Password: ${temporaryPassword}`,
      ``,
      `Please log in and change your password after your first sign-in.`,
    ].join("\n");

    const job = await notificationQueue.enqueue({
      channel: "email",
      type: "GYM_ONBOARDING_CREDENTIALS",
      gymId,
      recipient: email,
      payload: {
        title: `Welcome to FlexAura — ${gymName} Portal Ready`,
        subject: `Your FlexAura Portal Credentials for ${gymName}`,
        memberName: fullName,
        gymName,
        branchName,
        body,
      },
      autoProcess: true,
    });

    await this.logNotification({
      gymId,
      memberId: null,
      type: "GYM_ONBOARDING_CREDENTIALS",
      channel: "email",
      recipient: email,
      message: `Onboarding credentials queued for ${email}`,
      status: "QUEUED",
      title: "Onboarding Credentials Email Queued",
    });

    return job;
  }

  /**
   * 4. Gym Created Confirmation Notification
   */
  async sendGymCreated({ gymId, email, gymName, branchName = "Main Branch" }) {
    if (!email) return null;
    this.registerQueueHandlers();

    const portalUrl = process.env.CLIENT_URL || "http://localhost:5173";
    const body = [
      `Hello,`,
      ``,
      `Your gym "${gymName}" has been successfully created on FlexAura!`,
      `Default Branch: ${branchName}`,
      `Portal URL: ${portalUrl}/login`,
      ``,
      `You can now manage branches, plans, staff, and members from your portal.`,
    ].join("\n");

    const job = await notificationQueue.enqueue({
      channel: "email",
      type: "GYM_CREATED",
      gymId,
      recipient: email,
      payload: {
        title: `Gym Created — ${gymName}`,
        subject: `Welcome to FlexAura — "${gymName}" Created`,
        gymName,
        branchName,
        body,
      },
      autoProcess: true,
    });

    await this.logNotification({
      gymId,
      memberId: null,
      type: "GYM_CREATED",
      channel: "email",
      recipient: email,
      message: `Gym creation email queued for ${email}`,
      status: "QUEUED",
      title: "Gym Created Email Queued",
    });

    return job;
  }

  /**
   * 5. Branch Created Notification
   */
  async sendBranchCreated({ gymId, email, branchName, gymName = "FlexAura", recipientName = null }) {
    if (!email) return null;
    this.registerQueueHandlers();

    const portalUrl = process.env.CLIENT_URL || "http://localhost:5173";
    const body = [
      `Hi ${recipientName || "Team"},`,
      ``,
      `A new branch "${branchName}" has been successfully created under "${gymName}".`,
      `Portal URL: ${portalUrl}/login`,
      ``,
      `You can log in with your credentials to start managing this branch.`,
    ].join("\n");

    const job = await notificationQueue.enqueue({
      channel: "email",
      type: "BRANCH_CREATED",
      gymId,
      recipient: email,
      payload: {
        title: `New Branch Created — ${branchName}`,
        subject: `New Branch "${branchName}" Created for ${gymName}`,
        memberName: recipientName,
        gymName,
        branchName,
        body,
      },
      autoProcess: true,
    });

    await this.logNotification({
      gymId,
      memberId: null,
      type: "BRANCH_CREATED",
      channel: "email",
      recipient: email,
      message: `Branch creation email queued for ${email}`,
      status: "QUEUED",
      title: "Branch Created Email Queued",
    });

    return job;
  }
}

module.exports = new NotificationService();
module.exports.NotificationService = NotificationService;
