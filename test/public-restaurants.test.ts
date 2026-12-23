import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildTestApp, startTestDb, type TestDb } from "./helpers.js";

let db: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;

type ListBody = {
  restaurants: { slug: string; name: string; shortName: string | null; logoUrl: string | null }[];
};

before(async () => {
  db = await startTestDb();
  app = await buildTestApp(db);
  await db.sql`
    insert into public.tenants (slug, name, kind, active) values
      ('blue-nile', 'Blue Nile Grill', 'restaurant', true),
      ('closed-cafe', 'Closed Cafe', 'restaurant', false)
  `;
  const [blueNile] = await db.sql<{ id: string }[]>`select id from public.tenants where slug = 'blue-nile'`;
  await db.sql`
    insert into public.module_records (tenant_id, module_key, record_id, data, position, active)
    values (${blueNile!.id}, 'settings', 'restaurant_profile',
            ${JSON.stringify({ name: "Blue Nile", shortName: "BN", logoUrl: "https://example.test/bn.png" })}::jsonb,
            0, true)
  `;
});

after(async () => {
  await app?.close();
  await db?.stop();
});

const list = async () => {
  const res = await app.inject({ method: "GET", url: "/public/restaurants" });
  assert.equal(res.statusCode, 200);
  return res.json() as ListBody;
};

test("lists nothing while multi-restaurant mode is off", async () => {
  assert.deepEqual((await list()).restaurants, []);
});

test("lists active restaurants with their branding in multi-restaurant mode", async () => {
  await db.sql`update public.platform_settings set multi_restaurant_enabled = true where id = true`;
  const { restaurants } = await list();
  const slugs = restaurants.map((r) => r.slug);
  assert.ok(slugs.includes("default"));
  assert.ok(slugs.includes("blue-nile"));
  assert.equal(slugs.includes("closed-cafe"), false, "suspended restaurants are not offered");
  const blueNile = restaurants.find((r) => r.slug === "blue-nile")!;
  assert.equal(blueNile.name, "Blue Nile");
  assert.equal(blueNile.shortName, "BN");
  assert.equal(blueNile.logoUrl, "https://example.test/bn.png");
});
