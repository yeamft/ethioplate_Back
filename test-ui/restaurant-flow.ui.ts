/**
 * Real-browser end-to-end test: the web app (Vite dev server) against a real
 * API on a throwaway in-process Postgres, driven through headless Chromium on
 * two "devices". Never touches a configured database.
 *
 *   npm run test:ui        (from the repo root or server/; first run: npx playwright install chromium)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { createPlatformAdmin } from "../src/db/bootstrap.js";
import { buildTestApp, startTestDb, type TestDb } from "../test/helpers.js";

const clientDir = fileURLToPath(new URL("../../client/", import.meta.url));
const WEB_PORT = 8090;
const WEB = `http://localhost:${WEB_PORT}`;
const tag = String(Date.now()).slice(-5);
const NAMES = { item: `Tibs ${tag}`, waiter: `Abebe ${tag}`, table: `T-${tag}` };

let db: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let apiUrl: string;
let vite: ChildProcess;
let browser: Browser;
let pos: Page; // the device taking the order
let mgr: Page; // a second device watching the Orders page
const problems: string[] = [];

async function waitFor(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Staff token for checking what actually reached the database. */
let checkToken: string | null = null;
async function apiGet<T>(path: string): Promise<T> {
  if (!checkToken) {
    const res = await fetch(`${apiUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "manager@example.com", password: "manager123" }),
    });
    checkToken = ((await res.json()) as { accessToken: string }).accessToken;
  }
  const res = await fetch(`${apiUrl}${path}`, {
    headers: { authorization: `Bearer ${checkToken}` },
  });
  return (await res.json()) as T;
}

/** Inputs in this app sit next to their label inside one wrapper div. */
const field = (page: Page, label: string) =>
  page.locator(`div:has(> label:has-text("${label}"))`).locator("input, select").first();

/** Sign-in screen: a new device asks for the restaurant code first, then the password. */
async function signIn(page: Page, name: string, password: string, restaurantCode = "default") {
  const code = page.locator("#restaurant-code");
  const pwd = page.locator("#pwd");
  await code.or(pwd).first().waitFor({ timeout: 20_000 });
  if (await code.isVisible()) {
    await code.fill(restaurantCode);
    await page.keyboard.press("Enter");
    await pwd.waitFor({ timeout: 10_000 });
  }
  await pwd.fill(password);
  await page.keyboard.press("Enter");
  try {
    await page.waitForURL(/\/app/, { timeout: 20_000 });
  } catch (error) {
    const shot = `${tmpdir()}/ethioplate-ui-${name}-signin.png`;
    await page.screenshot({ path: shot });
    const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`[${name}] sign-in did not reach /app (screenshot: ${shot}); page: ${text}`, {
      cause: error,
    });
  }
}

async function openDevice(
  name: string,
  { path = "/login", password = "manager123" }: { path?: string; password?: string } = {},
) {
  const page = await newDevice(name);
  await page.goto(`${WEB}${path}`, { waitUntil: "networkidle" });
  await signIn(page, name, password);
  return page;
}

/** A fresh browser (its own storage) that reports crashes, console errors and refused API calls. */
async function newDevice(name: string) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`[${name}] page crashed: ${e.message.slice(0, 200)}`));
  page.on("console", (m) => {
    if (m.type() === "warning" && m.text().includes("No active session; pausing sync")) {
      problems.push(`[${name}] unexpected session warning: ${m.text()}`);
    }
    // Failed loads are reported (with their URL) by the request handlers.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) {
      problems.push(`[${name}] console: ${m.text().slice(0, 200)}`);
    }
  });
  page.on("response", async (r) => {
    if (!r.url().startsWith(apiUrl) || r.status() < 400) return;
    let body = "";
    try {
      body = (await r.text()).slice(0, 200);
    } catch {
      // ignore
    }
    problems.push(
      `[${name}] ${r.status()} ${r.request().method()} ${r.url().replace(apiUrl, "")} ${body}`,
    );
  });
  // Only the app's own API counts; external assets (e.g. Google Fonts) may be offline.
  page.on("requestfailed", (r) => {
    if (r.url().startsWith(apiUrl)) {
      problems.push(`[${name}] request failed ${r.method()} ${r.url()}: ${r.failure()?.errorText}`);
    }
  });
  return page;
}

before(async () => {
  db = await startTestDb();
  // A brand-new restaurant: no demo catalog.
  await db.sql`truncate public.menu_items, public.production_stations, public.menu_categories cascade`;
  app = await buildTestApp(db, { env: { CORS_ORIGIN: WEB } });
  // Dual-stack: the browser may resolve "localhost" to ::1 or 127.0.0.1.
  await app.listen({ host: "::", port: 0 });
  apiUrl = `http://localhost:${(app.server.address() as AddressInfo).port}`;

  // Own process group, so stopping the test stops Vite itself (killing an npx
  // wrapper left Vite running, and the next run reused it with an old API URL).
  vite = spawn("npx", ["vite", "dev", "--port", String(WEB_PORT), "--strictPort"], {
    cwd: clientDir,
    env: { ...process.env, VITE_API_URL: apiUrl, VITE_WS_URL: apiUrl },
    stdio: "ignore",
    detached: true,
  });
  await waitFor(
    () =>
      fetch(`${WEB}/login`).then(
        (r) => r.ok,
        () => false,
      ),
    90_000,
    "the web app to start",
  );
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (vite?.pid) process.kill(-vite.pid, "SIGTERM");
  await app?.close();
  await db?.stop();
});

test("cached restaurant branding does not cause a login hydration mismatch", async () => {
  const page = await newDevice("cached-branding");
  const moduleRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(`${apiUrl}/modules/`)) moduleRequests.push(request.url());
  });
  await page.addInitScript(() => {
    localStorage.setItem("ep_restaurant_profile", JSON.stringify({
      name: "TAL", shortName: "TAL", logoUrl: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    }));
  });
  await page.route(`${apiUrl}/public/default/profile`, (route) => route.fulfill({
    json: { profile: null, restaurant: { slug: "default", name: "Live Restaurant" } },
  }));
  await page.goto(`${WEB}/login`, { waitUntil: "networkidle" });
  await page.locator("#pwd").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Live Restaurant", exact: true }).count(), 1);
  assert.equal(await page.getByRole("heading", { name: "TAL", exact: true }).count(), 0);
  assert.equal(moduleRequests.length, 0, "signed-out pages must not request protected module data");
  await signIn(page, "cached-branding", "manager123");
  await waitFor(() => moduleRequests.some((url) => url.includes("/modules/records?")), 10_000, "module sync after sign-in");
  const beforeReload = moduleRequests.length;
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForURL(/\/app/);
  await waitFor(() => moduleRequests.length > beforeReload, 10_000, "module sync after session restoration");
  assert.equal(problems.length, 0, problems.join("\n"));
  await page.close();
});

