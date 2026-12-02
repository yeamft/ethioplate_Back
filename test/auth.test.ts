import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { REFRESH_COOKIE } from "../src/modules/auth/routes.js";
import { accessTokenFor, buildTestApp, createStaff, startTestDb, type TestDb } from "./helpers.js";

// Seeded by supabase/migrations/020_seed_admin_user.sql
const ADMIN = { email: "manager@example.com", password: "manager123" };

let testDb: TestDb;

before(async () => {
  testDb = await startTestDb();
});

after(async () => {
  await testDb?.stop();
});

const refreshCookieOf = (res: LightMyRequestResponse) =>
  res.cookies.find((c) => c.name === REFRESH_COOKIE);

describe("POST /auth/login (email + password)", () => {
  test("signs in, returns an access token and sets an httpOnly refresh cookie", async () => {
    const app = await buildTestApp(testDb);
    const res = await app.inject({ method: "POST", url: "/auth/login", payload: ADMIN });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.tokenType, "Bearer");
    assert.equal(body.expiresIn, 900);
    assert.equal(body.user.email, ADMIN.email);
    assert.equal(body.user.role, "Administrator");
    assert.equal(body.user.tenantId, "00000000-0000-4000-8000-000000000001");

    const cookie = refreshCookieOf(res);
    assert.ok(cookie?.value);
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.path, "/auth");
    assert.equal(cookie.sameSite, "Strict");

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().id, body.user.id);
    await app.close();
  });

  test("cross-site deployments can use SameSite=None, which forces Secure", async () => {
    const app = await buildTestApp(testDb, { env: { COOKIE_SAME_SITE: "none" } });
    const res = await app.inject({ method: "POST", url: "/auth/login", payload: ADMIN });
    const cookie = refreshCookieOf(res)!;
    assert.equal(cookie.sameSite, "None");
    assert.equal(cookie.secure, true);
    await app.close();
  });

  test("email match is case-insensitive", async () => {
    const app = await buildTestApp(testDb);
    const res = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { ...ADMIN, email: "Manager@Example.com" },
    });
    assert.equal(res.statusCode, 200);
    await app.close();
  });

  test("rejects a wrong password and an unknown email the same way", async () => {
    const app = await buildTestApp(testDb);
    const wrong = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: ADMIN.email, password: "nope" },
    });
    const unknown = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "ghost@example.com", password: "manager123" },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(unknown.statusCode, 401);
    assert.deepEqual(wrong.json(), unknown.json());
    assert.equal(refreshCookieOf(wrong), undefined);
    await app.close();
  });

  test("rejects malformed input with 400", async () => {
    const app = await buildTestApp(testDb);
    const res = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "not-an-email", password: "" },
    });
    assert.equal(res.statusCode, 400);
    await app.close();
  });

  test("rate-limits repeated attempts from one client", async () => {
    const app = await buildTestApp(testDb);
    const attempt = () =>
      app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: ADMIN.email, password: "wrong" },
      });
    for (let i = 0; i < 10; i++) assert.equal((await attempt()).statusCode, 401);
    assert.equal((await attempt()).statusCode, 429);
    await app.close();
  });
});

