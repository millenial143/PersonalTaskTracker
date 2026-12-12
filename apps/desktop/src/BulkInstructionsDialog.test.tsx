import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InstructionsSettings, InstructionsStatus, ProjectView } from '../../../packages/contracts';
import { BulkInstructionsDialog } from './BulkInstructionsDialog';
import { InstructionsEditor } from './ProjectInstructions';

const api = vi.hoisted(() => ({ bootstrap: vi.fn(), getInstructions: vi.fn(), getInstructionsStatus: vi.fn(), applyInstructions: vi.fn() }));
vi.mock('./bridge', async original => ({ ...await original<typeof import('./bridge')>(), ...api }));
const global: InstructionsSettings = { project_id: null, text: 'Общий текст', effective_text: 'Общий текст', inherited: false, etag: 'global' };
function project(id: string, name: string, path: string, availability: ProjectView['availability'] = 'available'): ProjectView {
  return { project_id: id, name, canonical_path: path, availability, etag: id, diagnostics: [], project: null };
}
const parent = project('parent', 'Основной', '/projects/main');
const child = project('child', 'Вложенный', '/projects/main/child');
let projects: ProjectView[]; let states: Record<string, InstructionsStatus>;
const close = vi.fn();
function mount(editor = false, onBusyChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}>{editor ? <InstructionsEditor onBusyChange={onBusyChange} /> : <BulkInstructionsDialog template={global} onClose={close} />}</QueryClientProvider>);
}
beforeEach(() => {
  vi.resetAllMocks(); projects = [parent, child]; states = {};
  api.bootstrap.mockImplementation(async () => ({ projects, personal_project_id: 'personal' }));
  api.getInstructions.mockImplementation(async (id?: string) => id ? { project_id: id, text: null, effective_text: global.effective_text, inherited: true, etag: `template-${id}` } : global);
  api.getInstructionsStatus.mockImplementation(async (id: string) => states[id] ?? { project_id: id, path: `/projects/${id}/AGENTS.md`, status: 'outdated', file_etag: `file-${id}`, template_etag: `template-${id}`, message: '' });
  api.applyInstructions.mockImplementation(async (request: { project_id: string }) => ({ ...(await api.getInstructionsStatus(request.project_id)), status: 'current', file_etag: 'written' }));
});
async function loaded() { await waitFor(() => expect(screen.getByRole('button', { name: 'Выбрать все' })).toBeEnabled()); }