test("two devices sign in through the login screen", async () => {
  pos = await openDevice("pos");
  mgr = await openDevice("manager");
});

test("menu: add an item and publish it", async () => {
  await pos.goto(`${WEB}/app/menu`, { waitUntil: "networkidle" });
  await pos
    .getByRole("button", { name: /Add item/ })
    .first()
    .click();
  await field(pos, "Name (English)").fill(NAMES.item);
  await field(pos, "Production station").selectOption("Kitchen");
  await field(pos, "Price (ETB)").fill("450");
  await pos.getByRole("button", { name: /^Save$/ }).click();
  await waitFor(
    async () =>
      (await apiGet<{ rows: { name_en: string }[] }>("/catalog/menu-items")).rows.some(
        (r) => r.name_en === NAMES.item,
      ),
    15_000,
    "the menu item in the database",
  );
});

test("staff: create a waiter with a login (no email needed)", async () => {
  await pos.goto(`${WEB}/app/staff`, { waitUntil: "networkidle" });
  await pos
    .getByRole("button", { name: /Add Staff/ })
    .first()
    .click();
  await field(pos, "Full name").fill(NAMES.waiter);
  await field(pos, "Job title")
    .selectOption("Waiter")
    .catch(() => undefined);
  await pos.getByRole("button", { name: /^Next$/ }).click();
  await pos.getByRole("button", { name: /^Next$/ }).click();
  await pos.getByRole("button", { name: /Yes — create login/ }).click();
  await field(pos, "System role").selectOption("Waiter");
  await field(pos, "Temporary password").fill(`waiter-${tag}`);
  await pos.getByRole("button", { name: /Complete setup/ }).click();
  await waitFor(
    async () =>
      (await apiGet<{ staff: { name: string }[] }>("/staff")).staff.some(
        (u) => u.name === NAMES.waiter,
      ),
    15_000,
    "the waiter account",
  );
});