describe("POST /auth/login/password (password-only POS login)", () => {
  test("signs in the staff member whose login password matches", async () => {
    await createStaff(testDb.sql, {
      email: "waiter.abebe@example.com",
      password: "account-pass-1",
      name: "Abebe",
      loginPassword: "4711",
    });
    const app = await buildTestApp(testDb);
    const res = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "4711" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().user.name, "Abebe");
    assert.equal(res.json().user.role, "Waiter");
    assert.ok(refreshCookieOf(res)?.value);
    await app.close();
  });

  test("rejects an unknown password and an unknown tenant", async () => {
    const app = await buildTestApp(testDb);
    const wrong = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "0000" },
    });
    const noTenant = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "manager123", tenant: "other-restaurant" },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(noTenant.statusCode, 401);
    await app.close();
  });

  test("refuses a password shared by two accounts instead of guessing", async () => {
    await createStaff(testDb.sql, {
      email: "twin.one@example.com",
      password: "a-1",
      name: "Twin One",
      loginPassword: "2222",
    });
    await createStaff(testDb.sql, {
      email: "twin.two@example.com",
      password: "a-2",
      name: "Twin Two",
      loginPassword: "2222",
    });
    const app = await buildTestApp(testDb);
    const res = await app.inject({
      method: "POST",
      url: "/auth/login/password",
      payload: { password: "2222" },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "ambiguous_password");
    assert.equal(refreshCookieOf(res), undefined);
    await app.close();
  });

  test("stores a keyed lookup on first sign-in; a changed password drops it", async () => {
    const id = await createStaff(testDb.sql, {
      email: "waiter.lookup@example.com",
      password: "account-pass-2",
      name: "Lookup",
      loginPassword: "5150",
    });
    const app = await buildTestApp(testDb);
    const login = (password: string) =>
      app.inject({ method: "POST", url: "/auth/login/password", payload: { password } });
    const lookupOf = async () =>
      (await testDb.sql<{ l: string | null }[]>`
        select login_password_lookup as l from public.profiles where id = ${id}`)[0]!.l;

    assert.equal(await lookupOf(), null, "created outside the API: no lookup yet");
    assert.equal((await login("5150")).statusCode, 200);
    const lookup = await lookupOf();
    assert.ok(lookup && !lookup.includes("5150"), "lookup is stored and does not reveal the PIN");
    assert.equal((await login("5150")).statusCode, 200, "signs in through the lookup");

    // Any writer that changes the hash without a lookup clears the old one.
    await testDb.sql`
      update public.profiles set login_password_hash = extensions.crypt('6160', extensions.gen_salt('bf'))
      where id = ${id}`;
    assert.equal(await lookupOf(), null);
    assert.equal((await login("5150")).statusCode, 401, "the old PIN stops working");
    assert.equal((await login("6160")).statusCode, 200, "the new PIN works");
    await app.close();
  });

  test("a whole restaurant can sign in from one IP; wrong passwords are limited", async () => {
    // Own database: profiles left over from other tests have no lookup yet and
    // would each cost a bcrypt check per sign-in (the path before migration 0014).
    const db = await startTestDb();
    const pins = Array.from({ length: 15 }, (_, i) => `90${String(i).padStart(4, "0")}`);
    const app = await buildTestApp(db);
    const admin = await accessTokenFor(app, ADMIN.email, ADMIN.password);
    // Created on the Staff page (through the API), as a manager would.
    for (const [i, pin] of pins.entries()) {
      const res = await app.inject({
        method: "POST",
        url: "/staff",
        headers: { authorization: `Bearer ${admin}` },
        payload: { name: `Crowd ${i}`, role: "Waiter", password: pin },
      });
      assert.equal(res.statusCode, 201, res.body);
    }
    const login = (password: string) =>
      app.inject({ method: "POST", url: "/auth/login/password", payload: { password } });

    const results = await Promise.all(pins.map((pin) => login(pin)));
    assert.deepEqual(
      results.map((r) => r.statusCode),
      pins.map(() => 200),
      "15 waiters on the same Wi-Fi all get in (the old limit allowed 10 a minute)",
    );

    let attempts = 0;
    let status = 401;
    while (status === 401 && attempts < 40) {
      status = (await login(`wrong-${attempts}`)).statusCode;
      attempts++;
    }
    assert.equal(status, 429, "repeated wrong passwords are refused");
    assert.ok(attempts <= 21, `refused after at most 20 wrong passwords (took ${attempts})`);
    await app.close();
    await db.stop();
  });
});

