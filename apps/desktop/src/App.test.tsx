import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { Tracker, createQueryClient } from './App';
import type { ApiError, ProjectView, TaskView } from './bridge';

const api = vi.hoisted(() => ({ bootstrap: vi.fn(), listTasks: vi.fn(), createTask: vi.fn(), updateTask: vi.fn(), connectProject: vi.fn(), chooseProjectFolder: vi.fn() }));
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), ...api, isDesktop: true }));

const personalId = '25a206c4-df43-4901-943e-aeb909c1dc6e';
const projectId = '79b85c73-2137-4550-9da2-e1b3e87d56fc';
const timestamp = '2026-11-28T10:00:00Z';
function project(id: string, name: string): ProjectView {
  return { project_id: id, name, canonical_path: `/tmp/projects/${name}`, availability: 'available', etag: 'project-etag', diagnostics: [], project: { schema_version: 1, id, name, description: '', created_at: timestamp, updated_at: timestamp, archived_at: null, revision: 1 } };
}
function task(title: string, owner = personalId): TaskView {
  return { task: { schema_version: 1, id: crypto.randomUUID(), project_id: owner, title, description: '', status: 'todo', priority: 'none', planned_on: null, due: null, tags: [], checklist: [], file_links: [], source: null, created_at: timestamp, updated_at: timestamp, completed_at: null, deleted_at: null, revision: 1, extensions: {} }, etag: 'etag-one', availability: 'available', committed: true, index_pending: false };
}
function apiError(code: ApiError['code'], message: string): ApiError {
  return { code, message, retryable: true, request_id: null, field_errors: {}, current: null };
}
let projectViews: ProjectView[];
let taskViews: TaskView[];
function mount() {
  return render(<QueryClientProvider client={createQueryClient()}><Tracker /></QueryClientProvider>);
}
async function ready() {
  await screen.findByRole('heading', { name: 'Личное', level: 1 });
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Название задачи' })).toBeEnabled());
}

beforeEach(() => {
  vi.resetAllMocks();
  projectViews = [project(personalId, 'Личное'), project(projectId, 'PaintIt')];
  taskViews = [];
  api.bootstrap.mockImplementation(async () => ({ projects: structuredClone(projectViews), personal_project_id: personalId }));
  api.listTasks.mockImplementation(async (id: string) => ({ tasks: structuredClone(taskViews.filter(view => view.task.project_id === id)), diagnostics: [], next_cursor: null }));
  api.createTask.mockImplementation(async (id: string, title: string) => { const created = task(title, id); taskViews.push(created); return structuredClone(created); });
  api.updateTask.mockImplementation(async (view: TaskView, done: boolean) => { const updated: TaskView = { ...view, etag: 'etag-two', task: { ...view.task, status: done ? 'done' : 'todo', completed_at: done ? timestamp : null, revision: 2 } }; taskViews = taskViews.map(item => item.task.id === view.task.id ? updated : item); return structuredClone(updated); });
  api.chooseProjectFolder.mockResolvedValue(null);
});

