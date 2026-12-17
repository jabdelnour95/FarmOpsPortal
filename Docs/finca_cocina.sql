-- Flujo Disponibilidad → Pedido de Cocina → Cosecha, y vistas para Google Sheets.
-- Pegar completo en el SQL Editor de Supabase y ejecutar. Se puede volver a ejecutar sin daño.
-- Aplicar ANTES de publicar el Worker y el frontend.

-- ─── Disponibilidad ────────────────────────────────────────────────────────
ALTER TABLE public.weekly_availability ADD COLUMN IF NOT EXISTS observations text;
ALTER TABLE public.weekly_availability ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.weekly_availability DROP CONSTRAINT IF EXISTS weekly_availability_status_check;
ALTER TABLE public.weekly_availability ADD CONSTRAINT weekly_availability_status_check
  CHECK (status IN ('draft', 'published', 'closed'));
-- Una fila ya pedida no se puede borrar: se desactiva.
ALTER TABLE public.weekly_availability_items ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;

-- ─── Pedidos de Cocina ─────────────────────────────────────────────────────
ALTER TABLE public.kitchen_orders ADD COLUMN IF NOT EXISTS delivery_date date;
ALTER TABLE public.kitchen_orders ADD COLUMN IF NOT EXISTS notes text;
ALTER TABLE public.kitchen_orders DROP CONSTRAINT IF EXISTS kitchen_orders_status_check;
ALTER TABLE public.kitchen_orders ALTER COLUMN status SET DEFAULT 'pendiente';
ALTER TABLE public.kitchen_orders ADD CONSTRAINT kitchen_orders_status_check
  CHECK (status IN ('pendiente', 'en_cosecha', 'entregada', 'parcial', 'cancelada'));

ALTER TABLE public.harvests ADD COLUMN IF NOT EXISTS kitchen_order_id uuid REFERENCES public.kitchen_orders(id);
ALTER TABLE public.harvests ADD COLUMN IF NOT EXISTS kitchen_order_item_id uuid REFERENCES public.kitchen_order_items(id);
CREATE INDEX IF NOT EXISTS harvests_kitchen_order_idx ON public.harvests (kitchen_order_id);

