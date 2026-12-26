"use strict";

const { loadConfig } = require("./config");
const { createDatabase } = require("./db/database");
const { RagClient } = require("./services/ragClient");
const { DemoService } = require("./demo/demoService");
const { RetentionJob } = require("./services/retention");
const { createApp } = require("./app");
const logger = require("./logger");

async function main() {
  const config = loadConfig();
  const database = await createDatabase(config);
  const ragClient = new RagClient({
    baseUrl: config.ragServiceUrl,
    internalApiKey: config.internalApiKey,
    timeoutMs: config.ragTimeoutMs,
  });

  const demo = config.demoMode ? new DemoService({ database, ragClient }) : null;
  if (demo) {
    await demo.prepare();
  }

  const app = createApp({ config, database, ragClient });
  const server = app.listen(config.port, () => {
    logger.info(`Node backend listening on http://127.0.0.1:${config.port}`);
    logger.info(`Forwarding RAG requests to ${config.ragServiceUrl}`);
  });

  const retention = new RetentionJob({ database, auditLog: app.locals.auditLog, config });
  retention.start();
  if (demo) {
    demo.start();
  }

  const shutdown = () => {
    logger.info("Shutting down Node backend...");
    server.close(async () => {
      try {
        if (demo) demo.stop();
        await retention.stop();
        await app.locals.securityEvents.flush();
        await database.close();
      } finally {
        process.exit(0);
      }
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  logger.error(`Failed to start Node backend: ${err.message}`);
  process.exit(1);
});
