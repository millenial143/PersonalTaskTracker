import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, Folder, Home } from 'lucide-react';
import type { ProjectView } from './bridge';
import { projectParents } from './hierarchy';
import styles from './App.module.css';

export function ProjectTree({ projects, personalId, selectedId, disabled, onSelect }: {
  projects: ProjectView[]; personalId?: string | null; selectedId: string; disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const parents = useMemo(() => projectParents(projects, personalId), [projects, personalId]);
  const children = useMemo(() => {
    const groups = new Map<string | null, ProjectView[]>();
    for (const project of projects) {
      const parent = parents.get(project.project_id) ?? null;
      const group = groups.get(parent);
      if (group) group.push(project); else groups.set(parent, [project]);
    }
    return groups;
  }, [projects, parents]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const ancestorKey = useMemo(() => {
    const ancestors: string[] = [];
    let next = parents.get(selectedId);
    while (next) { ancestors.push(next); next = parents.get(next); }
    return JSON.stringify(ancestors);
  }, [parents, selectedId]);
  useEffect(() => {
    // Reveal a newly selected/connected child. Later manual collapse stays in effect
    // until selection or its ancestor chain changes, not merely a data refresh.
    const ancestors = JSON.parse(ancestorKey) as string[];
    if (ancestors.length) setExpanded(previous => new Set([...previous, ...ancestors]));
  }, [selectedId, ancestorKey]);
  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  return <ul className={styles.treeList}>{(children.get(null) ?? []).map(project =>
    <ProjectNode key={project.project_id} project={project} children={children} personalId={personalId}
      selectedId={selectedId} disabled={disabled} onSelect={onSelect} expanded={expanded} onToggle={toggle} />)}</ul>;
}

type NodeProps = {
  project: ProjectView; children: Map<string | null, ProjectView[]>; personalId?: string | null;
  selectedId: string; disabled: boolean; onSelect: (id: string) => void;
  expanded: Set<string>; onToggle: (id: string) => void;
};
function ProjectNode(props: NodeProps) {
  const { project, children, personalId, selectedId, disabled, onSelect, expanded, onToggle } = props;
  const nested = children.get(project.project_id) ?? [];
  const open = expanded.has(project.project_id);
  return <li>
    <div className={styles.treeProjectRow}>
      {nested.length > 0 ? <button type="button" className={styles.treeToggle} aria-expanded={open} aria-label={`${open ? 'Свернуть' : 'Развернуть'} проект: ${project.name}`} onClick={() => onToggle(project.project_id)}><ChevronDown size={14} className={open ? '' : styles.chevronClosed} /></button> : <span className={styles.treeSpacer} />}
      <button type="button" className={`${styles.projectButton} ${project.project_id === selectedId ? styles.selected : ''}`}
        aria-label={project.name} aria-current={project.project_id === selectedId ? 'page' : undefined}
        disabled={disabled} onClick={() => onSelect(project.project_id)}>
        {project.project_id === personalId ? <Home size={17} /> : <Folder size={17} />}<span>{project.name}</span>
        {project.availability !== 'available' && <span className={styles.unavailableMark} aria-label="Недоступен для записи">!</span>}
      </button>
    </div>
    {open && nested.length > 0 && <div className={styles.treeBranch}>
      <ul className={styles.treeList}>{nested.map(child => <ProjectNode key={child.project_id} {...props} project={child} />)}</ul>
    </div>}
  </li>;
}
