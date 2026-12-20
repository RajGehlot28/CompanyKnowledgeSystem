"use strict";

const multer = require("multer");
const { RagServiceError } = require("../services/ragClient");
const logger = require("../logger");

function errorHandler(err, _req, res, _next) {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "One or more files exceed the maximum allowed size."
        : err.code === "LIMIT_FILE_COUNT"
          ? "Too many files uploaded in a single request."
          : "Invalid file upload request.";
    return res.status(400).json({ error: message });
  }

  if (err instanceof RagServiceError) {
    const status = err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 502;
    return res.status(status).json({ error: err.message });
  }

  if (err && err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }

  logger.error(`Unhandled error: ${err && err.name ? err.name : "UnknownError"}`);
  return res.status(500).json({ error: "An internal server error occurred." });
}

module.exports = { errorHandler };
