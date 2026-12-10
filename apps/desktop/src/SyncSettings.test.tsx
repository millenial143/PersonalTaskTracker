import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SyncSettings } from './SyncSettings';
import { projectParents } from './hierarchy';
import type { ProjectView } from '../../../packages/contracts';
const api = vi.hoisted(() => ({ syncRequest: vi.fn(), chooseDatabaseFile: vi.fn(), changeDatabase: vi.fn(), chooseProjectFolder: vi.fn() }));
vi.mock('./bridge', async original => ({ ...await original<typeof import('./bridge')>(), ...api }));
const settings = { origin: 'https://server.example', has_token: true, ca_pem: '', server_id: 'server', diary_folder: '/tmp/diary', allow_loopback_http: false };
function mount() {
  const onDirtyChange = vi.fn(); const onDatabaseChanged = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient()}><SyncSettings onDirtyChange={onDirtyChange} onBusyChange={vi.fn()} onDatabaseChanged={onDatabaseChanged} beforeRestore={action => action()} /></QueryClientProvider>);
  return { onDirtyChange, onDatabaseChanged };
}
beforeEach(() => {
  vi.resetAllMocks();
  api.syncRequest.mockImplementation(async (method: string) => {
    if (method === 'get' || method === 'save') return settings;
    if (method === 'conflicts') return { records: [], files: [] };
    if (method === 'database') return { received: 2, conflicts: 0 };
    if (method === 'diary') return { sent: 0, received: 0, conflicts: 0, deletions: [{ id: 'file-1', name: 'note.md' }] };
    return {};
  });
});
describe('device synchronization settings', () => {
  it('keeps saved keys out of the input and saves edits before synchronization', async () => {
    const user = userEvent.setup(); const ui = mount(); await user.click(screen.getByRole('button', { name: 'Настроить синхронизацию' }));
    const key = await screen.findByLabelText('Ключ устройства'); expect(key).toHaveValue('');
    await user.type(key, 'new-secret'); expect(ui.onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Синхронизировать базу' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Сохранить подключение' }));
    await waitFor(() => expect(key).toHaveValue('')); expect(api.syncRequest).toHaveBeenCalledWith('save', expect.objectContaining({ token: 'new-secret' }));
    await user.click(screen.getByRole('button', { name: 'Синхронизировать базу' }));
    expect(await screen.findByText('База синхронизирована. Получено изменений: 2; конфликтов: 0.')).toBeVisible();
  });
  it('requires explicit confirmation before sending removed diary files', async () => {
    const user = userEvent.setup(); mount(); await user.click(screen.getByRole('button', { name: 'Настроить синхронизацию' }));
    await user.click(await screen.findByRole('button', { name: 'Синхронизировать дневник' }));
    expect(api.syncRequest).toHaveBeenCalledWith('diary', { confirm_deletions: [] });
    await user.click(await screen.findByRole('button', { name: 'Подтвердить удаление файлов' }));
    expect(api.syncRequest).toHaveBeenCalledWith('diary', { confirm_deletions: ['file-1'] });
  });
  it('restores into a chosen new file before opening it', async () => {
    const user = userEvent.setup(); const ui = mount(); api.chooseDatabaseFile.mockResolvedValue('/tmp/new.sqlite3'); const database = { context: 'new' }; api.changeDatabase.mockResolvedValue(database);
    await user.click(screen.getByRole('button', { name: 'Настроить синхронизацию' }));
    await user.click(await screen.findByRole('button', { name: 'Создать базу с сервера…' }));
    await waitFor(() => expect(ui.onDatabaseChanged).toHaveBeenCalledWith(database));
    expect(api.syncRequest).toHaveBeenCalledWith('restore', { path: '/tmp/new.sqlite3' });
    expect(api.changeDatabase).toHaveBeenCalledWith('open', '/tmp/new.sqlite3', expect.any(String));
  });
  it('uses portable hierarchy and safely breaks invalid cycles', () => {
    const projects = [
      { project_id: 'a', canonical_path: '', parent_project_id: 'b' },
      { project_id: 'b', canonical_path: '', parent_project_id: 'a' },
      { project_id: 'c', canonical_path: '', parent_project_id: 'b' },
    ] as ProjectView[];
    const parents = projectParents(projects); expect(parents.get('a')).toBeNull(); expect(parents.get('b')).toBe('a'); expect(parents.get('c')).toBe('b');
  });
});