test("tables: add a table", async () => {
  await pos.goto(`${WEB}/app/tables`, { waitUntil: "networkidle" });
  await pos
    .getByRole("button", { name: /Add table/ })
    .first()
    .click();
  await field(pos, "Table number").fill(NAMES.table);
  await pos.getByRole("button", { name: /^Save table$/ }).click();
  await waitFor(
    async () =>
      (await apiGet<{ rows: { label: string }[] }>("/catalog/dining-tables")).rows.some(
        (r) => r.label === NAMES.table,
      ),
    15_000,
    "the table in the database",
  );
});

test("tables: assign the table to the waiter", async () => {
  await pos
    .getByRole("button", { name: /^Assign tables$/ })
    .first()
    .click();
  // Scope to the dialog: the page also has a "Filter by waiter" select.
  const dialog = pos.locator("div:has(h3:text-is('Assign tables')):has(select)").last();
  const waiterSelect = dialog.locator('div:has(> label:text-is("Waiter")) select');
  const waiterOptions = await waiterSelect.locator("option").allTextContents();
  const waiterOption = waiterOptions.find((o) => o.includes(NAMES.waiter));
  assert.ok(waiterOption, `waiter offered for assignment (options: ${waiterOptions.join(" | ")})`);
  await waiterSelect.selectOption({ label: waiterOption });
  await dialog.locator("label", { hasText: NAMES.table }).locator('input[type="checkbox"]').check();
  await pos.getByRole("button", { name: /^Save assignment$/ }).click();
  await waitFor(
    async () =>
      (
        await apiGet<{ rows: { label: string; server: string | null }[] }>("/catalog/dining-tables")
      ).rows.some((r) => r.label === NAMES.table && r.server === NAMES.waiter),
    15_000,
    "the table assignment in the database",
  );
});

test("POS: the order reaches the database and the stations screen on another device live", async () => {
  // The other device is already on Stations (kitchen display): no reload.
  await mgr.goto(`${WEB}/app/kds`, { waitUntil: "networkidle" });

  await pos.goto(`${WEB}/app/pos`, { waitUntil: "networkidle" });
  await waitFor(
    async () =>
      (await field(pos, "Waiter / waitress").locator("option").allTextContents()).some((o) =>
        o.includes(NAMES.waiter),
      ),
    15_000,
    "the waiter on the POS",
  );
  const waiterOption = (
    await field(pos, "Waiter / waitress").locator("option").allTextContents()
  ).find((o) => o.includes(NAMES.waiter))!;
  await field(pos, "Waiter / waitress").selectOption({ label: waiterOption });
  await waitFor(
    async () =>
      (await field(pos, "Assigned table").locator("option").allTextContents()).some((o) =>
        o.includes(NAMES.table),
      ),
    15_000,
    "the table on the POS",
  );
  const tableOption = (await field(pos, "Assigned table").locator("option").allTextContents()).find(
    (o) => o.includes(NAMES.table),
  )!;
  await field(pos, "Assigned table").selectOption({ label: tableOption });

  // The POS browses the menu one station at a time.
  await pos
    .getByRole("button", { name: /^Kitchen/ })
    .first()
    .click();
  await pos.getByText(NAMES.item).first().click({ timeout: 10_000 });
  // Kitchen items open an extras dialog (quantity, "no onion", notes).
  await pos.getByRole("button", { name: /^Add to order$/ }).click();
  // The administrator's POS sends straight to the stations (no cashier hand-off).
  await pos.getByRole("button", { name: /Create & print Bono/ }).click();

  let orderId = "";
  await waitFor(
    async () => {
      const live = await apiGet<{
        rows: { id: string; items: unknown; status: string; station_tickets: unknown[] }[];
      }>("/orders/live");
      const order = live.rows.find((r) => JSON.stringify(r.items).includes(NAMES.item));
      orderId = order?.id ?? "";
      return Boolean(order && order.status === "NEW" && order.station_tickets.length > 0);
    },
    15_000,
    "the order in the database",
  );
  assert.ok(orderId);

  await waitFor(
    async () => (await mgr.getByText(NAMES.item).count()) > 0,
    15_000,
    "the order on the stations screen",
  );
});

