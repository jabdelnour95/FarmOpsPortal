-- Cosecha más simple: la cama es opcional y el lote se enlaza solo.
-- Ejecutar después de finca_cocina.sql. Es idempotente.

ALTER TABLE public.harvests ALTER COLUMN bed_id DROP NOT NULL;

-- El lote se enlaza solo si hay exactamente un lote activo de ese cultivo en la cama
-- indicada o, sin cama, en el área. Con cero o varios queda sin lote: adivinar sería peor.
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
  v_crop uuid;
  v_area uuid;
  v_bed uuid;
  v_planting uuid;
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
    v_crop := (v_row->>'crop_id')::uuid;
    v_area := (v_row->>'area_id')::uuid;
    v_bed := NULLIF(v_row->>'bed_id', '')::uuid;
    v_planting := NULLIF(v_row->>'planting_id', '')::uuid;
    IF v_item IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM kitchen_order_items k JOIN weekly_availability_items i ON i.id = k.availability_item_id
       WHERE k.id = v_item AND k.order_id = p_order_id AND i.crop_id = v_crop
    ) THEN
      RAISE EXCEPTION 'Una fila no coincide con el pedido. Volvé a elegir el pedido.';
    END IF;

    IF v_planting IS NULL THEN
      SELECT CASE WHEN count(*) = 1 THEN (array_agg(m.id))[1] END INTO v_planting
        FROM (
          SELECT DISTINCT p.id
            FROM plantings p
            LEFT JOIN planting_beds pb ON pb.planting_id = p.id
            JOIN beds b ON b.id = COALESCE(pb.bed_id, p.bed_id)
           WHERE p.status = 'active' AND p.crop_id = v_crop
             AND CASE WHEN v_bed IS NOT NULL THEN b.id = v_bed ELSE b.area_id = v_area END
        ) m;
    END IF;

    -- La unidad es siempre la del cultivo, porque el precio de referencia es por esa unidad.
    INSERT INTO harvests (date, crop_id, area_id, bed_id, planting_id, real_quantity, unit,
                          performed_by, created_by, observations, photo_urls,
                          kitchen_order_id, kitchen_order_item_id)
    SELECT p_date, c.id, v_area, v_bed, v_planting, (v_row->>'real_quantity')::numeric, c.harvest_unit,
           p_user, p_user, p_observations, p_photo_urls, p_order_id, v_item
      FROM crops c WHERE c.id = v_crop
    RETURNING id INTO v_id;
    v_ids := v_ids || jsonb_build_object('id', v_id);
  END LOOP;

  UPDATE app_requests SET result = v_ids WHERE key = p_key;
  RETURN v_ids;
END $$;

NOTIFY pgrst, 'reload schema';
