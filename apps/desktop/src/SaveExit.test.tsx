import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiError, TaskView } from './bridge';
import { TaskCard, type TaskCardHandle } from './TaskCard';

const api = vi.hoisted(() => ({ getTask: vi.fn(), patchTask: vi.fn() }));
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), ...api }));
let stored: TaskView;
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const task = { schema_version: 2, id: '43187c8d-e912-4e61-ac67-3fd247fc5dd7', project_id: 'cfef9fea-0514-4770-a1b1-d298d80c0246', parent_task_id: null, title: 'Сохранить задачу', description: '', outcome: '', status: 'todo' as const, priority: 'none' as const, planned_on: null, due: null, tags: [], checklist: [], file_links: [], source: null, created_at: '2026-12-09T12:00:00Z', updated_at: '2026-12-09T12:00:00Z', completed_at: null, deleted_at: null, revision: 1, extensions: {} };
  stored = { task, etag: 'initial', availability: 'available', committed: true, index_pending: false };
  api.getTask.mockImplementation(async () => structuredClone(stored));
  api.patchTask.mockImplementation(async (_view: TaskView, patch: object) => {
    stored = { ...stored, etag: 'saved', task: { ...stored.task, ...patch, revision: 2 } };
    return structuredClone(stored);
  });
});
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const onNavigate = vi.fn(), navigationRef = createRef<TaskCardHandle>();
  render(<QueryClientProvider client={client}><TaskCard view={stored} views={[stored]} canWrite hasMore={false} loadingMore={false} loadMore={() => {}} onNavigate={onNavigate} navigationRef={navigationRef} projectName="Проект" /></QueryClientProvider>);
  return { onNavigate, navigationRef };
}
const save = () => screen.getByRole('button', { name: 'Сохранить изменения' });
function edit() { fireEvent.change(screen.getByRole('textbox', { name: 'Описание' }), { target: { value: 'Сохранённый текст' } }); }

describe('save and exit task card', () => {
  it('leaves only after the save succeeds, without a second discard confirmation', async () => {
    const user = userEvent.setup(), ui = mount(); edit();
    let resolve!: (value: TaskView) => void;
    api.patchTask.mockReturnValueOnce(new Promise<TaskView>(done => { resolve = done; }));
    await user.click(save()); expect(ui.onNavigate).not.toHaveBeenCalled(); expect(screen.getByRole('button', { name: 'Сохраняем…' })).toBeDisabled();
    resolve({ ...stored, etag: 'saved', task: { ...stored.task, description: 'Сохранённый текст' } });
    await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledExactlyOnceWith(null));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it.each(['IO_ERROR', 'CONFLICT'] as const)('keeps the draft on %s and leaves only after a successful retry', async code => {
    const error: ApiError = { code, message: 'Сохранение не подтверждено', current: null, field_errors: {}, retryable: true, request_id: null };
    api.patchTask.mockRejectedValueOnce(error);
    const user = userEvent.setup(), ui = mount(); edit(); await user.click(save());
    await screen.findByText(error.message);
    expect(ui.onNavigate).not.toHaveBeenCalled(); expect(screen.getByRole('textbox', { name: 'Описание' })).toHaveValue('Сохранённый текст');
    await user.click(save()); await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledExactlyOnceWith(null));
    expect(api.patchTask.mock.calls[0][2]).toBe(api.patchTask.mock.calls[1][2]);
  });

  it('does not silently lose an unsent child draft when saving the parent', async () => {
    const user = userEvent.setup(), ui = mount(); edit();
    fireEvent.change(screen.getByRole('textbox', { name: 'Новая подзадача' }), { target: { value: 'Несохранённая подзадача' } });
    expect(save()).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Описание' }), { key: 'Enter', ctrlKey: true });
    expect(api.patchTask).not.toHaveBeenCalled(); expect(ui.onNavigate).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Новая подзадача' }), { target: { value: '' } });
    await user.click(save()); await waitFor(() => expect(ui.onNavigate).toHaveBeenCalledWith(null));
  });

  it('preserves the explicit destination of save and continue', async () => {
    const user = userEvent.setup(), ui = mount(); edit();
    const destination = vi.fn(); act(() => ui.navigationRef.current!.requestLeave(destination));
    await user.click(await screen.findByRole('button', { name: 'Сохранить и продолжить' }));
    await waitFor(() => expect(destination).toHaveBeenCalledOnce()); expect(ui.onNavigate).not.toHaveBeenCalled();
  });
});
