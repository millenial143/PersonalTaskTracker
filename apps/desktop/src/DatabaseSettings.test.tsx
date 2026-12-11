import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { DatabaseInfo, ProjectView, TaskView } from '../../../packages/contracts';
import { Tracker, createQueryClient } from './App';
import { DatabaseSettings, DatabaseWorkspace } from './DatabaseSettings';

const api = vi.hoisted(() => ({ getDatabase: vi.fn(), adoptDatabaseContext: vi.fn(), chooseDatabaseFile: vi.fn(), changeDatabase: vi.fn(), getInstructions: vi.fn(), bootstrap: vi.fn(), getDashboard: vi.fn(), listTasks: vi.fn(), getTask: vi.fn() }));
vi.mock('./bridge', async original => ({ ...await original<typeof import('./bridge')>(), ...api, isDesktop: true }));
const db = (id: string): DatabaseInfo => ({ database_id: id, path: `/tmp/${id}.sqlite3`, schema_version: 1, context: `context-${id}`, available: true, message: null });
const a = db('a'); const b = db('b');
const stamp = '2026-12-01T10:00:00Z';
const personalId = 'c0d45116-cba7-4a46-903e-5a6bf80661f4';
const project: ProjectView = { project_id: personalId, name: 'Личное', canonical_path: '/tmp/personal', availability: 'available', etag: 'project', diagnostics: [], project: { schema_version: 1, id: personalId, name: 'Личное', description: '', created_at: stamp, updated_at: stamp, archived_at: null, revision: 1 } };
function task(title: string): TaskView { return { task: { schema_version: 2, id: '18a3408b-1e4b-4828-af8a-d3a6e8cd3f30', project_id: personalId, parent_task_id: null, title, description: '', outcome: '', status: 'doing', priority: 'none', planned_on: null, due: null, tags: [], checklist: [], file_links: [], source: null, created_at: stamp, updated_at: stamp, completed_at: null, deleted_at: null, revision: 1, extensions: {} }, etag: 'task', availability: 'available', committed: true, index_pending: false }; }
let active: DatabaseInfo; let stored: TaskView;
function mountWorkspace() {
  const client = createQueryClient();
  const ui = render(<QueryClientProvider client={client}><DatabaseWorkspace>{session => <Tracker key={session.database.context} databaseSession={session} />}</DatabaseWorkspace></QueryClientProvider>);
  return { ...ui, client };
}
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  active = a; stored = task('Задача базы A');
  api.getDatabase.mockImplementation(async () => active);
  api.bootstrap.mockResolvedValue({ projects: [project], personal_project_id: personalId });
  api.getDashboard.mockImplementation(async () => ({ sections: [{ key: 'doing', tasks: [structuredClone(stored)], count: 1 }], total: 1, partial: false, diagnostics: [], next_cursor: null }));
  api.listTasks.mockImplementation(async () => ({ tasks: [structuredClone(stored)], diagnostics: [], next_cursor: null, order_etag: 'order' }));
  api.getTask.mockImplementation(async () => structuredClone(stored));
  api.getInstructions.mockResolvedValue({ project_id: null, text: 'Общие правила', effective_text: 'Общие правила', inherited: false, etag: 'instructions' });
  api.chooseDatabaseFile.mockResolvedValue('/tmp/b.sqlite3');
  api.changeDatabase.mockImplementation(async mode => { if (mode !== 'export') { active = b; stored = task('Задача базы B'); } return b; });
});

