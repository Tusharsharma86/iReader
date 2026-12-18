import { is, SQL } from "drizzle-orm";
import { PgDialect, getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { aiPointsTable, notificationPrefsTable, pushTokensTable } from "./schema";

// Tables this server owns. Only these are touched. The same database also
// holds other apps' tables (e.g. fintraq_docs), so never sync the whole
// schema with drizzle-kit push: its --force mode drops tables it doesn't know.
const OWNED_TABLES: PgTable[] = [pushTokensTable, notificationPrefsTable, aiPointsTable];

const dialect = new PgDialect();

function q(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function literal(v: unknown): string {
  if (is(v, SQL)) return dialect.sqlToQuery(v).sql;
  if (v === null) return "NULL";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (Array.isArray(v)) {
    const items = v.map((x) => `"${String(x).replace(/["\\]/g, "\\$&")}"`);
    return `'{${items.join(",")}}'`;
  }
  return `'${String(v).replace(/'/g, "''")}'`;
}

function columnDef(col: ReturnType<typeof getTableConfig>["columns"][number]): string {
  let def = `${q(col.name)} ${col.getSQLType()}`;
  if (col.primary) def += " PRIMARY KEY";
  if (col.hasDefault && col.default !== undefined) def += ` DEFAULT ${literal(col.default)}`;
  if (col.notNull && !col.primary) def += " NOT NULL";
  return def;
}

/**
 * Additive-only statements that bring the owned tables up to the Drizzle
 * schema: CREATE TABLE IF NOT EXISTS and ADD COLUMN IF NOT EXISTS. Never
 * drops, renames or changes existing columns. Safe to run on every boot.
 */
export function ensureSchemaStatements(): string[] {
  const out: string[] = [];
  for (const table of OWNED_TABLES) {
    const cfg = getTableConfig(table);
    const name = `${q(cfg.schema ?? "public")}.${q(cfg.name)}`;
    out.push(`CREATE TABLE IF NOT EXISTS ${name} (${cfg.columns.map(columnDef).join(", ")})`);
    // A table this server creates is only ever read and written by the
    // server (owner role, which RLS does not restrict). Turn RLS on so the
    // public Supabase API can't read or write it. Runs only when the table
    // is created, never on existing tables.
    out.push(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
    for (const col of cfg.columns) {
      if (col.primary) continue;
      out.push(`ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS ${columnDef(col)}`);
    }
  }
  return out;
}

/** Runs ensureSchemaStatements() in one transaction. Returns columns added. */
export async function ensureSchema(pool: pg.Pool): Promise<{ added: string[] }> {
  const client = await pool.connect();
  try {
    const before = await client.query<{ c: string }>(
      `select table_name || '.' || column_name as c from information_schema.columns
       where table_schema = 'public' and table_name = any($1)`,
      [OWNED_TABLES.map((t) => getTableConfig(t).name)],
    );
    const had = new Set(before.rows.map((r) => r.c));
    // Only run statements for what's missing, so a normal boot takes no
    // table locks at all.
    const todo = ensureSchemaStatements().filter((stmt) => {
      const m = /^CREATE TABLE IF NOT EXISTS "public"\."([^"]+)"/.exec(stmt)
        ?? /^ALTER TABLE "public"\."([^"]+)" ENABLE ROW LEVEL SECURITY/.exec(stmt);
      if (m) return ![...had].some((c) => c.startsWith(`${m[1]}.`));
      const a = /^ALTER TABLE "public"\."([^"]+)" ADD COLUMN IF NOT EXISTS "([^"]+)"/.exec(stmt);
      return a ? !had.has(`${a[1]}.${a[2]}`) : true;
    });
    if (todo.length) {
      await client.query("BEGIN");
      for (const stmt of todo) await client.query(stmt);
      await client.query("COMMIT");
    }
    const added: string[] = [];
    for (const t of OWNED_TABLES) {
      const cfg = getTableConfig(t);
      for (const col of cfg.columns) {
        const key = `${cfg.name}.${col.name}`;
        if (!had.has(key)) added.push(key);
      }
    }
    return { added };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
