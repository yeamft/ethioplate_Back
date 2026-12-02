/**
 * Seeds stock management for the load-test restaurants (slug "lt-…") and the
 * default "Main Restaurant": one stock item per menu item (id "stk-<menu id>",
 * the id the client's POS integration links to), inventory settings, reorder
 * policies, and WEEKS weeks of ledger history:
 *
 *   opening balance (Store 1) → weekly purchase receipts (Store 1)
 *   → weekly transfers Store 1 → selling location (Kitchen / Main Bar / …)
 *   → weekly POS consumption at the selling location
 *
 * About 1 in 10 items is left below its reorder level so low-stock alerts show.
 * Menu items are NOT linked (stock_sku stays empty): the Stock page's
 * "Integrate with POS" button does that.
 *
 *   npx tsx --env-file=.env load-test/seed-stock.ts
 *   LT_STOCK_DEFAULT=0 npx tsx --env-file=.env load-test/seed-stock.ts   (skip Main Restaurant)
 *
 * Restaurants that already have stock items are skipped. Every seeded ledger
 * row has reference_no starting with "SEED-".
 */
import { connect, dbSizeMb, LT_PREFIX } from "./common.js";

const WEEKS = Number(process.env.LT_STOCK_WEEKS ?? 8);
const INCLUDE_DEFAULT = process.env.LT_STOCK_DEFAULT !== "0";
const DEFAULT_TENANT_ID = "00000000-0000-4000-8000-000000000001";

const sql = connect(3);
const started = Date.now();
const before = await dbSizeMb(sql);

const tenants = await sql<{ id: string; slug: string }[]>`
  select id, slug from public.tenants
  where kind = 'restaurant'
    and (slug like ${`${LT_PREFIX}%`} or (${INCLUDE_DEFAULT} and id = ${DEFAULT_TENANT_ID}))
    and (${process.env.LT_STOCK_SLUG ?? ""} = '' or slug = ${process.env.LT_STOCK_SLUG ?? ""})
  order by slug
`;
console.log(`Seeding stock for ${tenants.length} restaurants, ${WEEKS} weeks of history`);

