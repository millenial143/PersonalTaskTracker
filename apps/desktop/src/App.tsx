import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { QueryClient, QueryClientProvider, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Collapsible from '@radix-ui/react-collapsible';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ChevronDown, Folder, FolderPlus, Home, Plus, RefreshCw, Settings, X } from 'lucide-react';
import { bootstrap, chooseProjectFolder, connectProject, createTask, isDesktop, listTasks, normalizeError, updateTask } from './bridge';
import type { ApiError, ProjectView, TaskView } from './bridge';
import type { ProjectsListResult } from '../../../packages/contracts';
import styles from './App.module.css';
import { AgentSettingsDialog } from './AgentSettings';

export function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true }, mutations: { retry: false } } });
}
const client = createQueryClient();
export function App() { return <QueryClientProvider client={client}><Tracker /></QueryClientProvider>; }

function ErrorMessage({ error, retry }: { error: unknown; retry?: () => void }) {
  const detail = normalizeError(error);
  return <div className={styles.error} role="alert">
    <strong>{detail.code === 'CONFLICT' ? 'Задача уже изменилась' : 'Не удалось выполнить действие'}</strong>
    <p>{detail.message}</p>
    {detail.code === 'CONFLICT' && <p>Обновите список и повторите действие с актуальной версией. Ваши изменения не были записаны поверх другой версии.</p>}
    {Object.entries(detail.field_errors).map(([field, message]) => <p key={field}>{message}</p>)}
    {retry && <button type="button" className={styles.textButton} onClick={retry}>Обновить задачи</button>}
  </div>;
}

