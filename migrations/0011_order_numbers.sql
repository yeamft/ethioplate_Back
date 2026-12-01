-- Server-assigned order numbers.
--
-- Devices used to number orders as ORD-(1000 + orders they had loaded + 1), so
-- two waiters ordering at the same time printed the same number on their Bono
-- slips and receipts. The API now hands out numbers from one counter per
-- restaurant when an order is first saved, and never changes them afterwards.

create table if not exists public.order_counters (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  last_no bigint not null
);

-- Continue after the highest number each restaurant already used.
insert into public.order_counters (tenant_id, last_no)
select o.tenant_id,
       greatest(1000, max((substring(o.order_no from '^ORD-(\d{1,15})$'))::bigint))
from public.orders o
where o.tenant_id is not null
group by o.tenant_id
on conflict (tenant_id) do nothing;
