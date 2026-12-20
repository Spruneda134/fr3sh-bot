import type { Env } from "../config/env.js";
import { createSupabaseClient } from "./client.js";
import { MemoryRepository } from "./memory.repository.js";
import type { BotRepository } from "./repository.js";
import { SupabaseRepository, type ClubIdentity } from "./supabase.repository.js";

/** Commands that never touch production data and therefore run on isolated in-memory storage. */
export const ISOLATED_COMMANDS = ["once", "dry-run", "seed", "simulate", "preview-tweets", "inspect-club", "check-api", "preview-notifications", "test-notification"] as const;
/** Commands that operate on the real database and must never fall back to memory. */
export const PRODUCTION_COMMANDS = ["status", "init-baseline", "health", "incidents", "metrics"] as const;

export function clubIdentityFromEnv(env: Env): ClubIdentity {
  const external = env.CLUB_ID || "unconfigured";
  const platform = env.CLUB_PLATFORM || "unknown";
  return { id: `${platform}:${external}`, externalClubId: external, name: env.CLUB_NAME, platform };
}

export class ProductionStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionStorageError";
  }
}

/** Throws when Supabase is not configured: production never degrades to in-memory storage. */
export function createProductionRepository(env: Env, fetcher: typeof fetch = fetch): SupabaseRepository {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new ProductionStorageError("SUPABASE_URL and SUPABASE_SECRET_KEY are required for persistent storage; refusing to use in-memory storage.");
  }
  if (!env.CLUB_ID || !env.CLUB_PLATFORM) {
    throw new ProductionStorageError("CLUB_ID and CLUB_PLATFORM are required to identify the club in persistent storage.");
  }
  const client = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, fetcher);
  if (!client) throw new ProductionStorageError("Unable to create the Supabase client.");
  return new SupabaseRepository(client, clubIdentityFromEnv(env));
}

export function createIsolatedRepository(): MemoryRepository {
  return new MemoryRepository();
}

export function createRepositoryForCommand(command: string, env: Env): BotRepository {
  if ((PRODUCTION_COMMANDS as readonly string[]).includes(command)) return createProductionRepository(env);
  return createIsolatedRepository();
}
