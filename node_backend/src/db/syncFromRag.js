"use strict";

const { loadConfig } = require("../config");
const { createDatabase } = require("./database");
const { RagClient } = require("../services/ragClient");
const logger = require("../logger");

async function main() {
  const config = loadConfig();
  const database = await createDatabase(config);
  const ragClient = new RagClient({
    baseUrl: config.ragServiceUrl,
    internalApiKey: config.internalApiKey,
    timeoutMs: config.ragTimeoutMs,
  });

  try {
    const res = await ragClient.listDocuments("admin", ["admin"]);
    const docs = Array.isArray(res.documents) ? res.documents : [];
    for (const doc of docs) {
      await database.upsertDocument(doc, null);
      logger.info(
        `Synced: ${doc.filename} (dept=${doc.department}, sensitivity=${doc.sensitivity}, allowed=[${doc.allowed_roles.join(",")}])`
      );
    }
    logger.info(`Sync complete: ${docs.length} document(s) mirrored to PostgreSQL.`);
  } finally {
    await database.close();
  }
}

main().catch((err) => {
  logger.error(`Sync failed: ${err.message}`);
  process.exit(1);
});
