const crypto = require("crypto");
const pool = require("../config/db");

/**
 * PostgreSQL-backed persistence store for the notification queue.
 */
class PgQueueStore {
  constructor(dbPool = pool) {
    this.pool = dbPool;
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS notification_queue_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        channel VARCHAR(32) NOT NULL,
        type VARCHAR(100) NOT NULL,
        gym_id UUID REFERENCES gyms(id) ON DELETE CASCADE,
        member_id UUID REFERENCES members(id) ON DELETE SET NULL,
        recipient VARCHAR(255) NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        status VARCHAR(32) NOT NULL DEFAULT 'queued',
        attempts INT NOT NULL DEFAULT 0,
        max_attempts INT NOT NULL DEFAULT 3,
        next_attempt_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        last_error TEXT,
        provider VARCHAR(100),
        provider_message_id VARCHAR(255),
        meta JSONB DEFAULT '{}'::jsonb,
        sent_at TIMESTAMP WITH TIME ZONE,
        failed_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_nq_jobs_status_next_attempt
        ON notification_queue_jobs (status, next_attempt_at);

      CREATE INDEX IF NOT EXISTS idx_nq_jobs_channel_status
        ON notification_queue_jobs (channel, status);
    `);
  }

  async enqueue(job) {
    const res = await this.pool.query(
      `INSERT INTO notification_queue_jobs
        (channel, type, gym_id, member_id, recipient, payload, status, max_attempts, next_attempt_at, meta)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'queued', $7, COALESCE($8, NOW()), $9::jsonb)
       RETURNING *`,
      [
        job.channel,
        job.type,
        job.gymId || null,
        job.memberId || null,
        job.recipient,
        JSON.stringify(job.payload || {}),
        job.maxAttempts || 3,
        job.nextAttemptAt || null,
        JSON.stringify(job.meta || {}),
      ]
    );
    return res.rows[0];
  }

  async enqueueBatch(jobs) {
    if (!jobs || jobs.length === 0) return [];
    const inserted = [];
    for (const job of jobs) {
      inserted.push(await this.enqueue(job));
    }
    return inserted;
  }

  async claimPendingJobs({ limit = 20, channel = null } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const params = [limit];
      let channelFilter = "";
      if (channel) {
        params.push(channel);
        channelFilter = `AND channel = $${params.length}`;
      }

      const selectRes = await client.query(
        `SELECT id FROM notification_queue_jobs
         WHERE status = 'queued'
           AND next_attempt_at <= NOW()
           ${channelFilter}
         ORDER BY next_attempt_at ASC, created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        params
      );

      if (selectRes.rows.length === 0) {
        await client.query("COMMIT");
        return [];
      }

      const ids = selectRes.rows.map((r) => r.id);
      const updateRes = await client.query(
        `UPDATE notification_queue_jobs
         SET status = 'processing',
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = ANY($1::uuid[])
         RETURNING *`,
        [ids]
      );

      await client.query("COMMIT");
      return updateRes.rows;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async markSent(jobId, { provider = null, providerMessageId = null, meta = {} } = {}) {
    const res = await this.pool.query(
      `UPDATE notification_queue_jobs
       SET status = 'sent',
           provider = COALESCE($2, provider),
           provider_message_id = COALESCE($3, provider_message_id),
           meta = COALESCE(meta, '{}'::jsonb) || $4::jsonb,
           sent_at = NOW(),
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, provider, providerMessageId, JSON.stringify(meta)]
    );
    return res.rows[0];
  }

  async markDisabled(jobId, { provider = null, reason = "Channel disabled", meta = {} } = {}) {
    const res = await this.pool.query(
      `UPDATE notification_queue_jobs
       SET status = 'disabled',
           provider = COALESCE($2, provider),
           last_error = $3,
           meta = COALESCE(meta, '{}'::jsonb) || $4::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, provider, reason, JSON.stringify(meta)]
    );
    return res.rows[0];
  }

  async reschedule(jobId, { error, nextAttemptAt, provider = null } = {}) {
    const res = await this.pool.query(
      `UPDATE notification_queue_jobs
       SET status = 'queued',
           provider = COALESCE($2, provider),
           last_error = $3,
           next_attempt_at = $4,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, provider, error || null, nextAttemptAt]
    );
    return res.rows[0];
  }

  async markFailed(jobId, { error, provider = null, meta = {} } = {}) {
    const res = await this.pool.query(
      `UPDATE notification_queue_jobs
       SET status = 'failed',
           provider = COALESCE($2, provider),
           last_error = $3,
           meta = COALESCE(meta, '{}'::jsonb) || $4::jsonb,
           failed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, provider, error || "Delivery failed", JSON.stringify(meta)]
    );
    return res.rows[0];
  }

  async getJobById(jobId) {
    const res = await this.pool.query(
      "SELECT * FROM notification_queue_jobs WHERE id = $1",
      [jobId]
    );
    return res.rows[0] || null;
  }

  async getStats({ channel = null } = {}) {
    const params = [];
    let where = "";
    if (channel) {
      params.push(channel);
      where = "WHERE channel = $1";
    }
    const res = await this.pool.query(
      `SELECT channel, status, COUNT(*)::int AS count
       FROM notification_queue_jobs
       ${where}
       GROUP BY channel, status`,
      params
    );
    return res.rows;
  }
}

