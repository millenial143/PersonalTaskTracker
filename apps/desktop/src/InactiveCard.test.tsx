import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiError, TaskView } from './bridge';
import { TaskCard, type TaskCardHandle } from './TaskCard';
import { isInactive, taskCategory } from './taskActivity';

const api = vi.hoisted(() => ({ getTask: vi.fn(), patchTask: vi.fn(), createTask: vi.fn() }));
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), ...api }));
let stored: TaskView;
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const task = { schema_version: 2, id: '43187c8d-e912-4e61-ac67-3fd247fc5dd7', project_id: 'cfef9fea-0514-4770-a1b1-d298d80c0246', parent_task_id: null, title: 'Отложенная работа', description: '', outcome: '', status: 'doing' as const, priority: 'none' as const, planned_on: '2026-12-10', due: null, tags: [], checklist: [], file_links: [], source: null, created_at: '2026-12-09T12:00:00Z', updated_at: '2026-12-09T12:00:00Z', completed_at: null, deleted_at: null, revision: 1, extensions: { custom: { keep: true } } };
  stored = { task, etag: 'initial', availability: 'available', committed: true, index_pending: false };
  api.getTask.mockImplementation(async () => structuredClone(stored));
  api.patchTask.mockImplementation(async (_view: TaskView, patch: object) => {
    stored = { ...stored, etag: 'saved', task: { ...stored.task, ...patch, revision: 2 } };
    return structuredClone(stored);
  });
  api.createTask.mockResolvedValue(stored);
});
function mount(views = [stored], canWrite = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const onNavigate = vi.fn(), navigationRef = createRef<TaskCardHandle>();
  render(<QueryClientProvider client={client}><TaskCard view={stored} views={views} canWrite={canWrite} hasMore={false} loadingMore={false} loadMore={() => {}} onNavigate={onNavigate} navigationRef={navigationRef} projectName="Проект" /></QueryClientProvider>);
  return { onNavigate, navigationRef, client };
}
const inactive = () => screen.getByRole('checkbox', { name: 'Неактивная' });
const save = () => screen.getByRole('button', { name: 'Сохранить изменения' });

describe('inactive task card', () => {
  it('saves both flags together, preserving status, dates and unrelated extensions', async () => {
    const user = userEvent.setup(), ui = mount();
    await user.click(inactive()); await user.click(screen.getByRole('checkbox', { name: 'Задача для пользователя' }));
    await user.click(save());
    await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledWith(null));
    expect(api.patchTask.mock.calls[0][1]).toEqual({ extensions: { custom: { keep: true }, 'pts.requires_user': true, 'pts.inactive': true } });
    expect(stored.task.status).toBe('doing'); expect(stored.task.planned_on).toBe('2026-12-10');
  });

  it('keeps the flag draft on failure, guards navigation and reuses the retry request', async () => {
    api.patchTask.mockRejectedValueOnce({ code: 'IO_ERROR', message: 'Запись недоступна', field_errors: {}, current: null, request_id: null, retryable: true } satisfies ApiError);
    const user = userEvent.setup(), ui = mount();
    await user.click(inactive()); await user.click(save());
    await screen.findByText('Запись недоступна');
    expect(inactive()).toBeChecked(); expect(ui.onNavigate).not.toHaveBeenCalled();
    const destination = vi.fn(); act(() => ui.navigationRef.current!.requestLeave(destination));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Сохранить и продолжить' }));
    await waitFor(() => expect(destination).toHaveBeenCalledOnce());
    expect(api.patchTask.mock.calls[0][2]).toBe(api.patchTask.mock.calls[1][2]);
  });

  it('rebases only locally changed flags and preserves concurrent extensions', async () => {
    const newer: TaskView = { ...stored, etag: 'concurrent', task: { ...stored.task, extensions: { custom: 'new', 'pts.requires_user': true, other: 42 }, revision: 2 } };
    api.patchTask.mockRejectedValueOnce({ code: 'CONFLICT', message: 'Конфликт', field_errors: {}, current: newer, request_id: null, retryable: false } satisfies ApiError);
    const user = userEvent.setup(), ui = mount();
    await user.click(inactive()); await user.click(save());
    await user.click(await screen.findByRole('button', { name: 'Применить мой черновик к актуальной версии' }));
    expect(inactive()).toBeChecked(); expect(screen.getByRole('checkbox', { name: 'Задача для пользователя' })).toBeChecked();
    await user.click(save()); await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledWith(null));
    expect(api.patchTask.mock.calls[1][0].etag).toBe('concurrent');
    expect(api.patchTask.mock.calls[1][1]).toEqual({ extensions: { custom: 'new', 'pts.requires_user': true, other: 42, 'pts.inactive': true } });
    expect(api.patchTask.mock.calls[1][2]).not.toBe(api.patchTask.mock.calls[0][2]);
  });

  it('loads the current inactive flag when discarding a conflicting draft', async () => {
    stored.task.extensions['pts.inactive'] = true;
    const newer: TaskView = { ...stored, etag: 'concurrent', task: { ...stored.task, extensions: { ...stored.task.extensions }, revision: 2 } };
    api.patchTask.mockRejectedValueOnce({ code: 'CONFLICT', message: 'Конфликт', field_errors: {}, current: newer, request_id: null, retryable: false } satisfies ApiError);
    const user = userEvent.setup(); mount();
    expect(inactive()).toBeChecked(); await user.click(inactive()); await user.click(save());
    await user.click(await screen.findByRole('button', { name: 'Загрузить актуальную версию (сбросить черновик)' }));
    expect(inactive()).toBeChecked(); expect(save()).toBeDisabled();
  });

  it('refreshes an untouched flag and disables it in a read-only card', async () => {
    const ui = mount([stored], false);
    expect(inactive()).not.toBeChecked(); expect(inactive()).toBeDisabled();
    await waitFor(() => expect(ui.client.getQueryData<TaskView>(['task', stored.task.project_id, stored.task.id])?.etag).toBe('initial'));
    stored = { ...stored, etag: 'external', task: { ...stored.task, extensions: { ...stored.task.extensions, 'pts.inactive': true } } };
    await act(async () => { await ui.client.invalidateQueries({ queryKey: ['task'] }); });
    await waitFor(() => expect(inactive()).toBeChecked());
  });

  it('shows inactive children without overriding completed status or inheriting the parent flag', async () => {
    stored.task.extensions['pts.inactive'] = true;
    const child: TaskView = { ...stored, task: { ...stored.task, id: 'child', title: 'Подзадача', parent_task_id: stored.task.id } };
    const done: TaskView = { ...child, task: { ...child.task, id: 'done', title: 'Готовая подзадача', status: 'done' } };
    mount([stored, child, done]);
    expect(within(screen.getByRole('button', { name: 'Подзадача' }).closest('li')!).getByText('Неактивная')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: 'Готовая подзадача' }).closest('li')!).getByText('Завершена')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Новая подзадача' }), { target: { value: 'Новая' } });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить подзадачу' }));
    await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(stored.task.project_id, 'Новая', expect.any(String), { parent_task_id: stored.task.id }));
    expect(taskCategory(done.task)).toBe('completed');
    expect(taskCategory(child.task)).toBe('inactive');
    expect(isInactive({ ...child.task, extensions: { 'pts.inactive': 'true' } })).toBe(false);
  });
});
