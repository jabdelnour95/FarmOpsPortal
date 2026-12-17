export const ORDER_STATUS_LABEL = {
  pendiente: 'Pendiente',
  en_cosecha: 'En cosecha',
  parcial: 'Entregada parcial',
  entregada: 'Entregada',
  cancelada: 'Cancelada',
};

export const isActiveOrder = order => ['pendiente', 'en_cosecha', 'parcial'].includes(order.status);

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// La finca opera en hora de Costa Rica; con UTC la fecha se adelanta a partir de las 6 p. m.
export function farmToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Costa_Rica' }).format(now);
}

export function nextMonday(today = farmToday()) {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + (((8 - date.getUTCDay()) % 7) || 7));
  return date.toISOString().slice(0, 10);
}

export function formatDate(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('es-CR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${value}T00:00:00Z`));
}

export function orderLines(order) {
  return (order.kitchen_order_items || []).map(item => {
    const source = item.weekly_availability_items || {};
    const harvested = (order.harvests || [])
      .filter(h => h.kitchen_order_item_id === item.id)
      .reduce((sum, h) => sum + Number(h.real_quantity), 0);
    return {
      itemId: item.id,
      cropId: source.crop_id,
      areaId: source.area_id,
      crop: source.crops?.name || '—',
      unit: source.unit || '',
      requested: Number(item.requested_quantity),
      harvested: Math.round(harvested * 1000) / 1000,
    };
  });
}

// Filas que se envían al guardar. Una línea del pedido sin cantidad se omite (queda parcial);
// cualquier otra fila empezada tiene que estar completa, para no perder datos en silencio.
export function harvestPayloadRows(rows) {
  const started = rows.filter(row => String(row.qty).trim() !== '' || (!row.order_item_id && row.crop_id));
  if (!started.length) throw new Error('Ingresá la cantidad cosechada de al menos un cultivo.');
  return started.map(row => {
    if (!row.crop_id || !row.area_id || !row.bed_id || !row.planting_id || !(Number(row.qty) > 0)) {
      throw new Error(`Completá área, cama, lote y cantidad en el registro ${rows.indexOf(row) + 1}.`);
    }
    return {
      crop_id: row.crop_id,
      area_id: row.area_id,
      bed_id: row.bed_id,
      planting_id: row.planting_id,
      real_quantity: Number(row.qty),
      kitchen_order_item_id: row.order_item_id || null,
    };
  });
}