test("stations: an edit to an existing order is saved and reaches the other device live", async () => {
  // Both devices watch the stations screen; the kitchen (mgr) accepts the ticket.
  await pos.goto(`${WEB}/app/kds`, { waitUntil: "networkidle" });
  await waitFor(
    async () => (await pos.getByText(NAMES.item).count()) > 0,
    15_000,
    "the order on the second stations screen",
  );
  const before = await apiGet<{ rows: { id: string; version: string; items: unknown }[] }>(
    "/orders/live",
  );
  const order = before.rows.find((r) => JSON.stringify(r.items).includes(NAMES.item))!;
  assert.ok(order, "the order exists");

  await mgr
    .getByRole("button", { name: /Accept order/ })
    .first()
    .click();

  await waitFor(
    async () => {
      const { rows } = await apiGet<{
        rows: { id: string; version: string; station_tickets: { status: string }[] }[];
      }>("/orders/live");
      const row = rows.find((r) => r.id === order.id);
      return Boolean(
        row &&
        Number(row.version) > Number(order.version) &&
        row.station_tickets.some((t) => t.status !== "NEW"),
      );
    },
    15_000,
    "the accepted ticket in the database",
  );

  // No reload on the other device: the change arrives over the live connection.
  await waitFor(
    async () => (await pos.getByText(/Accepted · 1/).count()) > 0,
    15_000,
    "the accepted ticket on the other device",
  );
});

test("settings: a change reaches the database and the other device live", async () => {
  const prefix = `R${tag}`;
  await mgr.goto(`${WEB}/app`, { waitUntil: "networkidle" });

  await pos.goto(`${WEB}/app/settings`, { waitUntil: "networkidle" });
  await pos
    .getByRole("button", { name: /Receipt & tax/ })
    .first()
    .click();
  await pos.locator('label:has(> span:text-is("Receipt prefix")) input').fill(prefix);
  await pos.getByRole("button", { name: /^Save$/ }).click();

  await waitFor(
    async () => {
      const { rows } = await apiGet<{
        rows: { data: { receiptTax?: { receiptPrefix?: string } } }[];
      }>("/modules/records?keys=system-settings");
      return rows.some((r) => r.data.receiptTax?.receiptPrefix === prefix);
    },
    15_000,
    "the setting in the database",
  );
  // The other device is signed in elsewhere in the app: no reload.
  await waitFor(
    async () =>
      (await mgr.evaluate(() => localStorage.getItem("ethioplate.system-settings") ?? "")).includes(
        prefix,
      ),
    15_000,
    "the setting on the other device",
  );
});

const GRILL = { name: `Grill ${tag}`, slug: `grill-${tag}`, password: `grill-owner-${tag}` };
let grill: Page;

test("platform: a platform admin creates a restaurant from the Restaurants page", async () => {
  await db.sql`
    insert into public.platform_admins (user_id)
    select id from auth.users where email = 'manager@example.com'
    on conflict do nothing
  `;
  // The next session refresh carries the platform role.
  await mgr.reload({ waitUntil: "networkidle" });
  await mgr
    .getByRole("link", { name: /^Platform$/ })
    .first()
    .click();
  await mgr.waitForURL(/\/app\/platform/);
  // The console opens on its overview; restaurants are one section of it.
  await mgr.getByRole("link", { name: "Restaurants", exact: true }).first().click();
  await mgr.waitForURL(/\/app\/platform\/restaurants/);
  await mgr.getByRole("button", { name: "Enable multi-restaurant", exact: true }).click();
  await mgr.getByRole("button", { name: "Disable multi-restaurant", exact: true }).waitFor();
  await mgr.getByRole("button", { name: /New restaurant/ }).click();
  await mgr.getByLabel("Restaurant name", { exact: true }).fill(GRILL.name);
  // The code is suggested from the name.
  assert.equal(await mgr.getByLabel(/Restaurant code/).inputValue(), GRILL.slug);
  await mgr.getByLabel("Administrator name", { exact: true }).fill("Grill Owner");
  await mgr.getByLabel("Administrator email", { exact: true }).fill(`owner-${tag}@grill.test`);
  await mgr.getByLabel(/Administrator password/).fill(GRILL.password);
  await mgr.getByRole("button", { name: /Create restaurant/ }).click();
  await waitFor(
    async () =>
      (await apiGet<{ restaurants: { slug: string }[] }>("/platform/restaurants")).restaurants.some(
        (r) => r.slug === GRILL.slug,
      ),
    15_000,
    "the new restaurant in the database",
  );
  await waitFor(
    async () => (await mgr.getByText(GRILL.name).count()) > 0,
    10_000,
    "it in the list",
  );
});

