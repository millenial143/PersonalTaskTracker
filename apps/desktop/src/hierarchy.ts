import type { ProjectView, TaskView } from './bridge';

/** Only already connected canonical paths participate; no filesystem scanning. */
export function projectParents(projects: ProjectView[], personalId?: string | null): Map<string, string | null> {
  const paths = new Map(projects.map(p => [p.project_id, p.canonical_path.replace(/\/+$/, '') || '/']));
  const parents = new Map<string, string | null>(projects.map(project => {
    const path = paths.get(project.project_id)!;
    const candidates = projects.filter(parent => {
      if (project.project_id === personalId || parent.project_id === personalId || parent.project_id === project.project_id) return false;
      const parentPath = paths.get(parent.project_id)!;
      return Boolean(project.canonical_path && parent.canonical_path) && path !== parentPath && path.startsWith(parentPath === '/' ? '/' : `${parentPath}/`);
    });
    candidates.sort((a, b) => paths.get(b.project_id)!.length - paths.get(a.project_id)!.length);
    const portable = project.parent_project_id;
    const fallback = !project.canonical_path && portable && portable !== project.project_id && projects.some(p => p.project_id === portable) ? portable : null;
    return [project.project_id, candidates[0]?.project_id ?? fallback];
  }));
  // Mixed portable and filesystem relationships must never form a UI cycle.
  for (const id of parents.keys()) {
    const seen = new Set([id]);
    let next = parents.get(id);
    while (next) {
      if (seen.has(next)) { parents.set(id, null); break; }
      seen.add(next); next = parents.get(next);
    }
  }
  if (personalId) parents.set(personalId, null);
  return parents;
}

export function descendantIds(views: TaskView[], parentId: string): Set<string> {
  const children = new Map<string, TaskView[]>();
  for (const view of views) {
    const parent = view.task.parent_task_id;
    if (!parent) continue;
    const group = children.get(parent);
    if (group) group.push(view); else children.set(parent, [view]);
  }
  const found = new Set<string>([parentId]);
  const queue = [parentId];
  while (queue.length) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (!found.has(child.task.id)) { found.add(child.task.id); queue.push(child.task.id); }
    }
  }
  return found;
}
