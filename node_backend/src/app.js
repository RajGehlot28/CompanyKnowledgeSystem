"use strict";

const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const { AuthService } = require("./services/authService");
const { createAuthMiddleware } = require("./middleware/authMiddleware");
const { createOriginCheck } = require("./middleware/originCheck");
const { errorHandler } = require("./middleware/errorHandler");
const { createAuthRouter } = require("./routes/authRoutes");
const { createDocumentRouter } = require("./routes/documentRoutes");
const { createQueryRouter } = require("./routes/queryRoutes");
const { createUserRouter } = require("./routes/userRoutes");
const { createDepartmentRouter } = require("./routes/departmentRoutes");
const { createEvalRouter } = require("./routes/evalRoutes");
const { createChatLogRouter } = require("./routes/chatLogRoutes");

function createApp({ config, database, ragClient }) {
  const app = express();
  const authService = new AuthService(database, config);
  const { requireAuth, requireRole } = createAuthMiddleware(
    authService,
    config.sessionCookieName
  );

  app.disable("x-powered-by");
  if (config.trustProxy > 0) {
    // Number of proxies in front of us. Without it every visitor shares the proxy's IP limit
    app.set("trust proxy", config.trustProxy);
  }
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    })
  );

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: config.apiRequestsPerMinute,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Please slow down." },
  });
  // Cheap checks run before any request body is read
  app.use("/api", apiLimiter);
  app.use("/api", createOriginCheck(config.allowedOrigins));

  app.use(express.json({ limit: "64kb" }));
  app.use(cookieParser());

  app.get("/api/health", async (_req, res) => {
    try {
      const ragHealth = await ragClient.checkHealth();
      return res.status(200).json({ status: "ok", rag: ragHealth });
    } catch {
      return res.status(200).json({ status: "degraded", rag: { status: "unreachable" } });
    }
  });

  app.use("/api/auth", createAuthRouter({ authService, config, requireAuth }));
  app.use(
    "/api/documents",
    createDocumentRouter({ authService, database, ragClient, config, requireAuth, requireRole })
  );
  app.use("/api/users", createUserRouter({ authService, database, requireAuth, requireRole }));
  app.use(
    "/api/departments",
    createDepartmentRouter({ authService, config, database, ragClient, requireAuth, requireRole })
  );
  app.use("/api/eval", createEvalRouter({ authService, ragClient, requireAuth, requireRole }));
  app.use("/api/admin/chats", createChatLogRouter({ database, requireAuth, requireRole }));
  app.use("/api", createQueryRouter({ authService, database, ragClient, config, requireAuth }));

  // Return JSON 404 for unknown API endpoints
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Endpoint not found." });
  });

  // Serve vanilla HTML/CSS/JS frontend from the same origin
  app.use(express.static(config.frontendDir, { index: "index.html" }));
  app.get("/", (_req, res) => {
    res.sendFile(path.join(config.frontendDir, "index.html"));
  });

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