-- Evita duplicar pedidos o cosechas cuando se reintenta un guardado.
CREATE TABLE IF NOT EXISTS public.app_requests (
  key        uuid PRIMARY KEY,
  result     jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_requests FROM anon, authenticated;
GRANT ALL ON public.app_requests TO service_role;

-- ─── Guardar disponibilidad (cabecera y filas en un solo paso) ─────────────
CREATE OR REPLACE FUNCTION public.save_availability(
  p_id uuid, p_week_ref text, p_survey_date date, p_status text,
  p_observations text, p_items jsonb, p_user uuid, p_version timestamptz
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_id uuid := p_id;
  v_item jsonb;
  v_item_id uuid;
  v_keep uuid[] := '{}';
BEGIN
  IF p_status NOT IN ('published', 'closed') THEN RAISE EXCEPTION 'El estado no es válido.'; END IF;
  IF jsonb_array_length(COALESCE(p_items, '[]')) = 0 THEN RAISE EXCEPTION 'Agregá al menos un cultivo.'; END IF;

  IF v_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM weekly_availability WHERE week_ref = p_week_ref) THEN
      RAISE EXCEPTION 'Ya hay una lista para esa semana. Volvé a abrirla para editarla.';
    END IF;
    INSERT INTO weekly_availability (survey_date, week_ref, status, observations, created_by)
    VALUES (p_survey_date, p_week_ref, p_status, p_observations, p_user)
    RETURNING id INTO v_id;
  ELSE
    UPDATE weekly_availability
       SET survey_date = p_survey_date, status = p_status, observations = p_observations, updated_at = clock_timestamp()
     WHERE id = v_id AND (p_version IS NULL OR updated_at = p_version);
    IF NOT FOUND THEN RAISE EXCEPTION 'La lista cambió mientras la editabas. Volvé a abrirla.'; END IF;
  END IF;

  IF p_status = 'published' THEN
    UPDATE weekly_availability SET published_at = now(), published_by = p_user WHERE id = v_id;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF COALESCE((v_item->>'estimated_quantity')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Las cantidades deben ser mayores que cero.';
    END IF;
    v_item_id := NULLIF(v_item->>'id', '')::uuid;
    IF v_item_id IS NOT NULL THEN
      -- El cultivo de una fila ya pedida no cambia: el pedido dejaría de coincidir.
      IF EXISTS (SELECT 1 FROM weekly_availability_items i JOIN kitchen_order_items k ON k.availability_item_id = i.id
                  WHERE i.id = v_item_id AND i.crop_id <> (v_item->>'crop_id')::uuid) THEN
        RAISE EXCEPTION 'Cocina ya pidió ese cultivo. Quitá la fila y agregá una nueva.';
      END IF;
      UPDATE weekly_availability_items
         SET crop_id = (v_item->>'crop_id')::uuid, area_id = (v_item->>'area_id')::uuid,
             estimated_quantity = (v_item->>'estimated_quantity')::numeric,
             unit = (SELECT harvest_unit FROM crops WHERE id = (v_item->>'crop_id')::uuid), active = true
       WHERE id = v_item_id AND availability_id = v_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Una fila ya no existe. Volvé a abrir la lista.'; END IF;
    ELSE
      INSERT INTO weekly_availability_items (availability_id, crop_id, area_id, estimated_quantity, unit)
      SELECT v_id, c.id, (v_item->>'area_id')::uuid, (v_item->>'estimated_quantity')::numeric, c.harvest_unit
        FROM crops c WHERE c.id = (v_item->>'crop_id')::uuid
      RETURNING id INTO v_item_id;
    END IF;
    v_keep := v_keep || v_item_id;
  END LOOP;

  UPDATE weekly_availability_items i SET active = false
   WHERE i.availability_id = v_id AND NOT (i.id = ANY(v_keep))
     AND EXISTS (SELECT 1 FROM kitchen_order_items k WHERE k.availability_item_id = i.id);
  DELETE FROM weekly_availability_items i
   WHERE i.availability_id = v_id AND NOT (i.id = ANY(v_keep))
     AND NOT EXISTS (SELECT 1 FROM kitchen_order_items k WHERE k.availability_item_id = i.id);

  RETURN jsonb_build_object('id', v_id);
END $$;

-- ─── Crear pedido de Cocina ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_kitchen_order(
  p_key uuid, p_user uuid, p_availability_id uuid, p_delivery_date date, p_notes text, p_items jsonb
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_result jsonb;
  v_order uuid;
  v_week text;
  v_item jsonb;
BEGIN
  INSERT INTO app_requests (key) VALUES (p_key) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT result INTO v_result FROM app_requests WHERE key = p_key;
    RETURN v_result;
  END IF;

  SELECT week_ref INTO v_week FROM weekly_availability WHERE id = p_availability_id AND status = 'published';
  IF v_week IS NULL THEN RAISE EXCEPTION 'Esa lista de disponibilidad ya no está abierta.'; END IF;
  IF p_delivery_date IS NULL THEN RAISE EXCEPTION 'Elegí la fecha de entrega.'; END IF;
  IF jsonb_array_length(COALESCE(p_items, '[]')) = 0 THEN RAISE EXCEPTION 'Pedí al menos un cultivo.'; END IF;

  INSERT INTO kitchen_orders (availability_id, week_ref, delivery_date, notes, created_by)
  VALUES (p_availability_id, v_week, p_delivery_date, p_notes, p_user)
  RETURNING id INTO v_order;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF COALESCE((v_item->>'requested_quantity')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Las cantidades deben ser mayores que cero.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM weekly_availability_items
                    WHERE id = (v_item->>'availability_item_id')::uuid
                      AND availability_id = p_availability_id AND active) THEN
      RAISE EXCEPTION 'La disponibilidad cambió. Volvé a abrir el pedido.';
    END IF;
    INSERT INTO kitchen_order_items (order_id, availability_item_id, requested_quantity)
    VALUES (v_order, (v_item->>'availability_item_id')::uuid, (v_item->>'requested_quantity')::numeric);
  END LOOP;

  v_result := jsonb_build_object('id', v_order);
  UPDATE app_requests SET result = v_result WHERE key = p_key;
  RETURN v_result;
END $$;

-- ─── Guardar cosecha (todas las filas en un solo paso) ─────────────────────
-- La factura interna la sigue creando el trigger existente sobre harvests.
CREATE OR REPLACE FUNCTION public.create_harvest_batch(
  p_key uuid, p_user uuid, p_date date, p_order_id uuid,
  p_observations text, p_photo_urls text[], p_rows jsonb
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_result jsonb;
  v_ids jsonb := '[]';
  v_row jsonb;
  v_item uuid;
  v_id uuid;
BEGIN
  INSERT INTO app_requests (key) VALUES (p_key) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT result INTO v_result FROM app_requests WHERE key = p_key;
    RETURN v_result;
  END IF;

  IF jsonb_array_length(COALESCE(p_rows, '[]')) = 0 THEN RAISE EXCEPTION 'No hay cosechas para guardar.'; END IF;
  IF p_order_id IS NOT NULL THEN
    PERFORM 1 FROM kitchen_orders WHERE id = p_order_id AND status <> 'cancelada' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ese pedido fue cancelado o ya no existe.'; END IF;
  END IF;

  FOR v_row IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    IF COALESCE((v_row->>'real_quantity')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Las cantidades deben ser mayores que cero.';
    END IF;
    v_item := NULLIF(v_row->>'kitchen_order_item_id', '')::uuid;
    IF v_item IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM kitchen_order_items k JOIN weekly_availability_items i ON i.id = k.availability_item_id
       WHERE k.id = v_item AND k.order_id = p_order_id AND i.crop_id = (v_row->>'crop_id')::uuid
    ) THEN
      RAISE EXCEPTION 'Una fila no coincide con el pedido. Volvé a elegir el pedido.';
    END IF;

    -- La unidad es siempre la del cultivo, porque el precio de referencia es por esa unidad.
    INSERT INTO harvests (date, crop_id, area_id, bed_id, planting_id, real_quantity, unit,
                          performed_by, created_by, observations, photo_urls,
                          kitchen_order_id, kitchen_order_item_id)
    SELECT p_date, c.id, (v_row->>'area_id')::uuid, (v_row->>'bed_id')::uuid,
           NULLIF(v_row->>'planting_id', '')::uuid, (v_row->>'real_quantity')::numeric, c.harvest_unit,
           p_user, p_user, p_observations, p_photo_urls, p_order_id, v_item
      FROM crops c WHERE c.id = (v_row->>'crop_id')::uuid
    RETURNING id INTO v_id;
    v_ids := v_ids || jsonb_build_object('id', v_id);
  END LOOP;

  UPDATE app_requests SET result = v_ids WHERE key = p_key;
  RETURN v_ids;
END $$;

-- ─── Estado del pedido según lo cosechado ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_refresh_kitchen_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_order uuid;
BEGIN
  FOREACH v_order IN ARRAY ARRAY[
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.kitchen_order_id END,
    CASE WHEN TG_OP <> 'DELETE' THEN NEW.kitchen_order_id END
  ] LOOP
    IF v_order IS NULL THEN CONTINUE; END IF;
    UPDATE kitchen_orders o SET status = CASE
      WHEN NOT EXISTS (SELECT 1 FROM harvests h WHERE h.kitchen_order_id = o.id) THEN 'pendiente'
      WHEN NOT EXISTS (
        SELECT 1 FROM kitchen_order_items k JOIN weekly_availability_items i ON i.id = k.availability_item_id
         WHERE k.order_id = o.id
           AND k.requested_quantity > COALESCE((SELECT sum(h.real_quantity) FROM harvests h
                 WHERE h.kitchen_order_item_id = k.id AND h.crop_id = i.crop_id), 0)
      ) THEN 'entregada'
      ELSE 'parcial'
    END
    WHERE o.id = v_order AND o.status <> 'cancelada';
  END LOOP;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_harvest_order_status ON public.harvests;
CREATE TRIGGER trg_harvest_order_status AFTER INSERT OR UPDATE OR DELETE ON public.harvests
  FOR EACH ROW EXECUTE FUNCTION public.fn_refresh_kitchen_order();

-- ─── Recalcular el valor al corregir una cosecha ───────────────────────────
-- Conserva el precio histórico salvo que cambie el cultivo.
CREATE OR REPLACE FUNCTION public.fn_update_food_invoice() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.crop_id <> OLD.crop_id THEN
    UPDATE internal_invoices_food f
       SET crop_id = c.id, crop_name = c.name, unit_price = c.internal_price,
           quantity = NEW.real_quantity, unit = NEW.unit,
           total_value = NEW.real_quantity * c.internal_price
      FROM crops c WHERE c.id = NEW.crop_id AND f.harvest_id = NEW.id;
  ELSE
    UPDATE internal_invoices_food
       SET quantity = NEW.real_quantity, unit = NEW.unit, total_value = NEW.real_quantity * unit_price
     WHERE harvest_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_harvest_invoice_update ON public.harvests;
CREATE TRIGGER trg_harvest_invoice_update AFTER UPDATE OF real_quantity, crop_id, unit ON public.harvests
  FOR EACH ROW EXECUTE FUNCTION public.fn_update_food_invoice();

-- Solo el Worker (service_role) puede llamar las funciones de escritura.
REVOKE ALL ON FUNCTION public.save_availability(uuid, text, date, text, text, jsonb, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_kitchen_order(uuid, uuid, uuid, date, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_harvest_batch(uuid, uuid, date, uuid, text, text[], jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_availability(uuid, text, date, text, text, jsonb, uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_kitchen_order(uuid, uuid, uuid, date, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_harvest_batch(uuid, uuid, date, uuid, text, text[], jsonb) TO service_role;

-- ─── Vistas de reporte ─────────────────────────────────────────────────────
CREATE OR REPLACE VIEW public.vw_cosechas_reporte WITH (security_invoker = true) AS
SELECT h.date AS fecha, to_char(h.date, 'IYYY-"W"IW') AS semana, c.name AS cultivo,
       a.name AS area, b.code AS cama, h.real_quantity AS cantidad, h.unit AS unidad,
       f.unit_price AS precio_referencia, f.total_value AS valor_monetario, 'CRC'::text AS moneda,
       CASE WHEN o.id IS NULL THEN 'Sin pedido' ELSE 'Cocina Principal' END AS destino,
       o.delivery_date AS fecha_entrega_pedido, o.status AS estado_pedido, h.id AS id_cosecha
  FROM public.harvests h
  JOIN public.crops c ON c.id = h.crop_id
  JOIN public.productive_areas a ON a.id = h.area_id
  LEFT JOIN public.beds b ON b.id = h.bed_id
  LEFT JOIN public.internal_invoices_food f ON f.harvest_id = h.id
  LEFT JOIN public.kitchen_orders o ON o.id = h.kitchen_order_id;

CREATE OR REPLACE VIEW public.vw_siembras_reporte WITH (security_invoker = true) AS
SELECT p.date AS fecha, to_char(p.date, 'IYYY-"W"IW') AS semana, c.name AS cultivo,
       string_agg(DISTINCT a.name, ', ') AS area, string_agg(DISTINCT b.code, ', ') AS camas,
       p.quantity_density AS cantidad, p.material_type AS material,
       CASE p.status WHEN 'active' THEN 'Activo' WHEN 'closed' THEN 'Cerrado' WHEN 'lost' THEN 'Perdido' ELSE p.status END AS estado,
       p.lot_id AS lote, p.id AS id_siembra
  FROM public.plantings p
  JOIN public.crops c ON c.id = p.crop_id
  LEFT JOIN public.planting_beds pb ON pb.planting_id = p.id
  LEFT JOIN public.beds b ON b.id = COALESCE(pb.bed_id, p.bed_id)
  LEFT JOIN public.productive_areas a ON a.id = b.area_id
 GROUP BY p.id, c.name;

CREATE OR REPLACE VIEW public.vw_biofabrica_movimientos WITH (security_invoker = true) AS
SELECT pb.date_finish AS fecha, to_char(pb.date_finish, 'IYYY-"W"IW') AS semana, 'Producción'::text AS tipo,
       p.name AS producto, pb.quantity_produced AS cantidad, p.unit AS unidad,
       'Inventario'::text AS destino, pb.batch_code AS referencia
  FROM public.bio_production_batches pb
  JOIN public.bio_finished_products p ON p.id = pb.finished_product_id
 WHERE pb.date_finish IS NOT NULL AND pb.quantity_produced IS NOT NULL
UNION ALL
SELECT o.date, to_char(o.date, 'IYYY-"W"IW'), 'Salida', p.name, o.quantity, p.unit,
       CASE
         WHEN o.output_type = 'external_sale' THEN 'Venta externa'
         WHEN o.department = 'food_production' THEN 'Producción de Alimentos'
         WHEN o.department = 'landscaping' THEN 'Paisajismo'
         WHEN o.department = 'nursery' THEN 'Vivero Comercial'
         ELSE COALESCE(o.department, 'Sin destino')
       END,
       o.client_name
  FROM public.bio_finished_product_outputs o
  JOIN public.bio_finished_products p ON p.id = o.finished_product_id;

CREATE OR REPLACE VIEW public.vw_biofabrica_inventarios WITH (security_invoker = true) AS
SELECT 'Materia prima'::text AS categoria, name AS producto, unit AS unidad,
       current_stock AS stock_actual, min_stock AS stock_minimo,
       CASE WHEN below_minimum THEN 'Sí' ELSE 'No' END AS bajo_minimo
  FROM public.v_bio_raw_material_stock
UNION ALL
SELECT 'Producto terminado', name, unit, current_stock, NULL, NULL
  FROM public.v_bio_finished_product_stock;

-- Ninguna vista queda legible con la clave pública, incluidas las de inventario ya existentes.
ALTER VIEW public.v_bio_raw_material_stock SET (security_invoker = true);
ALTER VIEW public.v_bio_finished_product_stock SET (security_invoker = true);
ALTER VIEW public.v_nursery_raw_material_stock SET (security_invoker = true);
ALTER VIEW public.v_nursery_substrate_stock SET (security_invoker = true);
ALTER VIEW public.v_nursery_container_stock SET (security_invoker = true);
REVOKE ALL ON public.v_bio_raw_material_stock, public.v_bio_finished_product_stock,
  public.v_nursery_raw_material_stock, public.v_nursery_substrate_stock, public.v_nursery_container_stock,
  public.vw_cosechas_reporte, public.vw_siembras_reporte,
  public.vw_biofabrica_movimientos, public.vw_biofabrica_inventarios
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_bio_raw_material_stock, public.v_bio_finished_product_stock,
  public.v_nursery_raw_material_stock, public.v_nursery_substrate_stock, public.v_nursery_container_stock,
  public.vw_cosechas_reporte, public.vw_siembras_reporte,
  public.vw_biofabrica_movimientos, public.vw_biofabrica_inventarios
  TO service_role;

-- ─── Acceso de Google Sheets ───────────────────────────────────────────────
-- Se guarda solo el hash del token; el token vive en PropertiesService.
CREATE TABLE IF NOT EXISTS public.report_tokens (
  token_hash text PRIMARY KEY,
  label      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.report_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.report_tokens FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.finca_reporte(p_token text, p_reporte text) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rows json;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM report_tokens
                  WHERE token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')) THEN
    RAISE EXCEPTION 'Token de reporte inválido';
  END IF;

  CASE p_reporte
    WHEN 'cosechas' THEN
      SELECT json_agg(t ORDER BY t.fecha DESC, t.cultivo) INTO v_rows FROM vw_cosechas_reporte t;
    WHEN 'siembras' THEN
      SELECT json_agg(t ORDER BY t.fecha DESC, t.cultivo) INTO v_rows FROM vw_siembras_reporte t;
    WHEN 'biofabrica' THEN
      SELECT json_agg(t ORDER BY t.fecha DESC, t.producto) INTO v_rows FROM vw_biofabrica_movimientos t;
    WHEN 'inventarios' THEN
      SELECT json_agg(t ORDER BY t.categoria, t.producto) INTO v_rows FROM vw_biofabrica_inventarios t;
    ELSE
      RAISE EXCEPTION 'Reporte desconocido';
  END CASE;

  RETURN COALESCE(v_rows, '[]'::json);
END $$;

REVOKE ALL ON FUNCTION public.finca_reporte(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.finca_reporte(text, text) TO anon, service_role;

NOTIFY pgrst, 'reload schema';
