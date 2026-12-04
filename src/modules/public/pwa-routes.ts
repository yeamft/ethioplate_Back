import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { findActiveTenantIdBySlug } from "../auth/repository.js";
import { ICON_FILES, logoVersion, renderIcon, type IconFile } from "./app-icons.js";

// Per-restaurant install data for the PWA: each restaurant's app installs with
// its own name and logo. The client points <link rel="manifest"> and the
// apple-touch / tab icons here once it knows which restaurant the device uses.

export type PwaRoutesOptions = {
  /** Web app origins allowed to install from these manifests (the CORS list). */
  appOrigins: readonly string[];
  /** CORS_ORIGIN=*: any http(s) origin may install. */
  allowAnyOrigin?: boolean;
};

const tenantParams = z.object({ tenant: z.string().trim().min(1).max(100) });
const publicRateLimit = { rateLimit: { max: 120, timeWindow: "1 minute" } };
const THEME_COLOR = "#d7371d";

type Profile = { name?: unknown; shortName?: unknown; tagline?: unknown; logoUrl?: unknown };
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const pwaRoutes: FastifyPluginAsyncZod<PwaRoutesOptions> = async (app, opts) => {
  const notFound = { error: "not_found", message: "Restaurant not found" };
  const appOrigins = new Set(opts.appOrigins.map((origin) => origin.replace(/\/+$/, "")));

  async function restaurant(slug: string) {
    const tenantId = await findActiveTenantIdBySlug(app.sql, slug);
    if (!tenantId) return null;
    const [[record], [tenant]] = await Promise.all([
      app.sql<{ data: Profile | null }[]>`
        select data from public.module_records
        where tenant_id = ${tenantId} and module_key = 'settings'
          and record_id = 'restaurant_profile' and active
      `,
      app.sql<
        { slug: string; name: string }[]
      >`select slug, name from public.tenants where id = ${tenantId}`,
    ]);
    const profile = record?.data ?? {};
    const name = text(profile.name) || tenant!.name;
    return {
      slug: tenant!.slug,
      name,
      shortName: text(profile.shortName) || name,
      description: text(profile.tagline) || `${name} point of sale`,
      logoUrl: text(profile.logoUrl),
    };
  }

  app.get(
    "/public/:tenant/manifest.webmanifest",
    {
      config: publicRateLimit,
      schema: {
        params: tenantParams,
        querystring: z.object({ origin: z.string().url() }),
      },
    },
    async (request, reply) => {
      // start_url and scope must be on the app's own origin; only trusted app
      // origins are accepted so this cannot advertise someone else's site.
      const origin = new URL(request.query.origin).origin;
      const webOrigin = origin.startsWith("https://") || origin.startsWith("http://");
      if (!(opts.allowAnyOrigin ? webOrigin : appOrigins.has(origin))) {
        return reply.code(400).send({ error: "bad_origin", message: "Unknown app origin" });
      }
      const found = await restaurant(request.params.tenant);
      if (!found) return reply.code(404).send(notFound);

      // Icon URLs are relative to this manifest, so they resolve to this API.
      const v = logoVersion(found.logoUrl);
      const icon = (file: IconFile, purpose: "any" | "maskable") => ({
        src: `icons/${file}?v=${v}`,
        sizes: `${ICON_FILES[file].size}x${ICON_FILES[file].size}`,
        type: "image/png",
        purpose,
      });
      reply.header("cache-control", "no-cache");
      reply.type("application/manifest+json");
      return {
        // Same id as the static manifest, so an existing install is updated, not duplicated.
        id: `${origin}/`,
        name: found.name,
        short_name: found.shortName.slice(0, 30),
        description: found.description,
        lang: "en",
        start_url: `${origin}/app`,
        scope: `${origin}/`,
        display: "standalone",
        background_color: "#ffffff",
        theme_color: THEME_COLOR,
        prefer_related_applications: false,
        icons: [
          icon("192.png", "any"),
          icon("512.png", "any"),
          icon("maskable-512.png", "maskable"),
        ],
      };
    },
  );

  app.get(
    "/public/:tenant/icons/:file",
    {
      config: publicRateLimit,
      schema: {
        params: tenantParams.extend({
          file: z.enum(Object.keys(ICON_FILES) as [IconFile, ...IconFile[]]),
        }),
      },
    },
    async (request, reply) => {
      const found = await restaurant(request.params.tenant);
      if (!found) return reply.code(404).send(notFound);
      const png = await renderIcon(found.logoUrl, request.params.file);
      // URLs carry ?v=<logo version>, so a new logo is a new URL; still revalidate daily.
      reply.header("cache-control", "public, max-age=86400");
      reply.header("cross-origin-resource-policy", "cross-origin");
      return reply.type("image/png").send(png);
    },
  );
};
