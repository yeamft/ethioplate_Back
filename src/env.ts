import { z } from "zod";

const booleanish = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATABASE_URL: z.string().url(),
  // TLS to Postgres. Defaults to on for Supabase-hosted databases.
  DATABASE_SSL: booleanish.optional(),
  // Connections this API instance keeps to Postgres. Keep the sum over all
  // instances below the database's (or pooler's) connection limit.
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
  // Comma-separated list of allowed browser origins, e.g. "http://localhost:8080,https://app.example.com".
  CORS_ORIGIN: z.string().default("http://localhost:8080"),
  // Set when running behind Caddy/Nginx so request.ip is the client, not the proxy.
  TRUST_PROXY: booleanish.default(false),

  JWT_SECRET: z.string().min(32, "must be at least 32 characters (use `openssl rand -base64 48`)"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // Refresh cookie is Secure (HTTPS-only) unless explicitly disabled for local HTTP dev.
  COOKIE_SECURE: booleanish.optional(),
  // "strict" when the frontend and API share a site (app.example.com + api.example.com).
  // "none" only if they cannot (e.g. *.vercel.app + api.example.com); requires HTTPS, and
  // some browsers block such third-party cookies, so prefer a shared domain.
  COOKIE_SAME_SITE: z.enum(["strict", "lax", "none"]).default("strict"),
  // When the API is proxied under a path prefix (e.g. Vercel rewrites /api/* -> this server),
  // set this to that prefix so the refresh cookie path matches what the browser sees.
  // e.g. COOKIE_PATH_PREFIX=/api
  COOKIE_PATH_PREFIX: z.string().default(""),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${issues.join("\n")}`);
  }
  return parsed.data;
}
