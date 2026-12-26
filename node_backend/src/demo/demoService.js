"use strict";

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const logger = require("../logger");
const { hashPassword } = require("../services/passwordService");
const {
  DAY,
  DEMO_ACCOUNTS,
  SAMPLE_STAFF,
  SAMPLE_DOCUMENTS,
  SAMPLE_CHATS,
  SAMPLE_EVENTS,
  SAMPLE_AUDIT,
  SAMPLE_AUDIT_ACTOR,
} = require("./demoData");

const DOCS_DIR = path.join(__dirname, "docs");
const CLEANUP_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 10 * 1000;
const VISITOR_CHAT_HOURS = 24;

const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();

/** Fills the public demo with sample data and removes what visitors typed. */
class DemoService {
  constructor({ database, ragClient }) {
    this.database = database;
    this.ragClient = ragClient;
    this.users = new Map();
    this.stopped = false;
    this.timer = null;
    this.retryTimer = null;
  }

  /** Accounts and database samples. Must finish before the server takes requests. */
  async prepare() {
    for (const account of [...Object.values(DEMO_ACCOUNTS), ...SAMPLE_STAFF]) {
      const existing = await this.database.findUserByEmail(account.email);
      const user =
        existing ||
        (await this.database.createUser(
          account.email,
          // Nobody knows this password: visitors sign in with the demo buttons
          hashPassword(crypto.randomBytes(32).toString("hex")),
          account.role,
          account.department,
          account.name
        ));
      this.users.set(account.email, user);
    }
    await this._addSampleChats();
    await this._addSampleEvents();
    await this._addSampleAudit();
    await this.deleteVisitorChats();
  }

  start() {
    this._loadDocuments();
    this.timer = setInterval(() => {
      this.deleteVisitorChats().catch((err) =>
        logger.error(`Could not delete visitor chats: ${err.message}`)
      );
    }, CLEANUP_MS);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
  }

  async deleteVisitorChats() {
    const visitorIds = Object.values(DEMO_ACCOUNTS).map(({ email }) => this.users.get(email).id);
    await this.database.deleteUserChats(visitorIds, VISITOR_CHAT_HOURS);
  }

  async _addSampleEvents() {
    const { events: existing } = await this.database.getSecurityReport({ days: 90, limit: 1 });
    if (existing.length > 0) return;
    const events = SAMPLE_EVENTS.flatMap((event) =>
      event.daysAgo.map((days) => ({ ...event, createdAt: daysAgo(days) }))
    ).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const { email, type, rules, excerpt, createdAt } of events) {
      const userId = this.users.get(email).id;
      await this.database.recordSecurityEvent({ type, userId, userEmail: email, rules, excerpt, createdAt });
    }
  }

  async _addSampleChats() {
    for (const { email, daysAgo: days, turns } of SAMPLE_CHATS) {
      const userId = this.users.get(email).id;
      const { messages } = await this.database.listUserChatMessages(userId, { limit: 1 });
      if (messages.length > 0) continue;

      const conversationId = crypto.randomUUID();
      const createdAt = daysAgo(days);
      for (const [question, answer] of turns) {
        const asked = await this.database.appendChatMessage({
          userId,
          conversationId,
          role: "user",
          content: question,
          createdAt,
        });
        await this.database.appendChatMessage({
          userId,
          conversationId,
          parentId: asked.id,
          role: "assistant",
          content: answer,
          insufficientContext: answer.startsWith("I couldn't find"),
          sources: [],
          createdAt,
        });
      }
    }
  }

  async _addSampleAudit() {
    // The audit log can't be cleaned up, so the samples go in only once
    const { entries } = await this.database.listAuditLog({ search: SAMPLE_AUDIT_ACTOR, limit: 1 });
    if (entries.length > 0) return;
    const actor = this.users.get(SAMPLE_AUDIT_ACTOR);
    for (const { action, target, details, daysAgo: days } of SAMPLE_AUDIT) {
      await this.database.recordAudit({
        action,
        actorId: actor.id,
        actorEmail: actor.email,
        target,
        details,
        ip: "",
        createdAt: daysAgo(days),
      });
    }
  }

  /** The RAG service can take a minute to start, so keep trying. */
  async _loadDocuments() {
    try {
      await this.syncDocuments();
      logger.info("Demo documents are ready.");
    } catch (err) {
      if (this.stopped) return;
      logger.warn(`Demo documents not ready, trying again shortly: ${err.message}`);
      this.retryTimer = setTimeout(() => this._loadDocuments(), RETRY_MS);
    }
  }

  async syncDocuments() {
    const listAll = async () => (await this.ragClient.listDocuments("admin", ["admin"])).documents;
    const present = new Set((await listAll()).map((doc) => doc.filename));
    for (const { file, department, allowedRoles } of SAMPLE_DOCUMENTS) {
      if (present.has(file)) continue;
      const upload = {
        originalname: file,
        mimetype: "text/plain",
        buffer: await fs.readFile(path.join(DOCS_DIR, file)),
      };
      await this.ragClient.uploadDocuments([upload], { department, allowedRoles }, "admin");
    }
    for (const doc of await listAll()) {
      await this.database.upsertDocument(doc, null);
    }
  }
}

module.exports = { DemoService };
