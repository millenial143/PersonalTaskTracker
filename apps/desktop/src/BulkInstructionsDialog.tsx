import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, X } from 'lucide-react';
import type { ApplyInstructions, InstructionsSettings, InstructionsStatus } from '../../../packages/contracts';
import { applyInstructions, bootstrap, getInstructions, getInstructionsStatus, normalizeError } from './bridge';
import type { ProjectView } from './bridge';
import { projectParents } from './hierarchy';
import styles from './App.module.css';
import bulk from './BulkInstructionsDialog.module.css';

type Row = { project: ProjectView; status?: InstructionsStatus; eligible: boolean; message: string };
type Result = { ok: boolean; message: string };
type Attempt = { request: ApplyInstructions; retryable: boolean };
const statusLabels: Record<InstructionsStatus['status'], string> = {
  missing: 'Файл будет создан или дополнен', outdated: 'Инструкции будут обновлены', current: 'Уже актуально',
  conflict: 'Блок изменён вручную', unavailable: 'Папка недоступна', read_only: 'Файл только для чтения',
};

export function BulkInstructionsDialog({ template, onClose }: { template: InstructionsSettings; onClose: () => void }) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const attempts = useRef(new Map<string, Attempt>());
  const preview = useQuery({
    queryKey: ['instructions-bulk-preview', template.etag], staleTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: async () => {
      const catalog = await bootstrap();
      const rows: Row[] = [];
      // Limit parallel IPC requests while still keeping a large project tree responsive.
      for (let offset = 0; offset < catalog.projects.length; offset += 4) {
        rows.push(...await Promise.all(catalog.projects.slice(offset, offset + 4).map(async project => {
          const base = { project, eligible: false };
          if (!project.canonical_path || project.project_id === catalog.personal_project_id) return { ...base, message: 'У проекта нет папки' };
          if (project.project?.archived_at) return { ...base, message: 'Проект в архиве' };
          if (project.availability !== 'available') return { ...base, message: 'Проект недоступен для записи' };
          try {
            const [settings, status] = await Promise.all([getInstructions(project.project_id), getInstructionsStatus(project.project_id)]);
            if (!settings.inherited) return { ...base, status, message: 'Собственный шаблон — сохранён без изменений' };
            if (settings.effective_text !== template.effective_text || status.template_etag !== settings.etag) return { ...base, status, message: 'Шаблон изменился — откройте выбор проектов заново' };
            return { ...base, status, eligible: ['missing', 'outdated'].includes(status.status), message: statusLabels[status.status] };
          } catch (error) { return { ...base, message: normalizeError(error).message }; }
        })));
      }
      return { rows, personalId: catalog.personal_project_id };
    },
  });
  const rows = preview.data?.rows ?? [];
  const children = useMemo(() => {
    const parents = projectParents(rows.map(row => row.project), preview.data?.personalId);
    const groups = new Map<string | null, Row[]>();
    for (const row of rows) {
      const parent = parents.get(row.project.project_id) ?? null;
      groups.set(parent, [...(groups.get(parent) ?? []), row]);
    }
    return groups;
  }, [preview.data]);
  function selectable(row: Row) { return !results[row.project.project_id]?.ok && (row.eligible || attempts.current.get(row.project.project_id)?.retryable === true); }
  const selectedRows = rows.filter(row => selected.has(row.project.project_id) && selectable(row));
  function toggle(id: string) { setSelected(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; }); }
  async function applySelected() {
    if (busy || preview.isFetching || preview.error || selectedRows.length === 0) return;
    setBusy(true); setNotice('');
    let succeeded = 0; let failed = 0;
    try {
      const latest = await getInstructions();
      if (latest.etag !== template.etag) { setNotice('Общий шаблон изменился. Закройте это окно и откройте выбор проектов заново.'); return; }
      for (const row of selectedRows) {
        const id = row.project.project_id;
        let attempt = attempts.current.get(id);
        if (!attempt) {
          attempt = { request: { project_id: id, expected_file_etag: row.status!.file_etag, expected_template_etag: row.status!.template_etag, request_id: crypto.randomUUID() }, retryable: true };
          attempts.current.set(id, attempt);
        }
        if (!attempt.retryable) { failed++; continue; }
        try {
          const result = await applyInstructions(attempt.request);
          attempts.current.delete(id); succeeded++;
          client.setQueryData(['instructions-status', id], result);
          setResults(previous => ({ ...previous, [id]: { ok: true, message: 'Обновлено' } }));
          setSelected(previous => { const next = new Set(previous); next.delete(id); return next; });
        } catch (cause) {
          const error = normalizeError(cause); failed++;
          attempt.retryable = error.retryable;
          setResults(previous => ({ ...previous, [id]: { ok: false, message: error.message } }));
        }
      }
      setNotice(`Обновлено: ${succeeded}. Не обновлено: ${failed}.`);
      void client.invalidateQueries({ queryKey: ['instructions-status'] });
    } catch (cause) { setNotice(normalizeError(cause).message); }
    finally { setBusy(false); }
  }
  async function refresh() {
    if (busy) return;
    const updated = await preview.refetch();
    if (updated.error) return;
    // Transport failures may already have committed: keep their exact request for retry.
    for (const [id, attempt] of attempts.current) if (!attempt.retryable) attempts.current.delete(id);
    setResults(previous => Object.fromEntries(Object.entries(previous).filter(([, result]) => result.ok)));
    setNotice('');
  }
  function renderRows(parent: string | null) {
    return <ul className={bulk.tree}>{(children.get(parent) ?? []).map(row => {
      const id = row.project.project_id; const nested = children.has(id); const open = expanded.has(id); const result = results[id];
      return <li key={id}><div className={bulk.row}>
        {nested ? <button type="button" className={styles.treeToggle} disabled={busy} aria-expanded={open} aria-label={`${open ? 'Свернуть' : 'Развернуть'} проект: ${row.project.name}`} onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; })}><ChevronDown size={16} className={open ? '' : styles.chevronClosed} /></button> : <span className={styles.treeSpacer} />}
        <div className={bulk.details}><label className={styles.agentCheckbox}><input type="checkbox" checked={selected.has(id)} disabled={busy || preview.isFetching || Boolean(preview.error) || !selectable(row)} onChange={() => toggle(id)} />{row.project.name}</label><span className={bulk.path}>{row.project.canonical_path || 'Без папки'}</span><span className={result?.ok ? bulk.success : result ? bulk.failure : bulk.hint}>{result?.message ?? row.message}</span></div>
      </div>{nested && open && <div className={bulk.branch}>{renderRows(id)}</div>}</li>;
    })}</ul>;
  }
  return <Dialog.Root open onOpenChange={next => { if (!next && !busy) onClose(); }}><Dialog.Portal><Dialog.Overlay className={styles.overlay} /><Dialog.Content className={`${styles.dialog} ${styles.settingsDialog}`} onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
    <Dialog.Title className={styles.dialogTitle}>Обновить AGENTS.md в проектах</Dialog.Title>
    <Dialog.Description className={styles.dialogDescription}>Выберите проекты для сохранённого общего шаблона. Флажок выбирает только этот проект; подпроекты выбираются отдельно. Остальной текст файлов сохраняется.</Dialog.Description>
    <button type="button" className={styles.closeButton} disabled={busy} aria-label="Закрыть обновление инструкций" onClick={onClose}><X size={18} /></button>
    <div className={bulk.actions}><button type="button" className={styles.secondary} disabled={busy || preview.isFetching || Boolean(preview.error) || !rows.some(selectable)} onClick={() => { setSelected(new Set(rows.filter(selectable).map(row => row.project.project_id))); setExpanded(new Set(rows.map(row => row.project.project_id))); }}>Выбрать все</button><button type="button" className={styles.secondary} disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>Снять выбор</button><button type="button" className={styles.secondary} disabled={busy || preview.isFetching} onClick={() => void refresh()}>Проверить заново</button></div>
    {preview.isFetching && <p role="status">Проверяем проекты и файлы…</p>}
    {preview.error && <p role="alert" className={styles.error}>{normalizeError(preview.error).message}</p>}
    {preview.data && rows.length === 0 && <p>Подключённых проектов нет.</p>}
    {renderRows(null)}
    {notice && <p role="status" className={styles.notice}>{notice}</p>}
    <p className={styles.agentHint}>Если файл или шаблон изменился, обновление остановится для этого проекта. Проверьте список заново перед повторной попыткой.</p>
    <div className={styles.dialogActions}><button type="button" className={styles.secondary} disabled={busy} onClick={onClose}>Закрыть</button><button type="button" className={styles.primary} disabled={busy || preview.isFetching || Boolean(preview.error) || !selectedRows.length || selectedRows.every(row => attempts.current.get(row.project.project_id)?.retryable === false)} onClick={() => void applySelected()}>{busy ? 'Обновляем…' : `Обновить выбранные (${selectedRows.length})`}</button></div>
  </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
