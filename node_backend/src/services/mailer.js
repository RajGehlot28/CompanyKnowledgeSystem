"use strict";

const nodemailer = require("nodemailer");

/** Returns { send } or null when no SMTP server is configured. */
function createMailer(config) {
  if (!config.smtpHost) {
    return null;
  }
  const transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpPort === 465,
    // On other ports, refuse to send the password over an unencrypted connection
    requireTLS: config.smtpPort !== 465,
    auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword } : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({ from: config.alertEmailFrom, to, subject, text });
    },
  };
}

module.exports = { createMailer };
