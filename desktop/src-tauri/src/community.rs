use crate::http;
use alyp_engine::{
    settings::{MAX_PLAYSTYLE_BYTES, MAX_PROFILE_BYTES},
    strategy::parse_playstyle,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::{path::Path, time::Duration};
use tokio::task::JoinSet;

async fn get(path: &str, limit: usize) -> Result<Value> {
    let response = http::client()?
        .get(format!("https://api.github.com/repos/PylaAI/PylaAI/{path}"))
        .timeout(Duration::from_secs(12))
        .send()
        .await?
        .error_for_status()?;
    http::json(response, limit).await
}

async fn style(sha: String, size: usize) -> Result<Value> {
    let blob = get(&format!("git/blobs/{sha}"), 2 * size + 4096).await?;
    ensure!(
        blob["sha"] == sha && blob["encoding"] == "base64",
        "Unexpected playstyle response"
    );
    let content = blob["content"].as_str().context("Missing playstyle")?;
    let raw = STANDARD.decode(content.replace(['\n', '\r'], ""))?;
    ensure!(raw.len() == size, "Incomplete playstyle");
    parse_playstyle(&raw)
}

// Only fetch the public library on demand. A listing pins each download to a
// Git blob, even if the default branch changes while the library is open.
pub async fn list() -> Result<Value> {
    let entries = get("contents/playstyles", 256 * 1024).await?;
    let mut budget = MAX_PROFILE_BYTES;
    let mut pending = JoinSet::new();
    let mut styles = Vec::new();
    let mut count = 0;
    for entry in entries.as_array().context("Missing playstyles")? {
        if entry["type"] != "file"
            || !entry["name"]
                .as_str()
                .and_then(|name| Path::new(name).extension())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("pyla"))
        {
            continue;
        }
        let Some(sha) = entry["sha"]
            .as_str()
            .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            continue;
        };
        let Some(size) = entry["size"]
            .as_u64()
            .filter(|&n| n > 0 && n <= budget.min(MAX_PLAYSTYLE_BYTES) as u64)
        else {
            continue;
        };
        budget -= size as usize;
        pending.spawn(style(sha.to_owned(), size as usize));
        if pending.len() >= 4
            && let Some(Ok(Ok(item))) = pending.join_next().await
        {
            styles.push(item);
        }
        count += 1;
        if count == 32 {
            break;
        }
    }
    while let Some(result) = pending.join_next().await {
        if let Ok(Ok(item)) = result {
            styles.push(item);
        }
    }
    ensure!(!styles.is_empty(), "No playstyles available");
    Ok(Value::Array(styles))
}
