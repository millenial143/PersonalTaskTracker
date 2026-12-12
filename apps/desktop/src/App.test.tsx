import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { Tracker, createQueryClient } from './App';
import type { ApiError, ProjectView, TaskView } from './bridge';
import type { TaskPatch, CreateTask, ReorderTask } from '../../../packages/contracts';
import { descendantIds, projectParents } from './hierarchy';
import { TaskList } from './TaskList';

const api = vi.hoisted(() => ({ bootstrap: vi.fn(), getDashboard: vi.fn(), listTasks: vi.fn(), createTask: vi.fn(), updateTask: vi.fn(), reorderTask: vi.fn(), patchTask: vi.fn(), getTask: vi.fn(), connectProject: vi.fn(), chooseProjectFolder: vi.fn() }));
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), ...api, isDesktop: true }));

const personalId = '25a206c4-df43-4901-943e-aeb909c1dc6e';
const projectId = '79b85c73-2137-4550-9da2-e1b3e87d56fc';
const timestamp = '2026-11-28T10:00:00Z';
function project(id: string, name: string): ProjectView {
  return { project_id: id, name, canonical_path: `/tmp/projects/${name}`, availability: 'available', etag: 'project-etag', diagnostics: [], project: { schema_version: 1, id, name, description: '', created_at: timestamp, updated_at: timestamp, archived_at: null, revision: 1 } };
}
function task(title: string, owner = personalId): TaskView {
  return { task: { schema_version: 2, id: crypto.randomUUID(), project_id: owner, parent_task_id: null, title, description: '', outcome: '', status: 'todo', priority: 'none', planned_on: null, due: null, tags: [], checklist: [], file_links: [], source: null, created_at: timestamp, updated_at: timestamp, completed_at: null, deleted_at: null, revision: 1, extensions: {} }, etag: 'etag-one', availability: 'available', committed: true, index_pending: false };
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
  await userEvent.click(await screen.findByRole('button', { name: 'Личное' }));
  await screen.findByRole('heading', { name: 'Личное', level: 1 });
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Название задачи' })).toBeEnabled());
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
  projectViews = [project(personalId, 'Личное'), project(projectId, 'PaintIt')];
  taskViews = [];
  api.getDashboard.mockResolvedValue({ sections: [], total: 0, partial: false, diagnostics: [], next_cursor: null });
  api.bootstrap.mockImplementation(async () => ({ projects: structuredClone(projectViews), personal_project_id: personalId }));
  api.listTasks.mockImplementation(async (id: string) => ({ tasks: structuredClone(taskViews.filter(view => view.task.project_id === id)), diagnostics: [], next_cursor: null, order_etag: 'order-one' }));
  api.reorderTask.mockImplementation(async (request: ReorderTask) => {
    const source = taskViews.find(view => view.task.id === request.task_id)!;
    taskViews = taskViews.filter(view => view.task.id !== source.task.id);
    const anchor = taskViews.findIndex(view => view.task.id === request.target_task_id);
    taskViews.splice(anchor + (request.placement === 'after' ? 1 : 0), 0, source);
    return { project_id: request.project_id, order_etag: 'order-two' };
  });
  api.createTask.mockImplementation(async (id: string, title: string, _requestId: string, fields?: Partial<CreateTask>) => { const created = task(title, id); created.task.parent_task_id = fields?.parent_task_id ?? null; taskViews.push(created); return structuredClone(created); });
  api.getTask.mockImplementation(async (_projectId: string, taskId: string) => { const found = taskViews.find(item => item.task.id === taskId); if (!found) throw apiError('NOT_FOUND', 'Задача не найдена'); return structuredClone(found); });
  api.patchTask.mockImplementation(async (view: TaskView, patch: TaskPatch) => { const updated = { ...view, etag: 'card-saved', task: { ...view.task, ...patch, revision: view.task.revision + 1 } } as TaskView; taskViews = taskViews.map(item => item.task.id === view.task.id ? updated : item); return structuredClone(updated); });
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
    const initial = task('Проверить контракт'); initial.task.outcome = 'Контракт проверен'; taskViews = [initial];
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
    const prepared = task('Не дублировать операцию'); prepared.task.outcome = 'Готово'; taskViews = [prepared];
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

  it('explains a project connection conflict without task-version advice and keeps the selected path', async () => {
    api.connectProject.mockRejectedValue(apiError('CONFLICT', 'Обнаружена копия project ID или другой проект по этому пути'));
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'Подключить проект' }));
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByRole('textbox', { name: 'Папка проекта' });
    await user.type(input, '/tmp/testproject');
    await user.click(within(dialog).getByRole('button', { name: 'Подключить' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Конфликт подключения проекта');
    expect(alert).toHaveTextContent('Обнаружена копия project ID или другой проект по этому пути');
    expect(alert).toHaveTextContent('Проверьте выбранную папку и путь уже подключённого проекта.');
    expect(alert).not.toHaveTextContent('Задача уже изменилась');
    expect(alert).not.toHaveTextContent('Обновите список');
    expect(input).toHaveValue('/tmp/testproject');
  });

  it('read-only projects block mutations and expose actual file diagnostics', async () => {
    projectViews[0].availability = 'read_only';
    projectViews[0].diagnostics = [{ path: '/tmp/Личное/.tasks/tasks/broken.json', code: 'VALIDATION_ERROR', message: 'Повреждён JSON' }];
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Личное' }));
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
    let rejectPage: (reason: unknown) => void = () => {};
    api.listTasks.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPage = reject; }));
    taskViews = [task('Актуальный список')];
    const user = userEvent.setup(); mount(); await ready();
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    await user.type(input, 'Черновик');
    await waitFor(() => expect(api.listTasks).toHaveBeenCalledTimes(2));
    rejectPage(apiError('CURSOR_EXPIRED', 'Список изменён агентом'));
    await screen.findByRole('checkbox', { name: 'Завершить: Актуальный список' });
    expect(input).toHaveValue('Черновик');
    expect(api.listTasks.mock.calls[1][1]).toBe('old-cursor');
    expect(api.listTasks.mock.calls[2][1]).toBeUndefined();
  });

});


