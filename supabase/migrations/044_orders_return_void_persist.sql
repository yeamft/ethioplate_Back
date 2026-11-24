-- Persist return/void outcome fields used by manager approval.
alter table public.orders
  add column if not exists cancel_reason text,
  add column if not exists stock_exception_outcome text;

alter table public.orders drop constraint if exists orders_stock_exception_outcome_check;
alter table public.orders add constraint orders_stock_exception_outcome_check
  check (
    stock_exception_outcome is null
    or stock_exception_outcome in ('release_only', 'wastage', 'reversal', 'packaged_return')
  );