/**
 * In-memory queue store for isolated automated tests.
 */
class InMemoryQueueStore {
  constructor() {
    this.jobs = new Map();
  }

  async init() {
    return true;
  }

  async enqueue(job) {
    const now = new Date();
    const record = {
      id: crypto.randomUUID(),
      channel: job.channel,
      type: job.type,
      gym_id: job.gymId || null,
      member_id: job.memberId || null,
      recipient: job.recipient,
      payload: job.payload || {},
      status: "queued",
      attempts: 0,
      max_attempts: job.maxAttempts || 3,
      next_attempt_at: job.nextAttemptAt ? new Date(job.nextAttemptAt) : now,
      last_error: null,
      provider: null,
      provider_message_id: null,
      meta: job.meta || {},
      sent_at: null,
      failed_at: null,
      created_at: now,
      updated_at: now,
    };
    this.jobs.set(record.id, record);
    return { ...record };
  }

  async enqueueBatch(jobs) {
    const inserted = [];
    for (const job of jobs || []) {
      inserted.push(await this.enqueue(job));
    }
    return inserted;
  }

  async claimPendingJobs({ limit = 20, channel = null } = {}) {
    const now = new Date();
    const pending = Array.from(this.jobs.values())
      .filter(
        (j) =>
          j.status === "queued" &&
          j.next_attempt_at <= now &&
          (!channel || j.channel === channel)
      )
      .sort((a, b) => a.next_attempt_at - b.next_attempt_at || a.created_at - b.created_at)
      .slice(0, limit);

    return pending.map((job) => {
      job.status = "processing";
      job.attempts += 1;
      job.updated_at = new Date();
      return { ...job };
    });
  }

  async markSent(jobId, { provider = null, providerMessageId = null, meta = {} } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "sent";
    job.provider = provider || job.provider;
    job.provider_message_id = providerMessageId || job.provider_message_id;
    job.meta = { ...(job.meta || {}), ...meta };
    job.sent_at = new Date();
    job.last_error = null;
    job.updated_at = new Date();
    return { ...job };
  }

  async markDisabled(jobId, { provider = null, reason = "Channel disabled", meta = {} } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "disabled";
    job.provider = provider || job.provider;
    job.last_error = reason;
    job.meta = { ...(job.meta || {}), ...meta };
    job.updated_at = new Date();
    return { ...job };
  }

  async reschedule(jobId, { error, nextAttemptAt, provider = null } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "queued";
    job.provider = provider || job.provider;
    job.last_error = error || null;
    job.next_attempt_at = new Date(nextAttemptAt);
    job.updated_at = new Date();
    return { ...job };
  }

  async markFailed(jobId, { error, provider = null, meta = {} } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "failed";
    job.provider = provider || job.provider;
    job.last_error = error || "Delivery failed";
    job.meta = { ...(job.meta || {}), ...meta };
    job.failed_at = new Date();
    job.updated_at = new Date();
    return { ...job };
  }

