//! Owner-managed MCP profiles. Credentials never enter owner API responses.
use super::*;
use ltt_domain::*;
use uuid::Uuid;
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Profiles {
    profiles: Vec<AccessProfile>,
    pending: Option<Pending>,
    #[serde(default)]
    database_bindings: std::collections::BTreeMap<Uuid, String>,
    // Historical catalog IDs distinguish newly connected projects from projects
    // the owner explicitly excluded. Kept private and scoped by profile binding.
    #[serde(default)]
    auto_add_seen_projects: std::collections::BTreeMap<Uuid, std::collections::BTreeSet<Uuid>>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    id: Uuid,
    receipt: Receipt,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    method: String,
    params: Value,
    result: ProfileView,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Audit {
    last_used_at: Option<String>,
    last_error: Option<String>,
}
fn err(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(ErrorCode::StorageUnavailable, e.to_string())
}
pub(super) fn denied() -> ApiError {
    ApiError::new(
        ErrorCode::AccessDenied,
        "Нет доступа к операции или проекту",
    )
}
fn private_json<T: serde::de::DeserializeOwned>(path: &Path) -> ltt_domain::Result<T> {
    let mut bytes = vec![];
    safe_open(path, false, false)
        .map_err(err)?
        .take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err(err("Превышен размер настроек доступа"));
    }
    decode(strict_json(&bytes)?)
}
fn write_json<T: Serialize>(path: &Path, value: &T) -> ltt_domain::Result<()> {
    let b = serde_json::to_vec_pretty(value).map_err(err)?;
    if b.len() > 4 * 1024 * 1024 {
        return Err(err("Превышен размер настроек доступа"));
    }
    atomic_write(path, &b).map_err(err)
}
fn load(paths: &Paths) -> ltt_domain::Result<Profiles> {
    let p = paths.data.join("profiles.json");
    match fs::symlink_metadata(&p) {
        Ok(_) => private_json(&p),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Profiles::default()),
        Err(e) => Err(err(e)),
    }
}
pub(super) fn database_context(paths: &Paths) -> ltt_domain::Result<String> {
    ltt_storage::Store::new(&paths.data)?.request("database.get", json!({}))?["context"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| err("База не вернула идентификатор контекста"))
}
// Old installations have no binding map. Bind them before any database switch,
// not on their first request against an unrelated newly selected database.
pub(super) fn prepare_database_bindings(paths: &Paths) -> ltt_domain::Result<()> {
    prepare_bindings(paths, false)
}
pub(super) fn prepare_database_switch(paths: &Paths) -> ltt_domain::Result<()> {
    prepare_bindings(paths, true)
}
fn prepare_bindings(paths: &Paths, recovery: bool) -> ltt_domain::Result<()> {
    let mut state = load(paths)?;
    if state
        .profiles
        .iter()
        .all(|p| state.database_bindings.contains_key(&p.id))
    {
        return Ok(());
    }
    let context = match database_context(paths) {
        Ok(context) => context,
        Err(_) if recovery => format!(
            "unavailable:{}",
            ltt_storage::hash(paths.data.to_string_lossy().as_bytes())
        ),
        Err(error) => return Err(error),
    };
    for profile in &state.profiles {
        state
            .database_bindings
            .entry(profile.id)
            .or_insert_with(|| context.clone());
    }
    write_json(&paths.data.join("profiles.json"), &state)
}
fn binding_matches(paths: &Paths, state: &Profiles, id: Uuid) -> ltt_domain::Result<bool> {
    Ok(state.database_bindings.get(&id) == Some(&database_context(paths)?))
}
fn connected_projects(paths: &Paths) -> ltt_domain::Result<std::collections::BTreeSet<Uuid>> {
    let catalog: ProjectsList =
        decode(ltt_storage::Store::new(&paths.data)?.request("projects.list", json!({}))?)?;
    Ok(catalog.projects.into_iter().map(|p| p.project_id).collect())
}
// Reconcile before returning owner settings or authorizing MCP requests. A crash
// after connecting a project cannot permanently miss its automatic grant, and
// discovery/import use the same catalog without exposing an owner operation to MCP.
fn reconcile_projects(paths: &Paths) -> ltt_domain::Result<Profiles> {
    let mut state = load(paths)?;
    if !state
        .profiles
        .iter()
        .any(|p| p.enabled && p.auto_add_projects)
    {
        return Ok(state);
    }
    let context = database_context(paths)?;
    let catalog = connected_projects(paths)?;
    let mut changed = false;
    for p in &mut state.profiles {
        if !p.enabled
            || !p.auto_add_projects
            || state.database_bindings.get(&p.id) != Some(&context)
        {
            continue;
        }
        let Some(seen) = state.auto_add_seen_projects.get_mut(&p.id) else {
            // Conservative recovery for a profile without a catalog snapshot:
            // existing projects never become implicitly authorized.
            state.auto_add_seen_projects.insert(p.id, catalog.clone());
            changed = true;
            continue;
        };
        let additions: Vec<_> = catalog.difference(seen).copied().collect();
        if additions.is_empty() {
            continue;
        }
        seen.extend(additions.iter().copied());
        p.project_ids.extend(additions);
        p.project_ids.sort();
        p.project_ids.dedup();
        p.revision = p
            .revision
            .checked_add(1)
            .ok_or_else(|| err("Исчерпан revision"))?;
        p.updated_at = now();
        changed = true;
    }
    if changed {
        write_json(&paths.data.join("profiles.json"), &state)?;
    }
    Ok(state)
}
fn credential_path(paths: &Paths, id: Uuid) -> PathBuf {
    paths
        .data
        .join("profile-credentials")
        .join(format!("{id}.token"))
}
pub(super) fn credential(paths: &Paths, id: &str) -> ltt_domain::Result<String> {
    let id = Uuid::parse_str(id).map_err(|_| denied())?;
    private_dir(&paths.data.join("profile-credentials")).map_err(err)?;
    let mut value = String::new();
    safe_open(&credential_path(paths, id), false, false)
        .map_err(|_| denied())?
        .take(65)
        .read_to_string(&mut value)
        .map_err(|_| denied())?;
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(denied());
    }
    Ok(value)
}
pub(super) fn profile(paths: &Paths, id: Uuid) -> ltt_domain::Result<AccessProfile> {
    load(paths)?
        .profiles
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(denied)
}
pub(super) fn authenticate(
    paths: &Paths,
    id: &str,
    secret: &str,
) -> ltt_domain::Result<AccessProfile> {
    let id = Uuid::parse_str(id).map_err(|_| denied())?;
    if credential(paths, &id.to_string())? != secret {
        return Err(denied());
    }
    let p = profile(paths, id)?;
    if !p.enabled {
        return Err(denied());
    }
    Ok(p)
}
fn view(paths: &Paths, p: AccessProfile) -> ltt_domain::Result<ProfileView> {
    let path = paths
        .data
        .join("profile-audit")
        .join(format!("{}.json", p.id));
    let audit = if path.exists() {
        private_json::<Audit>(&path)?
    } else {
        Audit::default()
    };
    Ok(ProfileView {
        etag: ltt_storage::hash(&serde_json::to_vec(&p).unwrap()),
        profile: p,
        last_used_at: audit.last_used_at,
        last_error: audit.last_error,
    })
}
pub(super) fn audit(paths: &Paths, id: Uuid, error: Option<&ApiError>) {
    let result = (|| -> ltt_domain::Result<()> {
        let dir = paths.data.join("profile-audit");
        private_dir(&dir).map_err(err)?;
        let code = error.map(|e| {
            serde_json::to_value(&e.code)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        });
        write_json(
            &dir.join(format!("{id}.json")),
            &Audit {
                last_used_at: Some(now()),
                last_error: code,
            },
        )
    })();
    if result.is_err() {
        eprintln!("profile audit unavailable");
    }
}
fn validate_settings(paths: &Paths, name: &str, ids: &mut Vec<Uuid>) -> ltt_domain::Result<()> {
    if name.trim().is_empty() || name.chars().count() > 100 {
        return Err(ApiError::field("name", "Название профиля: 1..100 символов"));
    }
    ids.sort();
    ids.dedup();
    let known = ltt_storage::Store::new(&paths.data)?.request("projects.list", json!({}))?;
    for id in ids {
        if !known["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["project_id"] == id.to_string())
        {
            return Err(ApiError::field("project_ids", "Проект не подключён"));
        }
    }
    Ok(())
}
pub(super) fn owner_request(
    paths: &Paths,
    method: &str,
    params: Value,
) -> ltt_domain::Result<Value> {
    prepare_database_bindings(paths)?;
    let params = match method {
        "access.create" => {
            let mut p: AccessCreate = decode(params)?;
            p.name = p.name.trim().into();
            p.project_ids.sort();
            p.project_ids.dedup();
            json!(p)
        }
        "access.update" => {
            let mut p: AccessUpdate = decode(params)?;
            p.name = p.name.trim().into();
            p.project_ids.sort();
            p.project_ids.dedup();
            json!(p)
        }
        "access.revoke" => json!(decode::<AccessRevoke>(params)?),
        _ => params,
    };
    let mut state = reconcile_projects(paths)?;
    if method == "access.list" {
        let _: Empty = decode(params)?;
        let context = database_context(paths)?;
        return Ok(json!(AccessList {
            profiles: state
                .profiles
                .into_iter()
                .filter(|p| state.database_bindings.get(&p.id) == Some(&context))
                .map(|p| view(paths, p))
                .collect::<ltt_domain::Result<_>>()?
        }));
    }
    let request_id = params
        .get("request_id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| ApiError::field("request_id", "Нужен request_id UUID"))?;
    let receipts = paths.data.join("access-receipts");
    private_dir(&receipts).map_err(err)?;
    let receipt_path = receipts.join(format!("{request_id}.json"));
    if let Some(pending) = &state.pending {
        if pending.id == request_id {
            if !binding_matches(paths, &state, pending.receipt.result.profile.id)? {
                return Err(denied());
            }
            return replay(&pending.receipt, method, &params);
        }
        // A previous config commit remains retryable even if its receipt could
        // not be finalized. Persist it before replacing this single pending slot.
        write_json(
            &receipts.join(format!("{}.json", pending.id)),
            &pending.receipt,
        )?;
    }
    if fs::symlink_metadata(&receipt_path).is_ok() {
        let receipt = private_json::<Receipt>(&receipt_path)?;
        if !binding_matches(paths, &state, receipt.result.profile.id)? {
            return Err(denied());
        }
        return replay(&receipt, method, &params);
    }

    let mut p = match method {
        "access.create" => {
            let mut input: AccessCreate = decode(params.clone())?;
            if state.profiles.iter().any(|p| p.id == input.request_id) {
                return Err(ApiError::new(
                    ErrorCode::Conflict,
                    "Профиль уже существует; используйте другой request_id",
                ));
            }
            validate_settings(paths, &input.name, &mut input.project_ids)?;
            if state.profiles.len() >= 100 {
                return Err(ApiError::field("profiles", "Максимум 100 профилей"));
            }
            let dir = paths.data.join("profile-credentials");
            private_dir(&dir).map_err(err)?;
            let token_path = credential_path(paths, input.request_id);
            if !token_path.exists() {
                atomic_write(&token_path, random_hex().map_err(err)?.as_bytes()).map_err(err)?;
            }
            credential(paths, &input.request_id.to_string())?;
            AccessProfile {
                id: input.request_id,
                name: input.name.trim().into(),
                project_ids: input.project_ids,
                auto_add_projects: input.auto_add_projects,
                write: input.write,
                project_context: input.project_context,
                enabled: true,
                created_at: now(),
                updated_at: now(),
                revision: 1,
            }
        }
        "access.update" => {
            let mut input: AccessUpdate = decode(params.clone())?;
            if !binding_matches(paths, &state, input.profile_id)? {
                return Err(denied());
            }
            validate_settings(paths, &input.name, &mut input.project_ids)?;
            let mut p = state
                .profiles
                .iter()
                .find(|p| p.id == input.profile_id)
                .cloned()
                .ok_or_else(denied)?;
            check_etag(paths, &p, &input.expected_etag)?;
            p.name = input.name.trim().into();
            p.project_ids = input.project_ids;
            p.auto_add_projects = input.auto_add_projects;
            p.write = input.write;
            p.project_context = input.project_context;
            p.enabled = input.enabled;
            p.revision = p
                .revision
                .checked_add(1)
                .ok_or_else(|| err("Исчерпан revision"))?;
            p.updated_at = now();
            p
        }
        "access.revoke" => {
            let input: AccessRevoke = decode(params.clone())?;
            if !binding_matches(paths, &state, input.profile_id)? {
                return Err(denied());
            }
            let mut p = state
                .profiles
                .iter()
                .find(|p| p.id == input.profile_id)
                .cloned()
                .ok_or_else(denied)?;
            check_etag(paths, &p, &input.expected_etag)?;
            p.enabled = false;
            p.revision = p
                .revision
                .checked_add(1)
                .ok_or_else(|| err("Исчерпан revision"))?;
            p.updated_at = now();
            p
        }
        _ => return Err(denied()),
    };
    p.project_ids.sort();
    state
        .database_bindings
        .insert(p.id, database_context(paths)?);
    // Every explicit settings write acknowledges the current catalog. In
    // particular, enabling/re-enabling must not grant projects added while off.
    state
        .auto_add_seen_projects
        .entry(p.id)
        .or_default()
        .extend(connected_projects(paths)?);
    let result = view(paths, p.clone())?;
    state.profiles.retain(|old| old.id != p.id);
    state.profiles.push(p);
    if serde_json::to_vec(&state.profiles).unwrap().len() > 600_000 && result.profile.enabled {
        return Err(ApiError::field(
            "profiles",
            "Превышен объём настроек профилей",
        ));
    }
    state.pending = Some(Pending {
        id: request_id,
        receipt: Receipt {
            method: method.into(),
            params,
            result: result.clone(),
        },
    });
    write_json(&paths.data.join("profiles.json"), &state)?;
    if write_json(&receipt_path, &state.pending.as_ref().unwrap().receipt).is_err() {
        eprintln!("profile receipt completion pending; settings committed");
    }
    Ok(json!(result))
}
fn replay(receipt: &Receipt, method: &str, params: &Value) -> ltt_domain::Result<Value> {
    let mut recorded = receipt.params.clone();
    if matches!(receipt.method.as_str(), "access.create" | "access.update")
        && let Some(recorded) = recorded.as_object_mut()
    {
        recorded.entry("auto_add_projects").or_insert(json!(false));
    }
    if receipt.method != method || recorded != *params {
        return Err(ApiError::new(
            ErrorCode::IdempotencyMismatch,
            "request_id уже использован с другими данными",
        ));
    }
    Ok(json!(receipt.result))
}
fn check_etag(paths: &Paths, p: &AccessProfile, etag: &str) -> ltt_domain::Result<()> {
    let current = view(paths, p.clone())?;
    if current.etag != etag {
        let mut e = ApiError::new(ErrorCode::Conflict, "Настройки профиля изменены");
        e.current = Some(json!(current));
        return Err(e);
    }
    Ok(())
}
// Every request is authorized from persisted current settings, before any replay lookup.
pub(super) fn authorize(
    paths: &Paths,
    id: Uuid,
    method: &str,
    params: &mut Value,
) -> ltt_domain::Result<AccessProfile> {
    prepare_database_bindings(paths)?;
    let state = reconcile_projects(paths)?;
    if !binding_matches(paths, &state, id)? {
        return Err(denied());
    }
    let p = state
        .profiles
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(denied)?;
    if !p.enabled {
        return Err(denied());
    }
    let writes = matches!(
        method,
        "tasks.create"
            | "tasks.update"
            | "tasks.reorder"
            | "tasks.delete"
            | "tasks.restore"
            | "tasks.copy"
    );
    if !(writes
        || matches!(
            method,
            "projects.list" | "projects.get" | "tasks.list" | "tasks.get" | "dashboard.get"
        ))
        || writes && !p.write
    {
        return Err(denied());
    }
    let allowed = |v: &Value| {
        v.as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .is_some_and(|id| p.project_ids.contains(&id))
    };
    for key in ["project_id", "target_project_id"] {
        if let Some(value) = params.get(key)
            && !value.is_null()
            && !allowed(value)
        {
            return Err(denied());
        }
    }
    if let Some(ids) = params.get("project_ids")
        && (!ids.is_array() || ids.as_array().unwrap().iter().any(|id| !allowed(id)))
    {
        return Err(denied());
    }
    if method == "dashboard.get"
        && let Some(filters) = params.get("filters").filter(|v| !v.is_null())
    {
        if let Some(id) = filters.get("project_id").filter(|v| !v.is_null())
            && !allowed(id)
        {
            return Err(denied());
        }
        if let Some(ids) = filters.get("project_ids")
            && (!ids.is_array() || ids.as_array().unwrap().iter().any(|id| !allowed(id)))
        {
            return Err(denied());
        }
    }
    if method == "tasks.list" || method == "dashboard.get" {
        let explicit = params.get("project_id").is_some_and(|v| !v.is_null())
            || params
                .get("project_ids")
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty());
        if !explicit {
            params["project_ids"] = json!(p.project_ids);
        }
        if p.project_ids.is_empty() {
            return Err(denied());
        }
    }
    if !p.project_context
        && (params
            .get("file_links")
            .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
            || params
                .get("patch")
                .and_then(|v| v.get("file_links"))
                .is_some())
    {
        return Err(denied());
    }
    Ok(p)
}
pub(super) fn redact(value: &mut Value, p: &AccessProfile) {
    if let Some(projects) = value.get_mut("projects").and_then(Value::as_array_mut) {
        projects.retain(|v| {
            v.get("project_id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .is_some_and(|id| p.project_ids.contains(&id))
        });
    }
    if value.get("personal_project_id").is_some_and(|v| {
        !v.is_null()
            && !v
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .is_some_and(|id| p.project_ids.contains(&id))
    }) {
        value["personal_project_id"] = Value::Null;
    }
    if !p.project_context {
        strip_paths(value);
    }
}
fn strip_paths(value: &mut Value) {
    match value {
        Value::Object(object) => {
            if object.contains_key("canonical_path") {
                object.insert("canonical_path".into(), Value::String(String::new()));
            }
            if object.contains_key("file_links") {
                object.insert("file_links".into(), json!([]));
            }
            if let Some(items) = object.get_mut("diagnostics").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(diagnostic) = item.as_object_mut() {
                        diagnostic.insert("path".into(), json!(""));
                        diagnostic.insert("message".into(), json!("Не удалось прочитать часть данных проекта; подробности в приложении"));
                    }
                }
            }
            // Traverse only response envelopes. Task extensions and calendar
            // payloads are arbitrary user data, not protocol-shaped objects.
            for key in [
                "projects", "project", "tasks", "task", "sections", "current",
            ] {
                if let Some(child) = object.get_mut(key) {
                    strip_paths(child);
                }
            }
        }
        Value::Array(array) => {
            for child in array {
                strip_paths(child);
            }
        }
        _ => {}
    }
}
pub(super) fn redact_error(error: &mut ApiError, p: Option<&AccessProfile>) {
    if let Some(p) = p {
        if p.project_context {
            return;
        }
        if let Some(current) = &mut error.current {
            redact(current, p);
        }
    } else {
        error.current = None;
    }
    if matches!(
        error.code,
        ErrorCode::IoError
            | ErrorCode::StorageUnavailable
            | ErrorCode::ProjectUnavailable
            | ErrorCode::ReadOnly
    ) {
        error.message = "Операция недоступна; проверьте состояние проекта в приложении".into();
        error.field_errors.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn connect_project(paths: &Paths, name: &str) -> Uuid {
        let folder = paths.data.join(name);
        fs::create_dir_all(&folder).unwrap();
        let result = ltt_storage::Store::new(&paths.data)
            .unwrap()
            .request(
                "projects.connect",
                json!({"path":folder,"request_id":Uuid::new_v4()}),
            )
            .unwrap();
        Uuid::parse_str(result["project_id"].as_str().unwrap()).unwrap()
    }
    fn create_auto(paths: &Paths, ids: &[Uuid], automatic: bool) -> ProfileView {
        decode(
            owner_request(
                paths,
                "access.create",
                json!({
                    "request_id":Uuid::new_v4(),"name":"Agent","project_ids":ids,
                    "auto_add_projects":automatic,"write":false,"project_context":false
                }),
            )
            .unwrap(),
        )
        .unwrap()
    }
    fn update_settings(paths: &Paths, current: &ProfileView, changes: Value) -> ProfileView {
        let p = &current.profile;
        let mut params = json!({"request_id":Uuid::new_v4(),"profile_id":p.id,
            "expected_etag":current.etag,"name":p.name,"project_ids":p.project_ids,
            "auto_add_projects":p.auto_add_projects,"write":p.write,
            "project_context":p.project_context,"enabled":p.enabled});
        for (key, value) in changes.as_object().unwrap() {
            params[key] = value.clone();
        }
        decode(owner_request(paths, "access.update", params).unwrap()).unwrap()
    }
    fn current_profile(paths: &Paths, id: Uuid) -> ProfileView {
        let list: AccessList =
            decode(owner_request(paths, "access.list", json!({})).unwrap()).unwrap();
        list.profiles
            .into_iter()
            .find(|p| p.profile.id == id)
            .unwrap()
    }
    #[test]
    fn auto_add_grants_only_new_projects_and_preserves_manual_removal_and_rights() {
        let (_root, paths, personal) = setup();
        let existing = connect_project(&paths, "existing");
        let first = create_auto(&paths, &[personal], true);
        let fixed = create_auto(&paths, &[personal], false);
        let added = connect_project(&paths, "new");
        // A live MCP authorization sees a newly connected project without a UI
        // settings refresh, reconnect or another owner write.
        let granted = authorize(
            &paths,
            first.profile.id,
            "tasks.list",
            &mut json!({"project_id":added}),
        )
        .unwrap();
        assert!(granted.project_ids.contains(&added));
        assert!(!granted.project_ids.contains(&existing));
        assert!(!granted.write && !granted.project_context);
        assert!(matches!(
            authorize(
                &paths,
                first.profile.id,
                "tasks.create",
                &mut json!({"project_id":added})
            )
            .unwrap_err()
            .code,
            ErrorCode::AccessDenied
        ));
        assert!(matches!(
            authorize(
                &paths,
                fixed.profile.id,
                "tasks.list",
                &mut json!({"project_id":added})
            )
            .unwrap_err()
            .code,
            ErrorCode::AccessDenied
        ));
        let fresh = current_profile(&paths, first.profile.id);
        assert_ne!(fresh.etag, first.etag);
        assert_eq!(current_profile(&paths, first.profile.id).etag, fresh.etag);
        let stale = json!({"request_id":Uuid::new_v4(),"profile_id":first.profile.id,"expected_etag":first.etag,
            "name":"stale","project_ids":[personal],"auto_add_projects":true,"write":false,"project_context":false,"enabled":true});
        assert!(matches!(
            owner_request(&paths, "access.update", stale)
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        ));
        let removed = update_settings(&paths, &fresh, json!({"project_ids":[personal]}));
        assert!(
            !current_profile(&paths, first.profile.id)
                .profile
                .project_ids
                .contains(&added)
        );
        assert_eq!(connect_project(&paths, "new"), added);
        assert!(matches!(
            authorize(
                &paths,
                first.profile.id,
                "tasks.list",
                &mut json!({"project_id":added})
            )
            .unwrap_err()
            .code,
            ErrorCode::AccessDenied
        ));
        assert_eq!(current_profile(&paths, first.profile.id).etag, removed.etag);
    }
    #[test]
    fn auto_add_enable_disable_and_reenable_snapshot_existing_catalog() {
        let (_root, paths, personal) = setup();
        let first = create_auto(&paths, &[personal], false);
        let before = connect_project(&paths, "before-enable");
        let enabled = update_settings(&paths, &first, json!({"auto_add_projects":true}));
        assert!(!enabled.profile.project_ids.contains(&before));
        let after = connect_project(&paths, "after-enable");
        let granted = current_profile(&paths, first.profile.id);
        assert!(granted.profile.project_ids.contains(&after));
        let disabled = update_settings(&paths, &granted, json!({"auto_add_projects":false}));
        assert!(disabled.profile.project_ids.contains(&after));
        let while_off = connect_project(&paths, "while-off");
        assert_eq!(
            current_profile(&paths, first.profile.id).etag,
            disabled.etag
        );
        let enabled = update_settings(&paths, &disabled, json!({"auto_add_projects":true}));
        assert!(!enabled.profile.project_ids.contains(&while_off));
        let revoked: ProfileView = decode(owner_request(&paths, "access.revoke", json!({"request_id":Uuid::new_v4(),"profile_id":first.profile.id,"expected_etag":enabled.etag})).unwrap()).unwrap();
        let while_revoked = connect_project(&paths, "while-revoked");
        assert_eq!(current_profile(&paths, first.profile.id).etag, revoked.etag);
        let resumed = update_settings(&paths, &revoked, json!({"enabled":true}));
        assert!(!resumed.profile.project_ids.contains(&while_revoked));
        let newest = connect_project(&paths, "after-resume");
        assert!(
            current_profile(&paths, first.profile.id)
                .profile
                .project_ids
                .contains(&newest)
        );
    }
    #[test]
    fn auto_add_stays_bound_to_original_database() {
        let (_root, paths, personal) = setup();
        let first = create_auto(&paths, &[personal], true);
        let store = ltt_storage::Store::new(&paths.data).unwrap();
        let initial = store.request("database.get", json!({})).unwrap();
        prepare_database_switch(&paths).unwrap();
        store
            .request(
                "database.create",
                json!({"path":paths.data.join("other.sqlite3"),"request_id":Uuid::new_v4()}),
            )
            .unwrap();
        let unrelated = connect_project(&paths, "other-database-project");
        assert_eq!(
            owner_request(&paths, "access.list", json!({})).unwrap()["profiles"],
            json!([])
        );
        assert!(matches!(
            authorize(&paths, first.profile.id, "projects.list", &mut json!({}))
                .unwrap_err()
                .code,
            ErrorCode::AccessDenied
        ));
        assert!(
            !profile(&paths, first.profile.id)
                .unwrap()
                .project_ids
                .contains(&unrelated)
        );
        prepare_database_switch(&paths).unwrap();
        store
            .request(
                "database.open",
                json!({"path":initial["path"],"request_id":Uuid::new_v4()}),
            )
            .unwrap();
        let same_db = connect_project(&paths, "original-database-project");
        let current = current_profile(&paths, first.profile.id);
        assert!(current.profile.project_ids.contains(&same_db));
        assert!(!current.profile.project_ids.contains(&unrelated));
    }
    #[test]
    fn old_profiles_and_receipts_default_to_manual_and_remain_replayable() {
        let (_root, paths, personal) = setup();
        let id = Uuid::new_v4();
        let request = json!({"request_id":id,"name":"Legacy","project_ids":[personal]});
        let first = owner_request(&paths, "access.create", request.clone()).unwrap();
        let mut old = serde_json::to_value(load(&paths).unwrap()).unwrap();
        old.as_object_mut()
            .unwrap()
            .remove("auto_add_seen_projects");
        old["profiles"][0]
            .as_object_mut()
            .unwrap()
            .remove("auto_add_projects");
        old["pending"]["receipt"]["params"]
            .as_object_mut()
            .unwrap()
            .remove("auto_add_projects");
        old["pending"]["receipt"]["result"]["profile"]
            .as_object_mut()
            .unwrap()
            .remove("auto_add_projects");
        write_json(&paths.data.join("profiles.json"), &old).unwrap();
        let added = connect_project(&paths, "later");
        let replayed = owner_request(&paths, "access.create", request.clone()).unwrap();
        assert_eq!(replayed, first);
        // The same old format also occurs in finalized receipt files, not just
        // the recoverable pending slot in profiles.json.
        write_json(
            &paths
                .data
                .join("access-receipts")
                .join(format!("{id}.json")),
            &old["pending"]["receipt"],
        )
        .unwrap();
        old["pending"] = Value::Null;
        write_json(&paths.data.join("profiles.json"), &old).unwrap();
        assert_eq!(
            owner_request(&paths, "access.create", request.clone()).unwrap(),
            first
        );
        let current = current_profile(&paths, id);
        assert!(!current.profile.auto_add_projects);
        assert!(!current.profile.project_ids.contains(&added));
        let mut different = request;
        different["auto_add_projects"] = json!(true);
        assert!(matches!(
            owner_request(&paths, "access.create", different)
                .unwrap_err()
                .code,
            ErrorCode::IdempotencyMismatch
        ));
    }
    #[test]
    fn missing_auto_add_snapshot_recovers_without_granting_existing_projects() {
        let (_root, paths, personal) = setup();
        let first = create_auto(&paths, &[personal], true);
        let mut state = load(&paths).unwrap();
        state.auto_add_seen_projects.clear();
        write_json(&paths.data.join("profiles.json"), &state).unwrap();
        let existing = connect_project(&paths, "before-recovery");
        let recovered = current_profile(&paths, first.profile.id);
        assert!(!recovered.profile.project_ids.contains(&existing));
        assert_eq!(recovered.etag, first.etag);
        let future = connect_project(&paths, "after-recovery");
        assert!(
            current_profile(&paths, first.profile.id)
                .profile
                .project_ids
                .contains(&future)
        );
    }
    fn setup() -> (tempfile::TempDir, Paths, Uuid) {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let paths = Paths::new(dir.path(), true).unwrap();
        let projects = ltt_storage::Store::new(dir.path())
            .unwrap()
            .request("projects.list", json!({}))
            .unwrap();
        let id = Uuid::parse_str(projects["personal_project_id"].as_str().unwrap()).unwrap();
        (dir, paths, id)
    }
    #[test]
    fn profile_receipts_normalize_and_do_not_resurrect_revoked_settings() {
        let (_root, paths, id) = setup();
        let request_id = Uuid::new_v4();
        let request = json!({"request_id":request_id,"name":" Reader ","project_ids":[id,id]});
        let first = owner_request(&paths, "access.create", request.clone()).unwrap();
        let same=owner_request(&paths,"access.create",json!({"request_id":request_id,"name":"Reader","project_ids":[id],"write":false,"project_context":false})).unwrap();
        assert_eq!(first, same);
        let revoked=owner_request(&paths,"access.revoke",json!({"request_id":Uuid::new_v4(),"profile_id":request_id,"expected_etag":first["etag"]})).unwrap();
        assert_eq!(revoked["profile"]["enabled"], false);
        assert_eq!(
            owner_request(&paths, "access.create", request.clone()).unwrap(),
            first
        );
        assert!(!profile(&paths, request_id).unwrap().enabled);
        fs::remove_file(
            paths
                .data
                .join("access-receipts")
                .join(format!("{request_id}.json")),
        )
        .unwrap();
        assert!(owner_request(&paths, "access.create", request).is_err());
        assert!(!profile(&paths, request_id).unwrap().enabled);
    }
    #[test]
    fn profile_secret_permissions_and_no_owner_or_unselected_operations() {
        let (_root, paths, id) = setup();
        let first = owner_request(
            &paths,
            "access.create",
            json!({"request_id":Uuid::new_v4(),"name":"Reader","project_ids":[id]}),
        )
        .unwrap();
        let pid = Uuid::parse_str(first["profile"]["id"].as_str().unwrap()).unwrap();
        let secret = credential(&paths, &pid.to_string()).unwrap();
        assert!(!first.to_string().contains(&secret));
        assert_eq!(
            fs::metadata(credential_path(&paths, pid)).unwrap().mode() & 0o777,
            0o600
        );
        for method in [
            "system.stop",
            "probe.write",
            "access.list",
            "access.create",
            "projects.connect",
            "tasks.create",
            "tasks.reorder",
            "database.get",
            "database.create",
            "database.open",
            "database.export",
            "instructions.get",
            "instructions.update",
            "instructions.status",
            "instructions.apply",
        ] {
            assert!(matches!(
                authorize(&paths, pid, method, &mut json!({"project_id":id}))
                    .unwrap_err()
                    .code,
                ErrorCode::AccessDenied
            ));
        }
        assert!(
            authorize(
                &paths,
                pid,
                "tasks.get",
                &mut json!({"project_id":Uuid::new_v4(),"task_id":Uuid::new_v4()})
            )
            .is_err()
        );
        assert!(
            authorize(
                &paths,
                pid,
                "dashboard.get",
                &mut json!({"filters":{"project_id":Uuid::new_v4()}})
            )
            .is_err()
        );
        fs::set_permissions(
            credential_path(&paths, pid),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(credential(&paths, &pid.to_string()).is_err());
        fs::set_permissions(
            credential_path(&paths, pid),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        fs::remove_file(credential_path(&paths, pid)).unwrap();
        std::os::unix::fs::symlink(
            paths.data.join("profiles.json"),
            credential_path(&paths, pid),
        )
        .unwrap();
        assert!(credential(&paths, &pid.to_string()).is_err());
        assert!(credential(&paths, "../../owner").is_err());
    }
    #[test]
    fn audit_does_not_change_etag_and_redaction_preserves_diagnostics() {
        let (_root, paths, id) = setup();
        let first: ProfileView = decode(
            owner_request(
                &paths,
                "access.create",
                json!({"request_id":Uuid::new_v4(),"name":"Reader","project_ids":[id]}),
            )
            .unwrap(),
        )
        .unwrap();
        audit(&paths, first.profile.id, Some(&denied()));
        let next = view(&paths, first.profile.clone()).unwrap();
        assert_eq!(first.etag, next.etag);
        assert!(next.last_used_at.is_some());
        assert_eq!(next.last_error.as_deref(), Some("ACCESS_DENIED"));
        let mut data = json!({"diagnostics":[{"path":"/private/file.json","code":"IO_ERROR","message":"failed /private"}],"task":{"file_links":[{"path":"secret/file","label":"x"}]}});
        redact(&mut data, &first.profile);
        assert_eq!(data["diagnostics"].as_array().unwrap().len(), 1);
        assert_eq!(data["diagnostics"][0]["code"], "IO_ERROR");
        assert!(!data.to_string().contains("/private"));
        assert_eq!(data["task"]["file_links"], json!([]));
    }
}
