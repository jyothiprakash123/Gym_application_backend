const nodemailer = require("nodemailer");

/**
 * FlexAura Email & SMTP Service
 * Supports standard SMTP (Gmail, Outlook, SendGrid, Amazon SES, Mailgun, custom SMTP)
 * with a resilient development fallback if SMTP credentials are not yet set in .env.
 */
class EmailService {
  constructor() {
    this.transporter = null;
    this.isLive = false;
    this.initTransporter();
  }

  initTransporter() {
    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    const port = parseInt(process.env.SMTP_PORT, 10) || 587;
    const secure = process.env.SMTP_SECURE === "true" || port === 465;

    if (host && user && pass) {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
          user,
          pass,
        },
      });
      this.isLive = true;
      console.log(`[EmailService] Configured live SMTP transport with host: ${host}:${port}`);
    } else {
      // Development simulated SMTP fallback
      this.transporter = nodemailer.createTransport({
        jsonTransport: true,
      });
      this.isLive = false;
      console.log("[EmailService] No live SMTP credentials found in .env. Running in simulated SMTP mode (emails logged and recorded).");
    }
  }

  setTransporter(transporter, isLive = false) {
    this.transporter = transporter;
    this.isLive = Boolean(isLive);
  }

  ensureLiveTransporter() {
    if (!this.isLive && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      this.initTransporter();
    }
  }

  getSenderAddress(fromEmail = null) {
    return (
      fromEmail ||
      process.env.SMTP_FROM ||
      (process.env.MAIL_FROM_EMAIL
        ? `"${process.env.MAIL_FROM_NAME || "FlexAura"}" <${process.env.MAIL_FROM_EMAIL}>`
        : null) ||
      (process.env.SMTP_USER
        ? `"${process.env.MAIL_FROM_NAME || "FlexAura"}" <${process.env.SMTP_USER}>`
        : null) ||
      '"FlexAura" <notifications@flexaura.com>'
    );
  }

  escapeHtml(str) {
    if (!str) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /**
   * Generates a modern branded HTML email template for gym notices
   */
  generateEmailHtml({ title, content, category, priority, gymName, branchName, memberName }) {
    const escapeHtml = (str) => {
      if (!str) return "";
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
    };

    const safeTitle = escapeHtml(title);
    const safeContent = escapeHtml(content);
    const safeGymName = escapeHtml(gymName);
    const safeBranchName = escapeHtml(branchName);
    const safeMemberName = escapeHtml(memberName);

    const priorityColor = priority === "Urgent" ? "#e11d48" : priority === "High" ? "#d97706" : "#2563eb";
    const categoryBg = category === "Closure / Holiday" ? "#fef2f2" : "#eff6ff";
    const categoryColor = category === "Closure / Holiday" ? "#b91c1c" : "#1d4ed8";

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${safeTitle}</title>
      </head>
      <body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
        <div style="max-width: 600px; margin: 30px auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0;">
          
          <!-- Header -->
          <div style="background: linear-gradient(135deg, #0047FF 0%, #00D2FF 100%); padding: 28px 24px; text-align: center;">
            <div style="font-size: 24px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px; margin-bottom: 4px;">
              FlexAura
            </div>
            <div style="font-size: 13px; color: #e0f2fe; font-weight: 500;">
              ${safeGymName || "FlexAura Fitness Club"} • ${safeBranchName || "All Branches (Common Notice)"}
            </div>
          </div>

          <!-- Notice Content -->
          <div style="padding: 32px 28px;">
            <div style="display: flex; gap: 8px; margin-bottom: 16px;">
              <span style="display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; text-transform: uppercase; border-radius: 6px; background-color: ${categoryBg}; color: ${categoryColor};">
                ${category || "Notice"}
              </span>
              <span style="display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; text-transform: uppercase; border-radius: 6px; background-color: #f1f5f9; color: ${priorityColor}; margin-left: 6px;">
                Priority: ${priority || "Normal"}
              </span>
            </div>

            ${safeMemberName ? `<p style="font-size: 14px; color: #64748b; margin-top: 0; margin-bottom: 12px;">Dear <strong>${safeMemberName}</strong>,</p>` : ""}

            <h1 style="font-size: 20px; font-weight: 700; color: #0f172a; margin-top: 0; margin-bottom: 16px; line-height: 1.3;">
              ${safeTitle}
            </h1>

            <div style="background-color: #f8fafc; border-left: 4px solid #0080FF; padding: 18px 20px; border-radius: 0 8px 8px 0; margin-bottom: 24px;">
              <p style="font-size: 14.5px; line-height: 1.6; color: #334155; margin: 0; white-space: pre-line;">
                ${safeContent}
              </p>
            </div>

            <p style="font-size: 13px; color: #64748b; margin-bottom: 0; line-height: 1.5;">
              If you have any questions or require assistance regarding this notice, please feel free to reach out to the front desk team at your branch.
            </p>
          </div>

          <!-- Footer -->
          <div style="background-color: #f1f5f9; padding: 18px 24px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8;">
            <p style="margin: 0 0 4px 0;">This is an automated announcement sent to active members of FlexAura.</p>
            <p style="margin: 0;">© ${new Date().getFullYear()} FlexAura SaaS. All rights reserved.</p>
          </div>

        </div>
      </body>
      </html>
    `;
  }

  /**
   * Generates a branded HTML email template for transactional notifications
   */
  generateTransactionalEmailHtml({ title, memberName, body, gymName, footerNote }) {
    const safeTitle = this.escapeHtml(title);
    const safeMemberName = this.escapeHtml(memberName);
    const safeBody = this.escapeHtml(body);
    const safeGymName = this.escapeHtml(gymName || "FlexAura Fitness Club");
    const safeFooter = this.escapeHtml(
      footerNote || "This is an automated notification from FlexAura."
    );

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${safeTitle}</title>
      </head>
      <body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
        <div style="max-width: 600px; margin: 30px auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0;">
          <div style="background: linear-gradient(135deg, #0047FF 0%, #00D2FF 100%); padding: 24px; text-align: center;">
            <div style="font-size: 22px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px;">${safeGymName}</div>
          </div>
          <div style="padding: 28px;">
            ${safeMemberName ? `<p style="font-size: 14px; color: #64748b; margin-top: 0;">Dear <strong>${safeMemberName}</strong>,</p>` : ""}
            <h2 style="font-size: 18px; color: #0f172a; margin-top: 0;">${safeTitle}</h2>
            <p style="font-size: 14.5px; line-height: 1.6; color: #334155; white-space: pre-line;">${safeBody}</p>
          </div>
          <div style="background-color: #f1f5f9; padding: 16px 24px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8;">
            <p style="margin: 0;">${safeFooter}</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Send a single email via the configured SMTP transporter.
   */
  async sendEmail({ to, toName = "Member", subject, text, html, fromEmail = null }) {
    if (!to) {
      return {
        delivered: false,
        status: "failed",
        provider: this.isLive ? "smtp" : "smtp_simulated",
        error: "Recipient email address is required",
        retryable: false,
      };
    }

    this.ensureLiveTransporter();
    const sender = this.getSenderAddress(fromEmail);
    const provider = this.isLive ? "smtp" : "smtp_simulated";

    const mailOptions = {
      from: sender,
      to: toName ? `"${toName}" <${to}>` : to,
      subject,
      text: text || subject,
      html,
    };

    try {
      const info = await this.transporter.sendMail(mailOptions);
      const messageId = info?.messageId || `simulated_${Date.now()}`;
      console.log(`[SMTP] Sent "${subject}" to ${to}. MessageId: ${messageId}`);
      return {
        delivered: true,
        status: "sent",
        provider,
        providerMessageId: messageId,
      };
    } catch (err) {
      console.error(`[SMTP Error] Failed to send email to ${to}:`, err.message);
      return {
        delivered: false,
        status: "failed",
        provider,
        error: err.message,
        retryable: true,
      };
    }
  }

  /**
   * Creates a queue handler for Email jobs processed by notificationQueue.
   */
  createQueueHandler({ onBroadcastDelivered = null } = {}) {
    return async (job) => {
      const payload = job.payload || {};

      if (job.type === "BROADCAST_NOTICE") {
        const html = this.generateEmailHtml({
          title: payload.title,
          content: payload.content,
          category: payload.category,
          priority: payload.priority,
          gymName: payload.gymName,
          branchName: payload.branchName,
          memberName: payload.memberName,
        });

        const result = await this.sendEmail({
          to: job.recipient,
          toName: payload.memberName || "Member",
          subject: payload.subject || `[FlexAura Notice] ${payload.title}`,
          text: `${payload.title}\n\n${payload.content}\n\nFlexAura Notice`,
          html,
          fromEmail: payload.fromEmail || null,
        });

        if (result.delivered && payload.messageId && typeof onBroadcastDelivered === "function") {
          await onBroadcastDelivered(payload.messageId, job);
        }

        return result;
      }

      const subject = payload.subject || payload.title || "FlexAura Notification";
      const body = payload.body || payload.message || payload.content || "";
      const html =
        payload.html ||
        this.generateTransactionalEmailHtml({
          title: payload.title || subject,
          memberName: payload.memberName || payload.name,
          body,
          gymName: payload.gymName,
          footerNote: payload.footerNote,
        });

      return this.sendEmail({
        to: job.recipient,
        toName: payload.memberName || payload.name || "Member",
        subject,
        text: payload.text || body,
        html,
        fromEmail: payload.fromEmail || null,
      });
    };
  }

  /**
   * Broadcast an email message to multiple recipients via SMTP
   */
  async sendBroadcastEmail({
    recipients, // Array of { name, email, id }
    title,
    content,
    category,
    priority,
    gymName,
    branchName,
    fromEmail,
  }) {
    if (!recipients || recipients.length === 0) {
      return { success: false, message: "No recipients provided" };
    }

    const emailSubject = `[FlexAura Notice] ${title}`;

    let sentCount = 0;
    const errors = [];

    // Send emails (batch / sequential to prevent rate-limiting)
    for (const recipient of recipients) {
      if (!recipient.email) continue;

      const html = this.generateEmailHtml({
        title,
        content,
        category,
        priority,
        gymName,
        branchName,
        memberName: recipient.name,
      });

      const result = await this.sendEmail({
        to: recipient.email,
        toName: recipient.name || "Member",
        subject: emailSubject,
        text: `${title}\n\n${content}\n\nFlexAura Notice`,
        html,
        fromEmail,
      });

      if (result.delivered) {
        sentCount++;
      } else {
        errors.push({ email: recipient.email, error: result.error });
      }
    }

    return {
      success: true,
      sentCount,
      totalRecipients: recipients.length,
      errors: errors.length > 0 ? errors : null,
    };
  }
}

module.exports = new EmailService();
module.exports.EmailService = EmailService;
