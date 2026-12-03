import { createHash, createHmac } from "node:crypto";
import { verify } from "@node-rs/bcrypt";
import type { Queryable } from "../../db/client.js";

// Keyed lookup for POS (password-only) sign-in, so a sign-in bcrypt-checks one
// profile instead of every staff member of the restaurant.
//
// lookup = "<key id>:" + HMAC-SHA256(key, tenant id + password). The key is
// derived from the server secret, so a database dump alone cannot be used to
// brute-force short PINs. The key id prefix lets the server notice lookups made
// with an older secret: those rows fall back to the bcrypt scan and are
// re-keyed on their next successful sign-in.

let key: Buffer | null = null;
let keyId = "";

export function configureLoginLookup(secret: string) {
  key = createHmac("sha256", secret).update("ethioplate:pos-login-lookup:v1").digest();
  keyId = createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/**
 * Null when no key is configured (CLI scripts writing staff outside the API):
 * those profiles use the bcrypt scan until their first sign-in through the API.
 */
export function loginLookup(tenantId: string, password: string) {
  if (!key) return null;
  return `${keyId}:${createHmac("sha256", key).update(`${tenantId}\n${password}`).digest("hex")}`;
}

/**
 * Profiles (alias p) that may hold this password: the one whose lookup matches,
 * plus any whose lookup is missing or was made with another key.
 */
export function lookupCandidates(sql: Queryable, tenantId: string, password: string) {
  if (!key) return sql`true`;
  return sql`(
    p.login_password_lookup = ${loginLookup(tenantId, password)}
    or p.login_password_lookup is null
    or left(p.login_password_lookup, 9) <> ${`${keyId}:`}
  )`;
}

/**
 * The candidates whose bcrypt hash matches the password. Checked in Node, not
 * with pgcrypto in the query: Postgres runs crypt() one row after another in a
 * single backend (~130 ms each), while these run in parallel on the libuv
 * thread pool, and the CPU cost stays on the API instead of the database.
 * Every candidate is checked, so a password shared by two profiles is seen.
 */
export async function matchingPasswordHashes<T extends { login_password_hash: string }>(
  password: string,
  candidates: readonly T[],
): Promise<T[]> {
  const matches = await Promise.all(
    candidates.map((c) =>
      // A malformed hash cannot match anything; it must not fail the sign-in.
      verify(password, c.login_password_hash).catch(() => false),
    ),
  );
  return candidates.filter((_, i) => matches[i]);
}
