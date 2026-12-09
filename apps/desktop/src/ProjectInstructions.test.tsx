import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InstructionsSettings, InstructionsStatus, UpdateInstructions } from '../../../packages/contracts';
import { InstructionsEditor, ProjectInstructions } from './ProjectInstructions';
const api = vi.hoisted(() => ({ getInstructions: vi.fn(), saveInstructions: vi.fn(), getInstructionsStatus: vi.fn(), applyInstructions: vi.fn() }));
vi.mock('./bridge', async original => ({ ...await original<typeof import('./bridge')>(), ...api }));
const projectId = 'c0d45116-cba7-4a46-903e-5a6bf80661f4';
let global: InstructionsSettings; let local: InstructionsSettings; let status: InstructionsStatus;
function client() { return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); }
function mountProject() { return render(<QueryClientProvider client={client()}><ProjectInstructions projectId={projectId} projectName="Проект" /></QueryClientProvider>); }
beforeEach(() => {
  vi.resetAllMocks();
  global = { project_id: null, text: 'Общий MCP шаблон', effective_text: 'Общий MCP шаблон', inherited: false, etag: 'global' };
  local = { project_id: projectId, text: null, effective_text: global.effective_text, inherited: true, etag: 'local' };
  status = { project_id: projectId, path: '/tmp/project/AGENTS.md', status: 'missing', file_etag: null, template_etag: 'template', message: 'Файл ещё не создан' };
  api.getInstructions.mockImplementation(async (id?: string) => structuredClone(id ? local : global));
  api.getInstructionsStatus.mockImplementation(async () => structuredClone(status));
  api.saveInstructions.mockImplementation(async (request: UpdateInstructions) => {
    const updated = { project_id: request.project_id ?? null, text: request.text ?? null, effective_text: request.text ?? global.effective_text, inherited: Boolean(request.project_id && request.text === null), etag: 'saved' };
    if (request.project_id) local = updated; else global = updated;
    return structuredClone(updated);
  });
  api.applyInstructions.mockImplementation(async () => { status = { ...status, status: 'current', file_etag: 'written', message: 'Инструкции добавлены' }; return structuredClone(status); });
});

describe('project AGENTS instructions UI', () => {
  it('shows status in the project and appends the inherited template only after the explicit button', async () => {
    const user = userEvent.setup(); mountProject(); await screen.findByText('Инструкции не добавлены');
    expect(api.applyInstructions).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    expect(await screen.findByRole('textbox', { name: 'Общий шаблон' })).toHaveValue('Общий MCP шаблон');
    expect(screen.getByRole('checkbox', { name: 'Использовать общий шаблон' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' }));
    await screen.findByText('Инструкции добавлены в AGENTS.md.');
    expect(api.applyInstructions).toHaveBeenCalledWith({ project_id: projectId, expected_file_etag: null, expected_template_etag: 'template', request_id: expect.any(String) });
    expect(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' })).toBeDisabled();
  });

  it('saves a project override, uses the new snapshot for apply, and resets to the global template', async () => {
    const user = userEvent.setup(); mountProject(); await user.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    await screen.findByRole('textbox', { name: 'Общий шаблон' });
    await user.click(screen.getByRole('checkbox', { name: 'Использовать общий шаблон' }));
    const editor = screen.getByRole('textbox', { name: 'Текст инструкций' }); await user.clear(editor); await user.type(editor, 'Особые правила');
    expect(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Сохранить шаблон' })); await screen.findByText('Шаблон сохранён.');
    expect(api.saveInstructions).toHaveBeenCalledWith({ project_id: projectId, text: 'Особые правила', expected_etag: 'local', request_id: expect.any(String) });
    expect(api.applyInstructions).not.toHaveBeenCalled();
    await user.click(screen.getByRole('checkbox', { name: 'Использовать общий шаблон' }));
    expect(screen.getByRole('textbox', { name: 'Общий шаблон' })).toHaveValue('Общий MCP шаблон');
    await user.click(screen.getByRole('button', { name: 'Сохранить шаблон' }));
    await waitFor(() => expect(api.saveInstructions).toHaveBeenLastCalledWith({ project_id: projectId, text: null, expected_etag: 'saved', request_id: expect.any(String) }));
  });

  it('edits the global default without writing any project file', async () => {
    const user = userEvent.setup(); render(<QueryClientProvider client={client()}><InstructionsEditor /></QueryClientProvider>);
    const editor = await screen.findByRole('textbox', { name: 'Текст инструкций' }); await user.clear(editor); await user.type(editor, 'Новый общий шаблон');
    await user.click(screen.getByRole('button', { name: 'Сохранить шаблон' })); await screen.findByText('Шаблон сохранён.');
    expect(api.saveInstructions).toHaveBeenCalledWith({ text: 'Новый общий шаблон', expected_etag: 'global', request_id: expect.any(String) });
    expect(api.applyInstructions).not.toHaveBeenCalled();
  });

  it('keeps unsaved template text when closing and blocks apply for an externally modified managed block', async () => {
    status.status = 'conflict'; status.message = 'Блок изменён вручную';
    const user = userEvent.setup(); mountProject(); await user.click(screen.getByRole('button', { name: 'AGENTS.md' })); await screen.findByRole('textbox', { name: 'Общий шаблон' });
    expect(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Использовать общий шаблон' }));
    await user.type(screen.getByRole('textbox', { name: 'Текст инструкций' }), ' мой текст');
    await user.click(screen.getByRole('button', { name: 'Закрыть инструкции проекта' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Остаться' }));
    expect(screen.getByRole('textbox', { name: 'Текст инструкций' })).toHaveValue('Общий MCP шаблон мой текст');
    expect(api.applyInstructions).not.toHaveBeenCalled();
  });

  it('keeps settings text after a conflict and retries a lost apply reply with the same request ID', async () => {
    const user = userEvent.setup(); mountProject(); await user.click(screen.getByRole('button', { name: 'AGENTS.md' })); await screen.findByRole('textbox', { name: 'Общий шаблон' });
    api.applyInstructions.mockRejectedValueOnce({ code: 'IO_ERROR', message: 'Ответ потерян', retryable: true });
    await user.click(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' })); await screen.findByText('Ответ потерян');
    await user.click(screen.getByRole('button', { name: 'Создать / дополнить AGENTS.md' })); await screen.findByText('Инструкции добавлены в AGENTS.md.');
    expect(api.applyInstructions.mock.calls[0][0].request_id).toBe(api.applyInstructions.mock.calls[1][0].request_id);
    await user.click(screen.getByRole('checkbox', { name: 'Использовать общий шаблон' })); fireEvent.change(screen.getByRole('textbox', { name: 'Текст инструкций' }), { target: { value: 'Свой текст' } });
    api.saveInstructions.mockRejectedValueOnce({ code: 'CONFLICT', message: 'Шаблон изменился', retryable: false });
    await user.click(screen.getByRole('button', { name: 'Сохранить шаблон' })); await screen.findByText('Шаблон изменился');
    expect(screen.getByRole('textbox', { name: 'Текст инструкций' })).toHaveValue('Свой текст');
  });
});
