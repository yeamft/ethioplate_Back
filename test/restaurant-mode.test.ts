import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { io, type Socket } from "socket.io-client";
import { createPlatformAdmin } from "../src/db/bootstrap.js";
import { REFRESH_COOKIE } from "../src/modules/auth/routes.js";
import { accessTokenFor, buildTestApp, startTestDb, type TestDb } from "./helpers.js";

let db: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let adminToken: string;
let restaurantToken: string;
let otherToken: string;
let refreshCookie: string;
let socket: Socket;
let url: string;
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
function socketEvent(event: "connect" | "disconnect" | "connect_error") {
  return new Promise<unknown>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 3000);
    socket.once(event, (value: unknown) => {
      clearTimeout(timeout);
      resolve(value);
    });
  });
}
const restaurant = {
  slug: "second-restaurant",
  name: "Second Restaurant",
  admin: { email: "owner@second.test", name: "Owner", password: "second-owner-1" },
};

before(async () => {
  db = await startTestDb();
  await createPlatformAdmin(db.sql, {
    email: "platform@mode.test",
    name: "Platform Admin",
    password: "platform-mode-1",
  });
  app = await buildTestApp(db);
  await app.listen({ host: "127.0.0.1", port: 0 });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  adminToken = await accessTokenFor(app, "platform@mode.test", "platform-mode-1");
  restaurantToken = await accessTokenFor(app, "manager@example.com", "manager123");
});

after(async () => {
  socket?.disconnect();
  await app?.close();
  await db?.stop();
});

const setMode = (enabled: boolean, token = adminToken) =>
  app.inject({
    method: "PATCH",
    url: "/platform/settings",
    headers: auth(token),
    payload: { multiRestaurantEnabled: enabled },
  });

test("defaults to one restaurant and refuses creation before enabling", async () => {
  const config = await app.inject({ method: "GET", url: "/public/config" });
  assert.deepEqual(config.json(), {
    multiRestaurantEnabled: false,
    defaultRestaurantSlug: "default",
  });
  const login = await app.inject({
    method: "POST",
    url: "/auth/login/password",
    payload: { password: "manager123" },
  });
  assert.equal(login.statusCode, 200);
  const create = await app.inject({
    method: "POST",
    url: "/platform/restaurants",
    headers: auth(adminToken),
    payload: restaurant,
  });
  assert.equal(create.statusCode, 409, create.body);
  assert.equal(create.json().error, "multi_restaurant_disabled");
  const rows = await db.sql`select id from public.tenants where slug = ${restaurant.slug}`;
  assert.equal(rows.length, 0);
});

test("anonymous callers and restaurant Administrators cannot enable it", async () => {
  const anonymous = await app.inject({
    method: "PATCH",
    url: "/platform/settings",
    payload: { multiRestaurantEnabled: true },
  });
  assert.equal(anonymous.statusCode, 401);
  assert.equal((await setMode(true, restaurantToken)).statusCode, 403);
  const config = await app.inject({ method: "GET", url: "/public/config" });
  assert.equal(config.json().multiRestaurantEnabled, false);
});

test("a platform admin can enable the saved setting and provision another restaurant", async () => {
  assert.equal((await setMode(true)).statusCode, 200);
  const secondApp = await buildTestApp(db);
  const persisted = await secondApp.inject({ method: "GET", url: "/public/config" });
  assert.equal(persisted.json().multiRestaurantEnabled, true);
  await secondApp.close();
  const create = await app.inject({
    method: "POST",
    url: "/platform/restaurants",
    headers: auth(adminToken),
    payload: restaurant,
  });
  assert.equal(create.statusCode, 201, create.body);
  const login = await app.inject({
    method: "POST",
    url: "/auth/login/password",
    payload: { password: restaurant.admin.password, tenant: restaurant.slug },
  });
  assert.equal(login.statusCode, 200, login.body);
  otherToken = login.json().accessToken;
  refreshCookie = login.cookies.find((cookie) => cookie.name === REFRESH_COOKIE)!.value;
  assert.equal(
    (await app.inject({ method: "GET", url: "/orders/live", headers: auth(otherToken) }))
      .statusCode,
    200,
  );
  socket = io(url, { auth: { token: otherToken }, transports: ["websocket"], reconnection: false });
  await socketEvent("connect");
});

test("disabling blocks existing sessions, refresh, login, guest access and live connections", async () => {
  const disconnected = socketEvent("disconnect");
  assert.equal((await setMode(false)).statusCode, 200);
  await disconnected;
  const denied = await app.inject({
    method: "GET",
    url: "/orders/live",
    headers: auth(otherToken),
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error, "multi_restaurant_disabled");
  const refresh = await app.inject({
    method: "POST",
    url: "/auth/refresh",
    cookies: { [REFRESH_COOKIE]: refreshCookie },
  });
  assert.equal(refresh.statusCode, 401);
  for (const [path, payload] of [
    ["/auth/login/password", { password: restaurant.admin.password, tenant: restaurant.slug }],
    ["/auth/login", { email: restaurant.admin.email, password: restaurant.admin.password }],
  ] as const) {
    assert.equal((await app.inject({ method: "POST", url: path, payload })).statusCode, 401);
  }
  for (const path of ["profile", "menu"]) {
    assert.equal(
      (await app.inject({ method: "GET", url: `/public/${restaurant.slug}/${path}` })).statusCode,
      404,
    );
  }
  const reconnectError = socketEvent("connect_error");
  socket.connect();
  assert.match(String(await reconnectError), /unauthorized/);
  assert.equal(
    (await app.inject({ method: "GET", url: "/orders/live", headers: auth(restaurantToken) }))
      .statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: "GET", url: "/platform/restaurants", headers: auth(adminToken) }))
      .statusCode,
    200,
  );
});

test("re-enabling restores access without removing restaurant data", async () => {
  assert.equal((await setMode(true)).statusCode, 200);
  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email: restaurant.admin.email, password: restaurant.admin.password },
  });
  assert.equal(login.statusCode, 200);
  const profile = await app.inject({ method: "GET", url: `/public/${restaurant.slug}/profile` });
  assert.equal(profile.statusCode, 200);
  assert.equal(profile.json().restaurant.name, restaurant.name);
});
