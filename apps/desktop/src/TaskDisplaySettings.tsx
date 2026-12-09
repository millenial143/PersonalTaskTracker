import { useEffect, useState, useSyncExternalStore } from 'react';
import styles from './App.module.css';

export const TASK_PAGE_SIZE_KEY = 'ltt.task-page-size';
export const DEFAULT_TASK_PAGE_SIZE = 20;
const changed = 'ltt:task-page-size';

export function readTaskPageSize(): number {
  try {
    const stored = window.localStorage.getItem(TASK_PAGE_SIZE_KEY);
    const value = stored === null ? DEFAULT_TASK_PAGE_SIZE : Number(stored);
    return Number.isInteger(value) && value >= 1 && value <= 500 ? value : DEFAULT_TASK_PAGE_SIZE;
  } catch { return DEFAULT_TASK_PAGE_SIZE; }
}
function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => { window.removeEventListener(changed, listener); window.removeEventListener('storage', listener); };
}
export function useTaskPageSize() {
  return useSyncExternalStore(subscribe, readTaskPageSize, () => DEFAULT_TASK_PAGE_SIZE);
}
export function saveTaskPageSize(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error('Укажите целое число от 1 до 500.');
  window.localStorage.setItem(TASK_PAGE_SIZE_KEY, String(value));
  window.dispatchEvent(new Event(changed));
}

export function TaskDisplaySettings({ disabled = false }: { disabled?: boolean }) {
  const saved = useTaskPageSize();
  const [draft, setDraft] = useState(String(saved));
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { setDraft(String(saved)); }, [saved]);
  return <section className={styles.settingsSection} aria-label="Отображение задач">
    <h3>Отображение задач</h3>
    <form onSubmit={event => {
      event.preventDefault();
      try { saveTaskPageSize(Number(draft)); setError(''); setNotice('Количество задач сохранено.'); }
      catch (reason) { setError(reason instanceof Error && reason.message.startsWith('Укажите') ? reason.message : 'Не удалось сохранить настройку на устройстве.'); }
    }}>
      <label htmlFor="task-page-size">Количество задач за раз</label>
      <input id="task-page-size" className={styles.agentInput} type="number" min={1} max={500} step={1} required value={draft} disabled={disabled} onChange={event => { setDraft(event.target.value); setNotice(''); setError(''); }} />
      <p className={styles.agentHint}>От 1 до 500 задач в каждом списке проекта и в обзоре. Настройка сохраняется на этом устройстве.</p>
      <button className={styles.secondary} type="submit" disabled={disabled || draft === String(saved)}>Сохранить количество</button>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {notice && <p role="status" className={styles.notice}>{notice}</p>}
    </form>
  </section>;
}