test("platform: its admin signs in from the sign-in link and sees only that restaurant", async () => {
  grill = await openDevice("grill", { path: `/r/${GRILL.slug}`, password: GRILL.password });
  await waitFor(
    async () => (await grill.getByText(GRILL.name).count()) > 0,
    15_000,
    "the restaurant's name in the app",
  );
  // The other restaurant's menu item is not there, in the app or the API.
  await grill.goto(`${WEB}/app/menu`, { waitUntil: "networkidle" });
  assert.equal(await grill.getByText(NAMES.item).count(), 0);
  const login = await fetch(`${apiUrl}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: GRILL.password, tenant: GRILL.slug }),
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const menu = (await (
    await fetch(`${apiUrl}/catalog/menu-items`, {
      headers: { authorization: `Bearer ${accessToken}` },
    })
  ).json()) as { rows: { name_en: string }[] };
  assert.equal(
    menu.rows.some((r) => r.name_en === NAMES.item),
    false,
  );
});

test("switching restaurant on a device clears the previous one's data", async () => {
  await grill.goto(`${WEB}/app`, { waitUntil: "networkidle" });
  await grill.getByTitle("Sign out").filter({ visible: true }).first().click();
  await grill.waitForURL(/\/login/);
  await grill.getByRole("button", { name: /Change restaurant/ }).click();
  await signIn(grill, "grill", "manager123", "default");
  await grill.waitForLoadState("networkidle");
  await grill.goto(`${WEB}/app/menu`, { waitUntil: "networkidle" });
  await waitFor(
    async () => (await grill.getByText(NAMES.item).count()) > 0,
    15_000,
    "the default restaurant's menu after switching",
  );
  const profile = await grill.evaluate(() => localStorage.getItem("ep_restaurant_profile") ?? "");
  assert.equal(profile.includes(GRILL.name), false, "no cached profile of the previous restaurant");
});

test("/admin: a platform administrator manages restaurants, and only that", async () => {
  const created = await createPlatformAdmin(db.sql, {
    email: `ops-${tag}@ethioplate.test`,
    name: "Platform Ops",
    password: `platform-ops-${tag}`,
  });
  assert.ok(created.ok);
  const admin = await newDevice("platform");
  await admin.goto(`${WEB}/admin`, { waitUntil: "networkidle" });
  await admin.fill("#admin-email", `ops-${tag}@ethioplate.test`);
  await admin.fill("#admin-password", `platform-ops-${tag}`);
  await admin.keyboard.press("Enter");
  await admin.waitForURL(/\/app\/platform/, { timeout: 20_000 });
  await waitFor(
    async () => (await admin.getByText(GRILL.name).count()) > 0,
    15_000,
    "the restaurants list",
  );
  // No restaurant screens: they lead back to the console.
  assert.equal(await admin.getByRole("link", { name: /^POS$/ }).count(), 0);
  await admin.goto(`${WEB}/app/pos`);
  await admin.waitForURL(/\/app\/platform/, { timeout: 15_000 });

  // Reset the restaurant owner's password from the restaurant's page.
  await admin.getByRole("link", { name: "Restaurants", exact: true }).first().click();
  await admin.getByRole("link", { name: GRILL.name, exact: true }).click();
  await admin.waitForURL(/\/app\/platform\/restaurants\/[0-9a-f-]+/);
  const owner = admin.locator("div.px-3", { hasText: `owner-${tag}@grill.test` });
  await owner.getByRole("button", { name: /Reset password/ }).click();
  await owner.getByLabel("New password").fill(`grill-new-${tag}`);
  await owner.getByRole("button", { name: /^Save$/ }).click();
  await waitFor(
    async () =>
      (
        await fetch(`${apiUrl}/auth/login/password`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: `grill-new-${tag}`, tenant: GRILL.slug }),
        })
      ).ok,
    10_000,
    "the owner's new password to work",
  );

  // A restaurant account is turned away at /admin.
  await admin.getByTitle("Sign out").click();
  await admin.waitForURL(/\/admin/, { timeout: 15_000 });
  await admin.fill("#admin-email", `owner-${tag}@grill.test`);
  await admin.fill("#admin-password", `grill-new-${tag}`);
  await admin.keyboard.press("Enter");
  await admin.getByRole("alert").waitFor({ timeout: 10_000 });
  assert.match(await admin.getByRole("alert").innerText(), /not a platform administrator/);
});

test("no page crashed and no API request was refused", () => {
  assert.deepEqual([...new Set(problems)], []);
});
