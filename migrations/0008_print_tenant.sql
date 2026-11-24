-- Tenant ownership for the print gateway queue.
--
-- Every restaurant starts with the same default gateway/printer ids
-- ('gw-cashier-laptop-01', 'prt-main-receipt') and gateway code, so keys,
-- gateway codes and job idempotency keys become per tenant. Foreign keys carry
-- the tenant; ON DELETE SET NULL names its column so tenant_id is never nulled.

do $$
declare
  t text;
begin
  foreach t in array array['print_gateways', 'printers', 'print_jobs', 'print_job_events'] loop
    execute format(
      'alter table public.%I add column if not exists tenant_id uuid not null default %L references public.tenants (id)',
      t, '00000000-0000-4000-8000-000000000001'
    );
  end loop;
end $$;

alter table public.printers drop constraint if exists printers_gateway_id_fkey;
alter table public.print_jobs drop constraint if exists print_jobs_printer_id_fkey;
alter table public.print_jobs drop constraint if exists print_jobs_gateway_id_fkey;
alter table public.print_jobs drop constraint if exists print_jobs_reprint_of_fkey;
alter table public.print_job_events drop constraint if exists print_job_events_job_id_fkey;
alter table public.print_job_events drop constraint if exists print_job_events_gateway_id_fkey;
alter table public.print_job_events drop constraint if exists print_job_events_printer_id_fkey;

do $$
declare
  t text;
begin
  foreach t in array array['print_gateways', 'printers', 'print_jobs'] loop
    execute format('alter table public.%I drop constraint if exists %I', t, t || '_pkey');
    execute format('alter table public.%I add constraint %I primary key (tenant_id, id)', t, t || '_pkey');
  end loop;
end $$;

alter table public.print_gateways
  drop constraint if exists print_gateways_code_key,
  add constraint print_gateways_code_key unique (tenant_id, code);

alter table public.print_jobs
  drop constraint if exists print_jobs_idempotency_key_unique,
  add constraint print_jobs_idempotency_key_unique unique (tenant_id, idempotency_key);

alter table public.printers
  add constraint printers_gateway_id_fkey
    foreign key (tenant_id, gateway_id) references public.print_gateways (tenant_id, id)
    on delete cascade;

alter table public.print_jobs
  add constraint print_jobs_printer_id_fkey
    foreign key (tenant_id, printer_id) references public.printers (tenant_id, id)
    on delete set null (printer_id),
  add constraint print_jobs_gateway_id_fkey
    foreign key (tenant_id, gateway_id) references public.print_gateways (tenant_id, id)
    on delete restrict,
  add constraint print_jobs_reprint_of_fkey
    foreign key (tenant_id, reprint_of) references public.print_jobs (tenant_id, id)
    on delete set null (reprint_of);

alter table public.print_job_events
  add constraint print_job_events_job_id_fkey
    foreign key (tenant_id, job_id) references public.print_jobs (tenant_id, id)
    on delete cascade,
  add constraint print_job_events_gateway_id_fkey
    foreign key (tenant_id, gateway_id) references public.print_gateways (tenant_id, id)
    on delete set null (gateway_id),
  add constraint print_job_events_printer_id_fkey
    foreign key (tenant_id, printer_id) references public.printers (tenant_id, id)
    on delete set null (printer_id);

drop index if exists public.print_jobs_gateway_status_created_idx;
drop index if exists public.print_jobs_order_id_idx;
drop index if exists public.print_jobs_status_created_idx;
drop index if exists public.print_job_events_job_id_idx;
drop index if exists public.printers_gateway_id_idx;

create index if not exists print_jobs_tenant_gateway_status_idx
  on public.print_jobs (tenant_id, gateway_id, status, created_at);
create index if not exists print_jobs_tenant_order_idx on public.print_jobs (tenant_id, order_id);
create index if not exists print_job_events_tenant_job_idx
  on public.print_job_events (tenant_id, job_id, created_at desc);
create index if not exists printers_tenant_gateway_idx on public.printers (tenant_id, gateway_id);

-- The queue state machine now lives in the API (tenant-aware); these RPCs
-- looked jobs up by id alone and must not be callable any more.
drop function if exists public.claim_next_print_job(text, text);
drop function if exists public.mark_print_job_printing(text);
drop function if exists public.complete_print_job(text);
drop function if exists public.fail_print_job(text, text, boolean);
drop function if exists public.heartbeat_print_gateway(text, text, text);
drop function if exists public.retry_failed_print_job(text);
drop function if exists public.append_print_job_event(text, text, text, text, jsonb);
