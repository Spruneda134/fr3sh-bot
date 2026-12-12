import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scope: string;
  tokenType: string;
}

export interface OAuthTokenStore {
  load(): Promise<OAuthTokens | null>;
  save(tokens: OAuthTokens): Promise<void>;
}

function encryptionKey(encoded: string): Buffer {
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("X_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return key;
}

function encrypt(tokens: OAuthTokens, encodedKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(encodedKey), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64")).join(".");
}

function decrypt(value: string, encodedKey: string): OAuthTokens {
  const [encodedIv, encodedTag, encodedCiphertext] = value.split(".");
  if (!encodedIv || !encodedTag || !encodedCiphertext) throw new Error("Stored X OAuth token has an invalid encrypted format.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(encodedKey), Buffer.from(encodedIv, "base64"));
  decipher.setAuthTag(Buffer.from(encodedTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64")),
    decipher.final()
  ]).toString("utf8");
  const parsed = JSON.parse(plaintext) as Partial<OAuthTokens>;
  if (!parsed.accessToken || !parsed.refreshToken || !parsed.expiresAt || !parsed.tokenType) {
    throw new Error("Stored X OAuth token payload is incomplete.");
  }
  return {
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    expiresAt: parsed.expiresAt,
    scope: parsed.scope ?? "",
    tokenType: parsed.tokenType
  };
}

export class SupabaseOAuthTokenStore implements OAuthTokenStore {
  constructor(
    private readonly client: SupabaseClient,
    private readonly encodedEncryptionKey: string
  ) {
    encryptionKey(encodedEncryptionKey);
  }

  async load(): Promise<OAuthTokens | null> {
    const { data, error } = await this.client
      .from("x_oauth_tokens")
      .select("encrypted_tokens")
      .eq("id", 1)
      .maybeSingle();
    if (error) throw new Error(`Could not load X OAuth tokens from Supabase: ${error.message}`);
    if (!data) return null;
    return decrypt(data.encrypted_tokens, this.encodedEncryptionKey);
  }

  async save(tokens: OAuthTokens): Promise<void> {
    const { error } = await this.client
      .from("x_oauth_tokens")
      .upsert({ id: 1, encrypted_tokens: encrypt(tokens, this.encodedEncryptionKey), updated_at: new Date().toISOString() });
    if (error) throw new Error(`Could not store X OAuth tokens in Supabase: ${error.message}`);
  }
}
