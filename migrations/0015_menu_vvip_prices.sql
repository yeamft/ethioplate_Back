-- VVIP seating prices on menu items.
-- vvip_price: VVIP price for regular items, VVIP bottle price for spirits.
-- vvip_*_price: VVIP spirit pour prices. Null = fall back (VVIP -> VIP -> regular
-- for items; VVIP pour -> regular pour for spirits).
alter table public.menu_items
  add column if not exists vvip_price numeric(12, 2),
  add column if not exists vvip_single_price numeric(12, 2),
  add column if not exists vvip_double_price numeric(12, 2),
  add column if not exists vvip_half_bottle_price numeric(12, 2);
