use ltt_domain::*;
use schemars::schema_for;
fn main() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    std::fs::create_dir_all(root.join("schemas")).unwrap();
    macro_rules! emit {($($t:ty),*)=>{$( {let schema=schema_for!($t);std::fs::write(root.join("schemas").join(concat!(stringify!($t),".json")),format!("{}\n",serde_json::to_string_pretty(&schema).unwrap())).unwrap();} )*};}
    emit!(
        ApiError,
        Project,
        Registry,
        StorageManifest,
        Task,
        ProjectView,
        ProjectsList,
        TaskView,
        TasksList,
        ConnectProject,
        GetTask,
        ListTasks,
        CreateTask,
        UpdateTask,
        Empty,
        ProjectId
    );
    let methods = root.join("schemas/methods");
    std::fs::create_dir_all(&methods).unwrap();
    macro_rules! method {($name:literal,$request:ty,$response:ty)=>{{let value=serde_json::json!({"method":$name,"params":schema_for!($request),"result":schema_for!($response),"error":schema_for!(ApiError)}); std::fs::write(methods.join(concat!($name,".json")),format!("{}\n",serde_json::to_string_pretty(&value).unwrap())).unwrap();}};}
    method!("projects.list", Empty, ProjectsList);
    method!("projects.get", ProjectId, ProjectView);
    method!("projects.connect", ConnectProject, ProjectView);
    method!("tasks.list", ListTasks, TasksList);
    method!("tasks.get", GetTask, TaskView);
    method!("tasks.create", CreateTask, TaskView);
    method!("tasks.update", UpdateTask, TaskView);
}