export function Tracker() {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [completedOpen, setCompletedOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const createAttempts = useRef(new Map<string, string>());
  const updateAttempts = useRef(new Map<string, string>());
  const projects = useQuery({ queryKey: ['projects'], queryFn: bootstrap, enabled: isDesktop });
  const selected = projects.data?.projects.find(project => project.project_id === selectedId)
    ?? projects.data?.projects.find(project => project.project_id === projects.data.personal_project_id)
    ?? projects.data?.projects[0];
  const projectId = selected?.project_id ?? '';
  const title = drafts[projectId] ?? '';
  const titleTooLong = Array.from(title.trim()).length > 300;
  const tasksKey = ['tasks', projectId];
  const tasks = useInfiniteQuery({
    queryKey: tasksKey,
    queryFn: ({ pageParam }) => listTasks(projectId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: result => result.next_cursor ?? undefined,
    enabled: isDesktop && Boolean(projectId),
    refetchInterval: 2000,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (tasks.error && normalizeError(tasks.error).code === 'CURSOR_EXPIRED') {
      void queryClient.resetQueries({ queryKey: ['tasks', projectId], exact: true });
    }
  }, [tasks.error, projectId, queryClient]);
  const views = tasks.data?.pages.flatMap(page => page.tasks) ?? [];
  const active = views.filter(view => !['done', 'canceled'].includes(view.task.status));
  const completed = views.filter(view => ['done', 'canceled'].includes(view.task.status));
  const canWrite = selected?.availability === 'available';
  const diagnostics = [...new Map([...(selected?.diagnostics ?? []), ...(tasks.data?.pages.flatMap(page => page.diagnostics) ?? [])].map(item => [`${item.path}:${item.code}:${item.message}`, item])).values()];

  async function refresh() {
    setNotice('');
    await projects.refetch();
    await queryClient.resetQueries({ queryKey: tasksKey, exact: true });
  }
  const create = useMutation({
    mutationFn: (attempt: { projectId: string; title: string; requestId: string }) => createTask(attempt.projectId, attempt.title, attempt.requestId),
    onSuccess: async (saved, attempt) => {
      setDrafts(previous => ({ ...previous, [attempt.projectId]: '' }));
      createAttempts.current.delete(JSON.stringify([attempt.projectId, attempt.title]));
      setNotice(saved.index_pending ? 'Задача сохранена. Список обновляется.' : 'Задача добавлена.');
      await queryClient.resetQueries({ queryKey: ['tasks', attempt.projectId], exact: true });
      titleRef.current?.focus();
    },
  });
  const changeStatus = useMutation({
    mutationFn: ({ view, done, requestId }: { view: TaskView; done: boolean; requestId: string }) => updateTask(view, done, requestId),
    onSuccess: async (saved, { view, done }) => {
      updateAttempts.current.delete(`${view.task.project_id}:${view.task.id}:${view.etag}:${done}`);
      setNotice(saved.task.status === 'done' ? 'Задача завершена.' : 'Задача возвращена в работу.');
      await queryClient.resetQueries({ queryKey: ['tasks', view.task.project_id], exact: true });
    },
  });
  const writing = create.isPending || changeStatus.isPending;

  function selectProject(id: string) {
    setSelectedId(id);
    setNotice('');
    create.reset();
    changeStatus.reset();
    setCompletedOpen(false);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || titleTooLong || writing || !canWrite) return;
    const key = JSON.stringify([projectId, trimmed]);
    const requestId = createAttempts.current.get(key) ?? crypto.randomUUID();
    createAttempts.current.set(key, requestId);
    const attempt = { projectId, title: trimmed, requestId };
    setNotice('');
    changeStatus.reset();
    create.mutate(attempt);
  }
  function toggle(view: TaskView) {
    if (writing || !canWrite) return;
    setNotice('');
    create.reset();
    const done = view.task.status !== 'done' && view.task.status !== 'canceled';
    const key = `${view.task.project_id}:${view.task.id}:${view.etag}:${done}`;
    const requestId = updateAttempts.current.get(key) ?? crypto.randomUUID();
    updateAttempts.current.set(key, requestId);
    changeStatus.mutate({ view, done, requestId });
  }
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.ctrlKey && event.key.toLowerCase() === 'n') { event.preventDefault(); titleRef.current?.focus(); }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!isDesktop) return <main className={styles.browserWarning}><h1>Откройте настольное приложение</h1><p>Задачи доступны в окне Tauri. Запустите приложение через <code>npm run tauri:dev</code>.</p></main>;

  return <div className={styles.app}>
    <aside className={styles.sidebar} aria-label="Проекты">
      <div className={styles.brand}><span className={styles.brandMark}><Check size={20} /></span><span>Local Task Tracker</span></div>
      <div className={styles.navHeader}><span>Мои проекты</span><span className={styles.count}>{projects.data?.projects.length ?? 0}</span></div>
      <nav className={styles.projectList} aria-label="Список проектов">
        {projects.data?.projects.map(project => <button type="button" key={project.project_id}
          className={`${styles.projectButton} ${project.project_id === projectId ? styles.selected : ''}`}
          aria-label={project.name} aria-current={project.project_id === projectId ? 'page' : undefined}
          disabled={writing} onClick={() => selectProject(project.project_id)}>
          {project.project_id === projects.data.personal_project_id ? <Home size={17} /> : <Folder size={17} />}
          <span>{project.name}</span>
          {project.availability !== 'available' && <span className={styles.unavailableMark} aria-label="Недоступен для записи">!</span>}
        </button>)}
      </nav>
      <button id="connect-project-button" type="button" className={styles.connectButton} disabled={writing || projects.isPending} onClick={() => setConnectOpen(true)}><FolderPlus size={17} />Подключить проект</button>
      <button type="button" className={styles.connectButton} disabled={writing} onClick={() => setAgentOpen(true)}><Settings size={17} />Настройки агента</button>
      <div className={styles.sidebarFooter}><span className={styles.localDot} />На вашем устройстве</div>
    </aside>
    <main className={styles.main}>
      <header className={styles.header}>
        <div><p className={styles.eyebrow}>ПРОЕКТ</p><h1>{selected?.name ?? 'Ваши задачи'}</h1></div>
        <button id="refresh-tasks-button" type="button" className={styles.iconButton} aria-label="Обновить задачи" title="Обновить задачи" disabled={writing || projects.isFetching || tasks.isFetching} onClick={() => { changeStatus.reset(); void refresh(); }}><RefreshCw size={18} className={projects.isFetching || tasks.isFetching ? styles.spinning : ''} /></button>
      </header>
      <p className={styles.subtitle}>Запишите следующий шаг. Остальное можно добавить позже.</p>
      {projects.isPending && <p role="status" className={styles.loading}>Открываем локальные проекты…</p>}
      {projects.error && <ErrorMessage error={projects.error} retry={() => void refresh()} />}
      {selected && <>
        {selected.availability !== 'available' && <div className={styles.warning} role="status">{selected.availability === 'read_only' ? 'Папка проекта доступна только для чтения.' : 'Нет доступа к папке проекта. Проверьте подключение диска и обновите список.'}</div>}
        <form onSubmit={submit} className={styles.quickAdd} aria-label="Создание задачи">
          <Plus size={20} aria-hidden="true" />
          <input id="task-title" ref={titleRef} aria-label="Название задачи" placeholder="Что нужно сделать?" aria-invalid={titleTooLong} aria-describedby={titleTooLong ? "title-error" : undefined} value={title} disabled={writing || !canWrite} onChange={event => { setDrafts(previous => ({ ...previous, [projectId]: event.target.value })); create.reset(); }} onKeyDown={event => { if (event.key === 'Escape') { setDrafts(previous => ({ ...previous, [projectId]: '' })); create.reset(); titleRef.current?.blur(); } }} />
          <button id="create-task-button" type="submit" disabled={!title.trim() || titleTooLong || writing || !canWrite}>{create.isPending ? 'Сохраняем…' : 'Добавить задачу'}</button>
        </form>
        {titleTooLong && <p id="title-error" role="alert" className={styles.fieldError}>Название не должно превышать 300 символов.</p>}
        {create.error && <ErrorMessage error={create.error} />}
        {changeStatus.error && <ErrorMessage error={changeStatus.error} retry={() => { changeStatus.reset(); void refresh(); }} />}
        {tasks.error && <ErrorMessage error={tasks.error} retry={() => void refresh()} />}
        <p className={styles.notice} id="operation-result" role="status" aria-live="polite">{notice || ' '}</p>
        <section aria-labelledby="active-heading" className={styles.taskSection}>
          <div className={styles.sectionHeading}><h2 id="active-heading">Нужно сделать</h2><span className={styles.count}>{active.length}</span></div>
          {tasks.isPending ? <p role="status" className={styles.loading}>Загружаем задачи…</p> : active.length === 0 && !tasks.error ? <div className={styles.empty}><div className={styles.emptyIcon}><Check size={25} /></div><h3>{completed.length ? 'Все задачи завершены' : 'Пока нет задач'}</h3><p>{completed.length ? 'Добавьте следующий шаг, когда будете готовы.' : 'Добавьте первую задачу в строке выше.'}</p></div> : <ul className={styles.tasks} aria-label="Открытые задачи">{active.map(view => <TaskRow key={view.task.id} view={view} disabled={writing || !canWrite} onToggle={toggle} />)}</ul>}
        </section>
        <Collapsible.Root open={completedOpen} onOpenChange={setCompletedOpen} className={styles.completed}>
          <Collapsible.Trigger className={styles.completedTrigger}><ChevronDown size={16} className={completedOpen ? '' : styles.chevronClosed} />Завершённые ({completed.length})</Collapsible.Trigger>
          <Collapsible.Content><ul className={styles.tasks} aria-label="Завершённые задачи">{completed.map(view => <TaskRow key={view.task.id} view={view} disabled={writing || !canWrite} onToggle={toggle} />)}</ul>{completed.length === 0 && <p className={styles.completedEmpty}>Завершённые задачи появятся здесь.</p>}</Collapsible.Content>
        </Collapsible.Root>
        {tasks.hasNextPage && <button type="button" className={styles.secondary} disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? 'Загружаем…' : 'Загрузить ещё задачи'}</button>}
        {diagnostics.length > 0 && <details className={styles.warning}><summary>Проблемы файлов ({diagnostics.length})</summary><p>Доступные задачи показаны; файлы с ошибками не изменяются.</p><ul className={styles.diagnostics}>{diagnostics.map(item => <li key={`${item.path}:${item.code}:${item.message}`}><code>{item.path}</code><p>{item.message}</p></li>)}</ul></details>}
        <footer className={styles.projectFooter}><Folder size={14} /><span title={selected.canonical_path}>{selected.canonical_path}</span><span className={styles.shortcut}>Ctrl + N — новая задача</span></footer>
      </>}
    </main>
    <AgentSettingsDialog open={agentOpen} onOpenChange={setAgentOpen} projects={projects.data?.projects ?? []} />
    <ConnectProjectDialog open={connectOpen} onOpenChange={setConnectOpen} onConnected={project => {
      queryClient.setQueryData<ProjectsListResult>(['projects'], previous => previous ? { ...previous, projects: [...previous.projects.filter(item => item.project_id !== project.project_id), project] } : undefined);
      selectProject(project.project_id);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    }} />
  </div>;
}

