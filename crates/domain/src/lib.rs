//! Portable P02 models. All filesystem and wire contracts originate here.
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use unicode_casefold::UnicodeCaseFold;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    ValidationError,
    NotFound,
    AccessDenied,
    ProjectUnavailable,
    StorageUnavailable,
    ReadOnly,
    Conflict,
    IdempotencyMismatch,
    UnsupportedSchema,
    Busy,
    DiskFull,
    IoError,
    RecoveryRequired,
    CursorExpired,
    IntegrationUnavailable,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
    pub field_errors: BTreeMap<String, String>,
    pub retryable: bool,
    pub request_id: Option<String>,
    pub current: Option<Value>,
}
impl ApiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        let retryable = matches!(
            code,
            ErrorCode::Busy | ErrorCode::IoError | ErrorCode::StorageUnavailable
        );
        Self {
            code,
            message: message.into(),
            field_errors: BTreeMap::new(),
            retryable,
            request_id: None,
            current: None,
        }
    }
    pub fn field(field: &str, message: &str) -> Self {
        let mut e = Self::new(ErrorCode::ValidationError, message);
        e.field_errors.insert(field.into(), message.into());
        e
    }
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for ApiError {}
fn require_fields(schema: &mut schemars::Schema) {
    if let Some(props) = schema.get("properties").and_then(Value::as_object) {
        let names = props.keys().cloned().map(Value::String).collect();
        schema.insert("required".into(), Value::Array(names));
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct Project {
    pub schema_version: u32,
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub revision: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RegistryEntry {
    pub project_id: Uuid,
    pub canonical_path: String,
    pub connected_at: String,
    pub last_known_name: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct Registry {
    pub schema_version: u32,
    pub revision: u64,
    pub personal_project_id: Uuid,
    pub projects: Vec<RegistryEntry>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct StorageManifest {
    pub schema_version: u32,
    pub storage_id: Uuid,
    pub created_at: String,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Todo,
    Doing,
    Waiting,
    Done,
    Canceled,
}
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    #[default]
    None,
    Low,
    Medium,
    High,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Due {
    Date { date: String },
    Datetime { at: String, timezone: String },
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ChecklistItem {
    pub id: Uuid,
    pub text: String,
    pub done: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FileLink {
    pub path: String,
    pub label: String,
}
// Calendar provenance is portable data already; no calendar operations ship in P02.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CalendarSource {
    pub kind: CalendarSourceKind,
    pub key: String,
    pub source_id: Uuid,
    pub rule_id: Uuid,
    pub uid: String,
    pub occurrence_key: String,
    pub start: String,
    pub end: String,
    pub timezone: String,
    pub sync_state: String,
    pub managed_fields: Vec<String>,
    pub last_applied_fields: Map<String, Value>,
    pub last_applied_content_hash: String,
    pub detached: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CalendarSourceKind {
    CalendarRule,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct Task {
    pub schema_version: u32,
    pub id: Uuid,
    pub project_id: Uuid,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub priority: Priority,
    pub planned_on: Option<String>,
    pub due: Option<Due>,
    pub tags: Vec<String>,
    pub checklist: Vec<ChecklistItem>,
    pub file_links: Vec<FileLink>,
    pub source: Option<CalendarSource>,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub deleted_at: Option<String>,
    pub revision: u64,
    pub extensions: Map<String, Value>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Available,
    Unavailable,
    ReadOnly,
    SchemaUnsupported,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Diagnostic {
    pub path: String,
    pub code: ErrorCode,
    pub message: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct ProjectView {
    pub project: Option<Project>,
    pub project_id: Uuid,
    pub canonical_path: String,
    pub name: String,
    pub availability: Availability,
    pub etag: Option<String>,
    pub diagnostics: Vec<Diagnostic>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct ProjectsList {
    pub projects: Vec<ProjectView>,
    pub personal_project_id: Uuid,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct TaskView {
    pub task: Task,
    pub etag: String,
    pub availability: Availability,
    pub committed: bool,
    pub index_pending: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = require_fields)]
pub struct TasksList {
    pub tasks: Vec<TaskView>,
    pub diagnostics: Vec<Diagnostic>,
    pub next_cursor: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Empty {}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ProjectId {
    pub project_id: Uuid,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ConnectProject {
    pub request_id: Uuid,
    pub path: String,
    pub name: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GetTask {
    pub project_id: Uuid,
    pub task_id: Uuid,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ListTasks {
    pub project_id: Uuid,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_done: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateTask {
    pub request_id: Uuid,
    pub project_id: Uuid,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub priority: Priority,
    pub planned_on: Option<String>,
    pub due: Option<Due>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub checklist: Vec<ChecklistItem>,
    #[serde(default)]
    pub file_links: Vec<FileLink>,
    #[serde(default)]
    pub extensions: Map<String, Value>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = nonnull_patch)]
pub struct TaskPatch {
    #[serde(default, deserialize_with = "nonnull")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "nonnull")]
    pub status: Option<TaskStatus>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdateTask {
    pub request_id: Uuid,
    pub project_id: Uuid,
    pub task_id: Uuid,
    pub expected_etag: String,
    pub patch: TaskPatch,
}

fn nonnull<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
fn nonnull_patch(schema: &mut schemars::Schema) {
    if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        for prop in props.values_mut() {
            if let Some(types) = prop.get_mut("type").and_then(Value::as_array_mut) {
                types.retain(|v| v != "null");
            }
            if let Some(types) = prop.get_mut("anyOf").and_then(Value::as_array_mut) {
                types.retain(|v| v["type"] != "null");
            }
        }
    }
}

pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
pub fn schema(v: u32) -> Result<()> {
    if v != 1 {
        Err(ApiError::new(
            ErrorCode::UnsupportedSchema,
            "Неподдерживаемая версия файла",
        ))
    } else {
        Ok(())
    }
}
fn text(value: &str, min: usize, max: usize, field: &str) -> Result<()> {
    let n = value.chars().count();
    if n < min || n > max || value.chars().any(char::is_control) {
        return Err(ApiError::field(
            field,
            "Некорректная длина текста или управляющие символы",
        ));
    }
    Ok(())
}
pub fn timestamp(value: &str) -> Result<()> {
    if !value.ends_with('Z') || DateTime::parse_from_rfc3339(value).is_err() {
        Err(ApiError::field(
            "timestamp",
            "Ожидается UTC timestamp RFC3339 с Z",
        ))
    } else {
        Ok(())
    }
}
fn date(value: &str) -> Result<()> {
    if value.len() != 10 || NaiveDate::parse_from_str(value, "%Y-%m-%d").is_err() {
        Err(ApiError::field("date", "Некорректная дата YYYY-MM-DD"))
    } else {
        Ok(())
    }
}
impl Project {
    pub fn new(name: String) -> Self {
        let time = now();
        Self {
            schema_version: 1,
            id: Uuid::new_v4(),
            name,
            description: String::new(),
            created_at: time.clone(),
            updated_at: time,
            archived_at: None,
            revision: 1,
        }
    }
    pub fn validate(&self) -> Result<()> {
        schema(self.schema_version)?;
        text(&self.name, 1, 120, "name")?;
        if self.name.trim() != self.name
            || self.description.chars().count() > 4000
            || self.revision == 0
        {
            return Err(ApiError::field("project", "Некорректный проект"));
        }
        timestamp(&self.created_at)?;
        timestamp(&self.updated_at)?;
        if let Some(v) = &self.archived_at {
            timestamp(v)?;
        }
        Ok(())
    }
}
impl Registry {
    pub fn validate(&self) -> Result<()> {
        schema(self.schema_version)?;
        if self.revision == 0
            || !self
                .projects
                .iter()
                .any(|p| p.project_id == self.personal_project_id)
        {
            return Err(ApiError::field("registry", "Некорректный реестр проектов"));
        }
        let mut ids = HashSet::new();
        let mut paths = HashSet::new();
        for p in &self.projects {
            if !ids.insert(p.project_id)
                || !paths.insert(&p.canonical_path)
                || !std::path::Path::new(&p.canonical_path).is_absolute()
            {
                return Err(ApiError::field("registry", "Повторяющийся проект или путь"));
            }
            timestamp(&p.connected_at)?;
        }
        Ok(())
    }
}
impl Task {
    pub fn from_create(input: CreateTask, id: Uuid) -> Result<Self> {
        let time = now();
        let task = Self {
            schema_version: 1,
            id,
            project_id: input.project_id,
            title: input.title.trim().into(),
            description: input.description,
            status: TaskStatus::Todo,
            priority: input.priority,
            planned_on: input.planned_on,
            due: input.due,
            tags: input.tags.into_iter().map(|s| s.trim().into()).collect(),
            checklist: input.checklist,
            file_links: input.file_links,
            source: None,
            created_at: time.clone(),
            updated_at: time,
            completed_at: None,
            deleted_at: None,
            revision: 1,
            extensions: input.extensions,
        };
        task.validate()?;
        Ok(task)
    }
    pub fn validate(&self) -> Result<()> {
        schema(self.schema_version)?;
        text(&self.title, 1, 300, "title")?;
        if self.title.trim() != self.title || self.description.len() > 65536 || self.revision == 0 {
            return Err(ApiError::field("task", "Некорректная задача"));
        }
        if self.id.get_version_num() != 4
            && !(self.id.get_version_num() == 5 && self.source.is_some())
        {
            return Err(ApiError::field(
                "id",
                "Задаче нужен UUIDv4 или календарный UUIDv5",
            ));
        }
        timestamp(&self.created_at)?;
        timestamp(&self.updated_at)?;
        if (self.status == TaskStatus::Done) != self.completed_at.is_some() {
            return Err(ApiError::field(
                "completed_at",
                "Статус done должен иметь completed_at",
            ));
        }
        for v in [&self.completed_at, &self.deleted_at].into_iter().flatten() {
            timestamp(v)?;
        }
        if let Some(v) = &self.planned_on {
            date(v)?;
        }
        if let Some(due) = &self.due {
            match due {
                Due::Date { date: v } => date(v)?,
                Due::Datetime { at, timezone } => {
                    timestamp(at)?;
                    if timezone.parse::<chrono_tz::Tz>().is_err() {
                        return Err(ApiError::field("timezone", "Неизвестный часовой пояс IANA"));
                    }
                }
            }
        }
        if self.tags.len() > 20 || self.checklist.len() > 100 || self.file_links.len() > 20 {
            return Err(ApiError::field("task", "Превышен лимит элементов"));
        }
        let mut tags = HashSet::new();
        for tag in &self.tags {
            text(tag, 1, 40, "tags")?;
            if tag.trim() != tag || !tags.insert(tag.case_fold().collect::<String>()) {
                return Err(ApiError::field(
                    "tags",
                    "Повторяющиеся или неприведённые метки",
                ));
            }
        }
        let mut ids = HashSet::new();
        for item in &self.checklist {
            text(&item.text, 1, 500, "checklist")?;
            if !ids.insert(item.id) {
                return Err(ApiError::field("checklist", "Повторяющийся ID пункта"));
            }
        }
        for link in &self.file_links {
            text(&link.label, 0, 120, "file_links")?;
            let p = std::path::Path::new(&link.path);
            if link.path.is_empty()
                || link.path.contains('\0')
                || link.path.contains('\\')
                || p.is_absolute()
                || p.components()
                    .any(|c| !matches!(c, std::path::Component::Normal(_)))
            {
                return Err(ApiError::field(
                    "file_links",
                    "Путь должен быть относительным без ..",
                ));
            }
        }
        if let Some(source) = &self.source {
            if source.key.len() != 64
                || !source.key.bytes().all(|b| b.is_ascii_hexdigit())
                || source.last_applied_content_hash.len() != 64
                || !source
                    .last_applied_content_hash
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit())
                || source.uid.is_empty()
                || source.occurrence_key.is_empty()
            {
                return Err(ApiError::field(
                    "source",
                    "Некорректное календарное происхождение",
                ));
            }
            timestamp(&source.start)?;
            timestamp(&source.end)?;
            if source.timezone.parse::<chrono_tz::Tz>().is_err() {
                return Err(ApiError::field(
                    "source.timezone",
                    "Неизвестный часовой пояс",
                ));
            }
            let allowed = [
                "title",
                "description",
                "planned_on",
                "due",
                "priority",
                "tags",
                "checklist",
            ];
            let mut fields = HashSet::new();
            for field in &source.managed_fields {
                if !allowed.contains(&field.as_str()) || !fields.insert(field) {
                    return Err(ApiError::field(
                        "source.managed_fields",
                        "Некорректное управляемое поле",
                    ));
                }
            }
        }
        if serde_json::to_vec(&self.extensions).unwrap().len() > 16384 {
            return Err(ApiError::field("extensions", "Расширения превышают 16 KiB"));
        }
        if serde_json::to_vec(self).unwrap().len() > 262144 {
            return Err(ApiError::field("task", "Файл задачи превышает 256 KiB"));
        }
        Ok(())
    }
    pub fn apply(&mut self, patch: TaskPatch) -> Result<()> {
        if let Some(title) = patch.title {
            self.title = title.trim().into();
        }
        if let Some(status) = patch.status {
            if status == TaskStatus::Done && self.status != TaskStatus::Done {
                self.completed_at = Some(now());
            } else if status != TaskStatus::Done {
                self.completed_at = None;
            }
            self.status = status;
        }
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| ApiError::field("revision", "Исчерпан счётчик revision"))?;
        self.updated_at = now();
        self.validate()
    }
}

/// Reject duplicate keys at every nesting level, before DTO decoding.
pub fn strict_json(bytes: &[u8]) -> Result<Value> {
    struct Strict(Value);
    impl<'de> Deserialize<'de> for Strict {
        fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            struct Visitor;
            impl<'de> serde::de::Visitor<'de> for Visitor {
                type Value = Strict;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                    write!(f, "JSON with unique keys")
                }
                fn visit_map<A: serde::de::MapAccess<'de>>(
                    self,
                    mut m: A,
                ) -> std::result::Result<Strict, A::Error> {
                    let mut out = Map::new();
                    while let Some((k, v)) = m.next_entry::<String, Strict>()? {
                        if out.insert(k, v.0).is_some() {
                            return Err(serde::de::Error::custom("duplicate JSON key"));
                        }
                    }
                    Ok(Strict(Value::Object(out)))
                }
                fn visit_seq<A: serde::de::SeqAccess<'de>>(
                    self,
                    mut a: A,
                ) -> std::result::Result<Strict, A::Error> {
                    let mut out = Vec::new();
                    while let Some(v) = a.next_element::<Strict>()? {
                        out.push(v.0);
                    }
                    Ok(Strict(Value::Array(out)))
                }
                fn visit_bool<E: serde::de::Error>(
                    self,
                    v: bool,
                ) -> std::result::Result<Strict, E> {
                    Ok(Strict(v.into()))
                }
                fn visit_str<E: serde::de::Error>(self, v: &str) -> std::result::Result<Strict, E> {
                    Ok(Strict(v.into()))
                }
                fn visit_string<E: serde::de::Error>(
                    self,
                    v: String,
                ) -> std::result::Result<Strict, E> {
                    Ok(Strict(v.into()))
                }
                fn visit_i64<E: serde::de::Error>(self, v: i64) -> std::result::Result<Strict, E> {
                    Ok(Strict(v.into()))
                }
                fn visit_u64<E: serde::de::Error>(self, v: u64) -> std::result::Result<Strict, E> {
                    Ok(Strict(v.into()))
                }
                fn visit_f64<E: serde::de::Error>(self, v: f64) -> std::result::Result<Strict, E> {
                    serde_json::Number::from_f64(v)
                        .map(|n| Strict(Value::Number(n)))
                        .ok_or_else(|| E::custom("invalid number"))
                }
                fn visit_none<E: serde::de::Error>(self) -> std::result::Result<Strict, E> {
                    Ok(Strict(Value::Null))
                }
                fn visit_unit<E: serde::de::Error>(self) -> std::result::Result<Strict, E> {
                    Ok(Strict(Value::Null))
                }
            }
            d.deserialize_any(Visitor)
        }
    }
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let value =
        Strict::deserialize(&mut decoder).map_err(|e| ApiError::field("json", &e.to_string()))?;
    decoder
        .end()
        .map_err(|e| ApiError::field("json", &e.to_string()))?;
    Ok(value.0)
}
pub fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| ApiError::field("params", &e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_keys_at_any_depth_and_unknown_fields_rejected() {
        assert!(strict_json(br#"{"extensions":{"a":1,"a":2}}"#).is_err());
        let value = serde_json::json!({"project_id":Uuid::new_v4(),"request_id":Uuid::new_v4(),"title":"ok","actor":"admin"});
        assert!(decode::<CreateTask>(value).is_err());
    }
    #[test]
    fn title_casefold_tags_dates_and_status_consistency() {
        let mut create:CreateTask=decode(serde_json::json!({"project_id":Uuid::new_v4(),"request_id":Uuid::new_v4(),"title":"  Тест  ","tags":["Straße","STRASSE"]})).unwrap();
        assert!(Task::from_create(create.clone(), Uuid::new_v4()).is_err());
        create.tags.clear();
        create.planned_on = Some("2026-02-30".into());
        assert!(Task::from_create(create.clone(), Uuid::new_v4()).is_err());
        create.planned_on = None;
        let mut task = Task::from_create(create, Uuid::new_v4()).unwrap();
        task.status = TaskStatus::Done;
        assert!(task.validate().is_err());
    }
    #[test]
    fn saved_schema_requires_nullable_fields() {
        let schema = schemars::schema_for!(Task);
        let value = serde_json::to_value(schema).unwrap();
        assert!(
            value["required"]
                .as_array()
                .unwrap()
                .contains(&Value::String("source".into()))
        );
        assert!(
            value["properties"]["source"]["anyOf"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["type"] == "null")
        );
    }
}
