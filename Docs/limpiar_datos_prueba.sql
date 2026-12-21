-- Limpieza de datos de prueba: Disponibilidad -> Pedido -> Cosecha -> Facturas.
-- Ejecutar en el SQL Editor de Supabase, UN BLOQUE A LA VEZ (no hay transacciones multi-statement).
-- Paso 1 es solo lectura. Revisar que no haya cosechas reales antes del paso 2.

-- ── Paso 1: ver qué hay ─────────────────────────────────────────────
select 'internal_invoices_food' t, count(*) from public.internal_invoices_food
union all select 'harvests', count(*) from public.harvests
union all select 'kitchen_order_items', count(*) from public.kitchen_order_items
union all select 'kitchen_orders', count(*) from public.kitchen_orders
union all select 'weekly_availability_items', count(*) from public.weekly_availability_items
union all select 'weekly_availability', count(*) from public.weekly_availability;

select id, date, kitchen_order_id, real_quantity, unit, created_at
from public.harvests order by created_at;

-- ── Paso 2: borrar, en este orden (respeta las FK) ──────────────────
-- delete from public.internal_invoices_food;
-- delete from public.harvests;
-- delete from public.kitchen_order_items;
-- delete from public.kitchen_orders;
-- delete from public.weekly_availability_items;
-- delete from public.weekly_availability;

-- Si alguna cosecha es real, filtrar por fecha en vez de borrar todo, por ejemplo:
--   delete from public.internal_invoices_food where harvest_id in (select id from public.harvests where created_at < '2026-12-19');
--   delete from public.harvests where created_at < '2026-12-19';