describe('bulk common AGENTS instructions', () => {
  it('selects only eligible projects, shows hierarchy, and applies explicit preview snapshots', async () => {
    projects.push(project('personal', 'Личное', ''), project('own', 'Свой шаблон', '/projects/own'), project('conflict', 'Конфликт', '/projects/conflict'), project('readonly', 'Только чтение', '/projects/readonly', 'read_only'));
    api.getInstructions.mockImplementation(async (id?: string) => id ? { project_id: id, text: id === 'own' ? 'Свой текст' : null, effective_text: id === 'own' ? 'Свой текст' : global.effective_text, inherited: id !== 'own', etag: `template-${id}` } : global);
    states.conflict = { project_id: 'conflict', path: '/projects/conflict/AGENTS.md', status: 'conflict', file_etag: 'changed', template_etag: 'template-conflict', message: 'Вручную изменён' };
    const user = userEvent.setup(); mount(); await loaded();
    expect(screen.getByRole('checkbox', { name: 'Основной' })).not.toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'Вложенный' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Основной' }));
    await user.click(screen.getByRole('button', { name: 'Развернуть проект: Основной' }));
    expect(screen.getByRole('checkbox', { name: 'Вложенный' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Выбрать все' }));
    expect(screen.getByRole('checkbox', { name: 'Вложенный' })).toBeChecked();
    for (const name of ['Личное', 'Свой шаблон', 'Конфликт', 'Только чтение']) expect(screen.getByRole('checkbox', { name })).toBeDisabled();
    expect(api.applyInstructions).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (2)' }));
    await screen.findByText('Обновлено: 2. Не обновлено: 0.');
    expect(api.applyInstructions.mock.calls.map(([request]) => request)).toEqual([
      { project_id: 'parent', expected_file_etag: 'file-parent', expected_template_etag: 'template-parent', request_id: expect.any(String) },
      { project_id: 'child', expected_file_etag: 'file-child', expected_template_etag: 'template-child', request_id: expect.any(String) },
    ]);
    expect(screen.getByRole('checkbox', { name: 'Основной' })).not.toBeChecked();
  });

  it('retains failed selection and retries uncertain writes with the same arguments even after status refresh', async () => {
    let failed = false;
    api.applyInstructions.mockImplementation(async (request: { project_id: string }) => {
      if (request.project_id === 'child' && !failed) {
        failed = true;
        states.child = { project_id: 'child', path: '/projects/main/child/AGENTS.md', status: 'current', file_etag: 'written', template_etag: 'template-child', message: '' };
        throw { code: 'IO_ERROR', message: 'Ответ потерян', retryable: true };
      }
      return { ...(await api.getInstructionsStatus(request.project_id)), status: 'current' };
    });
    const user = userEvent.setup(); mount(); await loaded();
    await user.click(screen.getByRole('button', { name: 'Выбрать все' }));
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (2)' }));
    await screen.findByText('Обновлено: 1. Не обновлено: 1.');
    expect(screen.getByRole('checkbox', { name: 'Вложенный' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Проверить заново' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Обновить выбранные (1)' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (1)' }));
    await screen.findByText('Обновлено: 1. Не обновлено: 0.');
    expect(api.applyInstructions.mock.calls[2][0]).toEqual(api.applyInstructions.mock.calls[1][0]);
    expect(api.applyInstructions).toHaveBeenCalledTimes(3);
  });

  it('requires explicit recheck after conflict and uses a new request only for the newly reviewed snapshot', async () => {
    projects = [parent];
    api.applyInstructions.mockRejectedValueOnce({ code: 'CONFLICT', message: 'Файл изменился', retryable: false });
    const user = userEvent.setup(); mount(); await loaded();
    await user.click(screen.getByRole('button', { name: 'Выбрать все' }));
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (1)' }));
    await screen.findByText('Файл изменился');
    expect(screen.getByRole('button', { name: 'Обновить выбранные (1)' })).toBeDisabled();
    api.bootstrap.mockRejectedValueOnce({ code: 'IO_ERROR', message: 'Не удалось перечитать проекты', retryable: true });
    await user.click(screen.getByRole('button', { name: 'Проверить заново' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Обновить выбранные (1)' })).toBeDisabled();
    expect(api.applyInstructions).toHaveBeenCalledTimes(1);
    states.parent = { project_id: 'parent', path: '/projects/main/AGENTS.md', status: 'outdated', file_etag: 'reviewed', template_etag: 'template-parent', message: '' };
    await user.click(screen.getByRole('button', { name: 'Проверить заново' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Обновить выбранные (1)' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (1)' }));
    await screen.findByText('Обновлено: 1. Не обновлено: 0.');
    expect(api.applyInstructions.mock.calls[1][0].expected_file_etag).toBe('reviewed');
    expect(api.applyInstructions.mock.calls[1][0].request_id).not.toBe(api.applyInstructions.mock.calls[0][0].request_id);
  });

  it('blocks applying a global template changed after preview', async () => {
    const user = userEvent.setup(); mount(); await loaded();
    await user.click(screen.getByRole('button', { name: 'Выбрать все' }));
    api.getInstructions.mockResolvedValueOnce({ ...global, etag: 'new-global' });
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (2)' }));
    await screen.findByText('Общий шаблон изменился. Закройте это окно и откройте выбор проектов заново.');
    expect(api.applyInstructions).not.toHaveBeenCalled();
  });

  it('blocks close during writes and keeps the outer editor busy and disabled while its modal is open', async () => {
    const user = userEvent.setup(); const busy = vi.fn(); mount(true, busy);
    const editor = await screen.findByRole('textbox', { name: 'Текст инструкций' });
    await user.type(editor, ' черновик');
    expect(screen.getByRole('button', { name: 'Обновить в проектах' })).toBeDisabled();
    fireEvent.change(editor, { target: { value: global.effective_text } });
    await user.click(screen.getByRole('button', { name: 'Обновить в проектах' }));
    await loaded(); expect(busy).toHaveBeenLastCalledWith(true); expect(editor).toBeDisabled();
    let finish!: (value: unknown) => void;
    api.applyInstructions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await user.click(screen.getByRole('checkbox', { name: 'Основной' }));
    await user.click(screen.getByRole('button', { name: 'Обновить выбранные (1)' }));
    await waitFor(() => expect(api.applyInstructions).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Закрыть обновление инструкций' })).toBeDisabled();
    await user.keyboard('{Escape}'); expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => finish({ project_id: 'parent', path: '/projects/main/AGENTS.md', status: 'current', file_etag: 'written', template_etag: 'template-parent', message: '' }));
    await screen.findByText('Обновлено: 1. Не обновлено: 0.');
    await user.click(screen.getByRole('button', { name: 'Закрыть обновление инструкций' }));
    await waitFor(() => expect(busy).toHaveBeenLastCalledWith(false)); expect(editor).toBeEnabled();
  });
});
