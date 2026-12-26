"use strict";

const logger = require("../logger");

const EVENT_TYPES = Object.freeze({
  LOGIN_LOCKED: "login_locked",
  QUESTION_BLOCKED: "question_blocked",
  QUESTION_FLAGGED: "question_flagged",
  ANSWER_WITHHELD: "answer_withheld",
  UPLOAD_SUSPICIOUS: "upload_suspicious",
});
const KNOWN_TYPES = new Set(Object.values(EVENT_TYPES));
const MAX_EXCERPT_CHARS = 200;

// The demo admin address belongs to a public mail provider, not to us
const PLACEHOLDER_EMAILS = new Set(["admin@mail.com"]);

/**
 * Saves security events and emails admins when a user looks like an attacker.
 * Works in the background and never throws: a failed log entry or email must not
 * break or slow down the request that caused it.
 */
class SecurityEvents {
  constructor({ database, config, mailer = null }) {
    this.database = database;
    this.config = config;
    this.mailer = mailer;
    this.pending = new Set();
  }

  record(event) {
    if (!KNOWN_TYPES.has(event.type)) {
      logger.error(`Ignored unknown security event type: ${event.type}`);
      return;
    }
    const job = this._handle(event)
      .catch((err) => logger.error(`Could not process security event: ${err.message}`))
      .finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  /** Wait for background work. Used on shutdown and in tests. */
  async flush() {
    await Promise.all(this.pending);
  }

  async _handle({ type, user, rules = [], excerpt = "" }) {
    await this.database.recordSecurityEvent({
      type,
      userId: user.id,
      userEmail: user.email,
      rules,
      excerpt: String(excerpt).slice(0, MAX_EXCERPT_CHARS),
    });

    if (!this.mailer) {
      return;
    }
    const reason = await this._alertReason(type, user);
    if (reason) {
      await this._sendAlert(user, reason);
    }
  }

  async _alertReason(type, user) {
    if (type === EVENT_TYPES.LOGIN_LOCKED) {
      return `The account was locked after ${this.config.loginMaxAttempts} wrong passwords in a row.`;
    }
    if (type === EVENT_TYPES.QUESTION_BLOCKED) {
      const { alertBlockedCount, alertWindowMs } = this.config;
      const count = await this.database.countRecentSecurityEvents(user.id, type, alertWindowMs);
      if (count >= alertBlockedCount) {
        return `${count} questions were blocked as possible attacks in the last ${alertWindowMs / 60000} minutes.`;
      }
    }
    return null;
  }

  async _recipients() {
    if (this.config.alertEmailTo.length > 0) {
      return this.config.alertEmailTo;
    }
    const admins = await this.database.listAdminEmails();
    return admins.filter((email) => !PLACEHOLDER_EMAILS.has(email.toLowerCase()));
  }

  async _sendAlert(user, reason) {
    const to = await this._recipients();
    if (to.length === 0) {
      logger.warn("Security alert not sent: no real admin email found. Set ALERT_EMAIL_TO.");
      return;
    }
    if (!(await this.database.claimSecurityAlert(user.id, this.config.alertCooldownMs))) {
      return;
    }
    try {
      await this.mailer.send({
        to,
        subject: "Security alert: Enterprise Knowledge Platform",
        // The question itself stays out of the email, it may contain private data
        text: [
          reason,
          "",
          `Account: ${user.email} (user ID ${user.id})`,
          `Time: ${new Date().toISOString()}`,
          "",
          "Open Security Events in the admin console for details.",
          `You won't get another alert about this account for ${this.config.alertCooldownMs / 60000} minutes.`,
        ].join("\n"),
      });
    } catch (err) {
      // Let the next event try again
      await this.database.releaseSecurityAlert(user.id);
      throw err;
    }
  }
}

module.exports = { SecurityEvents, EVENT_TYPES };
