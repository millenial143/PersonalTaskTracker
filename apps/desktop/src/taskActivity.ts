import type { Task } from '../../../packages/contracts';

export function isInactive(task: Task): boolean {
  return task.extensions['ltt.inactive'] === true;
}

export function taskCategory(task: Task): 'active' | 'inactive' | 'completed' {
  if (task.status === 'done' || task.status === 'canceled') return 'completed';
  return isInactive(task) ? 'inactive' : 'active';
}