for (const tenant of tenants) {
  const tid = tenant.id;
  const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`
    select count(*)::int as n from public.inventory_items where tenant_id = ${tid}
  `;
  if (n > 0) {
    console.log(`${tenant.slug}: already has ${n} stock items, skipping`);
    continue;
  }
  const t0 = Date.now();

  await sql.begin(async (tx) => {
    await tx`
      insert into public.inventory_settings
        (tenant_id, id, costing_method, allow_negative_stock, updated_by,
         pos_reservation_trigger, pos_deduction_timing, pos_out_of_stock_behavior)
      values (${tid}, 'inventory-settings', 'Weighted Average', false, 'Stock seed',
              'station_accept', 'item_ready', 'warn_manager')
      on conflict do nothing
    `;

    // One stock item per active menu item, kept in Store 1 and sold from the
    // location that matches the menu station (same rule as stationToOperationalLocation).
    await tx`
      insert into public.inventory_items
        (tenant_id, id, name, category, base_unit, purchase_price, selling_price,
         standard_cost, reorder_level, preferred_location, supplier_name, conversions,
         track_batch_expiry, notes, opening_stock, active)
      select ${tid}, 'stk-' || m.id, m.name_en,
             case
               when s.loc = 'Coffee House' then 'Coffee House'
               when m.category ilike '%beer%' then 'Beer'
               when m.category ilike '%whisk%' then 'Whisky'
               when m.category ilike '%water%' then 'Water'
               when m.category ilike '%soft%' then 'Soft Drink'
               when m.category ilike any (array['%wayn%','%weyn%','%wine%']) then 'Weyn'
               when m.category ilike '%meat%' or s.loc = 'Butcher' then 'Meat'
               when s.loc in ('Main Bar','VIP Bar') then 'Bar'
               else 'Kitchen'
             end,
             case when s.loc in ('Main Bar','VIP Bar') then 'bottle'
                  when s.loc = 'Butcher' then 'kg' else 'pcs' end,
             greatest(m.cost, round(m.price * 0.35, 2)), m.price, greatest(m.cost, round(m.price * 0.35, 2)),
             10, 'Store 1',
             (array['Addis Wholesale','Bole Supplies','Merkato Traders','Habesha Breweries'])[1 + (abs(hashtext(m.id)) % 4)],
             '[]'::jsonb, false, 'Seeded stock', 0, true
      from public.menu_items m
      cross join lateral (
        select case
          when m.station ilike '%vip%' then 'VIP Bar'
          when m.station ilike '%bar%' or m.station ilike '%beverage%' then 'Main Bar'
          when m.station ilike '%butcher%' or m.station ilike '%siga%' then 'Butcher'
          when m.station ilike '%coffee%' or m.station ilike '%buna%' then 'Coffee House'
          else 'Kitchen'
        end as loc
      ) s
      where m.tenant_id = ${tid} and m.active
      on conflict do nothing
    `;

    // Weekly demand per item (units), stable per item. Selling location from the menu station.
    await tx`
      create temp table seed_plan on commit drop as
      select i.id as item_id, i.name, i.category, i.base_unit as unit, i.purchase_price as cost,
             coalesce(s.loc, 'Kitchen') as loc,
             8 + (abs(hashtext(i.id || ${tid}::text)) % 40) as weekly,
             (abs(hashtext(i.id)) % 10) = 0 as runs_low
      from public.inventory_items i
      left join public.menu_items m on m.tenant_id = i.tenant_id and 'stk-' || m.id = i.id
      left join lateral (
        select case
          when m.station ilike '%vip%' then 'VIP Bar'
          when m.station ilike '%bar%' or m.station ilike '%beverage%' then 'Main Bar'
          when m.station ilike '%butcher%' or m.station ilike '%siga%' then 'Butcher'
          when m.station ilike '%coffee%' or m.station ilike '%buna%' then 'Coffee House'
          else 'Kitchen'
        end as loc
      ) s on true
      where i.tenant_id = ${tid}
    `;

    await tx`
      insert into public.inventory_location_policies
        (tenant_id, id, item_id, item_name, location, minimum_stock, maximum_stock,
         reorder_level, reorder_quantity, safety_stock, preferred_source_store, preferred_supplier)
      select ${tid}, 'pol-' || p.item_id || '-' || lower(replace(p.loc, ' ', '-')), p.item_id, p.name, p.loc,
             ceil(p.weekly * 0.3), p.weekly * 2, ceil(p.weekly * 0.5), p.weekly, ceil(p.weekly * 0.2),
             'Store 1', null
      from seed_plan p
      on conflict do nothing
    `;

    // Ledger: one row per movement. Week w = WEEKS..1 (w weeks ago).
    await tx`
      insert into public.inventory_ledger
        (tenant_id, id, entry_type, entry_date, item_id, item_name, category, location,
         from_location, to_location, quantity, unit, unit_price, total_cost,
         quantity_in, quantity_out, supplier_name, received_by, entered_by, reason,
         notes, reference_no, transaction_at, immutable)
      select ${tid}, 'seed-' || e.kind || '-' || p.item_id || '-' || e.w, e.kind, (e.at at time zone 'Africa/Addis_Ababa')::date,
             p.item_id, p.name, p.category, e.location, e.from_loc, e.to_loc,
             e.qty, p.unit, p.cost, round(e.qty * p.cost, 2),
             case when e.kind in ('OPENING_BALANCE','PURCHASE_RECEIPT','TRANSFER_IN') then e.qty else 0 end,
             case when e.kind in ('TRANSFER_OUT','POS_CONSUMPTION') then e.qty else 0 end,
             case when e.kind = 'PURCHASE_RECEIPT' then 'Addis Wholesale' end,
             case when e.kind in ('PURCHASE_RECEIPT','TRANSFER_IN') then 'Storekeeper' end,
             'Stock seed',
             case when e.kind = 'POS_CONSUMPTION' then 'POS sales (weekly total)' end,
             null,
             'SEED-' || upper(left(e.kind, 3)) || '-' || to_char(e.at, 'YYYYMMDD'),
             e.at, true
      from seed_plan p
      cross join lateral (
        -- opening balance: 3 weeks of demand in Store 1, plus 1 week already at the selling point
        select 'OPENING_BALANCE' as kind, ${WEEKS + 1}::int as w,
               date_trunc('day', now()) - make_interval(weeks => ${WEEKS + 1}::int) as at,
               'Store 1' as location, null::text as from_loc, null::text as to_loc, (p.weekly * 3)::numeric as qty
        union all
        select 'OPENING_BALANCE', ${WEEKS + 2}::int, date_trunc('day', now()) - make_interval(weeks => ${WEEKS + 1}::int),
               p.loc, null, null, p.weekly::numeric
        union all
        select k.kind, g.w,
               date_trunc('day', now()) - make_interval(weeks => g.w) + k.offs,
               k.location, k.from_loc, k.to_loc,
               case k.kind
                 when 'PURCHASE_RECEIPT' then p.weekly + (g.w % 3)
                 -- low items: last weeks sell more than is sent, so the selling point runs down
                 when 'POS_CONSUMPTION' then case when p.runs_low and g.w <= 2 then p.weekly + ceil(p.weekly * 0.2) else p.weekly end
                 else case when p.runs_low and g.w <= 2 then floor(p.weekly * 0.75) else p.weekly end
               end::numeric
        from generate_series(1, ${WEEKS}::int) g(w)
        cross join (values
          ('PURCHASE_RECEIPT', interval '1 day 9 hours', 'Store 1', null, null),
          ('TRANSFER_OUT',     interval '2 days 10 hours', 'Store 1', 'Store 1', p.loc),
          ('TRANSFER_IN',      interval '2 days 11 hours', p.loc, 'Store 1', p.loc),
          ('POS_CONSUMPTION',  interval '6 days 22 hours', p.loc, null, null)
        ) as k(kind, offs, location, from_loc, to_loc)
        where date_trunc('day', now()) - make_interval(weeks => g.w) + k.offs < now()
      ) e
      where e.qty > 0
    `;
  });

  console.log(`${tenant.slug}: seeded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// ---------------------------------------------------------------------------
// The Stock page reads module_records (camelCase JSON per record); the
// inventory_* tables are only the API's normalized copy. Mirror the seeded rows
// there. Existing records (e.g. stock items a manager already created) are
// never overwritten.
console.log("Writing stock into module_records (what the Stock page reads)…");
for (const tenant of tenants) {
  const tid = tenant.id;
  const items = await sql`
    insert into public.module_records (tenant_id, module_key, record_id, data, position, active)
    select i.tenant_id, 'stock-items', i.id, jsonb_strip_nulls(jsonb_build_object(
             'id', i.id, 'name', i.name, 'category', i.category, 'baseUnit', i.base_unit,
             'purchasePrice', i.purchase_price, 'sellingPrice', i.selling_price,
             'standardCost', i.standard_cost, 'reorderLevel', i.reorder_level,
             'currentStock', i.opening_stock, 'preferredLocation', i.preferred_location,
             'supplierName', i.supplier_name, 'conversions', i.conversions,
             'trackBatchExpiry', i.track_batch_expiry, 'notes', i.notes,
             'createdAt', i.created_at, 'updatedAt', i.updated_at)),
           (row_number() over (order by i.id))::int - 1, true
    from public.inventory_items i
    where i.tenant_id = ${tid} and i.active
    on conflict (tenant_id, module_key, record_id) do nothing
  `;
  const ledger = await sql`
    insert into public.module_records (tenant_id, module_key, record_id, data, position, active)
    select l.tenant_id, 'stock-ledger', l.id, jsonb_strip_nulls(jsonb_build_object(
             'id', l.id, 'type', l.entry_type, 'date', l.entry_date, 'itemId', l.item_id,
             'itemName', l.item_name, 'category', l.category, 'location', l.location,
             'fromLocation', l.from_location, 'toLocation', l.to_location,
             'quantity', l.quantity, 'unit', l.unit, 'unitPrice', l.unit_price,
             'totalCost', l.total_cost, 'quantityIn', l.quantity_in, 'quantityOut', l.quantity_out,
             'supplierName', l.supplier_name, 'receivedBy', l.received_by, 'enteredBy', l.entered_by,
             'reason', l.reason, 'notes', l.notes, 'referenceNo', l.reference_no,
             'sourceLocation', l.from_location, 'destinationLocation', l.to_location,
             'transactionAt', l.transaction_at, 'immutable', l.immutable)),
           (row_number() over (order by l.transaction_at, l.id))::int - 1, true
    from public.inventory_ledger l
    where l.tenant_id = ${tid} and l.reference_no like 'SEED-%'
    on conflict (tenant_id, module_key, record_id) do nothing
  `;
  const policies = await sql`
    insert into public.module_records (tenant_id, module_key, record_id, data, position, active)
    select p.tenant_id, 'stock-location-policies', p.id, jsonb_strip_nulls(jsonb_build_object(
             'id', p.id, 'itemId', p.item_id, 'itemName', p.item_name, 'location', p.location,
             'minimumStock', p.minimum_stock, 'maximumStock', p.maximum_stock,
             'reorderLevel', p.reorder_level, 'reorderQuantity', p.reorder_quantity,
             'safetyStock', p.safety_stock, 'preferredSourceStore', p.preferred_source_store,
             'preferredSupplier', p.preferred_supplier, 'updatedAt', p.updated_at)),
           (row_number() over (order by p.id))::int - 1, true
    from public.inventory_location_policies p
    where p.tenant_id = ${tid}
    on conflict (tenant_id, module_key, record_id) do nothing
  `;
  // Settings only for load-test restaurants: a real restaurant keeps its own choice.
  if (tenant.slug.startsWith(LT_PREFIX)) {
    await sql`
      insert into public.module_records (tenant_id, module_key, record_id, data, position, active)
      select s.tenant_id, 'stock-inventory-settings', s.id, jsonb_build_object(
               'id', s.id, 'costingMethod', s.costing_method, 'allowNegativeStock', s.allow_negative_stock,
               'posReservationTrigger', s.pos_reservation_trigger, 'posDeductionTiming', s.pos_deduction_timing,
               'posOutOfStockBehavior', s.pos_out_of_stock_behavior,
               'updatedAt', s.updated_at, 'updatedBy', s.updated_by), 0, true
      from public.inventory_settings s
      where s.tenant_id = ${tid}
      on conflict (tenant_id, module_key, record_id) do nothing
    `;
  }
  if (items.count + ledger.count + policies.count > 0) {
    console.log(`  ${tenant.slug}: ${items.count} items, ${ledger.count} ledger, ${policies.count} policies`);
  }
}

await sql`analyze public.inventory_ledger`;
await sql`analyze public.inventory_items`;
const [totals] = await sql`
  select (select count(*) from public.inventory_items)::int as stock_items,
         (select count(*) from public.inventory_ledger)::int as ledger_rows,
         (select count(*) from public.inventory_location_policies)::int as policies
`;
console.log(totals);
console.log(`DB size: ${before} MB -> ${await dbSizeMb(sql)} MB. Took ${((Date.now() - started) / 1000).toFixed(0)} s`);
await sql.end();
