import { invoke, isTauri } from '@tauri-apps/api/core';
import type { ApiError, ProjectsListResult, ProjectView, TasksListResult, TaskView } from '../../../packages/contracts';

export type { ApiError, ProjectView, TaskView } from '../../../packages/contracts';
export const isDesktop = isTauri();

export function normalizeError(cause: unknown): ApiError {
  if (cause && typeof cause === 'object' && 'code' in cause && 'message' in cause) return cause as ApiError;
  return { code: 'INTEGRATION_UNAVAILABLE', message: cause instanceof Error ? cause.message : String(cause), field_errors: {}, retryable: true, request_id: null, current: null };
}

async function request<T>(method: string, params: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>('tracker_request', { method, params }); }
  catch (error) { throw normalizeError(error); }
}

export async function bootstrap(): Promise<ProjectsListResult> {
  try { return await invoke<ProjectsListResult>('tracker_bootstrap'); }
  catch (error) { throw normalizeError(error); }
}

export function connectProject(path: string, requestId: string): Promise<ProjectView> {
  return request('projects.connect', { path, request_id: requestId });
}
export function chooseProjectFolder(): Promise<string | null> { return invoke('choose_project_folder'); }
export function listTasks(projectId: string, cursor?: string): Promise<TasksListResult> {
  return request('tasks.list', { project_id: projectId, include_done: true, limit: 100, ...(cursor ? { cursor } : {}) });
}
export function createTask(projectId: string, title: string, requestId: string): Promise<TaskView> {
  return request('tasks.create', { project_id: projectId, title, request_id: requestId });
}
export function updateTask(view: TaskView, done: boolean, requestId: string): Promise<TaskView> {
  return request('tasks.update', { project_id: view.task.project_id, task_id: view.task.id, expected_etag: view.etag, patch: { status: done ? 'done' : 'todo' }, request_id: requestId });
}
