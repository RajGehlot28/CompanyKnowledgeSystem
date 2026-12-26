"use strict";

const logger = require("../logger");
const { AUDIT_ACTIONS } = require("./auditLog");

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 2000;

/** Deletes old chats and security events at startup and then once a day. */
class RetentionJob {
  constructor({ database, auditLog, config }) {
    this.database = database;
    this.auditLog = auditLog;
    this.chatDays = config.chatRetentionDays;
    this.eventDays = config.securityEventRetentionDays;
    this.stopped = false;
    this.timer = null;
    this.current = Promise.resolve();
  }

  start() {
    this.current = this.run();
    this.timer = setInterval(() => {
      this.current = this.run();
    }, DAY_MS);
    this.timer.unref();
  }

  /** Finish the batch in progress, then stop. */
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.current;
  }

  async run() {
    await this._purge("chat messages", this.chatDays, (days, size) =>
      this.database.deleteOldChatMessages(days, size)
    );
    await this._purge("security events", this.eventDays, (days, size) =>
      this.database.deleteOldSecurityEvents(days, size)
    );
  }

  async _purge(label, days, deleteBatch) {
    let total = 0;
    try {
      let deleted = BATCH_SIZE;
      // Small batches keep locks short on a big table
      while (deleted === BATCH_SIZE && !this.stopped) {
        deleted = await deleteBatch(days, BATCH_SIZE);
        total += deleted;
      }
    } catch (err) {
      logger.error(`Could not delete old ${label}, will try again tomorrow: ${err.message}`);
    }
    if (total > 0) {
      logger.info(`Deleted ${total} ${label} older than ${days} days.`);
      await this.auditLog.record({
        action: AUDIT_ACTIONS.OLD_DATA_DELETED,
        target: label,
        details: { count: total, older_than_days: days },
      });
    }
  }
}

module.exports = { RetentionJob };
