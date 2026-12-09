import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { FileText, X } from 'lucide-react';
import type { InstructionsSettings, InstructionsStatus } from '../../../packages/contracts';
import { applyInstructions, getInstructions, getInstructionsStatus, normalizeError, saveInstructions } from './bridge';
import styles from './App.module.css';
import { BulkInstructionsDialog } from './BulkInstructionsDialog';

export const instructionStates: Record<InstructionsStatus['status'], string> = {
  missing: 'Инструкции не добавлены', current: 'Инструкции добавлены', outdated: 'Есть новая версия инструкций',
  conflict: 'Файл изменён вручную', unavailable: 'Папка недоступна', read_only: 'Файл только для чтения',
};

export function DiscardDialog({ open, onStay, onDiscard }: { open: boolean; onStay: () => void; onDiscard: () => void }) {
  return <Dialog.Root open={open} onOpenChange={next => { if (!next) onStay(); }}><Dialog.Portal><Dialog.Overlay className={styles.overlay} /><Dialog.Content className={styles.dialog} role="alertdialog">
    <Dialog.Title className={styles.dialogTitle}>Есть несохранённый текст</Dialog.Title>
    <Dialog.Description className={styles.dialogDescription}>Можно остаться и сохранить текст или продолжить без сохранения.</Dialog.Description>
    <div className={styles.dialogActions}><button type="button" className={styles.secondary} onClick={onStay}>Остаться</button><button type="button" className={styles.primary} onClick={onDiscard}>Продолжить без сохранения</button></div>
  </Dialog.Content></Dialog.Portal></Dialog.Root>;
}

export function InstructionsEditor({ projectId, disabled = false, onDirtyChange, onBusyChange }: {
  projectId?: string; disabled?: boolean; onDirtyChange?: (dirty: boolean) => void; onBusyChange?: (busy: boolean) => void;
}) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['instructions', projectId ?? 'global'], queryFn: () => getInstructions(projectId), refetchInterval: 2000, refetchIntervalInBackground: false });
  const [base, setBase] = useState<InstructionsSettings | null>(null);
  const [text, setText] = useState('');
  const [inherited, setInherited] = useState(Boolean(projectId));
  const global = useQuery({ queryKey: ['instructions', 'global'], queryFn: () => getInstructions(), enabled: Boolean(projectId && inherited), refetchInterval: projectId && inherited ? 2000 : false, refetchIntervalInBackground: false });
  const [notice, setNotice] = useState('');
  const [bulkTemplate, setBulkTemplate] = useState<InstructionsSettings | null>(null);
  const attempts = useRef(new Map<string, string>());
  const dirty = Boolean(base && (projectId && inherited ? !base.inherited : (projectId && base.inherited) || text !== base.effective_text));
  function accept(value: InstructionsSettings) { setBase(value); setText(value.effective_text); setInherited(Boolean(projectId && value.inherited)); }
  const save = useMutation({
    mutationFn: async () => {
      if (!base) throw new Error('Настройки ещё не загружены');
      const request = { ...(projectId ? { project_id: projectId } : {}), text: projectId && inherited ? null : text, expected_etag: base.etag };
      const key = JSON.stringify(request); const id = attempts.current.get(key) ?? crypto.randomUUID(); attempts.current.set(key, id);
      const result = await saveInstructions({ ...request, request_id: id }); attempts.current.delete(key); return result;
    },
    onSuccess: async value => { accept(value); setNotice('Шаблон сохранён.'); await client.invalidateQueries({ queryKey: ['instructions'] }); await client.invalidateQueries({ queryKey: ['instructions-status'] }); },
  });
  useEffect(() => { if (query.data && !dirty && !save.isPending && !bulkTemplate && query.data.etag !== base?.etag) accept(query.data); }, [query.data, dirty, save.isPending, base?.etag, bulkTemplate]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange?.(save.isPending || Boolean(bulkTemplate)); }, [save.isPending, bulkTemplate, onBusyChange]);
  const error = save.error ?? query.error;
  const id = `instructions-text-${projectId ?? 'global'}`;
  return <section className={styles.instructionsEditor}>
    <h3>{projectId ? 'Текст для этого проекта' : 'Общие инструкции для агентов'}</h3>
    <p className={styles.agentHint}>{projectId ? 'По умолчанию используется общий шаблон. Сохранение шаблона не меняет AGENTS.md — примените его отдельной кнопкой ниже.' : 'Этот текст используется в проектах без собственного шаблона. Изменение не переписывает уже созданные AGENTS.md.'}</p>
    {query.isPending && <p>Загружаем инструкции…</p>}
    {base && <form onSubmit={event => { event.preventDefault(); if (dirty && !disabled && !save.isPending && !bulkTemplate) save.mutate(); }}>
      {projectId && <label className={styles.agentCheckbox}><input type="checkbox" checked={inherited} disabled={disabled || save.isPending || Boolean(bulkTemplate)} onChange={event => { if (!event.target.checked && inherited) setText(global.data?.effective_text ?? text); setInherited(event.target.checked); setNotice(''); save.reset(); }} />Использовать общий шаблон</label>}
      <label htmlFor={id}>{projectId && inherited ? 'Общий шаблон' : 'Текст инструкций'}</label>
      <textarea id={id} className={`${styles.agentInput} ${styles.instructionsText}`} value={inherited ? global.data?.effective_text ?? query.data?.effective_text ?? text : text} readOnly={inherited} disabled={disabled || save.isPending || Boolean(bulkTemplate)} onChange={event => { setText(event.target.value); setNotice(''); save.reset(); }} />
      {query.data && query.data.etag !== base.etag && dirty && <p className={styles.warning}>Шаблон изменился в другом окне. Ваш текст сохранён в редакторе.</p>}
      <button type="submit" className={styles.secondary} disabled={!dirty || disabled || save.isPending || Boolean(bulkTemplate) || (!inherited && !text.trim())}>{save.isPending ? 'Сохраняем…' : 'Сохранить шаблон'}</button>
    </form>}
    {!projectId && <>
      <button type="button" className={styles.secondary} disabled={disabled || dirty || save.isPending || !base || Boolean(bulkTemplate)} onClick={() => base && setBulkTemplate(base)}>Обновить в проектах</button>
      {dirty && <p className={styles.agentHint}>Сначала сохраните общий шаблон, затем обновите его в проектах.</p>}
      {bulkTemplate && <BulkInstructionsDialog template={bulkTemplate} onClose={() => setBulkTemplate(null)} />}
    </>}
    {error && <div role="alert" className={styles.error}><p>{normalizeError(error).message}</p><button type="button" className={styles.textButton} disabled={save.isPending} onClick={async () => { const updated = await query.refetch(); if (updated.data) { if (dirty) setBase(updated.data); else accept(updated.data); save.reset(); } }}>Обновить версию, сохранив мой текст</button></div>}
    {notice && <p className={styles.notice}>{notice}</p>}
  </section>;
}

