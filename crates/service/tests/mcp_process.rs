//! Real official-SDK client -> stdio subprocess -> authenticated local service.
//! Set LTT_MCP_TEST_APP to an absolute AppImage path to exercise the package.
use ltt_service::{ensure_service, get_status, stop_service, tracker_request};
use rmcp::{
    RoleClient, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig, Implementation,
        ProtocolVersion,
    },
    service::RunningService,
    transport::TokioChildProcess,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Client = RunningService<RoleClient, ClientConfig>;
struct Fixture {
    root: tempfile::TempDir,
    _data_root: tempfile::TempDir,
    data: PathBuf,
    app: PathBuf,
    project: Value,
    other: Value,
    personal: Value,
}
impl Fixture {
    fn new() -> Self {
        let root = match std::env::var_os("LTT_MCP_TEST_PROJECT_BASE") {
            Some(base) => tempfile::tempdir_in(base).unwrap(),
            None => tempfile::tempdir().unwrap(),
        };
        let data_root = tempfile::tempdir().unwrap();
        let data = data_root.path().join("данные MCP с пробелами");
        let app = std::env::var_os("LTT_MCP_TEST_APP")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_ltt")));
        ensure_service(&app, &data).unwrap();
        let personal =
            tracker_request(&data, "projects.list", json!({})).unwrap()["personal_project_id"]
                .clone();
        let project = connect(&data, &root.path().join("Проект агента"));
        let other = connect(&data, &root.path().join("Другой проект"));
        Self {
            root,
            _data_root: data_root,
            data,
            app,
            project,
            other,
            personal,
        }
    }
    fn owner(&self, method: &str, params: Value) -> Value {
        tracker_request(&self.data, method, params).unwrap()
    }
    fn profile(&self, projects: Vec<Value>, write: bool, context: bool) -> Value {
        self.owner("access.create", json!({"request_id":Uuid::new_v4(),"name":"MCP test","project_ids":projects,"write":write,"project_context":context}))
    }
    fn stop(&self) {
        stop_service(&self.data).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while get_status(&self.data).is_ok() {
            assert!(Instant::now() < deadline, "service failed to stop");
            thread::sleep(Duration::from_millis(10));
        }
    }
    async fn client(&self, profile: &Value, version: ProtocolVersion) -> (Client, u32) {
        let mut command = tokio::process::Command::new(&self.app);
        command
            .arg("--ltt-cli")
            .arg("mcp")
            .arg("--data-dir")
            .arg(&self.data)
            .arg("--profile")
            .arg(profile["profile"]["id"].as_str().unwrap());
        let transport = TokioChildProcess::new(command).unwrap();
        let pid = transport.id().unwrap();
        let config = ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new("ltt-acceptance", "1"),
        )
        .with_protocol_version(version);
        let client = tokio::time::timeout(Duration::from_secs(20), config.serve(transport))
            .await
            .unwrap()
            .unwrap();
        (client, pid)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = stop_service(&self.data);
    }
}
fn connect(data: &Path, path: &Path) -> Value {
    fs::create_dir(path).unwrap();
    tracker_request(
        data,
        "projects.connect",
        json!({"request_id":Uuid::new_v4(),"path":path}),
    )
    .unwrap()["project_id"]
        .clone()
}
async fn call(client: &Client, name: &'static str, params: Value) -> CallToolResult {
    tokio::time::timeout(
        Duration::from_secs(20),
        client.call_tool(
            CallToolRequestParams::new(name).with_arguments(params.as_object().unwrap().clone()),
        ),
    )
    .await
    .unwrap()
    .unwrap()
}
fn success(result: CallToolResult) -> Value {
    assert_eq!(result.is_error, Some(false), "{result:?}");
    assert!(!result.content.is_empty());
    result.structured_content.expect("structured result")
}
fn denied(result: CallToolResult) -> Value {
    assert_eq!(result.is_error, Some(true), "{result:?}");
    let value = result.structured_content.expect("structured error");
    assert_eq!(value["code"], "ACCESS_DENIED");
    value
}
fn mutation(task: &Value) -> Value {
    json!({"request_id":Uuid::new_v4(),"project_id":task["task"]["project_id"],"task_id":task["task"]["id"],"expected_etag":task["etag"]})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sdk_stdio_full_task_lifecycle_filters_and_restart() {
    let f = Fixture::new();
    let profile = f.profile(vec![f.project.clone(), f.other.clone()], true, true);
    f.stop(); // No GUI or running service: the bridge must bootstrap it.
    let (client, pid) = f.client(&profile, ProtocolVersion::V_2025_11_25).await;
    assert_eq!(
        client.peer_info().unwrap().protocol_version,
        ProtocolVersion::V_2025_11_25
    );
    let tools = client.list_all_tools().await.unwrap();
    assert_eq!(tools.len(), 10);
    assert!(tools.iter().all(|t| t.name.starts_with("ltt_")));
    let create = json!({"request_id":Uuid::new_v4(),"project_id":f.project,"title":"Подготовить релиз ✓","planned_on":"2026-11-30","tags":["Релиз"]});
    let task = success(call(&client, "ltt_create_task", create.clone()).await);
    assert_eq!(
        success(call(&client, "ltt_create_task", create).await),
        task
    );
    let mut update = mutation(&task);
    update["patch"] = json!({"description":"Подробности","priority":"high","status":"doing","due":{"kind":"date","date":"2026-12-05"},"checklist":[{"id":Uuid::new_v4(),"text":"Проверить","done":false}],"extensions":{"test":true}});
    let changed = success(call(&client, "ltt_update_task", update).await);
    assert_eq!(changed["task"]["priority"], "high");
    assert_eq!(changed["task"]["description"], "Подробности");
    let found = success(call(&client,"ltt_list_tasks",json!({"project_ids":[f.project],"query":"РЕЛИЗ","statuses":["doing"],"priorities":["high"],"tags":["релиз"]})).await);
    assert_eq!(found["tasks"].as_array().unwrap().len(), 1);
    let mut finish = mutation(&changed);
    finish["patch"] = json!({"status":"done","planned_on":null,"due":null});
    let done = success(call(&client, "ltt_update_task", finish).await);
    assert!(done["task"]["due"].is_null());
    assert!(done["task"]["planned_on"].is_null());
    assert!(done["task"]["completed_at"].is_string());
    let deleted = success(call(&client, "ltt_delete_task", mutation(&done)).await);
    assert!(deleted["task"]["deleted_at"].is_string());
    let list = success(
        call(
            &client,
            "ltt_list_tasks",
            json!({"project_id":f.project,"include_done":true}),
        )
        .await,
    );
    assert!(list["tasks"].as_array().unwrap().is_empty());
    let restored = success(call(&client, "ltt_restore_task", mutation(&deleted)).await);
    assert!(restored["task"]["deleted_at"].is_null());
    let mut copy = mutation(&restored);
    copy["target_project_id"] = f.other.clone();
    let copied = success(call(&client, "ltt_copy_task", copy.clone()).await);
    assert_ne!(copied["task"]["id"], restored["task"]["id"]);
    assert_eq!(copied["task"]["project_id"], f.other);
    assert_eq!(success(call(&client, "ltt_copy_task", copy).await), copied);
    let service_pid = get_status(&f.data).unwrap().service_pid;
    client.cancel().await.unwrap();
    // SDK closes stdin and waits for bridge exit; the detached writer survives.
    assert!(!Path::new(&format!("/proc/{pid}")).exists());
    assert_eq!(get_status(&f.data).unwrap().service_pid, service_pid);
    let saved = f.owner(
        "tasks.get",
        json!({"project_id":f.project,"task_id":done["task"]["id"]}),
    );
    assert_eq!(saved["task"], restored["task"]);
    f.stop();
    let (restarted, _) = f.client(&profile, ProtocolVersion::V_2026_07_28).await;
    let saved = success(
        call(
            &restarted,
            "ltt_get_task",
            json!({"project_id":f.other,"task_id":copied["task"]["id"]}),
        )
        .await,
    );
    assert_eq!(saved["task"], copied["task"]);
    restarted.cancel().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sdk_scope_readonly_conflict_redaction_and_live_revoke() {
    let f = Fixture::new();
    let profile = f.profile(vec![f.project.clone()], true, false);
    let readonly = f.profile(vec![f.project.clone()], false, false);
    let personal_task = f.owner("tasks.create",json!({"request_id":Uuid::new_v4(),"project_id":f.personal,"title":"PRIVATE PERSONAL SENTINEL"}));
    let (client, _) = f.client(&profile, ProtocolVersion::V_2026_07_28).await;
    let (reader, _) = f.client(&readonly, ProtocolVersion::V_2025_11_25).await;
    let projects = success(call(&client, "ltt_list_projects", json!({})).await);
    assert_eq!(projects["projects"].as_array().unwrap().len(), 1);
    let serialized = projects.to_string();
    assert!(!serialized.contains(f.personal.as_str().unwrap()));
    assert!(!serialized.contains(f.root.path().to_str().unwrap()));
    for denied_id in [f.personal.clone(), f.other.clone(), json!(Uuid::new_v4())] {
        let err = denied(call(&client, "ltt_get_project", json!({"project_id":denied_id})).await);
        assert!(!err.to_string().contains(f.personal.as_str().unwrap()));
    }
    denied(
        call(
            &client,
            "ltt_get_task",
            json!({"project_id":f.personal,"task_id":personal_task["task"]["id"]}),
        )
        .await,
    );
    denied(
        call(
            &reader,
            "ltt_create_task",
            json!({"request_id":Uuid::new_v4(),"project_id":f.project,"title":"must not save"}),
        )
        .await,
    );
    let create = json!({"request_id":Uuid::new_v4(),"project_id":f.project,"title":"visible","planned_on":"2026-11-30","extensions":{"diagnostics":["x",null,3],"canonical_path":"literal user data"}});
    let task = success(call(&client, "ltt_create_task", create.clone()).await);
    assert_eq!(task["task"]["extensions"], create["extensions"]);
    for method in ["ltt_delete_task", "ltt_restore_task"] {
        denied(call(&reader, method, mutation(&task)).await);
    }
    let mut denied_update = mutation(&task);
    denied_update["patch"] = json!({"title":"read-only must not write"});
    denied(call(&reader, "ltt_update_task", denied_update).await);
    let mut denied_copy = mutation(&task);
    denied_copy["target_project_id"] = f.project.clone();
    denied(call(&reader, "ltt_copy_task", denied_copy).await);
    assert!(
        client
            .call_tool(
                CallToolRequestParams::new("access.create").with_arguments(serde_json::Map::new())
            )
            .await
            .is_err()
    );
    let mut update = mutation(&task);
    update["patch"] = json!({"title":"owner changed"});
    f.owner("tasks.update", update);
    let mut stale = mutation(&task);
    stale["patch"] = json!({"title":"stale MCP"});
    let conflict = call(&client, "ltt_update_task", stale).await;
    assert_eq!(conflict.is_error, Some(true));
    let conflict = conflict.structured_content.unwrap();
    assert_eq!(conflict["code"], "CONFLICT");
    assert!(
        !conflict
            .to_string()
            .contains(f.root.path().to_str().unwrap())
    );
    let dashboard = success(
        call(
            &client,
            "ltt_get_dashboard",
            json!({"date":"2026-11-30","timezone":"Asia/Yekaterinburg"}),
        )
        .await,
    );
    assert!(!dashboard.to_string().contains("PRIVATE PERSONAL SENTINEL"));
    assert!(!dashboard.to_string().contains(f.personal.as_str().unwrap()));
    assert!(dashboard.to_string().contains("owner changed"));
    f.owner("access.revoke",json!({"request_id":Uuid::new_v4(),"profile_id":profile["profile"]["id"],"expected_etag":profile["etag"]}));
    // Same MCP connection and same request ID: a stored receipt cannot bypass revoke.
    denied(call(&client, "ltt_create_task", create).await);
    denied(call(&client, "ltt_list_projects", json!({})).await);
    client.cancel().await.unwrap();
    reader.cancel().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sdk_two_clients_bootstrap_one_writer_and_isolate_request_ids() {
    let f = Fixture::new();
    let a = f.profile(vec![f.project.clone()], true, false);
    let b = f.profile(vec![f.project.clone()], true, false);
    f.stop();
    let ((a, _), (b, _)) = tokio::join!(
        f.client(&a, ProtocolVersion::V_2025_11_25),
        f.client(&b, ProtocolVersion::V_2025_11_25)
    );
    let pid = get_status(&f.data).unwrap().service_pid;
    let request = json!({"request_id":Uuid::new_v4(),"project_id":f.project,"title":"same request, different callers"});
    let (first, second) = tokio::join!(
        call(&a, "ltt_create_task", request.clone()),
        call(&b, "ltt_create_task", request)
    );
    let first = success(first);
    let second = success(second);
    assert_ne!(first["task"]["id"], second["task"]["id"]);
    assert_eq!(get_status(&f.data).unwrap().service_pid, pid);
    let tasks = f.owner("tasks.list", json!({"project_id":f.project}));
    assert_eq!(tasks["tasks"].as_array().unwrap().len(), 2);
    a.cancel().await.unwrap();
    b.cancel().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sdk_copy_removes_calendar_source_and_context_redacts_links() {
    let f = Fixture::new();
    let profile = f.profile(vec![f.project.clone(), f.other.clone()], true, false);
    let path = f.root.path().join("Проект агента");
    fs::write(path.join("private-file.txt"), b"private file").unwrap();
    fs::write(
        f.root.path().join("Другой проект/private-file.txt"),
        b"destination file",
    )
    .unwrap();
    let created = f.owner("tasks.create",json!({"request_id":Uuid::new_v4(),"project_id":f.project,"title":"linked calendar task","file_links":[{"path":"private-file.txt","label":"file"}]}));
    let task_path = path
        .join(".tasks/tasks")
        .join(format!("{}.json", created["task"]["id"].as_str().unwrap()));
    let mut task = created["task"].clone();
    task["source"] = json!({"kind":"calendar_rule","key":"a".repeat(64),"source_id":Uuid::new_v4(),"rule_id":Uuid::new_v4(),"uid":"test-event","occurrence_key":"2026-11-30","start":"2026-11-30T09:00:00Z","end":"2026-11-30T10:00:00Z","timezone":"UTC","sync_state":"active","managed_fields":["title"],"last_applied_fields":{"title":"linked calendar task"},"last_applied_content_hash":"b".repeat(64),"detached":false});
    fs::write(&task_path, serde_json::to_vec_pretty(&task).unwrap()).unwrap();
    let (client, _) = f.client(&profile, ProtocolVersion::V_2025_11_25).await;
    let visible = success(
        call(
            &client,
            "ltt_get_task",
            json!({"project_id":f.project,"task_id":task["id"]}),
        )
        .await,
    );
    assert!(!visible.to_string().contains("private-file.txt"));
    let mut copy = mutation(&visible);
    copy["target_project_id"] = f.other.clone();
    let copied = success(call(&client, "ltt_copy_task", copy).await);
    assert!(copied["task"]["source"].is_null());
    let stored = f.owner(
        "tasks.get",
        json!({"project_id":f.other,"task_id":copied["task"]["id"]}),
    );
    assert!(stored["task"]["source"].is_null());
    // A stale update returns current task but must apply the same redaction.
    let mut stale = mutation(&created);
    stale["patch"] = json!({"title":"stale"});
    let conflict = call(&client, "ltt_update_task", stale).await;
    assert_eq!(
        conflict.structured_content.as_ref().unwrap()["code"],
        "CONFLICT"
    );
    assert!(
        !serde_json::to_string(&conflict)
            .unwrap()
            .contains("private-file.txt")
    );
    client.cancel().await.unwrap();
}
