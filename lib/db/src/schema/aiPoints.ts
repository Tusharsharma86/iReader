import { pgTable, text, timestamp, integer } from "drizzle-orm/pg-core";

// AI Feed: the five AI points under each story card, generated ahead of time
// on the server so the app never waits for them. One row per story key
// (event cluster or single article). Owned by iReader only.
export const aiPointsTable = pgTable("ireader_ai_points", {
  key: text("key").primaryKey(),
  points: text("points").array().notNull().default([]),
  articleCount: integer("article_count").notNull().default(0),
  headline: text("headline").notNull().default(""),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
