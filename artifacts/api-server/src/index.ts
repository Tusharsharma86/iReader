import app from "./app";
import { logger } from "./lib/logger";
import { initMutedThemesFromDb } from "./lib/push-sender";
import { ensureSchema, pool } from "@workspace/db";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // Add any table or column the code expects but the database lacks.
  // Additive only (never drops or changes anything) and limited to this
  // server's own tables, so it is safe on every boot.
  ensureSchema(pool)
    .then(({ added }) =>
      logger.info({ added }, added.length ? "db schema: added missing columns" : "db schema: up to date"),
    )
    .catch((err) => logger.error({ err }, "db schema check failed"))
    .finally(() => {
      // Load muted themes from DB into memory so push filtering survives restarts.
      initMutedThemesFromDb().catch((e) => logger.warn({ e }, "muted-themes init failed"));
    });
});
