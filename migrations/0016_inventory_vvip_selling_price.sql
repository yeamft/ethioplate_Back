-- VVIP selling price on stock items (alongside vip_selling_price).
alter table public.inventory_items
  add column if not exists vvip_selling_price numeric(14, 2);
