import test from 'node:test';
import assert from 'node:assert/strict';
import { farmToday, harvestPayloadRows, nextMonday, orderLines } from '../js/modules/kitchen-utils.mjs';

test('dates follow the farm time zone', () => {
  assert.equal(farmToday(new Date('2026-12-18T03:00:00Z')), '2026-12-17');
  assert.equal(nextMonday('2026-12-17'), '2026-12-21');
  assert.equal(nextMonday('2026-12-21'), '2026-12-28');
});

test('order lines add up every harvest origin', () => {
  const [line] = orderLines({
    kitchen_order_items: [{ id: 'i', requested_quantity: 5, weekly_availability_items: { unit: 'kg', crops: { name: 'Yuca' } } }],
    harvests: [{ kitchen_order_item_id: 'i', real_quantity: 1.1 }, { kitchen_order_item_id: 'i', real_quantity: 2.2 }, { kitchen_order_item_id: null, real_quantity: 9 }],
  });
  assert.equal(line.harvested, 3.3);
});

const full = { crop_id: 'c', area_id: 'a', bed_id: 'b', planting_id: 'p', qty: '2', order_item_id: 'i' };

test('unfilled order lines are skipped, incomplete rows are rejected', () => {
  assert.equal(harvestPayloadRows([full, { ...full, qty: '' }]).length, 1);
  assert.throws(() => harvestPayloadRows([full, { ...full, area_id: '' }]), /registro 2/);
  assert.throws(() => harvestPayloadRows([{ ...full, order_item_id: '', qty: '' }]), /registro 1/);
  assert.throws(() => harvestPayloadRows([{ ...full, qty: '' }]), /al menos un cultivo/);
});

test('bed and planting lot are optional', () => {
  const [row] = harvestPayloadRows([{ ...full, bed_id: '', planting_id: '' }]);
  assert.equal(row.bed_id, null);
  assert.equal(row.planting_id, null);
  assert.equal(row.area_id, 'a');
});
