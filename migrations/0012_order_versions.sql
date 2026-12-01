-- Optimistic concurrency for orders.
--
-- Devices save whole order rows. Without a version, a waiter adding Tibs and a
-- cashier applying a discount at the same moment overwrote each other (last
-- write wins). Every order now carries a version that the database bumps on
-- each update. A device sends the version its edit was based on; the API only
-- writes the row when that still matches, and otherwise returns the current
-- row so the device can merge its edit onto it and try again.

alter table public.orders add column if not exists version bigint not null default 1;

create or replace function public.orders_bump_version()
returns trigger
language plpgsql
as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;

drop trigger if exists orders_bump_version on public.orders;
create trigger orders_bump_version before update on public.orders
  for each row execute function public.orders_bump_version();
