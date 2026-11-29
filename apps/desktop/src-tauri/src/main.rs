use std::{ffi::OsString, path::PathBuf};

use serde_json::{Value, json};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

struct TrackerState {
    data_dir: PathBuf,
    executable: PathBuf,
}

fn bridge_error(message: impl Into<String>) -> Value {
    json!({"code":"INTEGRATION_UNAVAILABLE", "message":message.into(), "field_errors":{}, "retryable":true, "request_id":null, "current":null})
}

#[tauri::command]
async fn tracker_bootstrap(state: State<'_, TrackerState>) -> Result<Value, Value> {
    let data_dir = state.data_dir.clone();
    let executable = state.executable.clone();
    tauri::async_runtime::spawn_blocking(move || {
        ltt_service::ensure_service(&executable, &data_dir).map_err(bridge_error)?;
        ltt_service::tracker_request(&data_dir, "projects.list", json!({})).map_err(|error| {
            serde_json::to_value(error).unwrap_or_else(|_| bridge_error("Ошибка службы"))
        })
    })
    .await
    .map_err(|error| bridge_error(format!("Ошибка фоновой операции: {error}")))?
}

#[tauri::command]
async fn tracker_request(
    method: String,
    params: Value,
    state: State<'_, TrackerState>,
) -> Result<Value, Value> {
    if !matches!(
        method.as_str(),
        "projects.list"
            | "projects.connect"
            | "tasks.list"
            | "tasks.get"
            | "tasks.create"
            | "tasks.update"
    ) {
        return Err(
            json!({"code":"ACCESS_DENIED", "message":"Эта операция недоступна в интерфейсе P02", "field_errors":{}, "retryable":false, "request_id":null, "current":null}),
        );
    }
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        ltt_service::tracker_request(&data_dir, &method, params).map_err(|error| {
            serde_json::to_value(error).unwrap_or_else(|_| bridge_error("Ошибка службы"))
        })
    })
    .await
    .map_err(|error| bridge_error(format!("Ошибка фоновой операции: {error}")))?
}

#[tauri::command]
async fn choose_project_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Выберите папку проекта")
            .blocking_pick_folder()
            .map(|file| {
                let path = file
                    .into_path()
                    .map_err(|error| format!("Некорректный путь: {error}"))?;
                path.into_os_string()
                    .into_string()
                    .map_err(|_| "Путь должен быть в UTF-8".to_string())
            })
            .transpose()
    })
    .await
    .map_err(|error| format!("Не удалось открыть выбор папки: {error}"))?
}

fn main() {
    let mut arguments: Vec<OsString> = std::env::args_os().collect();
    if arguments.get(1).is_some_and(|arg| arg == "--ltt-cli") {
        arguments.remove(1);
        if let Err(error) = ltt_service::run_cli(arguments) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = match std::env::var_os("LTT_DATA_DIR") {
                Some(path) if !path.is_empty() => PathBuf::from(path),
                Some(_) => return Err("LTT_DATA_DIR не может быть пустым".into()),
                None => app.path().data_dir()?.join("ltt-stage2"),
            };
            if !data_dir.is_absolute() {
                return Err("LTT_DATA_DIR должен быть абсолютным путём".into());
            }
            let executable = match std::env::var_os("APPIMAGE") {
                Some(path) => {
                    let path = PathBuf::from(path);
                    if !path.is_absolute() || !path.is_file() {
                        return Err(
                            "APPIMAGE должен указывать на существующий абсолютный путь".into()
                        );
                    }
                    path
                }
                None => std::env::current_exe()?,
            };
            app.manage(TrackerState {
                data_dir,
                executable,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tracker_bootstrap,
            tracker_request,
            choose_project_folder
        ])
        .run(tauri::generate_context!())
        .expect("Не удалось запустить окно Local Task Tracker");
}
