use super::*;

fn fixture() -> (tempfile::TempDir, Store, Value) {
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path()).unwrap();
    let project = store.request("projects.list", json!({})).unwrap()["personal_project_id"].clone();
    (root, store, project)
}

fn create(store: &Store, project: &Value, title: &str, date: &str, extensions: Value) -> Value {
    store
        .request(
            "tasks.create",
            json!({
                "project_id": project, "title": title, "planned_on": date,
                "extensions": extensions, "request_id": Uuid::new_v4()
            }),
        )
        .unwrap()
}

fn dashboard(store: &Store, view: &str, cursor: Value, limit: u32) -> Value {
    store
        .request(
            "dashboard.get",
            json!({
                "view": view, "date": "2026-12-01", "timezone": "Asia/Yekaterinburg",
                "cursor": cursor, "limit": limit
            }),
        )
        .unwrap()
}

fn rows(result: &Value) -> Vec<Value> {
    result["sections"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|section| section["tasks"].as_array().unwrap().iter().cloned())
        .collect()
}

#[test]
fn inactive_tasks_do_not_consume_dashboard_pages_or_counts() {
    for (view, date) in [("today", "2026-12-01"), ("upcoming", "2026-12-02")] {
        let (_root, store, project) = fixture();
        for number in 0..3 {
            create(
                &store,
                &project,
                &format!("Deferred {number}"),
                date,
                json!({"ltt.inactive": true}),
            );
        }
        let absent = create(&store, &project, "Active absent", date, json!({}));
        let explicit = create(
            &store,
            &project,
            "Active false",
            date,
            json!({"ltt.inactive": false}),
        );
        let first = dashboard(&store, view, Value::Null, 1);
        assert_eq!(first["total"], 2);
        assert_eq!(rows(&first).len(), 1);
        assert_eq!(first["sections"][0]["count"], 2);
        assert!(first["next_cursor"].is_string());
        let second = dashboard(&store, view, first["next_cursor"].clone(), 1);
        assert_eq!(second["total"], 2);
        assert_eq!(rows(&second).len(), 1);
        assert!(second["next_cursor"].is_null());
        let mut actual = vec![
            rows(&first)[0]["task"]["id"].clone(),
            rows(&second)[0]["task"]["id"].clone(),
        ];
        actual.sort_by_key(Value::to_string);
        let mut expected = vec![absent["task"]["id"].clone(), explicit["task"]["id"].clone()];
        expected.sort_by_key(Value::to_string);
        assert_eq!(actual, expected);
    }
}

#[test]
fn inactive_tasks_remain_discoverable_and_can_be_reactivated() {
    let (_root, store, project) = fixture();
    let task = create(
        &store,
        &project,
        "Deferred",
        "2026-12-01",
        json!({"ltt.inactive": true, "custom": "keep"}),
    );
    let listed = store
        .request("tasks.list", json!({"project_id": project}))
        .unwrap();
    assert_eq!(listed["tasks"][0]["task"]["id"], task["task"]["id"]);
    let all = dashboard(&store, "all", Value::Null, 10);
    assert_eq!(all["total"], 1);
    assert_eq!(rows(&all)[0]["task"]["extensions"]["ltt.inactive"], true);
    assert_eq!(dashboard(&store, "today", Value::Null, 10)["total"], 0);

    let saved = store
        .request(
            "tasks.update",
            json!({
                "project_id": project, "task_id": task["task"]["id"],
                "expected_etag": task["etag"], "request_id": Uuid::new_v4(),
                "patch": {"extensions": {"ltt.inactive": false, "custom": "keep"}}
            }),
        )
        .unwrap();
    assert_eq!(saved["task"]["status"], "todo");
    assert_eq!(saved["task"]["extensions"]["custom"], "keep");
    let today = dashboard(&store, "today", Value::Null, 10);
    assert_eq!(today["total"], 1);
    assert_eq!(rows(&today)[0]["task"]["id"], task["task"]["id"]);
}

#[test]
fn only_boolean_true_defers_a_task() {
    let (_root, store, project) = fixture();
    create(
        &store,
        &project,
        "Ordinary extension value",
        "2026-12-01",
        json!({"ltt.inactive": "true"}),
    );
    assert_eq!(dashboard(&store, "today", Value::Null, 10)["total"], 1);
}
