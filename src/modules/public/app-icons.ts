import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

// Install icons for a restaurant's PWA, drawn from the logo in its profile.
//
// The logo is either an uploaded image (a data: URL stored in the profile) or
// a link. Links are only fetched from Cloudinary: any other address would let
// a restaurant admin make this server request arbitrary hosts (internal ones
// included). Restaurants without a usable logo get the generic EthioPlate icon.

export const ICON_FILES = {
  "192.png": { size: 192, content: 0.88 },
  "512.png": { size: 512, content: 0.88 },
  // Android crops maskable icons to a circle or squircle: keep the logo in the safe zone.
  "maskable-512.png": { size: 512, content: 0.72 },
  // iOS home screen (apple-touch-icon).
  "180.png": { size: 180, content: 0.86 },
  // Browser tab.
  "48.png": { size: 48, content: 0.96 },
} as const;
export type IconFile = keyof typeof ICON_FILES;

const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const ALLOWED_LOGO_HOSTS = new Set(["res.cloudinary.com"]);
const DEFAULT_ICON_PATH = fileURLToPath(
  new URL("../../../assets/default-icon-512.png", import.meta.url),
);

let defaultIcon: Promise<Buffer> | null = null;
const readDefaultIcon = () => (defaultIcon ??= readFile(DEFAULT_ICON_PATH));

/** Short, stable version of a logo, for cache-busting icon URLs when it changes. */
export function logoVersion(logoUrl: string | null | undefined) {
  return createHash("sha256")
    .update(logoUrl?.trim() || "default")
    .digest("hex")
    .slice(0, 12);
}

/** True when the logo can be drawn (uploaded image or Cloudinary link). */
export function isUsableLogo(logoUrl: string | null | undefined) {
  const value = logoUrl?.trim() ?? "";
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ALLOWED_LOGO_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

// One download per logo, shared by every icon size and by concurrent requests
// (Cloudinary can take several seconds). Failed downloads are not kept.
const logoCache = new Map<string, Promise<Buffer | null>>();
const LOGO_CACHE_MAX = 100;

function loadLogo(logoUrl: string): Promise<Buffer | null> {
  const key = logoVersion(logoUrl);
  const hit = logoCache.get(key);
  if (hit) return hit;
  const loading = downloadLogo(logoUrl);
  loading.then(
    (bytes) => bytes || logoCache.delete(key),
    () => logoCache.delete(key),
  );
  if (logoCache.size >= LOGO_CACHE_MAX) logoCache.delete(logoCache.keys().next().value!);
  logoCache.set(key, loading);
  return loading;
}

async function downloadLogo(logoUrl: string): Promise<Buffer | null> {
  const value = logoUrl.trim();
  if (value.startsWith("data:")) {
    const bytes = Buffer.from(value.slice(value.indexOf(",") + 1), "base64");
    return bytes.length > 0 && bytes.length <= MAX_LOGO_BYTES ? bytes : null;
  }
  const res = await fetch(value, {
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok || !res.headers.get("content-type")?.startsWith("image/")) return null;
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_LOGO_BYTES) return null;
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.length <= MAX_LOGO_BYTES ? bytes : null;
}

async function draw(source: Buffer, file: IconFile) {
  const { size, content } = ICON_FILES[file];
  const inner = Math.round(size * content);
  const white = { r: 255, g: 255, b: 255, alpha: 1 };
  const logo = await sharp(source, { limitInputPixels: 40_000_000 })
    .flatten({ background: white })
    .resize(inner, inner, { fit: "contain", background: white })
    .png()
    .toBuffer();
  return sharp({ create: { width: size, height: size, channels: 3, background: white } })
    .composite([{ input: logo, gravity: "centre" }])
    .png()
    .toBuffer();
}

// Drawing is cheap but not free; keep recent icons (keyed by logo version) in memory.
const cache = new Map<string, Promise<Buffer>>();
const CACHE_MAX = 300;

/** The PNG for one icon size of this logo, falling back to the generic icon. */
export function renderIcon(logoUrl: string | null | undefined, file: IconFile): Promise<Buffer> {
  const key = `${logoVersion(logoUrl)}:${file}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let logoFailed = false;
  const rendered = (async () => {
    if (isUsableLogo(logoUrl)) {
      try {
        const logo = await loadLogo(logoUrl!);
        if (logo) return await draw(logo, file);
      } catch {
        // Unreadable or unreachable logo: use the generic icon instead.
      }
      logoFailed = true;
    }
    return draw(await readDefaultIcon(), file);
  })();
  // Do not remember a fallback caused by a failed fetch: the next request retries the logo.
  rendered.then(
    () => logoFailed && cache.delete(key),
    () => cache.delete(key),
  );

  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, rendered);
  return rendered;
}
