-- 103: Add initial_cash_base column to stores
-- Separates each store's founding initial cash base (B_inicial) from its daily rotating cash opening (B_hoy).
-- Keeps Contabilidad's "Debe Haber" invariant to internal drawer <-> treasury base transfers.

ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS initial_cash_base INTEGER NOT NULL DEFAULT 0;

UPDATE public.stores
SET initial_cash_base = 200000
WHERE id = 'ba8887d4-65c1-4035-8d64-e3aec572f668';

UPDATE public.stores
SET initial_cash_base = 209600
WHERE id = '00000000-0000-0000-0000-000000000002';

UPDATE public.stores
SET initial_cash_base = 0
WHERE id = '00000000-0000-0000-0000-000000000001' OR is_production_center = true;
