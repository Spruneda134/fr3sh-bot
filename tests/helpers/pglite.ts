import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { RpcClient } from "../../src/database/supabase.repository.js";

const migrationsDir = join(process.cwd(), "supabase", "migrations");

/** Runs the real migrations on an in-process Postgres and exposes them through a supabase-js-like rpc(). */
export async function createTestDatabase(options: { serviceRole?: boolean; throughMigration?: string } = {}) {
  const db = new PGlite();
  // Supabase provides these roles; recreate them so the real migrations run unchanged.
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;");
  if (options.serviceRole) {
    // Supabase grants its service role access to application tables by default; migrations may revoke it.
    await db.exec(`
      alter default privileges in schema public grant all on tables to service_role;
      alter default privileges in schema public grant all on sequences to service_role;
    `);
  }
  await db.exec(`
    create schema if not exists auth;
    create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  `);
  for (const file of readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort()) {
    if (options.throughMigration && file > options.throughMigration) break;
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
        const sql = `select public.${fn}($1::jsonb) as r`;
        const params = [JSON.stringify(args.p)];
        const result = options.serviceRole
          ? await db.transaction(async tx => {
            await tx.exec("set local role service_role");
            return tx.query<{ r: unknown }>(sql, params);
          })
          : await db.query<{ r: unknown }>(sql, params);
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
