//! One local host adapter per trusted MCP client. The socket is private to
//! the host and its worker. Public traffic must go through the worker only.
use dombrowser_connections::{private_router, Grant};
use serde::Deserialize;
use std::{env, fs, os::unix::fs::PermissionsExt, path::Path};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    origin: String,
    client: String,
    grants: Vec<Grant>,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let args: Vec<_> = env::args_os().collect();
    let [_, config, document, socket] = args.as_slice() else {
        return Err("usage: dombrowser-connections HOST.json CLIENT.json PRIVATE_SOCKET".into());
    };
    let parent = Path::new(socket)
        .parent()
        .ok_or("missing socket directory")?;
    if fs::metadata(parent)?.permissions().mode() & 0o077 != 0 {
        return Err("socket directory must be private to the host".into());
    }
    let cfg: Config = serde_json::from_slice(&fs::read(config)?)?;
    let app = private_router(&cfg.origin, &cfg.client, &fs::read(document)?, cfg.grants).await?;
    let listener = tokio::net::UnixListener::bind(socket)?;
    eprintln!("DOMBrowser Connections ready");
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let mut stop =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM handler");
            tokio::select! { _ = stop.recv() => (), _ = tokio::signal::ctrl_c() => () }
        })
        .await;
    fs::remove_file(socket)?;
    Ok(result?)
}
