import type { Task } from '../../../packages/contracts';
import { UserRound } from 'lucide-react';
import styles from './App.module.css';

export function requiresUser(task: Pick<Task, 'extensions'>): boolean {
  return (Object.hasOwn(task.extensions, 'pts.requires_user') ? task.extensions['pts.requires_user'] : task.extensions['ltt.requires_user']) === true;
}

export function UserTaskBadge({ task }: { task: Pick<Task, 'extensions'> }) {
  return requiresUser(task) ? <span className={styles.userTaskBadge}><UserRound size={12} aria-hidden="true" />Для пользователя</span> : null;
}
