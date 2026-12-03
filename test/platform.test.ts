import assert from "node:assert/strict";
import { createPlatformAdmin } from "../src/db/bootstrap.js";
import { after, before, describe, test } from "node:test";
import {
  accessTokenFor,
  buildTestApp,
  DEFAULT_TENANT_ID,
  startTestDb,
  type TestDb,
} from "./helpers.js";

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let platformToken: string;
let plainToken: string;

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  app = await buildTestApp(testDb);
  await testDb.sql`
    insert into public.platform_admins (user_id)
    select id from auth.users where email = 'manager@example.com'
  `;
  platformToken = await accessTokenFor(app, "manager@example.com", "manager123");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const newRestaurant = {
  slug: "addis-grill",
  name: "Addis Grill",
  admin: { email: "owner@addisgrill.test", name: "Grill Owner", password: "grill-owner-1" },
};
let grillId = "";

describe("platform administration", () => {
  test("the signed-in user carries their restaurant and platform role", async () => {
    const me = await app.inject({ method: "GET", url: "/auth/me", headers: auth(platformToken) });
    assert.equal(me.json().tenantSlug, "default");
    assert.equal(me.json().tenantName, "Main Restaurant");
    assert.equal(me.json().platformAdmin, true);
  });

  test("creates a restaurant whose admin signs in with its code", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/platform/restaurants",
      headers: auth(platformToken),
      payload: newRestaurant,
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().slug, "addis-grill");
    assert.equal(res.json().adminCount, 1);
    grillId = res.json().id;

    const login = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "grill-owner-1", tenant: "addis-grill" },
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().user.tenantSlug, "addis-grill");
    assert.equal(login.json().user.tenantName, "Addis Grill");
    assert.equal(login.json().user.platformAdmin, false);
    plainToken = login.json().accessToken;

    // Its admin cannot manage the platform.
    const denied = await app.inject({
      method: "GET",
      url: "/platform/restaurants",
      headers: auth(plainToken),
    });
    assert.equal(denied.statusCode, 403);
  });

  test("lists every restaurant with its counts", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/platform/restaurants",
      headers: auth(platformToken),
    });
    const slugs = res.json().restaurants.map((r: { slug: string }) => r.slug);
    assert.deepEqual(slugs, ["default", "addis-grill"]);
  });

  test("refuses taken, reserved and malformed codes", async () => {
    for (const [slug, status, error] of [
      ["addis-grill", 409, "slug_taken"],
      ["platform", 400, "invalid_slug"],
      ["Bad Code", 400, "invalid_slug"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/platform/restaurants",
        headers: auth(platformToken),
        payload: {
          ...newRestaurant,
          slug,
          admin: { ...newRestaurant.admin, email: `${error}@x.test` },
        },
      });
      assert.equal(res.statusCode, status, slug);
      assert.equal(res.json().error, error, slug);
    }
  });

  test("a rename shows on the public sign-in profile", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/platform/restaurants/${grillId}`,
      headers: auth(platformToken),
      payload: { name: "Addis Grill House" },
    });
    assert.equal(res.json().name, "Addis Grill House");
    const pub = await app.inject({ method: "GET", url: "/public/addis-grill/profile" });
    assert.deepEqual(pub.json().restaurant, { slug: "addis-grill", name: "Addis Grill House" });
  });

  test("suspending locks the restaurant out at once; reactivating lets it back in", async () => {
    const suspend = await app.inject({
      method: "PATCH",
      url: `/platform/restaurants/${grillId}`,
      headers: auth(platformToken),
      payload: { active: false },
    });
    assert.equal(suspend.json().active, false);

    // A token issued before the suspension stops working immediately.
    const blocked = await app.inject({
      method: "GET",
      url: "/orders/live",
      headers: auth(plainToken),
    });
    assert.equal(blocked.statusCode, 401);
    assert.equal(blocked.json().error, "restaurant_suspended");
    const login = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "grill-owner-1", tenant: "addis-grill" },
    });
    assert.equal(login.statusCode, 401);
    const pub = await app.inject({ method: "GET", url: "/public/addis-grill/profile" });
    assert.equal(pub.statusCode, 404);

    await app.inject({
      method: "PATCH",
      url: `/platform/restaurants/${grillId}`,
      headers: auth(platformToken),
      payload: { active: true },
    });
    const back = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "grill-owner-1", tenant: "addis-grill" },
    });
    assert.equal(back.statusCode, 200);
  });

  test("a platform admin cannot suspend their own restaurant", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/platform/restaurants/${DEFAULT_TENANT_ID}`,
      headers: auth(platformToken),
      payload: { active: false },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, "own_restaurant");
  });

  test("adds another admin to an existing restaurant", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/platform/restaurants/${grillId}/admins`,
      headers: auth(platformToken),
      payload: { email: "second@addisgrill.test", name: "Second Admin", password: "second-pass-1" },
    });
    assert.equal(res.statusCode, 201, res.body);
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "second@addisgrill.test", password: "second-pass-1" },
    });
    assert.equal(login.json().user.tenantSlug, "addis-grill");
    assert.equal(login.json().user.role, "Administrator");
  });
});

describe("platform-only administrators (/admin)", () => {
  let adminToken = "";

  test("sign in by email; not a restaurant member; no POS sign-in", async () => {
    const created = await createPlatformAdmin(testDb.sql, {
      email: "ops@ethioplate.test",
      name: "Platform Ops",
      password: "platform-ops-1",
    });
    assert.ok(created.ok);
    adminToken = await accessTokenFor(app, "ops@ethioplate.test", "platform-ops-1");
    const me = await app.inject({ method: "GET", url: "/auth/me", headers: auth(adminToken) });
    assert.equal(me.json().platformOnly, true);
    assert.equal(me.json().platformAdmin, true);

    const pos = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "platform-ops-1", tenant: "platform" },
    });
    assert.notEqual(pos.statusCode, 200);
    const pub = await app.inject({ method: "GET", url: "/public/platform/profile" });
    assert.equal(pub.statusCode, 404);
  });

  test("can manage restaurants but not use restaurant screens", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/platform/restaurants",
      headers: auth(adminToken),
    });
    assert.equal(list.statusCode, 200);
    const slugs = list.json().restaurants.map((r: { slug: string }) => r.slug);
    assert.equal(slugs.includes("platform"), false, "the platform itself is not a restaurant");

    for (const url of [
      "/orders/live",
      "/staff",
      "/catalog/menu-items",
      "/modules/records?keys=x",
    ]) {
      const res = await app.inject({ method: "GET", url, headers: auth(adminToken) });
      assert.equal(res.statusCode, 403, url);
      assert.equal(res.json().error, "platform_account", url);
    }
  });

  test("sees a restaurant's activity and staff, and resets a staff password", async () => {
    const detail = await app.inject({
      method: "GET",
      url: `/platform/restaurants/${grillId}`,
      headers: auth(adminToken),
    });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().restaurant.slug, "addis-grill");
    assert.equal(typeof detail.json().stats.ordersLast30Days, "number");
    const owner = detail
      .json()
      .staff.find((s: { email: string }) => s.email === "owner@addisgrill.test");
    assert.ok(owner);

    const reset = await app.inject({
      method: "POST",
      url: `/platform/restaurants/${grillId}/staff/${owner.id}/password`,
      headers: auth(adminToken),
      payload: { password: "new-grill-pass-1" },
    });
    assert.equal(reset.statusCode, 204, reset.body);
    // The reset writes the POS lookup too, so sign-in checks one hash instead
    // of falling back to scanning every lookup-less profile.
    const [afterReset] = await app.sql<{ lookup: string | null }[]>`
      select login_password_lookup as lookup from public.profiles where id = ${owner.id}
    `;
    assert.ok(afterReset?.lookup, "reset should store a login lookup");
    const oldLogin = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "grill-owner-1", tenant: "addis-grill" },
    });
    assert.equal(oldLogin.statusCode, 401);
    const newLogin = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "new-grill-pass-1", tenant: "addis-grill" },
    });
    assert.equal(newLogin.statusCode, 200);

    // A staff member of another restaurant cannot be reached through this one.
    const wrong = await app.inject({
      method: "POST",
      url: `/platform/restaurants/${DEFAULT_TENANT_ID}/staff/${owner.id}/password`,
      headers: auth(adminToken),
      payload: { password: "whatever-123" },
    });
    assert.equal(wrong.statusCode, 404);
  });

  test("overview totals the platform and lists busy and quiet restaurants", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/platform/overview",
      headers: auth(adminToken),
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.daily.length, 30);
    assert.ok(body.totals.restaurants >= 2);
    assert.equal(body.totals.active + body.totals.suspended, body.totals.restaurants);
    const slugs = [...body.topRestaurants, ...body.quietRestaurants].map(
      (r: { slug: string }) => r.slug,
    );
    assert.equal(slugs.includes("platform"), false);
    assert.ok(
      body.quietRestaurants.some((r: { slug: string }) => r.slug === "addis-grill"),
      "a restaurant with no orders yet is quiet",
    );

    const plain = await app.inject({
      method: "GET",
      url: "/platform/overview",
      headers: auth(plainToken),
    });
    assert.equal(plain.statusCode, 403);
  });

  test("adds and removes platform administrators, never itself", async () => {
    const added = await app.inject({
      method: "POST",
      url: "/platform/admins",
      headers: auth(adminToken),
      payload: { email: "second@ethioplate.test", name: "Second Ops", password: "second-ops-1" },
    });
    assert.equal(added.statusCode, 201, added.body);
    assert.equal(added.json().platformOnly, true);
    const secondId = added.json().id;
    const secondToken = await accessTokenFor(app, "second@ethioplate.test", "second-ops-1");

    const dup = await app.inject({
      method: "POST",
      url: "/platform/admins",
      headers: auth(adminToken),
      payload: { email: "second@ethioplate.test", name: "Again", password: "second-ops-1" },
    });
    assert.equal(dup.statusCode, 409);

    const list = await app.inject({
      method: "GET",
      url: "/platform/admins",
      headers: auth(adminToken),
    });
    const admins = list.json().admins as {
      email: string;
      platformOnly: boolean;
      restaurant: { slug: string } | null;
    }[];
    assert.ok(admins.some((a) => a.email === "second@ethioplate.test" && a.platformOnly));
    assert.ok(
      admins.some((a) => a.email === "manager@example.com" && a.restaurant?.slug === "default"),
    );

    const meRes = await app.inject({ method: "GET", url: "/auth/me", headers: auth(adminToken) });
    const self = await app.inject({
      method: "DELETE",
      url: `/platform/admins/${meRes.json().id}`,
      headers: auth(adminToken),
    });
    assert.equal(self.statusCode, 400);

    const removed = await app.inject({
      method: "DELETE",
      url: `/platform/admins/${secondId}`,
      headers: auth(adminToken),
    });
    assert.equal(removed.statusCode, 204, removed.body);
    const after = await app.inject({
      method: "GET",
      url: "/platform/restaurants",
      headers: auth(secondToken),
    });
    assert.notEqual(after.statusCode, 200, "a removed platform-only account loses access at once");
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "second@ethioplate.test", password: "second-ops-1" },
    });
    assert.notEqual(login.statusCode, 200, "and cannot sign in again");
  });

  test("a platform-only account changes its own password", async () => {
    const wrong = await app.inject({
      method: "POST",
      url: "/platform/me/password",
      headers: auth(adminToken),
      payload: { currentPassword: "not-it-123", password: "platform-ops-2" },
    });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error, "wrong_password");

    const ok = await app.inject({
      method: "POST",
      url: "/platform/me/password",
      headers: auth(adminToken),
      payload: { currentPassword: "platform-ops-1", password: "platform-ops-2" },
    });
    assert.equal(ok.statusCode, 204, ok.body);
    adminToken = await accessTokenFor(app, "ops@ethioplate.test", "platform-ops-2");

    // A restaurant account with platform access changes it in its restaurant.
    const restaurantAccount = await app.inject({
      method: "POST",
      url: "/platform/me/password",
      headers: auth(platformToken),
      payload: { currentPassword: "manager123", password: "manager-new-1" },
    });
    assert.equal(restaurantAccount.statusCode, 403);
  });
});