function TaskRow({ view, disabled, onToggle }: { view: TaskView; disabled: boolean; onToggle: (view: TaskView) => void }) {
  const done = ['done', 'canceled'].includes(view.task.status);
  return <li className={`${styles.taskRow} ${done ? styles.taskDone : ''}`} data-task-id={view.task.id}>
    <input type="checkbox" checked={done} disabled={disabled} onChange={() => onToggle(view)} aria-label={`${done ? 'Вернуть в работу' : 'Завершить'}: ${view.task.title}`} />
    <span className={styles.taskTitle}>{view.task.title}</span>
    {view.task.status === 'doing' && <span className={styles.status}>В работе</span>}
    {view.task.status === 'waiting' && <span className={styles.status}>Ожидание</span>}
    {view.task.status === 'canceled' && <span className={styles.status}>Отменено</span>}
  </li>;
}

function ConnectProjectDialog({ open, onOpenChange, onConnected }: { open: boolean; onOpenChange: (open: boolean) => void; onConnected: (project: ProjectView) => void }) {
  const [path, setPath] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [pickerError, setPickerError] = useState<ApiError | null>(null);
  const attempt = useRef<{ path: string; requestId: string } | null>(null);
  const connect = useMutation({ mutationFn: ({ path, requestId }: { path: string; requestId: string }) => connectProject(path, requestId), onSuccess: project => { onConnected(project); onOpenChange(false); setPath(''); attempt.current = null; } });
  const busy = connect.isPending || choosing;
  async function choose() {
    setChoosing(true); setPickerError(null);
    try { const chosen = await chooseProjectFolder(); if (chosen) { setPath(chosen); connect.reset(); } }
    catch (error) { setPickerError(normalizeError(error)); }
    finally { setChoosing(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!path.trim() || busy) return;
    const chosen = path.trim();
    if (attempt.current?.path !== chosen) attempt.current = { path: chosen, requestId: crypto.randomUUID() };
    connect.mutate(attempt.current);
  }
  return <Dialog.Root open={open} onOpenChange={next => { if (!busy) { onOpenChange(next); connect.reset(); setPickerError(null); } }}>
    <Dialog.Portal><Dialog.Overlay className={styles.overlay} /><Dialog.Content className={styles.dialog}>
      <Dialog.Title className={styles.dialogTitle}>Подключить проект</Dialog.Title>
      <Dialog.Description className={styles.dialogDescription}>Выберите существующую папку. Задачи проекта будут храниться внутри неё в папке .tasks.</Dialog.Description>
      <Dialog.Close asChild><button type="button" className={styles.closeButton} aria-label="Закрыть окно подключения" disabled={busy}><X size={18} /></button></Dialog.Close>
      <form onSubmit={submit}>
        <label htmlFor="project-path">Папка проекта</label>
        <div className={styles.pathField}><input id="project-path" placeholder="/home/user/projects/my-project" value={path} disabled={busy} onChange={event => { setPath(event.target.value); connect.reset(); }} /><button type="button" className={styles.secondary} disabled={busy} onClick={() => void choose()}>{choosing ? 'Выбираем…' : 'Выбрать папку…'}</button></div>
        {connect.error && <ErrorMessage error={connect.error} />}{pickerError && <ErrorMessage error={pickerError} />}
        <div className={styles.dialogActions}><Dialog.Close asChild><button type="button" className={styles.secondary} disabled={busy}>Отмена</button></Dialog.Close><button type="submit" className={styles.primary} disabled={!path.trim() || busy}>{connect.isPending ? 'Подключаем…' : 'Подключить'}</button></div>
      </form>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;
}
