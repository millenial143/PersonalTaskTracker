import type { Task } from '../../../packages/contracts';

export function isInactive(task: Pick<Task, 'extensions'>): boolean {
  return (Object.hasOwn(task.extensions, 'pts.inactive') ? task.extensions['pts.inactive'] : task.extensions['ltt.inactive']) === true;
}

export function taskCategory(task: Task): 'active' | 'inactive' | 'completed' {
  if (task.status === 'done' || task.status === 'canceled') return 'completed';
  return isInactive(task) ? 'inactive' : 'active';
}
