import test from 'node:test';
import assert from 'node:assert/strict';

import { canAccessDepartment, canCompleteTask, canReadFarmWorkers, isActiveProfile } from '../worker/access-policy.mjs';

test('fails closed for missing, inactive, or unknown profiles', () => {
  assert.equal(isActiveProfile(null), false);
  assert.equal(isActiveProfile({ role: 'field_worker', active: false }), false);
  assert.equal(isActiveProfile({ role: 'supervisor', active: true }), false);
  assert.equal(isActiveProfile({ role: 'kitchen', active: true }), true);
});

test('department access never grants kitchen or another field department food writes', () => {
  assert.equal(canAccessDepartment({ role: 'admin', departments: [] }, 'food_production'), true);
  assert.equal(canAccessDepartment({ role: 'field_worker', departments: ['food_production'] }, 'food_production'), true);
  assert.equal(canAccessDepartment({ role: 'field_worker', departments: ['biofactory'] }, 'food_production'), false);
  assert.equal(canAccessDepartment({ role: 'kitchen', departments: ['kitchen'] }, 'food_production'), false);
});

test('farm-worker directory and task completion are constrained to their owners', () => {
  assert.equal(canReadFarmWorkers({ role: 'kitchen', departments: ['kitchen'] }), false);
  assert.equal(canReadFarmWorkers({ role: 'kitchen', departments: ['food_production'] }), false);
  assert.equal(canReadFarmWorkers({ role: 'field_worker', departments: ['biofactory'] }), true);
  const task = { assigned_to: 'admin-a', status: 'pending' };
  assert.equal(canCompleteTask({ userId: 'admin-a', role: 'admin' }, task), true);
  assert.equal(canCompleteTask({ userId: 'admin-b', role: 'admin' }, task), false);
  assert.equal(canCompleteTask({ userId: 'admin-a', role: 'admin' }, { ...task, status: 'completed' }), false);
});
