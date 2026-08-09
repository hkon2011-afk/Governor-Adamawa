/**
 * Applies db/schema.sql to the database in DATABASE_URL.
 * Usage:  npm run db:migrate
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Add it to .env.local or export it before running the migration.");
    process.exit(1);
  }

  const sql = await readFile(path.join(process.cwd(), "db", "schema.sql"), "utf8");
  const pool = new Pool({
    connectionString: url,
    ssl: process.env.PGSSLMODE === "require" || /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined,
  });

  try {
    await pool.query(sql);
    console.log("Schema applied successfully.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
