import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { RpcClient } from "../../src/database/supabase.repository.js";

const migrationsDir = join(process.cwd(), "supabase", "migrations");

/** Runs the real migrations on an in-process Postgres and exposes them through a supabase-js-like rpc(). */
export async function createTestDatabase() {
  const db = new PGlite();
  // Supabase provides these roles; recreate them so the real migrations run unchanged.
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  await db.exec(`
    create schema if not exists auth;
    create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  `);
  for (const file of readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort()) {
    try {
      await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
    } catch (error) {
      throw new Error(`Migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const client: RpcClient = {
    async rpc(fn, args) {
      if (!/^((bot)|(dashboard))_\w+$/.test(fn)) throw new Error(`unexpected function ${fn}`);
      try {
        const result = await db.query<{ r: unknown }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(args.p)]);
        return { data: result.rows[0]?.r ?? null, error: null };
      } catch (error) {
        return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    }
  };
  const reset = async () => {
    await db.exec("truncate clubs, players, worker_locks restart identity cascade");
  };
  return { db, client, reset };
}