export function ProjectInstructions({ projectId, projectName, disabled = false }: { projectId: string; projectName: string; disabled?: boolean }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [notice, setNotice] = useState('');
  const attempts = useRef(new Map<string, string>());
  const status = useQuery({ queryKey: ['instructions-status', projectId], queryFn: () => getInstructionsStatus(projectId), refetchInterval: 2000, refetchIntervalInBackground: false });
  const apply = useMutation({
    mutationFn: async () => {
      const snapshot = status.data; if (!snapshot) throw new Error('Состояние файла ещё не загружено');
      const request = { project_id: projectId, expected_file_etag: snapshot.file_etag, expected_template_etag: snapshot.template_etag };
      const key = JSON.stringify(request); const id = attempts.current.get(key) ?? crypto.randomUUID(); attempts.current.set(key, id);
      const result = await applyInstructions({ ...request, request_id: id }); attempts.current.delete(key); return result;
    },
    onSuccess: async value => { client.setQueryData(['instructions-status', projectId], value); setNotice('Инструкции добавлены в AGENTS.md.'); await status.refetch(); },
  });
  const busy = editorBusy || apply.isPending;
  function close(next: boolean) { if (busy) return; if (!next && dirty) setDiscard(true); else { setOpen(next); setNotice(''); apply.reset(); } }
  const state = status.data?.status;
  return <>
    <div className={styles.projectInstructions}><button type="button" className={styles.textButton} disabled={disabled} onClick={() => setOpen(true)}><FileText size={16} />AGENTS.md</button><span>{state ? instructionStates[state] : status.error ? 'Не удалось проверить AGENTS.md' : 'Проверяем AGENTS.md…'}</span></div>
    <Dialog.Root open={open} onOpenChange={close}><Dialog.Portal><Dialog.Overlay className={styles.overlay} /><Dialog.Content className={`${styles.dialog} ${styles.settingsDialog}`}>
      <Dialog.Title className={styles.dialogTitle}>Инструкции агента · {projectName}</Dialog.Title>
      <Dialog.Description className={styles.dialogDescription}>Добавьте правила работы с задачами через MCP в AGENTS.md проекта. Остальное содержимое файла сохраняется.</Dialog.Description>
      <button type="button" className={styles.closeButton} aria-label="Закрыть инструкции проекта" disabled={busy} onClick={() => close(false)}><X size={18} /></button>
      <InstructionsEditor projectId={projectId} disabled={disabled || apply.isPending} onDirtyChange={setDirty} onBusyChange={setEditorBusy} />
      <section className={styles.settingsSection}><h3>Файл AGENTS.md</h3><p>{state ? instructionStates[state] : 'Проверяем состояние…'}</p><p className={styles.agentHint}>{status.data?.message}</p><code className={styles.databasePath}>{status.data?.path}</code>
        {dirty && <p className={styles.agentHint}>Сначала сохраните шаблон, затем добавьте его в файл.</p>}
        <button type="button" className={styles.primary} disabled={disabled || busy || dirty || !status.data || !['missing', 'outdated'].includes(status.data.status)} onClick={() => { setNotice(''); apply.mutate(); }}>{apply.isPending ? 'Добавляем…' : state === 'outdated' ? 'Обновить инструкции в AGENTS.md' : 'Создать / дополнить AGENTS.md'}</button>
        {(apply.error ?? status.error) && <div role="alert" className={styles.error}><p>{normalizeError(apply.error ?? status.error).message}</p><button type="button" className={styles.textButton} disabled={busy} onClick={() => { apply.reset(); void status.refetch(); }}>Проверить файл заново</button></div>}
        {notice && <p className={styles.notice}>{notice}</p>}
      </section>
    </Dialog.Content></Dialog.Portal></Dialog.Root>
    <DiscardDialog open={discard} onStay={() => setDiscard(false)} onDiscard={() => { setDiscard(false); setDirty(false); setOpen(false); }} />
  </>;
}
