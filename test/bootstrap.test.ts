import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createRestaurantAdmin, seededAdminPasswordActive } from "../src/db/bootstrap.js";
import { buildTestApp, startTestDb, type TestDb } from "./helpers.js";

let testDb: TestDb;

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
});

after(async () => {
  await testDb?.stop();
});

const owner = {
  slug: "addis-grill",
  name: "Addis Grill",
  adminEmail: "Owner@AddisGrill.test",
  adminName: "Abebe Kebede",
  adminPassword: "grill-owner-1",
};

describe("creating a restaurant and its first administrator", () => {
  test("a new restaurant's admin can sign in by email and by POS password", async () => {
    const result = await createRestaurantAdmin(testDb.sql, owner);
    assert.ok(result.ok);
    assert.equal(result.tenantCreated, true);

    const app = await buildTestApp(testDb);
    const byEmail = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "owner@addisgrill.test", password: owner.adminPassword },
    });
    assert.equal(byEmail.statusCode, 200);
    const user = byEmail.json().user;
    assert.equal(user.role, "Administrator");
    assert.equal(user.tenantId, result.tenantId);
    assert.equal(user.avatar, "AK");

    const byPassword = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: owner.adminPassword, tenant: "addis-grill" },
    });
    assert.equal(byPassword.statusCode, 200);

    // The new restaurant sees only its own staff.
    const staff = await app.inject({
      method: "GET",
      url: "/staff",
      headers: { authorization: `Bearer ${byEmail.json().accessToken}` },
    });
    assert.deepEqual(
      staff.json().staff.map((s: { email: string }) => s.email),
      ["owner@addisgrill.test"],
    );
    await app.close();
  });

  test("adds an admin to an existing restaurant without renaming it", async () => {
    const result = await createRestaurantAdmin(testDb.sql, {
      ...owner,
      name: undefined,
      adminEmail: "second@addisgrill.test",
      adminName: "Second Admin",
      adminPassword: "second-admin-1",
    });
    assert.ok(result.ok);
    assert.equal(result.tenantCreated, false);
    const [tenant] = await testDb.sql`select name from public.tenants where slug = 'addis-grill'`;
    assert.equal(tenant!.name, "Addis Grill");
  });

  test("refuses bad input and duplicates, writing nothing", async () => {
    const count = async () =>
      Number((await testDb.sql`select count(*)::int as n from public.tenants`)[0]!.n);
    const before = await count();

    const cases: [Partial<typeof owner>, string][] = [
      [{ slug: "Bad Slug" }, "invalid_slug"],
      [{ adminPassword: "short" }, "weak_password"],
      [{ adminPassword: "manager123" }, "weak_password"],
      [{ adminEmail: "not-an-email" }, "invalid_email"],
      [{ slug: "brand-new", name: "" }, "invalid_name"],
      [{ slug: "brand-new", name: "New" }, "email_in_use"],
      [{ adminEmail: "third@addisgrill.test" }, "password_in_use"],
    ];
    for (const [patch, error] of cases) {
      const result = await createRestaurantAdmin(testDb.sql, { ...owner, ...patch });
      assert.equal(result.ok, false, JSON.stringify(patch));
      assert.equal(!result.ok && result.error, error, JSON.stringify(patch));
    }
    assert.equal(await count(), before);
  });

  test("detects the publicly known seeded admin password", async () => {
    assert.equal(await seededAdminPasswordActive(testDb.sql), true);
    await testDb.sql`
      update auth.users set encrypted_password = extensions.crypt('changed-pass', extensions.gen_salt('bf'))
      where email = 'manager@example.com'
    `;
    assert.equal(await seededAdminPasswordActive(testDb.sql), false);
  });
});
