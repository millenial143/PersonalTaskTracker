use ltt_sync_server::{Models, State, api, store, worker};
use std::{env, path::PathBuf};
#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("{}: {}", e.code, e.message);
        std::process::exit(1)
    }
}
async fn run() -> ltt_sync_server::Result<()> {
    let root = PathBuf::from(env::var("LTT_SERVER_DATA").unwrap_or("./server-data".into()));
    let models = match (env::var("LTT_ASR_URL"), env::var("LTT_LLM_URL")) {
        (Ok(asr_url), Ok(llm_url)) => Some(Models {
            asr_url,
            llm_url,
            asr_key: env::var("LTT_ASR_KEY").unwrap_or_default(),
            llm_key: env::var("LTT_LLM_KEY").unwrap_or_default(),
        }),
        _ => None,
    };
    let state = State::open(root, models)?;
    let args: Vec<_> = env::args().skip(1).collect();
    match args.first().map(String::as_str).unwrap_or("serve") {
        "init" => {
            println!("{}", store::info(&*state.lock()?)?);
        }
        "key" if args.len() == 3 => {
            let (id, key) = store::issue_key(&*state.lock()?, &args[2], &args[1])?;
            println!("{}", serde_json::json!({"device_id":id,"key":key}));
        }
        "revoke" if args.len() == 2 => {
            ltt_sync_server::uuid(&args[1])?;
            let n = state
                .lock()?
                .execute("UPDATE devices SET revoked=1 WHERE id=?1", [&args[1]])?;
            if n == 0 {
                return Err(ltt_sync_server::Error::bad("Unknown device"));
            }
            println!("Device revoked");
        }
        "serve" => {
            let _process_lock = store::serve_lock(&state)?;
            let address = env::var("LTT_SERVER_BIND").unwrap_or("127.0.0.1:18766".into());
            let listener = tokio::net::TcpListener::bind(&address).await?;
            if state.models.is_some() {
                tokio::spawn(worker::run(state.clone()));
            }
            println!("LTT sync server listening on {address}");
            axum::serve(listener, api::router(state))
                .with_graceful_shutdown(async {
                    let _ = tokio::signal::ctrl_c().await;
                })
                .await?;
        }
        _ => {
            return Err(ltt_sync_server::Error::bad(
                "Usage: ltt-sync-server [serve|init|key desktop|mobile NAME|revoke DEVICE_ID]",
            ));
        }
    }
    Ok(())
}
