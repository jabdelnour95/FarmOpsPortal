export const APP_ROLES = new Set(['admin', 'field_worker', 'kitchen']);

export function isActiveProfile(profile) {
  return Boolean(profile && profile.active === true && APP_ROLES.has(profile.role));
}

export function canAccessDepartment(auth, department) {
  return auth?.role === 'admin'
    || (auth?.role === 'field_worker' && auth.departments?.includes(department));
}

export function canReadFarmWorkers(auth) {
  return auth?.role === 'admin'
    || (auth?.role === 'field_worker' && (auth.departments?.includes('food_production')
      || auth.departments?.includes('biofactory')));
}

export function canCompleteTask(auth, task) {
  return Boolean(auth?.userId && task?.assigned_to === auth.userId && task.status === 'pending');
}
