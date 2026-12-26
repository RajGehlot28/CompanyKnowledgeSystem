"use strict";

const express = require("express");
const { DEMO_ACCOUNTS } = require("../demo/demoData");

/** Tells the pages whether this is the public demo. */
function createDemoRouter({ config }) {
  const router = express.Router();

  router.get("/", (_req, res) => {
    if (!config.demoMode) {
      return res.status(200).json({ enabled: false });
    }
    return res.status(200).json({
      enabled: true,
      emails: Object.values(DEMO_ACCOUNTS).map((account) => account.email),
    });
  });

  return router;
}

module.exports = { createDemoRouter };