describe("refresh, logout and deactivation", () => {
  async function login(app: Awaited<ReturnType<typeof buildTestApp>>) {
    const res = await app.inject({ method: "POST", url: "/auth/login", payload: ADMIN });
    assert.equal(res.statusCode, 200);
    return refreshCookieOf(res)!.value;
  }
  const refresh = (app: Awaited<ReturnType<typeof buildTestApp>>, token: string) =>
    app.inject({ method: "POST", url: "/auth/refresh", cookies: { [REFRESH_COOKIE]: token } });

  test("refresh rotates the token and returns a new access token", async () => {
    const app = await buildTestApp(testDb);
    const first = await login(app);
    const res = await refresh(app, first);
    assert.equal(res.statusCode, 200);
    assert.ok(res.json().accessToken);
    const second = refreshCookieOf(res)!.value;
    assert.notEqual(second, first);
    assert.equal((await refresh(app, second)).statusCode, 200);
    await app.close();
  });

  test("reusing a rotated token revokes the whole session", async () => {
    const app = await buildTestApp(testDb);
    const first = await login(app);
    const second = refreshCookieOf(await refresh(app, first))!.value;

    const replay = await refresh(app, first);
    assert.equal(replay.statusCode, 401);
    // The legitimate, newer token is revoked too.
    assert.equal((await refresh(app, second)).statusCode, 401);
    await app.close();
  });

  test("refresh without a cookie or with a garbage cookie is 401", async () => {
    const app = await buildTestApp(testDb);
    assert.equal((await app.inject({ method: "POST", url: "/auth/refresh" })).statusCode, 401);
    assert.equal((await refresh(app, "garbage")).statusCode, 401);
    await app.close();
  });

  test("logout revokes the session and clears the cookie", async () => {
    const app = await buildTestApp(testDb);
    const token = await login(app);
    const res = await app.inject({
      method: "POST",
      url: "/auth/logout",
      cookies: { [REFRESH_COOKIE]: token },
    });
    assert.equal(res.statusCode, 204);
    assert.equal(refreshCookieOf(res)?.value, "");
    assert.equal((await refresh(app, token)).statusCode, 401);
    await app.close();
  });

  test("a deactivated account cannot sign in, refresh, or read /auth/me", async () => {
    const id = await createStaff(testDb.sql, {
      email: "leaving@example.com",
      password: "bye-pass",
      name: "Leaving",
    });
    const app = await buildTestApp(testDb);
    const res = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "leaving@example.com", password: "bye-pass" },
    });
    assert.equal(res.statusCode, 200);
    const { accessToken } = res.json();
    const token = refreshCookieOf(res)!.value;

    await testDb.sql`update public.profiles set active = false where id = ${id}`;

    const again = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "leaving@example.com", password: "bye-pass" },
    });
    assert.equal(again.statusCode, 401);
    assert.equal((await refresh(app, token)).statusCode, 401);
    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(me.statusCode, 401);
    await app.close();
  });
});

describe("route protection", () => {
  test("/auth/me requires a valid bearer token", async () => {
    const app = await buildTestApp(testDb);
    assert.equal((await app.inject({ method: "GET", url: "/auth/me" })).statusCode, 401);
    const forged = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0." },
    });
    assert.equal(forged.statusCode, 401);
    await app.close();
  });

  test("requireRole allows listed roles and forbids others", async () => {
    await createStaff(testDb.sql, {
      email: "cashier@example.com",
      password: "cash-pass",
      name: "Cashier",
      role: "Cashier",
    });
    const app = await buildTestApp(testDb);
    app.get("/test/admin-only", { preHandler: app.requireRole("Administrator") }, async () => ({
      ok: true,
    }));

    const tokenFor = async (email: string, password: string) =>
      (
        await app.inject({ method: "POST", url: "/auth/login", payload: { email, password } })
      ).json().accessToken as string;
    const get = (token?: string) =>
      app.inject({
        method: "GET",
        url: "/test/admin-only",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });

    assert.equal((await get()).statusCode, 401);
    assert.equal((await get(await tokenFor("cashier@example.com", "cash-pass"))).statusCode, 403);
    assert.equal((await get(await tokenFor(ADMIN.email, ADMIN.password))).statusCode, 200);
    await app.close();
  });
});