describe('portable database workspace', () => {
  it('switches database after a native picker and discards all old workspace caches and local drafts', async () => {
    const user = userEvent.setup(); const ui = mountWorkspace(); await screen.findByRole('button', { name: 'Задача базы A' });
    ui.client.setQueryData(['task', 'unrelated-old-cache'], { title: 'old' });
    await user.click(screen.getByRole('button', { name: 'Настройки приложения' }));
    await user.click(screen.getByRole('button', { name: 'Открыть базу…' }));
    await screen.findByRole('button', { name: 'Задача базы B' });
    expect(api.chooseDatabaseFile).toHaveBeenCalledWith('open');
    expect(api.changeDatabase).toHaveBeenCalledWith('open', '/tmp/b.sqlite3', expect.any(String));
    expect(api.adoptDatabaseContext).toHaveBeenLastCalledWith('context-b');
    expect(ui.client.getQueryData(['task', 'unrelated-old-cache'])).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Задача базы A' })).not.toBeInTheDocument();
  });

  it('guards a task-card draft before switching and leaves the old workspace intact when switching fails', async () => {
    const user = userEvent.setup(); mountWorkspace(); await user.click(await screen.findByRole('button', { name: 'Задача базы A' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Несохранённое');
    await user.click(screen.getByRole('button', { name: 'Настройки приложения' }));
    await user.click(screen.getByRole('button', { name: 'Открыть базу…' }));
    expect(api.changeDatabase).not.toHaveBeenCalled();
    let guard = screen.getByRole('alertdialog'); await user.click(within(guard).getByRole('button', { name: 'Остаться' }));
    expect(api.changeDatabase).not.toHaveBeenCalled();
    api.changeDatabase.mockRejectedValueOnce({ code: 'UNSUPPORTED_SCHEMA', message: 'Неизвестный формат базы', retryable: false, field_errors: {}, current: null, request_id: null });
    await user.click(screen.getByRole('button', { name: 'Открыть базу…' }));
    guard = screen.getByRole('alertdialog'); await user.click(within(guard).getByRole('button', { name: 'Не сохранять' }));
    await screen.findByText('Неизвестный формат базы');
    await user.click(screen.getByRole('button', { name: 'Закрыть настройки приложения' }));
    expect(screen.getByRole('heading', { name: 'Задача базы A', level: 1 })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Несохранённое');
  });

  it('does not silently adopt an external switch or discard the current card draft', async () => {
    const user = userEvent.setup(); mountWorkspace(); await user.click(await screen.findByRole('button', { name: 'Задача базы A' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Мой черновик');
    active = b; fireEvent(window, new Event('focus'));
    await screen.findByText('В другом окне выбрана другая база');
    expect(api.adoptDatabaseContext).toHaveBeenLastCalledWith('context-a');
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Мой черновик');
    expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Открыть выбранную базу в этом окне' }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Мой черновик');
  });

  it('offers create/open recovery for a missing selected file and uses its locator context', async () => {
    active = { ...a, available: false, message: 'Файл отсутствует' };
    const user = userEvent.setup(); mountWorkspace(); await screen.findByText('Файл отсутствует');
    expect(screen.getByRole('button', { name: 'Сохранить копию…' })).toBeDisabled();
    expect(api.bootstrap).not.toHaveBeenCalled();
    expect(api.adoptDatabaseContext).toHaveBeenCalledWith('context-a');
    await user.click(screen.getByRole('button', { name: 'Создать базу…' }));
    await screen.findByRole('button', { name: 'Задача базы B' });
    expect(api.changeDatabase).toHaveBeenCalledWith('create', '/tmp/b.sqlite3', expect.any(String));
  });

  it('guards quick-add text before switching and keeps export in the existing database', async () => {
    const user = userEvent.setup(); mountWorkspace(); await screen.findByRole('button', { name: 'Задача базы A' });
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'Черновик быстрого ввода');
    await user.click(screen.getByRole('button', { name: 'Настройки приложения' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить копию…' }));
    await screen.findByText(/Копия сохранена/);
    expect(api.adoptDatabaseContext).toHaveBeenLastCalledWith('context-a');
    await user.click(screen.getByRole('button', { name: 'Открыть базу…' }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    expect(api.changeDatabase).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Закрыть настройки приложения' }));
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveValue('Черновик быстрого ввода');
  });

  it('reuses the request ID after a lost export response and ignores a cancelled picker', async () => {
    const user = userEvent.setup(); const changed = vi.fn();
    api.changeDatabase.mockRejectedValueOnce({ code: 'IO_ERROR', message: 'Ответ потерян', retryable: true });
    const client = createQueryClient(); render(<QueryClientProvider client={client}><DatabaseSettings database={a} onChanged={changed} beforeSwitch={action => action()} /></QueryClientProvider>);
    await user.click(screen.getByRole('button', { name: 'Сохранить копию…' })); await screen.findByText('Ответ потерян');
    await user.click(screen.getByRole('button', { name: 'Повторить операцию' })); await screen.findByText(/Копия сохранена/);
    expect(api.changeDatabase.mock.calls[0][2]).toBe(api.changeDatabase.mock.calls[1][2]); expect(changed).not.toHaveBeenCalled();
    api.chooseDatabaseFile.mockResolvedValueOnce(null); await user.click(screen.getByRole('button', { name: 'Открыть базу…' }));
    await waitFor(() => expect(api.chooseDatabaseFile).toHaveBeenCalledTimes(2)); expect(api.changeDatabase).toHaveBeenCalledTimes(2);
  });

  it('retains the request ID if switching committed but the verification response was lost', async () => {
    const user = userEvent.setup(); const changed = vi.fn().mockResolvedValue(undefined);
    api.getDatabase.mockRejectedValueOnce(new Error('Не получен ответ о выбранной базе')).mockResolvedValue(b);
    render(<QueryClientProvider client={createQueryClient()}><DatabaseSettings database={a} onChanged={changed} beforeSwitch={action => action()} /></QueryClientProvider>);
    await user.click(screen.getByRole('button', { name: 'Создать базу…' })); await screen.findByText('Не получен ответ о выбранной базе');
    expect(changed).not.toHaveBeenCalled(); expect(screen.queryByText('Выбор базы не изменён.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Повторить операцию' })); await waitFor(() => expect(changed).toHaveBeenCalledWith(b));
    expect(api.changeDatabase.mock.calls[0][2]).toBe(api.changeDatabase.mock.calls[1][2]);
  });

  it('does not adopt a historical replay result if another database is now selected', async () => {
    const user = userEvent.setup(); const changed = vi.fn();
    api.getDatabase.mockResolvedValue(db('c'));
    render(<QueryClientProvider client={createQueryClient()}><DatabaseSettings database={a} onChanged={changed} beforeSwitch={action => action()} /></QueryClientProvider>);
    await user.click(screen.getByRole('button', { name: 'Открыть базу…' })); await screen.findByText(/Операция завершена, но в другом окне/);
    expect(changed).not.toHaveBeenCalled(); expect(screen.queryByRole('button', { name: 'Повторить операцию' })).not.toBeInTheDocument();
  });
});
