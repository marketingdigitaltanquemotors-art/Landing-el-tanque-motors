-- Permite definir la moneda de cada vehículo y conservarla en las citas.
alter table public.vehicles
  add column if not exists currency text not null default 'DOP';

alter table public.vehicles
  drop constraint if exists vehicles_currency_check;

alter table public.vehicles
  add constraint vehicles_currency_check check (currency in ('DOP', 'USD'));

alter table public.lead_submissions
  add column if not exists currency text not null default 'DOP';

alter table public.lead_submissions
  drop constraint if exists lead_submissions_currency_check;

alter table public.lead_submissions
  add constraint lead_submissions_currency_check check (currency in ('DOP', 'USD'));