describe('P02 task interface', () => {
  it('creates a task with Enter and reloads confirmed data before clearing the form', async () => {
    const user = userEvent.setup(); mount(); await ready();
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    await user.type(input, 'Подготовить материалы{Enter}');
    await screen.findByRole('checkbox', { name: 'Завершить: Подготовить материалы' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(api.createTask).toHaveBeenCalledWith(personalId, 'Подготовить материалы', expect.any(String));
    expect(screen.getByRole('status')).toHaveTextContent('Задача добавлена.');
  });

  it('keeps the creation draft and request ID after an error, including across another project creation', async () => {
    api.createTask.mockRejectedValueOnce(apiError('IO_ERROR', 'Ответ службы потерян'));
    const user = userEvent.setup(); mount(); await ready();
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'Личное дело{Enter}');
    await screen.findByText('Ответ службы потерян');
    const firstRequestId = api.createTask.mock.calls[0][2];
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveValue('Личное дело');
    await user.click(screen.getByRole('button', { name: 'PaintIt' }));
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'Дело проекта{Enter}');
    await screen.findByRole('checkbox', { name: 'Завершить: Дело проекта' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Личное' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Личное' }));
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveValue('Личное дело');
    await user.click(screen.getByRole('button', { name: 'Добавить задачу' }));
    await screen.findByRole('checkbox', { name: 'Завершить: Личное дело' });
    expect(api.createTask.mock.calls[2][2]).toBe(firstRequestId);
  });

  it('does not optimistically complete on conflict; refreshing obtains the current version', async () => {
    const initial = task('Проверить контракт'); taskViews = [initial];
    api.updateTask.mockImplementationOnce(async () => { taskViews = [{ ...initial, etag: 'external-version', task: { ...initial.task, status: 'done', completed_at: timestamp, revision: 2 } }]; throw apiError('CONFLICT', 'Файл изменён другим процессом'); });
    const user = userEvent.setup(); mount(); await ready();
    const checkbox = await screen.findByRole('checkbox', { name: 'Завершить: Проверить контракт' });
    await user.click(checkbox);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Задача уже изменилась');
    expect(checkbox).not.toBeChecked();
    await user.click(within(alert).getByRole('button', { name: 'Обновить задачи' }));
    await screen.findByRole('button', { name: 'Завершённые (1)' });
    await user.click(screen.getByRole('button', { name: 'Завершённые (1)' }));
    const completed = await screen.findByRole('checkbox', { name: 'Вернуть в работу: Проверить контракт' });
    expect(completed).toBeChecked();
    await user.click(completed);
    await screen.findByRole('checkbox', { name: 'Завершить: Проверить контракт' });
    expect(api.updateTask.mock.calls[1][0].etag).toBe('external-version');
  });

  it('reuses a status-operation request ID after a lost response', async () => {
    taskViews = [task('Не дублировать операцию')];
    api.updateTask.mockRejectedValueOnce(apiError('IO_ERROR', 'Нет ответа'));
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('checkbox', { name: 'Завершить: Не дублировать операцию' }));
    await screen.findByText('Нет ответа');
    await user.click(screen.getByRole('checkbox', { name: 'Завершить: Не дублировать операцию' }));
    await screen.findByRole('button', { name: 'Завершённые (1)' });
    expect(api.updateTask.mock.calls[1][2]).toBe(api.updateTask.mock.calls[0][2]);
  });

  it('counts Unicode characters, accepting 300 emoji and rejecting 301', async () => {
    const user = userEvent.setup(); mount(); await ready();
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    fireEvent.change(input, { target: { value: '😀'.repeat(300) } });
    expect(screen.getByRole('button', { name: 'Добавить задачу' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Добавить задачу' }));
    await waitFor(() => expect(api.createTask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: '😀'.repeat(301) } });
    expect(screen.getByRole('button', { name: 'Добавить задачу' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('300 символов');
  });

  it('native picker cancellation preserves the typed path and never connects a project', async () => {
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'Подключить проект' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: 'Папка проекта' }), '/tmp/my project');
    await user.click(within(dialog).getByRole('button', { name: 'Выбрать папку…' }));
    await waitFor(() => expect(api.chooseProjectFolder).toHaveBeenCalledOnce());
    expect(within(dialog).getByRole('textbox', { name: 'Папка проекта' })).toHaveValue('/tmp/my project');
    expect(api.connectProject).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('read-only projects block mutations and expose actual file diagnostics', async () => {
    projectViews[0].availability = 'read_only';
    projectViews[0].diagnostics = [{ path: '/tmp/Личное/.tasks/tasks/broken.json', code: 'VALIDATION_ERROR', message: 'Повреждён JSON' }];
    const user = userEvent.setup(); mount();
    await screen.findByRole('heading', { name: 'Личное', level: 1 });
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Добавить задачу' })).toBeDisabled();
    await user.click(screen.getByText('Проблемы файлов (1)'));
    expect(screen.getByText('/tmp/Личное/.tasks/tasks/broken.json')).toBeVisible();
    expect(screen.getByText('Повреждён JSON')).toBeVisible();
  });
  it('refreshes agent changes while keeping the local task draft', async () => {
    const user = userEvent.setup(); mount(); await ready();
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    await user.type(input, 'Мой несохранённый черновик');
    taskViews = [task('Добавлено агентом')];
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Завершить: Добавлено агентом' })).toBeVisible(), { timeout: 3500 });
    expect(input).toHaveValue('Мой несохранённый черновик');
  });

  it('restarts an expired pagination cursor without discarding the task draft', async () => {
    const first = task('Первая страница');
    api.listTasks.mockResolvedValueOnce({ tasks: [first], diagnostics: [], next_cursor: 'old-cursor' });
    api.listTasks.mockRejectedValueOnce(apiError('CURSOR_EXPIRED', 'Список изменён агентом'));
    taskViews = [task('Актуальный список')];
    const user = userEvent.setup(); mount(); await ready();
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    await user.type(input, 'Черновик');
    await user.click(await screen.findByRole('button', { name: 'Загрузить ещё задачи' }));
    await screen.findByRole('checkbox', { name: 'Завершить: Актуальный список' });
    expect(input).toHaveValue('Черновик');
    expect(api.listTasks.mock.calls[1][1]).toBe('old-cursor');
    expect(api.listTasks.mock.calls[2][1]).toBeUndefined();
  });

});
