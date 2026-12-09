#!/usr/bin/env python3
"""Read-only evidence for the legacy JSON → SQLite migration (no service control)."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path, hashes=None):
    raw = path.read_bytes()
    if hashes is not None:
        hashes[str(path)] = hashlib.sha256(raw).hexdigest()
    return json.loads(raw)


def normalized_task(task):
    task = dict(task)
    if task["schema_version"] == 1:
        require("parent_task_id" not in task, "Invalid v1 task parent field")
        task.update(schema_version=2, parent_task_id=None)
    require(task["schema_version"] == 2, "Unsupported task schema")
    for field in ("parent_task_id", "planned_on", "due", "source", "completed_at", "deleted_at"):
        task.setdefault(field, None)
    return task


def unchanged(snapshot):
    for name, expected in snapshot["files"].items():
        require(hashlib.sha256(Path(name).read_bytes()).hexdigest() == expected,
                f"Original file changed: {name}")


def before(data_dir, destination):
    require(not (data_dir / "active-database.json").exists(),
            "Active database already exists; capture must precede migration")
    snapshot = {"format": 1, "data_dir": str(data_dir), "files": {}, "projects": []}
    registry = read_json(data_dir / "registry.json", snapshot["files"])
    snapshot["registry"] = registry
    seen = set()
    for entry in registry["projects"]:
        project_id = entry["project_id"]
        require(project_id not in seen, "Duplicate registry project")
        seen.add(project_id)
        folder = Path(entry["canonical_path"])
        require(folder.is_absolute(), "Registry project path must be absolute")
        record = {"entry": entry, "project": None, "tasks": {}, "order": None}
        snapshot["projects"].append(record)
        try:
            folder.stat()
        except FileNotFoundError:
            continue  # Migration retains missing folders as pending imports.
        project = read_json(folder / ".tasks/project.json", snapshot["files"])
        require(project["id"] == project_id, "Manifest/registry ID mismatch")
        project.setdefault("archived_at", None)
        record["project"] = project
        for path in sorted((folder / ".tasks/tasks").iterdir()):
            if path.suffix != ".json":
                continue
            task = normalized_task(read_json(path, snapshot["files"]))
            require(task["project_id"] == project_id and task["id"] == path.stem,
                    "Task ID/project/path mismatch")
            record["tasks"][task["id"]] = task
        order_path = folder / ".tasks/task-order.json"
        if order_path.exists():
            order = read_json(order_path, snapshot["files"])
            require(order["project_id"] == project_id, "Order project ID mismatch")
            record["order"] = order["task_ids"]
    unchanged(snapshot)
    # Snapshot contains task text: keep it private, outside project/user storage.
    require(destination.is_absolute() and destination.parent.resolve().is_relative_to(Path("/tmp")),
            "Snapshot must be an absolute path under /tmp")
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(snapshot, handle, ensure_ascii=False)
        handle.flush()
        os.fsync(handle.fileno())
    return counts(snapshot)


def counts(snapshot):
    return {"projects": len(snapshot["projects"]),
            "tasks": sum(len(p["tasks"]) for p in snapshot["projects"]),
            "pending_projects": sum(p["project"] is None for p in snapshot["projects"]),
            "original_files": len(snapshot["files"])}


def verify(data_dir, source):
    require(stat.S_IMODE(source.stat().st_mode) & 0o077 == 0, "Snapshot must be private (mode 0600)")
    snapshot = read_json(source)
    require(snapshot["format"] == 1 and snapshot["data_dir"] == str(data_dir),
            "Snapshot format/data directory mismatch")
    unchanged(snapshot)
    locator = read_json(data_dir / "active-database.json")
    database = Path(locator["path"])
    require(database.is_absolute(), "Database path must be absolute")
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("BEGIN")
        require(conn.execute("PRAGMA quick_check").fetchall() == [("ok",)], "SQLite integrity check failed")
        metadata = dict(conn.execute("SELECT key,value FROM metadata"))
        require(metadata["database_id"] == locator["database_id"], "Database identity mismatch")
        require(metadata["personal_project_id"] == snapshot["registry"]["personal_project_id"],
                "Personal project identity changed")
        projects = {row[0]: row[1:] for row in conn.execute("SELECT id,json,path,connected_at FROM projects")}
        tasks = {(p, t): normalized_task(json.loads(raw))
                 for p, t, raw in conn.execute("SELECT project_id,id,json FROM tasks")}
        orders = {p: json.loads(raw) for p, raw in conn.execute("SELECT project_id,ids FROM orders")}
        pending = {row[0] for row in conn.execute("SELECT project_id FROM pending_imports")}
        require(set(projects) == {p["entry"]["project_id"] for p in snapshot["projects"]},
                "Project IDs changed")
        expected_tasks, expected_orders, expected_pending = {}, {}, set()
        for saved in snapshot["projects"]:
            entry = saved["entry"]
            project_id = entry["project_id"]
            raw, path, connected = projects[project_id]
            actual = json.loads(raw)
            allowed_paths = {entry["canonical_path"]}
            if project_id == metadata["personal_project_id"]:
                allowed_paths.add("")
            require(path in allowed_paths and connected == entry["connected_at"],
                    f"Project location/connection changed: {project_id}")
            if saved["project"] is None:
                expected_pending.add(project_id)
                require(actual["id"] == project_id and actual["name"] == entry["last_known_name"]
                        and actual["created_at"] == entry["connected_at"]
                        and actual["updated_at"] == entry["connected_at"],
                        f"Pending project metadata lost: {project_id}")
            else:
                require(actual == saved["project"], f"Project fields changed: {project_id}")
            expected_tasks.update({(project_id, tid): task for tid, task in saved["tasks"].items()})
            if saved["order"] is not None:
                expected_orders[project_id] = saved["order"]
        require(tasks == expected_tasks, "Task IDs or fields changed")
        require(orders == expected_orders, "Task order changed")
        require(pending == expected_pending, "Pending project records changed")
    unchanged(snapshot)
    return counts(snapshot)


def main():
    parser = argparse.ArgumentParser(description=__doc__,
        epilog="Capture before migration with the service stopped; verify after launch before editing tasks. "
               "Only the new private /tmp snapshot is written. Reports contain counts, not task text.")
    parser.add_argument("action", choices=("before", "verify"))
    parser.add_argument("--data-dir", required=True, type=Path, help="Existing tracker data directory")
    parser.add_argument("--snapshot", required=True, type=Path, help="Private /tmp JSON snapshot (new file for before)")
    args = parser.parse_args()
    try:
        result = {"action": args.action, "ok": True,
                  **globals()[args.action](args.data_dir.resolve(strict=True), args.snapshot)}
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as error:
        print(f"Migration audit failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
