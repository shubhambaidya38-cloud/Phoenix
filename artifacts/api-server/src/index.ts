import "dotenv/config";
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import app, { mountFrontend } from "./app";
import { logger } from "./lib/logger";
import { ensureTables } from "./lib/migrate";
import { cleanupExpiredArolinkKeys } from "./routes/admin";

const rawPort = process.env["PORT"] || "3000";
const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function start() {
  await ensureTables();
  await mountFrontend(app);

  cleanupExpiredArolinkKeys().catch((err) => {
    logger.warn({ err }, "Unable to clean up expired Arolinks keys");
  });

  const cleanupTimer = setInterval(() => {
    cleanupExpiredArolinkKeys().catch((err) => {
      logger.warn({ err }, "Unable to clean up expired Arolinks keys");
    });
  }, 15 * 60 * 1000);
  cleanupTimer.unref();

  app.listen(port, "0.0.0.0", (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }
    logger.info({ port }, "Server listening");
  });
}

if (!process.env.VERCEL) {
  start().catch((err) => {
    logger.error({ err }, "Failed to start server");
    process.exit(1);
  });
}

export default app;