  async getJobById(jobId) {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  async getStats({ channel = null } = {}) {
    const counts = new Map();
    for (const job of this.jobs.values()) {
      if (channel && job.channel !== channel) continue;
      const key = `${job.channel}::${job.status}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([key, count]) => {
      const [ch, status] = key.split("::");
      return { channel: ch, status, count };
    });
  }
}

/**
 * Channel-independent Notification Queue Engine.
 * Supports independent processing per channel via registered handlers.
 * New channels or providers can be activated by registering/configuring handlers
 * without modifying this core engine.
 */
class NotificationQueue {
  constructor(store = new PgQueueStore()) {
    this.store = store;
    this.handlers = new Map();
    this.workerInterval = null;
    this.activeChannels = new Set();
  }

  setStore(store) {
    this.store = store;
  }

  async initQueueTable() {
    await this.store.init();
  }

  /**
   * Register a channel handler: async (job) => { delivered, status, provider, providerMessageId, error, retryable, meta }
   */
  registerHandler(channel, handlerFn) {
    if (!channel || typeof handlerFn !== "function") {
      throw new Error("Channel name and handler function are required");
    }
    this.handlers.set(String(channel).toLowerCase(), handlerFn);
  }

  /**
   * Enqueue a single notification job.
   * Always enters the queue with status 'queued' (never 'sent').
   */
  async enqueue({
    channel,
    type,
    gymId = null,
    memberId = null,
    recipient,
    payload = {},
    maxAttempts = 3,
    nextAttemptAt = null,
    meta = {},
    autoProcess = false,
  }) {
    if (!channel || !type || !recipient) {
      throw new Error("channel, type, and recipient are required to enqueue a notification job");
    }

    const job = await this.store.enqueue({
      channel: String(channel).toLowerCase(),
      type,
      gymId,
      memberId,
      recipient,
      payload,
      maxAttempts,
      nextAttemptAt,
      meta,
    });

    if (autoProcess) {
      this.triggerProcessing(job.channel);
    }

    return job;
  }

  async enqueueBatch(jobs, { autoProcess = false } = {}) {
    if (!jobs || jobs.length === 0) return [];
    const normalized = jobs.map((j) => ({
      ...j,
      channel: String(j.channel).toLowerCase(),
    }));
    const inserted = await this.store.enqueueBatch(normalized);

    if (autoProcess) {
      const channels = new Set(normalized.map((j) => j.channel));
      for (const ch of channels) {
        this.triggerProcessing(ch);
      }
    }

    return inserted;
  }

  triggerProcessing(channel = null) {
    setImmediate(() => {
      this.processPending({ channel }).catch((err) => {
        console.error(`[NotificationQueue] Async processing error (${channel || "all"}):`, err);
      });
    });
  }

  /**
   * Process pending jobs for all channels or a specific channel independently.
   */
  async processPending({ channel = null, batchSize = 20 } = {}) {
    const lockKey = channel ? String(channel).toLowerCase() : "__all__";
    if (this.activeChannels.has(lockKey)) {
      return { processed: 0, sent: 0, disabled: 0, failed: 0, rescheduled: 0, skipped: true };
    }

    this.activeChannels.add(lockKey);
    const summary = { processed: 0, sent: 0, disabled: 0, failed: 0, rescheduled: 0 };

    try {
      const jobs = await this.store.claimPendingJobs({
        limit: batchSize,
        channel: channel ? String(channel).toLowerCase() : null,
      });

      for (const job of jobs) {
        summary.processed++;
        const handler = this.handlers.get(job.channel);

        if (!handler) {
          await this.store.markFailed(job.id, {
            error: `No handler registered for channel '${job.channel}'`,
          });
          summary.failed++;
          continue;
        }

        try {
          const result = await handler(job);

          if (result?.status === "disabled") {
            await this.store.markDisabled(job.id, {
              provider: result.provider || null,
              reason: result.reason || result.error || "Channel disabled",
              meta: result.meta || {},
            });
            summary.disabled++;
          } else if (result?.delivered === true || result?.status === "sent") {
            await this.store.markSent(job.id, {
              provider: result.provider || null,
              providerMessageId: result.providerMessageId || result.messageId || null,
              meta: result.meta || {},
            });
            summary.sent++;
          } else {
            const errMsg = result?.error || "Delivery failed";
            const retryable = result?.retryable !== false;
            if (retryable && job.attempts < job.max_attempts) {
              const backoffMs = Math.min(60000, Math.pow(2, job.attempts) * 1000);
              await this.store.reschedule(job.id, {
                error: errMsg,
                provider: result?.provider || null,
                nextAttemptAt: new Date(Date.now() + backoffMs),
              });
              summary.rescheduled++;
            } else {
              await this.store.markFailed(job.id, {
                error: errMsg,
                provider: result?.provider || null,
                meta: result?.meta || {},
              });
              summary.failed++;
            }
          }
        } catch (err) {
          if (job.attempts < job.max_attempts) {
            const backoffMs = Math.min(60000, Math.pow(2, job.attempts) * 1000);
            await this.store.reschedule(job.id, {
              error: err.message,
              nextAttemptAt: new Date(Date.now() + backoffMs),
            });
            summary.rescheduled++;
          } else {
            await this.store.markFailed(job.id, { error: err.message });
            summary.failed++;
          }
        }
      }

      return summary;
    } finally {
      this.activeChannels.delete(lockKey);
    }
  }

  startWorker({ intervalMs = 5000, batchSize = 20 } = {}) {
    if (this.workerInterval) return this.workerInterval;

    this.workerInterval = setInterval(() => {
      this.processPending({ batchSize }).catch((err) => {
        console.error("[NotificationQueue] Worker sweep error:", err);
      });
    }, intervalMs);

    if (this.workerInterval.unref) {
      this.workerInterval.unref();
    }

    console.log(`[NotificationQueue] Background worker started (interval: ${intervalMs}ms)`);
    return this.workerInterval;
  }

  stopWorker() {
    if (this.workerInterval) {
      clearInterval(this.workerInterval);
      this.workerInterval = null;
      console.log("[NotificationQueue] Background worker stopped.");
    }
  }

  async getJobById(jobId) {
    return this.store.getJobById(jobId);
  }

  async getStats(options = {}) {
    return this.store.getStats(options);
  }
}

module.exports = new NotificationQueue();
module.exports.NotificationQueue = NotificationQueue;
module.exports.PgQueueStore = PgQueueStore;
module.exports.InMemoryQueueStore = InMemoryQueueStore;
