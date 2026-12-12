import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiError, TaskView } from './bridge';
import type { TaskPatch } from '../../../packages/contracts';
import { TaskCard, type TaskCardHandle } from './TaskCard';

const api = vi.hoisted(() => ({ getTask: vi.fn(), patchTask: vi.fn() }));
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), ...api }));
const stamp = '2026-12-01T10:00:00Z';
function fixture(): TaskView {
  return { task: { schema_version: 2, id: '8066db64-dfb4-40e1-9af0-1436aa7518fb', project_id: 'cfef9fea-0514-4770-a1b1-d298d80c0246', parent_task_id: null, title: 'Планировать подготовку', description: '', outcome: '', status: 'todo', priority: 'none', planned_on: null, due: { kind: 'date', date: '2026-12-10' }, tags: [], checklist: [], file_links: [], source: null, created_at: stamp, updated_at: stamp, completed_at: null, deleted_at: null, revision: 1, extensions: {} }, etag: 'initial', availability: 'available', committed: true, index_pending: false };
}
let stored: TaskView;
function mount(options: { canWrite?: boolean; timezone?: string; backLabel?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const navigationRef = createRef<TaskCardHandle>();
  const onNavigate = vi.fn();
  const ui = render(<QueryClientProvider client={client}><TaskCard view={structuredClone(stored)} views={[structuredClone(stored)]} canWrite={options.canWrite ?? true} hasMore={false} loadingMore={false} loadMore={() => {}} onNavigate={onNavigate} navigationRef={navigationRef} projectName="Проект" timezone={options.timezone ?? 'Asia/Yekaterinburg'} backLabel={options.backLabel} /></QueryClientProvider>);
  return { ...ui, client, onNavigate };
}
const planned = () => screen.getByLabelText('Плановая дата (необязательно)');
const save = () => screen.getByRole('button', { name: 'Сохранить изменения' });
async function saved() { await screen.findByText('Изменения сохранены.'); await waitFor(() => expect(save()).toBeDisabled()); }
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  stored = fixture();
  api.getTask.mockImplementation(async () => structuredClone(stored));
  api.patchTask.mockImplementation(async (view: TaskView, patch: TaskPatch) => {
    stored = { ...view, etag: `${view.etag}-saved`, task: { ...view.task, ...patch, revision: view.task.revision + 1 } } as TaskView;
    return structuredClone(stored);
  });
});

