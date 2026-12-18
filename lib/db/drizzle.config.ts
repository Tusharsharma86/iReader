import { defineConfig } from "drizzle-kit";
import path from "path";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

export default defineConfig({
  schema: path.join(__dirname, "./src/schema/index.ts"),
  dialect: "postgresql",
  // The database is shared with other apps (e.g. fintraq_docs). Limit
  // drizzle-kit to this server's tables so push can never drop theirs.
  tablesFilter: ["push_tokens", "notification_prefs", "ireader_ai_points"],
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
