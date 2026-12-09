-- BK 營業: optional CVI figure per day, subtracted from 總營業額.
alter table public.bk_sales_days add column if not exists cvi numeric;