describe('planned date in task card', () => {
  it('adds, changes and clears planning independently of the deadline, retaining it after reopening', async () => {
    const user = userEvent.setup(); const ui = mount();
    const invalidate = vi.spyOn(ui.client, 'invalidateQueries');
    await waitFor(() => expect(api.getTask).toHaveBeenCalled());
    fireEvent.change(planned(), { target: { value: '2026-12-05' } });
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[0][1]).toEqual({ planned_on: '2026-12-05' });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['dashboard'] });
    ui.unmount(); mount();
    expect(planned()).toHaveValue('2026-12-05');
    expect(screen.getByLabelText('Дедлайн (необязательно)')).toHaveValue('2026-12-10');
    fireEvent.change(planned(), { target: { value: '2026-12-06' } });
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[1][1]).toEqual({ planned_on: '2026-12-06' });
    await user.click(screen.getByRole('button', { name: 'Убрать плановую дату' }));
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[2][1]).toEqual({ planned_on: null });
    expect(stored.task.due).toEqual({ kind: 'date', date: '2026-12-10' });
    expect(stored.task.planned_on).toBeNull();
  });

  it('permits a plan after the deadline with a warning and uses the application timezone for exact deadlines', async () => {
    stored.task.due = { kind: 'datetime', at: '2026-12-10T23:30:00Z', timezone: 'UTC' };
    const user = userEvent.setup(); mount({ timezone: 'Asia/Yekaterinburg' });
    fireEvent.change(planned(), { target: { value: '2026-12-11' } });
    expect(screen.queryByText(/Плановая дата позже дедлайна/)).not.toBeInTheDocument();
    fireEvent.change(planned(), { target: { value: '2026-12-12' } });
    expect(screen.getByText(/Плановая дата позже дедлайна/)).toBeInTheDocument();
    expect(save()).toBeEnabled(); await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[0][1]).toEqual({ planned_on: '2026-12-12' });
    expect(stored.task.due).toEqual({ kind: 'datetime', at: '2026-12-10T23:30:00Z', timezone: 'UTC' });
    await user.click(screen.getByRole('button', { name: 'Убрать дедлайн' }));
    expect(screen.queryByText(/Плановая дата позже дедлайна/)).not.toBeInTheDocument();
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[1][1]).toEqual({ due: null });
    expect(stored.task.planned_on).toBe('2026-12-12');
  });

  it('warns for date-only deadlines and keeps planned drafts behind the navigation guard', async () => {
    const user = userEvent.setup(); const ui = mount({ backLabel: 'Назад: Сегодня' });
    fireEvent.change(planned(), { target: { value: '2026-12-11' } });
    expect(screen.getByText(/Плановая дата позже дедлайна/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Назад: Сегодня' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(ui.onNavigate).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Остаться' }));
    expect(planned()).toHaveValue('2026-12-11');
    await user.click(screen.getByRole('button', { name: 'Назад: Сегодня' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить и продолжить' }));
    await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledWith(null));
    expect(stored.task.planned_on).toBe('2026-12-11');
  });

  it('refreshes a clean card after MCP changes while retaining a dirty planned date', async () => {
    const ui = mount(); await waitFor(() => expect(api.getTask).toHaveBeenCalledTimes(1));
    stored = { ...stored, etag: 'external-one', task: { ...stored.task, planned_on: '2026-12-03' } };
    await ui.client.invalidateQueries({ queryKey: ['task'] });
    await waitFor(() => expect(planned()).toHaveValue('2026-12-03'));
    fireEvent.change(planned(), { target: { value: '2026-12-04' } });
    stored = { ...stored, etag: 'external-two', task: { ...stored.task, planned_on: '2026-12-06' } };
    await ui.client.invalidateQueries({ queryKey: ['task'] });
    await screen.findByText(/Задача изменилась вне карточки/);
    expect(planned()).toHaveValue('2026-12-04');
  });

  it('rebases an explicit cleared plan onto a conflict without reverting the externally changed deadline', async () => {
    stored.task.planned_on = '2026-12-04';
    const external = { ...stored, etag: 'external', task: { ...stored.task, planned_on: '2026-12-05', due: { kind: 'date' as const, date: '2026-12-20' } } };
    const conflict: ApiError = { code: 'CONFLICT', message: 'Внешнее изменение', retryable: false, request_id: null, field_errors: {}, current: external };
    api.patchTask.mockRejectedValueOnce(conflict);
    const user = userEvent.setup(); mount();
    await user.click(screen.getByRole('button', { name: 'Убрать плановую дату' }));
    await user.click(save()); await screen.findByText('Внешнее изменение');
    expect(screen.getByText('Плановая дата: 2026-12-05')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Применить мой черновик к актуальной версии' }));
    expect(planned()).toHaveValue('');
    expect(screen.getByLabelText('Дедлайн (необязательно)')).toHaveValue('2026-12-20');
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[1][0].etag).toBe('external');
    expect(api.patchTask.mock.calls[1][1]).toEqual({ planned_on: null });
    expect(stored.task.due).toEqual({ kind: 'date', date: '2026-12-20' });
  });

  it('disables planning for read-only projects and reuses the mutation ID when retrying a lost response', async () => {
    stored.task.planned_on = '2026-12-04';
    const user = userEvent.setup(); const ui = mount({ canWrite: false });
    expect(planned()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Убрать плановую дату' })).toBeDisabled();
    ui.unmount(); mount();
    api.patchTask.mockRejectedValueOnce({ code: 'IO_ERROR', message: 'Ответ потерян', retryable: true, request_id: null, field_errors: {}, current: null });
    fireEvent.change(planned(), { target: { value: '2026-12-07' } });
    await user.click(save()); await screen.findByText('Ответ потерян');
    expect(planned()).toHaveValue('2026-12-07');
    await user.click(save()); await saved();
    expect(api.patchTask.mock.calls[1][2]).toBe(api.patchTask.mock.calls[0][2]);
  });
});