describe('Project and task hierarchy', () => {
  it('uses the nearest canonical parent with path-segment boundaries and personal root', () => {
    const root = project('root', 'root'); root.canonical_path = '/work/app';
    const child = project('child', 'child'); child.canonical_path = '/work/app/child';
    const grandchild = project('grandchild', 'grandchild'); grandchild.canonical_path = '/work/app/child/src';
    const unrelated = project('unrelated', 'unrelated'); unrelated.canonical_path = '/work/application';
    const personal = project('personal', 'personal'); personal.canonical_path = '/work/app/personal';
    const parents = projectParents([root, child, grandchild, unrelated, personal], 'personal');
    expect(parents.get('child')).toBe('root'); expect(parents.get('grandchild')).toBe('child');
    expect(parents.get('root')).toBeNull(); expect(parents.get('unrelated')).toBeNull(); expect(parents.get('personal')).toBeNull();
  });

  it('excludes descendants from parent choices even when the edited parent is on an unloaded page', () => {
    const child = task('Child'), grandchild = task('Grandchild');
    child.task.parent_task_id = 'unloaded-parent'; grandchild.task.parent_task_id = child.task.id;
    expect(descendantIds([child, grandchild], 'unloaded-parent')).toEqual(new Set(['unloaded-parent', child.task.id, grandchild.task.id]));
  });

  it('shows only projects in the sidebar and expanding a parent never loads its tasks', async () => {
    const nested = project('nested-project', 'Вложенный'); nested.canonical_path = projectViews[1].canonical_path + '/nested'; projectViews.push(nested);
    taskViews = [task('Задача главной области'), task('Скрытая задача проекта', projectId)];
    const user = userEvent.setup(); mount(); await ready();
    const sidebar = screen.getByRole('navigation', { name: 'Список проектов' });
    expect(within(sidebar).queryByRole('button', { name: 'Вложенный' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'Развернуть проект: Личное' })).not.toBeInTheDocument();
    await user.click(within(sidebar).getByRole('button', { name: 'Развернуть проект: PaintIt' }));
    expect(within(sidebar).getByRole('button', { name: 'Вложенный' })).toBeVisible();
    expect(within(sidebar).queryByRole('button', { name: 'Развернуть проект: Вложенный' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('Задача главной области')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('Скрытая задача проекта')).not.toBeInTheDocument();
    expect(api.listTasks.mock.calls.every(call => call[0] === personalId)).toBe(true);
    await user.click(within(sidebar).getByRole('button', { name: 'Вложенный' }));
    await screen.findByRole('heading', { name: 'Вложенный', level: 1 });
    await user.click(within(sidebar).getByRole('button', { name: 'Свернуть проект: PaintIt' }));
    expect(within(sidebar).queryByRole('button', { name: 'Вложенный' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Обновить задачи' }));
    await waitFor(() => expect(api.bootstrap.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(within(sidebar).queryByRole('button', { name: 'Вложенный' })).not.toBeInTheDocument();
  });

  it('reveals all ancestors when a nested project is connected and selected', async () => {
    const nested = project('nested-project', 'Вложенный'); nested.canonical_path = projectViews[1].canonical_path + '/nested'; projectViews.push(nested);
    const child = project('new-project', 'Новый подпроект'); child.canonical_path = nested.canonical_path + '/child';
    api.connectProject.mockImplementation(async () => { projectViews.push(child); return structuredClone(child); });
    const user = userEvent.setup(); mount(); await ready();
    const sidebar = screen.getByRole('navigation', { name: 'Список проектов' });
    expect(within(sidebar).queryByRole('button', { name: 'Вложенный' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Подключить проект' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: 'Папка проекта' }), child.canonical_path);
    await user.click(within(dialog).getByRole('button', { name: 'Подключить' }));
    await screen.findByRole('heading', { name: 'Новый подпроект', level: 1 });
    expect(await within(sidebar).findByRole('button', { name: 'Новый подпроект' })).toHaveAttribute('aria-current', 'page');
    expect(within(sidebar).getByRole('button', { name: 'Свернуть проект: PaintIt' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(sidebar).getByRole('button', { name: 'Свернуть проект: Вложенный' })).toHaveAttribute('aria-expanded', 'true');
  });

});

describe('Task card', () => {
  it('saves description and optional deadline and can remove the deadline', async () => {
    const initial = task('Карточка'); taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Карточка' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Проверить результат');
    fireEvent.change(screen.getByLabelText('Дедлайн (необязательно)'), { target: { value: '2026-12-20' } });
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask).toHaveBeenCalledWith(expect.objectContaining({ etag: 'etag-one' }), { description: 'Проверить результат', due: { kind: 'date', date: '2026-12-20' } }, expect.any(String)));
    await user.click(await screen.findByRole('button', { name: 'Карточка' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Убрать дедлайн' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Убрать дедлайн' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask.mock.calls[1][1]).toEqual({ due: null }));
  });

  it('preserves an existing datetime when only description changes', async () => {
    const initial = task('Точное время'); initial.task.due = { kind: 'datetime', at: '2026-12-20T15:00:00Z', timezone: 'Asia/Yekaterinburg' }; taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Точное время' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Текст');
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask.mock.calls[0][1]).toEqual({ description: 'Текст' }));
    expect(taskViews[0].task.due).toEqual(initial.task.due);
  });

  it('keeps an edited draft and its original etag after polling and a conflict', async () => {
    const initial = task('Конфликт карточки'); taskViews = [initial];
    api.patchTask.mockRejectedValue(apiError('CONFLICT', 'Изменено извне'));
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Конфликт карточки' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Мой черновик');
    taskViews = [{ ...initial, etag: 'external-etag', task: { ...initial.task, description: 'Чужой текст' } }];
    await screen.findByText('Задача изменилась вне карточки. Ваш черновик сохранён; при сохранении проверим версию.', {}, { timeout: 3500 });
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    expect(await screen.findByText('Изменено извне')).toBeVisible();
    expect(api.patchTask.mock.calls[0][0].etag).toBe('etag-one');
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Мой черновик');
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask).toHaveBeenCalledTimes(2));
    expect(api.patchTask.mock.calls[1][2]).toBe(api.patchTask.mock.calls[0][2]);
  });

  it('creates a child and protects a dirty parent card when navigating', async () => {
    const initial = task('Родитель карточки'); taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Родитель карточки' }));
    await user.type(screen.getByRole('textbox', { name: 'Новая подзадача' }), 'Новый ребёнок');
    await user.click(screen.getByRole('button', { name: 'Добавить подзадачу' }));
    expect(await screen.findByRole('button', { name: 'Новый ребёнок' })).toBeVisible();
    expect(api.createTask).toHaveBeenCalledWith(personalId, 'Новый ребёнок', expect.any(String), { parent_task_id: initial.task.id });
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Несохранённое');
    await user.click(screen.getByRole('button', { name: 'Новый ребёнок' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Сохранить изменения?');
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Несохранённое');
    await user.click(screen.getByRole('button', { name: 'Новый ребёнок' }));
    await user.click(screen.getByRole('button', { name: 'Не сохранять' }));
    expect(screen.getByRole('heading', { name: 'Новый ребёнок', level: 1 })).toBeVisible();
  });
});

describe('Task card concurrency and drafts', () => {
  it('explicitly rebases edited fields onto the conflict version and saves with its etag', async () => {
    const initial = task('Старое название'); taskViews = [initial];
    const external = { ...initial, etag: 'latest-etag', task: { ...initial.task, title: 'Новое название извне', description: 'Внешнее описание', due: { kind: 'date' as const, date: '2027-01-03' } } };
    api.patchTask.mockImplementationOnce(async () => { taskViews = [external]; throw { ...apiError('CONFLICT', 'Изменено извне'), current: external }; });
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Старое название' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Моя правка');
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    expect(await screen.findByText('Внешнее описание')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Применить мой черновик к актуальной версии' }));
    expect(screen.getByRole('heading', { name: 'Новое название извне', level: 1 })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Моя правка');
    expect(screen.getByLabelText('Дедлайн (необязательно)')).toHaveValue('2027-01-03');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Описание' }), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.patchTask).toHaveBeenCalledTimes(2));
    expect(api.patchTask.mock.calls[1][0].etag).toBe('latest-etag');
    expect(api.patchTask.mock.calls[1][1]).toEqual({ description: 'Моя правка' });
  });

  it('guards an unsent child title when closing the parent card', async () => {
    taskViews = [task('Черновик ребёнка')];
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Черновик ребёнка' }));
    await user.type(screen.getByRole('textbox', { name: 'Новая подзадача' }), 'Не потерять');
    await user.click(screen.getByRole('button', { name: 'Назад к проекту' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Сначала добавьте подзадачу');
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    expect(screen.getByRole('textbox', { name: 'Новая подзадача' })).toHaveValue('Не потерять');
    expect(api.createTask).not.toHaveBeenCalled();
  });

  it('detaches a child explicitly without changing its description or deadline', async () => {
    const parent = task('Предок'), child = task('Дочерняя'); child.task.parent_task_id = parent.task.id; taskViews = [parent, child];
    const user = userEvent.setup(); mount(); await ready();
    expect(screen.queryByRole('button', { name: 'Дочерняя' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Предок' }));
    await user.click(await screen.findByRole('button', { name: 'Дочерняя' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Родительская задача' }), '');
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask.mock.calls[0][1]).toEqual({ parent_task_id: null }));
    expect(await screen.findByRole('button', { name: 'Дочерняя' })).toBeVisible();
  });

  it('returns to the project after saving a later-page card and shows its saved value on reopening', async () => {
    const first = task('Первая'), later = task('Вторая страница'); taskViews = [first, later];
    api.listTasks.mockImplementation(async (_id: string, cursor?: string) => ({ tasks: structuredClone(cursor ? [taskViews[1]] : [taskViews[0]]), diagnostics: [], next_cursor: cursor ? null : 'next' }));
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Вторая страница' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Обновление');
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await screen.findByRole('heading', { name: 'Личное', level: 1 });
    await user.click(await screen.findByRole('button', { name: 'Вторая страница' }));
    expect(screen.queryByText('Задача изменилась вне карточки. Ваш черновик сохранён; при сохранении проверим версию.')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Обновление');
    expect(api.getTask).toHaveBeenCalledWith(personalId, later.task.id);
  });

  it('disables editing after a task is deleted externally while retaining the draft', async () => {
    const initial = task('Удалят снаружи'); taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready(); await user.click(await screen.findByRole('button', { name: 'Удалят снаружи' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Черновик');
    taskViews = [{ ...initial, etag: 'deleted', task: { ...initial.task, deleted_at: timestamp } }];
    await screen.findByText('Задача перемещена в корзину. Редактирование недоступно.', {}, { timeout: 3500 });
    expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Черновик');
  });
});

describe('Unavailable project visibility', () => {
  it('hides and restores a missing folder automatically without stealing selection or losing drafts', async () => {
    const user = userEvent.setup(); mount(); await ready();
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'Личный черновик');
    projectViews[0].availability = 'unavailable';
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Личное' })).not.toBeInTheDocument(), { timeout: 3500 });
    expect(screen.getByRole('heading', { name: 'PaintIt', level: 1 })).toBeVisible();
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'Черновик PaintIt');
    projectViews[0].availability = 'available';
    await screen.findByRole('button', { name: 'Личное' }, { timeout: 3500 });
    expect(screen.getByRole('heading', { name: 'PaintIt', level: 1 })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveValue('Черновик PaintIt');
    await user.click(screen.getByRole('button', { name: 'Личное' }));
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveValue('Личный черновик');
  });

  it('promotes an available child when its parent is hidden and restores the hierarchy', async () => {
    const child = project('child-project', 'Доступный подпроект'); child.canonical_path = projectViews[1].canonical_path + '/child'; projectViews.push(child);
    const user = userEvent.setup(); mount(); await ready();
    expect(screen.queryByRole('button', { name: 'Доступный подпроект' })).not.toBeInTheDocument();
    projectViews[1].availability = 'unavailable';
    await screen.findByRole('button', { name: 'Доступный подпроект' }, { timeout: 3500 });
    expect(screen.queryByRole('button', { name: 'PaintIt' })).not.toBeInTheDocument();
    projectViews[1].availability = 'available';
    await screen.findByRole('button', { name: 'PaintIt' }, { timeout: 3500 });
    expect(screen.queryByRole('button', { name: 'Доступный подпроект' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Развернуть проект: PaintIt' }));
    expect(screen.getByRole('button', { name: 'Доступный подпроект' })).toBeVisible();
  });

  it('keeps read-only and unsupported-schema projects visible', async () => {
    projectViews[0].availability = 'read_only'; projectViews[1].availability = 'schema_unsupported';
    const missing = project('missing', 'Недоступный'); missing.availability = 'unavailable'; projectViews.push(missing);
    mount();
    await screen.findByRole('button', { name: 'Личное' });
    expect(screen.getByRole('button', { name: 'PaintIt' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Недоступный' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Название задачи' })).toBeDisabled();
  });

  it('retains cached visible projects when fetching the entire list fails', async () => {
    mount(); await ready();
    api.bootstrap.mockRejectedValue(apiError('IO_ERROR', 'Служба не ответила'));
    await screen.findByText('Служба не ответила', {}, { timeout: 3500 });
    expect(screen.getByRole('button', { name: 'Личное' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'PaintIt' })).toBeVisible();
    expect(screen.queryByText('Нет доступных проектов')).not.toBeInTheDocument();
  });

  it('preserves a dirty card in the vanished project and never mixes fallback project tasks', async () => {
    const original = task('Исходная задача', projectId), child = task('Исходная подзадача', projectId); child.task.parent_task_id = original.task.id;
    taskViews = [original, child, task('Личная задача другого проекта')];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'PaintIt' }));
    await user.click(await screen.findByRole('button', { name: 'Исходная задача' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Несохранённое описание');
    projectViews[1].availability = 'unavailable';
    await screen.findByText('Папка проекта недоступна. Черновик сохранён; запись временно отключена.', {}, { timeout: 3500 });
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Несохранённое описание');
    expect(screen.getByRole('heading', { name: 'Исходная задача', level: 1 })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Добавить подзадачу' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Исходная подзадача' })).toBeVisible();
    expect(within(screen.getByRole('combobox', { name: 'Родительская задача' })).queryByRole('option', { name: 'Личная задача другого проекта' })).not.toBeInTheDocument();
    expect(api.patchTask).not.toHaveBeenCalled();
    projectViews[1].availability = 'available';
    await waitFor(() => expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeEnabled(), { timeout: 3500 });
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Несохранённое описание');
  });

  it('shows a useful empty state when all folders are unavailable', async () => {
    projectViews.forEach(project => { project.availability = 'unavailable'; });
    mount();
    expect(await screen.findByText('Нет доступных проектов')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Подключить проект' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: 'Название задачи' })).not.toBeInTheDocument();
    expect(api.listTasks).not.toHaveBeenCalled();
  });
});


describe('Task page and user responsibility', () => {
  it('opens a page inside main, keeps the sidebar and returns to the originating project', async () => {
    taskViews = [task('Страница проекта', projectId)];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'PaintIt' }));
    const open = await screen.findByRole('button', { name: 'Страница проекта' });
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 440 });
    await user.click(open);
    const main = screen.getByRole('main');
    expect(within(main).getByRole('heading', { name: 'Страница проекта', level: 1 })).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Название задачи' })).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Список проектов' })).toBeVisible();
    await user.click(within(main).getByRole('button', { name: 'Назад к проекту' }));
    expect(screen.getByRole('heading', { name: 'PaintIt', level: 1 })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Страница проекта' })).toHaveFocus());
    expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 440 });
  });

  it('edits the heading inline without saving or leaving on Enter and Escape', async () => {
    taskViews = [task('Исходное название')];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Исходное название' }));
    expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Редактировать название' }));
    const editor = screen.getByRole('textbox', { name: 'Название' });
    expect(editor).toHaveFocus();
    await user.clear(editor);
    await user.type(editor, 'Новое название{Escape}');
    expect(screen.getByRole('heading', { name: 'Новое название', level: 1 })).toBeVisible();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Редактировать название' })).toHaveFocus();
    expect(api.patchTask).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Название' })).toHaveFocus();
    await user.keyboard(' ещё{Enter}');
    expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
    expect(api.patchTask).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask).toHaveBeenCalledTimes(1));
    expect(api.patchTask.mock.calls[0][1]).toEqual({ title: 'Новое название ещё' });
    await user.click(await screen.findByRole('button', { name: 'Новое название ещё' }));
    taskViews[0].availability = 'read_only';
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Редактировать название' })).not.toBeInTheDocument(), { timeout: 3500 });
    expect(screen.getByRole('heading', { name: 'Новое название ещё', level: 1 })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
  });

  it('returns to an available fallback without restoring the missing project scroll or task focus', async () => {
    taskViews = [task('Пропавший проект', projectId)];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'PaintIt' }));
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 800 });
    await user.click(await screen.findByRole('button', { name: 'Пропавший проект' }));
    projectViews[1].availability = 'unavailable';
    await screen.findByText('Папка проекта недоступна. Черновик сохранён; запись временно отключена.', {}, { timeout: 3500 });
    await user.click(screen.getByRole('button', { name: 'Назад к проекту' }));
    expect(screen.getByRole('heading', { name: 'Личное', level: 1 })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Название задачи' })).toHaveFocus());
    expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 0 });
  });

  it('guards Back, Escape and sidebar navigation and saves to the original project before leaving', async () => {
    taskViews = [task('Защита переходов')];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Защита переходов' }));
    await user.type(screen.getByRole('textbox', { name: 'Описание' }), 'Сохранить перед уходом');
    await user.click(screen.getByRole('button', { name: 'Назад к проекту' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Сохранить перед уходом');
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    await user.click(screen.getByRole('button', { name: 'PaintIt' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Сохранить и продолжить' }));
    expect(await screen.findByRole('heading', { name: 'PaintIt', level: 1 })).toBeVisible();
    expect(api.patchTask.mock.calls[0][0].task.project_id).toBe(personalId);
    expect(taskViews[0].task.description).toBe('Сохранить перед уходом');
  });

  it('guards an unsent child draft before opening Connect and allows explicit discard', async () => {
    taskViews = [task('Подключение из карточки')];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Подключение из карточки' }));
    await user.type(screen.getByRole('textbox', { name: 'Новая подзадача' }), 'Черновик ребёнка');
    await user.click(screen.getByRole('button', { name: 'Подключить проект' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Сначала добавьте подзадачу');
    expect(screen.queryByRole('textbox', { name: 'Папка проекта' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Не сохранять' }));
    expect(await screen.findByRole('textbox', { name: 'Папка проекта' })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Новая подзадача' })).not.toBeInTheDocument();
    expect(api.createTask).not.toHaveBeenCalled();
  });

  it('persists and removes the user marker, keeps other extensions and displays it on task links', async () => {
    const initial = task('Отнести документы'); initial.task.extensions = { custom: { keep: 7 } }; taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Отнести документы' }));
    const checkbox = screen.getByRole('checkbox', { name: 'Задача для пользователя' });
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await screen.findByRole('heading', { name: 'Личное', level: 1 });
    expect(api.patchTask.mock.calls[0][1]).toEqual({ extensions: { custom: { keep: 7 }, 'pts.requires_user': true } });
    expect(taskViews[0].task.status).toBe('todo');
    const taskLink = await screen.findByRole('button', { name: 'Отнести документы Для пользователя' });
    expect(within(taskLink).getByText('Для пользователя')).toBeVisible();
    await user.click(taskLink);
    expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Задача для пользователя' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask.mock.calls[1][1]).toEqual({ extensions: { custom: { keep: 7 }, 'pts.requires_user': false } }));
  });

  it('shows user markers on completed, child and parent task links and disables the checkbox read-only', async () => {
    const parent = task('Родитель с пометкой'), child = task('Ребёнок с пометкой');
    parent.task.extensions = { 'pts.requires_user': true }; child.task.extensions = { 'pts.requires_user': true };
    parent.task.status = 'done'; child.task.parent_task_id = parent.task.id; taskViews = [parent, child];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(screen.getByRole('button', { name: 'Завершённые (1)' }));
    await user.click(await screen.findByRole('button', { name: 'Родитель с пометкой Для пользователя' }));
    const childLink = screen.getByRole('button', { name: 'Ребёнок с пометкой Для пользователя' });
    expect(within(childLink).getByText('Для пользователя')).toBeVisible();
    await user.click(childLink);
    expect(screen.getByRole('button', { name: 'К родительской задаче: Родитель с пометкой Для пользователя' })).toBeVisible();
    projectViews[0].availability = 'read_only';
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeDisabled(), { timeout: 3500 });
    expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeChecked();
  });

  it('rebases only the edited marker onto newer extensions after a conflict', async () => {
    const initial = task('Конфликт пометки'); initial.task.extensions = { old: 1 }; taskViews = [initial];
    const external = { ...initial, etag: 'fresh-marker-etag', task: { ...initial.task, extensions: { old: 2, other: 'new', 'pts.requires_user': false } } };
    api.patchTask.mockImplementationOnce(async () => { taskViews = [external]; throw { ...apiError('CONFLICT', 'Внешняя правка'), current: external }; });
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Конфликт пометки' }));
    await user.click(screen.getByRole('checkbox', { name: 'Задача для пользователя' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await user.click(await screen.findByRole('button', { name: 'Применить мой черновик к актуальной версии' }));
    expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(api.patchTask).toHaveBeenCalledTimes(2));
    expect(api.patchTask.mock.calls[1][0].etag).toBe('fresh-marker-etag');
    expect(api.patchTask.mock.calls[1][1]).toEqual({ extensions: { old: 2, other: 'new', 'pts.requires_user': true } });
  });

  it('updates an untouched checkbox after an external agent change', async () => {
    const initial = task('Пометка от агента'); taskViews = [initial];
    const user = userEvent.setup(); mount(); await ready();
    await user.click(await screen.findByRole('button', { name: 'Пометка от агента' }));
    taskViews = [{ ...initial, etag: 'agent-change', task: { ...initial.task, extensions: { 'pts.requires_user': true } } }];
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeChecked(), { timeout: 3500 });
    expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeDisabled();
  });
});


describe('Project task order and row interaction', () => {
  function row(title: string) { return screen.getByRole('button', { name: title }).closest('li')!; }
  function transfer() { return { setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' }; }
  function drop(source: string, target: string, placement: 'before' | 'after' = 'before') {
    const dataTransfer = transfer();
    const targetRow = row(target);
    vi.spyOn(targetRow, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 40 } as DOMRect);
    fireEvent.dragStart(screen.getByRole('button', { name: `Переместить задачу: ${source}` }), { dataTransfer });
    for (const type of ['dragover', 'drop']) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: placement === 'before' ? 0 : 35 });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(targetRow, event);
    }
  }
  it('numbers rows and opens whitespace or deadline without opening on checkbox clicks', async () => {
    const first = task('Первая'), second = task('Вторая'); first.task.outcome = 'Готово'; second.task.due = { kind: 'date', date: '2026-12-20' }; taskViews = [first, second];
    const user = userEvent.setup(); mount(); await ready();
    expect(within(row('Первая')).getByLabelText('Номер задачи: 1')).toHaveTextContent('1');
    expect(within(row('Вторая')).getByLabelText('Номер задачи: 2')).toHaveTextContent('2');
    await user.click(screen.getByRole('checkbox', { name: 'Завершить: Первая' }));
    await waitFor(() => expect(api.updateTask).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Назад к проекту' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Завершить: Вторая' })).toBeEnabled());
    await user.click(within(row('Вторая')).getByText('2026-12-20'));
    expect(screen.getByRole('heading', { name: 'Вторая', level: 1 })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Назад к проекту' }));
    await user.click(row('Вторая'));
    expect(screen.getByRole('heading', { name: 'Вторая', level: 1 })).toBeVisible();
  });
  it('persists a relative drop in a partial page, renumbers confirmed order, and suppresses the drop click', async () => {
    const first = task('Первая'), second = task('Вторая'), unloaded = task('Не загружена'); taskViews = [first, second, unloaded];
    api.listTasks.mockImplementation(async (_project: string, cursor?: string) => cursor ? new Promise(() => {}) : ({ tasks: structuredClone(taskViews.slice(0, 2)), diagnostics: [], next_cursor: 'more', order_etag: 'order-one' }));
    mount(); await ready();
    drop('Первая', 'Вторая', 'after');
    fireEvent.click(row('Вторая'));
    expect(screen.queryByRole('button', { name: 'Назад к проекту' })).not.toBeInTheDocument();
    await waitFor(() => expect(api.reorderTask).toHaveBeenCalledTimes(1));
    expect(api.reorderTask.mock.calls[0][0]).toEqual({ project_id: personalId, task_id: first.task.id, target_task_id: second.task.id, placement: 'after', expected_order_etag: 'order-one', request_id: expect.any(String) });
    await waitFor(() => expect(within(row('Вторая')).getByLabelText('Номер задачи: 1')).toBeVisible());
    expect(within(row('Первая')).getByLabelText('Номер задачи: 2')).toBeVisible();
    expect(taskViews.map(view => view.task.id)).toEqual([second.task.id, first.task.id, unloaded.task.id]);
    expect(screen.queryByRole('button', { name: 'Не загружена' })).not.toBeInTheDocument();
  });
  it('keeps order after failure and replays the same request when retrying', async () => {
    taskViews = [task('Первая'), task('Вторая')];
    api.reorderTask.mockRejectedValueOnce(apiError('IO_ERROR', 'Ответ перемещения потерян'));
    const user = userEvent.setup(); mount(); await ready();
    drop('Вторая', 'Первая');
    await screen.findByText('Ответ перемещения потерян');
    expect(within(row('Первая')).getByLabelText('Номер задачи: 1')).toBeVisible();
    expect(within(row('Вторая')).getByLabelText('Номер задачи: 2')).toBeVisible();
    const original = api.reorderTask.mock.calls[0][0];
    await user.click(screen.getByRole('button', { name: 'Повторить перемещение' }));
    await waitFor(() => expect(api.reorderTask).toHaveBeenCalledTimes(2));
    expect(api.reorderTask.mock.calls[1][0]).toEqual(original);
    await waitFor(() => expect(within(row('Вторая')).getByLabelText('Номер задачи: 1')).toBeVisible());
  });
  it('supports keyboard movement and continues numbering in completed tasks', async () => {
    const first = task('Первая'), second = task('Вторая'), done = task('Готово'); done.task.status = 'done'; taskViews = [first, second, done];
    const user = userEvent.setup(); mount(); await ready();
    const handle = screen.getByRole('button', { name: 'Переместить задачу: Первая' });
    handle.focus(); await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() => expect(api.reorderTask).toHaveBeenCalledTimes(1));
    expect(api.reorderTask.mock.calls[0][0]).toMatchObject({ task_id: first.task.id, target_task_id: second.task.id, placement: 'after' });
    await waitFor(() => expect(within(row('Вторая')).getByLabelText('Номер задачи: 1')).toBeVisible());
    await user.click(screen.getByRole('button', { name: 'Завершённые (1)' }));
    expect(within(row('Готово')).getByLabelText('Номер задачи: 3')).toBeVisible();
  });
  it('cancels drag with Escape and refuses cross-section drops', async () => {
    const done = task('Готово'); done.task.status = 'done'; taskViews = [task('Первая'), task('Вторая'), done];
    const user = userEvent.setup(); mount(); await ready();
    const dataTransfer = transfer();
    fireEvent.dragStart(screen.getByRole('button', { name: 'Переместить задачу: Вторая' }), { dataTransfer });
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.drop(row('Первая'), { dataTransfer });
    expect(api.reorderTask).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Завершённые (1)' }));
    fireEvent.dragStart(screen.getByRole('button', { name: 'Переместить задачу: Вторая' }), { dataTransfer });
    fireEvent.drop(row('Готово'), { dataTransfer });
    fireEvent.dragEnd(screen.getByRole('button', { name: 'Переместить задачу: Вторая' }));
    expect(api.reorderTask).not.toHaveBeenCalled();
    expect(api.updateTask).not.toHaveBeenCalled();
  });
  it('shows an order conflict without renumbering and clears it after refreshing', async () => {
    taskViews = [task('Первая'), task('Вторая')];
    api.reorderTask.mockRejectedValueOnce(apiError('CONFLICT', 'Порядок обновлён другим агентом'));
    const user = userEvent.setup(); mount(); await ready();
    drop('Вторая', 'Первая');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Порядок задач уже изменился');
    expect(within(row('Первая')).getByLabelText('Номер задачи: 1')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Повторить перемещение' })).not.toBeInTheDocument();
    await user.click(within(alert).getByRole('button', { name: 'Обновить задачи' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
  it('keeps the drag-start version when the background list refreshes', () => {
    const first = task('Первая'), second = task('Вторая');
    const onMove = vi.fn();
    const props = { views: [first, second], startNumber: 1, label: 'Задачи', disabled: false, openingDisabled: false, onToggle: vi.fn(), onOpen: vi.fn(), onMove };
    const rendered = render(<TaskList {...props} orderEtag="order-old" />);
    const dataTransfer = transfer();
    fireEvent.dragStart(screen.getByRole('button', { name: 'Переместить задачу: Вторая' }), { dataTransfer });
    rendered.rerender(<TaskList {...props} orderEtag="order-new" />);
    const target = row('Первая');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 40 } as DOMRect);
    const event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 0 });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    fireEvent(target, event);
    expect(onMove).toHaveBeenCalledWith(second, first, 'before', 'order-old');
    rendered.rerender(<TaskList {...props} orderEtag={null} />);
    expect(screen.getByRole('button', { name: 'Переместить задачу: Первая' })).toBeDisabled();
  });
  it('disables reordering in read-only projects while whole-row opening remains available', async () => {
    projectViews[0].availability = 'read_only'; taskViews = [task('Читать'), task('Ещё')];
    const user = userEvent.setup(); mount(); await user.click(await screen.findByRole('button', { name: 'Личное' })); await screen.findByRole('button', { name: 'Читать' });
    expect(screen.getByRole('button', { name: 'Переместить задачу: Читать' })).toBeDisabled();
    drop('Читать', 'Ещё');
    expect(api.reorderTask).not.toHaveBeenCalled();
    await user.click(row('Читать'));
    expect(screen.getByRole('heading', { name: 'Читать', level: 1 })).toBeVisible();
  });
});
