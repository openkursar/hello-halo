pub mod admin;
pub mod page;
mod jsonl;
mod latest;
pub use latest::latest_session;
use crate::{
    core::{input_profile::Origin, tool_context::history::{merge, read_snapshot, valid_record}},
    error::{Error, Result},
    harness::{ResolvedHarness, TextId},
    js::{data::stringify, trim_js},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
};
use tokio::{
    fs::{self, File, OpenOptions},
    io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader},
};

const MAX_HISTORY_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_HISTORY_MESSAGES: usize = 4096;
const MAX_LINE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ORIGIN_BYTES: usize = 1024 * 1024;

fn origin_bytes(entry: &Value) -> usize {
    let Some(value) = entry.get("inputOrigin") else { return 0; };
    if value["v"] != 1 || value.as_object().is_none_or(|fields| fields.len() != 2) { return 0; }
    let ranges = value["ranges"].as_array().is_some_and(|rows| rows.len() <= 64 && rows.iter().all(|row| {
        row.as_object().is_some_and(|item| item.len() == 4) && row["block"].is_u64()
            && row["start"].is_u64() && row["end"].is_u64() && row["category"].as_str().is_some_and(|s| s.len() <= 16)
    }));
    let results = value["results"].as_array().is_some_and(|rows| rows.len() <= 1024 && rows.iter().all(|row| {
        row.as_array().is_some_and(|pair| pair.len() == 2) && row[0].is_u64() && row[1].as_str().is_some_and(|s| s.len() <= 16)
    }));
    if ranges || results || value["text"] == "skill_body" {
        stringify(value).len() + b",\"inputOrigin\":".len()
    } else { 0 }
}

pub fn transcript_path(session_id: &str, options: &Value) -> PathBuf {
    let cwd = options["cwd"].as_str().unwrap_or("");
    let project: String = cwd
        .encode_utf16()
        .map(|code| {
            if code < 128 && (code as u8).is_ascii_alphanumeric() {
                char::from_u32(code as u32).unwrap()
            } else {
                '-'
            }
        })
        .collect();
    Path::new(&crate::tools::config_dir(options))
        .join("projects")
        .join(project)
        .join(format!("{session_id}.jsonl"))
}

pub(crate) const UNSUPPORTED_MEDIA_VERSION: &str = "UNSUPPORTED_MEDIA_VERSION";

fn unsupported_media() -> Error {
    tracing::warn!(code = UNSUPPORTED_MEDIA_VERSION, "Transcript requires a newer media reader");
    Error::new(
        UNSUPPORTED_MEDIA_VERSION,
        "This conversation uses a newer image format. Upgrade the application to continue.",
    )
}

fn check_media_prefix(line: &[u8]) -> Result<()> {
    if line.starts_with(b"{\"mediaVersion\":") {
        return Err(unsupported_media());
    }
    Ok(())
}

fn check_media_record(entry: &Value) -> Result<()> {
    if entry.get("mediaVersion").is_some() {
        return Err(unsupported_media());
    }
    Ok(())
}

pub fn resume_error(reason: &str) -> Error {
    Error::new(
        "RESUME_HISTORY_UNAVAILABLE",
        format!("Stored session history cannot be restored as recorded ({reason})"),
    )
    .with_details(json!({"name":"ResumeHistoryError","reason":reason}))
}

#[derive(Clone)]
pub struct Journal {
    inner: std::sync::Arc<tokio::sync::Mutex<JournalState>>,
    #[cfg(test)]
    checkpoint_gate: std::sync::Arc<std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>>,
    #[cfg(test)]
    append_gate: std::sync::Arc<std::sync::Mutex<Option<(std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>, bool)>>>,
}
impl Journal {
    pub async fn new(session_id: &str, options: &Value) -> Result<Self> {
        Ok(Self {
            inner: std::sync::Arc::new(tokio::sync::Mutex::new(
                JournalState::new(session_id, options).await?,
            )),
            #[cfg(test)]
            checkpoint_gate: Default::default(),
            #[cfg(test)]
            append_gate: Default::default(),
        })
    }
    pub async fn append(
        &self,
        kind: &str,
        message: Value,
        uuid: &str,
        response: Option<&str>,
        strict: bool,
    ) -> Result<()> {
        self.append_observed(kind, message, uuid, response, strict, None).await
    }
    pub(crate) async fn append_observed(
        &self, kind: &str, message: Value, uuid: &str, response: Option<&str>, strict: bool,
        origin: Option<Value>,
    ) -> Result<()> {
        #[cfg(test)]
        {
            let gate = self.append_gate.lock().unwrap().take();
            if let Some((entered, released, discovery_only)) = gate {
                let eligible = !discovery_only
                    || (kind == "user"
                        && message
                            .get("toolContext")
                            .and_then(|value| value.get("discoveries"))
                            .is_some());
                if eligible {
                    entered.store(true, std::sync::atomic::Ordering::SeqCst);
                    released.notified().await;
                } else {
                    *self.append_gate.lock().unwrap() = Some((entered, released, discovery_only));
                }
            }
        }
        self.inner
            .lock()
            .await
            .append(kind, message, uuid, response, strict, origin)
            .await
    }
    pub(crate) fn checkpoint_excess(error: &Error) -> Option<usize> {
        if error.code != "CHECKPOINT_SIZE" {
            return None;
        }
        let bytes = usize::try_from(error.details.as_ref()?["bytes"].as_u64()?).ok()?;
        bytes.checked_sub(MAX_CHECKPOINT_BYTES)
    }

    pub async fn checkpoint(&self, messages: &[Value], summary: &str) -> Result<()> {
        self.checkpoint_observed(messages, summary, None).await
    }
    pub(crate) async fn checkpoint_observed(&self, messages: &[Value], summary: &str, origins: Option<Value>) -> Result<()> {
        #[cfg(test)]
        {
            let gate = self.checkpoint_gate.lock().unwrap().take();
            if let Some((entered, released)) = gate {
                let _ = entered.send(());
                released.await.expect("checkpoint test gate must be released");
            }
        }
        self.inner.lock().await.checkpoint(messages, summary, origins).await
    }
    #[cfg(test)]
    pub(crate) fn pause_next_append(&self) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        self.pause_append(false)
    }
    #[cfg(test)]
    pub(crate) fn pause_next_discovery_append(&self) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        self.pause_append(true)
    }
    #[cfg(test)]
    fn pause_append(&self, discovery_only: bool) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        *self.append_gate.lock().unwrap() = Some((entered.clone(), release.clone(), discovery_only));
        (entered, release)
    }
    #[cfg(test)]
    pub(crate) fn pause_next_checkpoint(&self) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (entered, observed) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        *self.checkpoint_gate.lock().unwrap() = Some((entered, released));
        (observed, release)
    }
    pub async fn flush(&self) -> Result<()> {
        self.inner.lock().await.flush().await
    }
    pub async fn record_empty_history(&self) {
        self.inner.lock().await.record_empty_history().await
    }
    pub async fn set_tool_context_mode(&self) {
        self.inner.lock().await.tool_context_mode = true;
    }
    pub async fn has_complete_history(&self) -> bool { let state=self.inner.lock().await;state.enabled&&!state.write_failed }
}

struct JournalState {
    path: PathBuf,
    session_id: String,
    cwd: String,
    parent: Option<String>,
    branch: Option<String>,
    enabled: bool,
    tool_context_mode: bool,
    write_failed: bool,
    /// The journal file is known to hold this session's records.
    established: bool,
}

async fn probe_git_branch(cwd: &str, options: &Value) -> Option<String> {
    let mut command = tokio::process::Command::new("git");
    command.args(["rev-parse", "--abbrev-ref", "HEAD"]).current_dir(cwd).env_clear()
        .envs(crate::core::conventions::merged_environment(&crate::core::conventions::process_environment(options), &[], cfg!(windows)))
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)] command.creation_flags(0x08000000);
    #[cfg(unix)] command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => { tracing::warn!(error=%error,"Git branch probe could not start"); return None; }
    };
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let owner = std::sync::Arc::new(crate::processes::OwnedProcesses::default());
    let process = owner.track(child, cfg!(unix));
    async fn capture(stream: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        stream.take(1_048_577).read_to_end(&mut bytes).await?;
        Ok(bytes)
    }
    let operation = async {
        let (output, errors) = tokio::join!(capture(stdout), capture(stderr));
        let (output, errors) = (output?, errors?);
        if output.len() > 1_048_576 || errors.len() > 1_048_576 {
            process.abort_now();
            tracing::warn!("Git branch probe output exceeded its capture limit");
            return Ok(None);
        }
        let status = process.wait().await?;
        let text = String::from_utf8_lossy(&output);
        let text = trim_js(&text);
        Ok::<_, std::io::Error>((status.success() && !text.is_empty()).then(|| text.to_owned()))
    };
    match tokio::time::timeout(std::time::Duration::from_secs(2), operation).await {
        Ok(Ok(branch)) => branch,
        outcome => {
            let pid = process.id();
            process.abort_now();
            match tokio::time::timeout(std::time::Duration::from_millis(250), process.wait()).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::warn!(?pid, error=%error, "Git branch probe exit could not be observed after termination"),
                Err(_) => tracing::warn!(?pid, "Git branch probe exit remained unconfirmed after termination"),
            }
            match outcome {
                Ok(Err(error)) => tracing::warn!(error=%error,"Git branch probe could not finish"),
                Err(_) => tracing::warn!("Git branch probe exceeded its deadline"),
                _ => unreachable!(),
            }
            None
        }
    }
}

impl JournalState {
    pub async fn new(session_id: &str, options: &Value) -> Result<Self> {
        let cwd = options["cwd"].as_str().unwrap_or("").to_owned();
        let enabled = !cwd.is_empty() && options["persistSession"] != false && options["nativeQuery"] != true;
        let branch = if enabled { probe_git_branch(&cwd, options).await } else { None };
        Ok(Self {
            path: transcript_path(session_id, options),
            session_id: session_id.into(),
            enabled,
            cwd,
            parent: None,
            branch,
            tool_context_mode: false,
            write_failed: false,
            established: false,
        })
    }

    pub async fn append(
        &mut self,
        kind: &str,
        message: Value,
        uuid: &str,
        response: Option<&str>,
        strict: bool,
        origin: Option<Value>,
    ) -> Result<()> {
        let mut entry = json!({"type":kind});
        if let Some(origin) = origin { entry["inputOrigin"] = origin; }
        if let Some(response) = response {
            entry["responseUuid"] = json!(response);
        }
        entry["message"] = message;
        entry["uuid"] = json!(uuid);
        entry["parentUuid"] = json!(self.parent);
        self.metadata(&mut entry);
        let result = self.write(&entry).await;
        if result.is_ok() && ["user", "assistant"].contains(&kind) {
            self.parent = Some(uuid.into());
        }
        if strict { result } else { Ok(()) }
    }

    pub async fn checkpoint(&mut self, messages: &[Value], summary: &str, origins: Option<Value>) -> Result<()> {
        if messages.is_empty()
            || messages.len() > MAX_HISTORY_MESSAGES
            || !messages.iter().all(valid_message)
        {
            return Err(Error::new(
                "INVALID_CHECKPOINT",
                "Compact checkpoint requires 1 to 4096 valid messages",
            ));
        }
        let snapshot = read_snapshot(messages)?;
        let tool_context = self.tool_context_mode || snapshot.is_some();
        let mut entry = json!({"type":"compact_checkpoint","checkpointVersion":if snapshot.is_some() { 2 } else { 1 },"uuid":uuid::Uuid::new_v4().to_string(),"summary":summary,"messages":messages,"parentUuid":self.parent});
        self.metadata(&mut entry);
        if let Some(origins) = origins {
            entry["inputOrigins"] = origins;
        }
        self.write_record(&entry, tool_context).await?;
        self.tool_context_mode = tool_context;
        Ok(())
    }

    fn metadata(&self, entry: &mut Value) {
        entry["sessionId"] = json!(self.session_id);
        entry["timestamp"] =
            json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        entry["isSidechain"] = json!(false);
        entry["userType"] = json!("external");
        entry["cwd"] = json!(self.cwd);
        entry["version"] = json!("1.0.0");
        if let Some(branch) = &self.branch {
            entry["gitBranch"] = json!(branch);
        }
    }

    async fn write(&mut self, entry: &Value) -> Result<()> {
        let tool_context_mode = self.tool_context_mode;
        self.write_record(entry, tool_context_mode).await
    }

    async fn write_record(&mut self, entry: &Value, tool_context_mode: bool) -> Result<()> {
        if !self.enabled {
            return Ok(());
        }
        let result: Result<()> = async {
            let has_context = ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
                && entry["message"].get("toolContext").is_some();
            if has_context && !valid_record(&entry["message"]["toolContext"]) {
                return Err(Error::new(
                    "INVALID_TOOL_CONTEXT",
                    "Invalid tool context journal metadata",
                ));
            }
            let mut stored = if has_context || tool_context_mode {
                json!({"toolContextVersion":2,"toolContextRecord":has_context})
            } else {
                json!({})
            };
            stored
                .as_object_mut()
                .unwrap()
                .extend(entry.as_object().unwrap().clone());
            let mut text = stringify(&stored);
            text.push('\n');
            // The reader counts the version prefix and newline as part of the record.
            let checkpoint = entry["type"] == "compact_checkpoint";
            let (limit, field) = if checkpoint {
                (MAX_CHECKPOINT_BYTES, "inputOrigins")
            } else {
                (MAX_LINE_BYTES as usize, "inputOrigin")
            };
            if text.len() > limit && stored.as_object_mut().unwrap().shift_remove(field).is_some() {
                drop(text);
                text = stringify(&stored);
                text.push('\n');
                if text.len() <= limit {
                    tracing::warn!(session_id=%self.session_id, field, "Omitted optional input origins to fit the journal record");
                }
            }
            if checkpoint && text.len() > limit {
                return Err(Error::new(
                    "CHECKPOINT_SIZE",
                    "Compact checkpoint exceeds the 16 MiB restoration limit",
                ).with_details(json!({"bytes":text.len()})));
            }
            fs::create_dir_all(self.path.parent().unwrap()).await?;
            let mut file = OpenOptions::new().create(true).append(true).open(&self.path).await?;
            file.write_all(text.as_bytes()).await?;
            file.flush().await?;
            Ok(())
        }
        .await;
        match &result {
            Ok(()) => self.established = true,
            Err(error) if error.code == "CHECKPOINT_SIZE" => return result,
            Err(error) => {
                self.write_failed = true;
                tracing::warn!(session_id=%self.session_id, entry_type=%entry["type"], code=%error.code, "Failed to append entry; transcript may be incomplete on resume");
            }
        }
        result
    }

    /// Gives a session whose history is still empty a journal, so resuming its published ID
    /// finds one. Written without the tool-context prefix so readers that predate it skip it.
    pub async fn record_empty_history(&mut self) {
        if !self.enabled || self.established {
            return;
        }
        if fs::metadata(&self.path).await.is_ok_and(|metadata| metadata.is_file()) {
            self.established = true;
            return;
        }
        let mut entry = json!({"type":"empty_history","uuid":uuid::Uuid::new_v4().to_string(),"parentUuid":self.parent});
        self.metadata(&mut entry);
        let _ = self.write_record(&entry, false).await;
    }

    pub async fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

#[derive(Clone)]
struct Record {
    message: Value,
    bytes: usize,
    reply: Option<String>,
    attached: bool,
    checkpoint: bool,
    origin: Option<Box<Origin>>,
    origin_bytes: usize,
}

pub struct ReadReport {
    pub messages: Vec<Value>,
    pub damaged: usize,
    pub omitted: usize,
    pub anchor_found: bool,
    pub tool_context: bool,
    pub tool_context_damaged: bool,
    /// The journal records an empty history, followed by no conversation record or damage.
    pub empty_history: bool,
}

pub async fn read_report(path: &Path, anchor: Option<&str>) -> Result<ReadReport> {
    read_report_with_harness(path, anchor, &crate::harness::baseline()).await
}

pub async fn read_report_with_harness(
    path: &Path,
    anchor: Option<&str>,
    harness: &ResolvedHarness,
) -> Result<ReadReport> {
    read_observed(path, anchor, harness, None).await
}

pub(crate) async fn read_observed(
    path: &Path, anchor: Option<&str>, harness: &ResolvedHarness,
    mut origins: Option<&mut BTreeMap<usize, Origin>>,
) -> Result<ReadReport> {
    let mut file = File::open(path).await.map_err(|error| {
        resume_error(if error.kind() == std::io::ErrorKind::NotFound {
            "missing"
        } else {
            "unreadable"
        })
    })?;
    let size = file.metadata().await?.len();
    let start = if anchor.is_none() {
        size.saturating_sub(MAX_HISTORY_BYTES as u64)
    } else {
        0
    };
    let mut tool_context = false;
    let mut sidechain: Option<bool> = None;
    if start > 0 {
        sidechain = Some(false);
        let mut prefix = vec![0; 64 * 1024];
        let count = file.read(&mut prefix).await?;
        let first = prefix[..count]
            .split(|byte| *byte == b'\n')
            .next()
            .unwrap_or(&[]);
        check_media_prefix(first)?;
        tool_context = first.starts_with(b"{\"toolContextVersion\":");
        if let Ok(first) = serde_json::from_slice::<Value>(first) {
            check_media_record(&first)?;
            sidechain = Some(first["type"] == "agent_task" || first["isSidechain"] == true);
            tool_context |= first["message"].get("toolContext").is_some()
                || first["checkpointVersion"].as_f64() == Some(2.0);
        }
    }
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut reader = BufReader::new(file);
    let mut omitted = usize::from(start > 0);
    if start > 0 {
        let mut discarded = Vec::new();
        reader.read_until(b'\n', &mut discarded).await?;
    }
    let mut records = VecDeque::<Record>::new();
    let mut input_origins = origins.as_ref().map(|_| crate::core::input_profile::OriginReader::default());
    let mut metadata_bytes = 0;
    let (mut bytes, mut damaged, mut anchor_found) = (0usize, 0usize, anchor.is_none());
    let mut tool_context_damaged = false;
    let mut empty_history = false;
    loop {
        let mut line = Vec::new();
        let mut bounded = (&mut reader).take(MAX_LINE_BYTES + 1);
        let count = bounded.read_until(b'\n', &mut line).await?;
        if count == 0 {
            break;
        }
        check_media_prefix(&line)?;
        if count as u64 > MAX_LINE_BYTES {
            omitted += 1;
            if !line.ends_with(b"\n") {
                loop {
                    line.clear();
                    let mut bounded = (&mut reader).take(MAX_LINE_BYTES);
                    if bounded.read_until(b'\n', &mut line).await? == 0 || line.ends_with(b"\n") {
                        break;
                    }
                }
            }
            continue;
        }
        let entry: Value = match serde_json::from_slice(&line) {
            Ok(entry) => entry,
            Err(_) => {
                damaged += 1;
                if line.starts_with(b"{\"toolContextVersion\":") {
                    tool_context = true;
                    tool_context_damaged = true;
                }
                continue;
            }
        };
        check_media_record(&entry)?;
        if sidechain.is_some_and(|value| value != (entry["isSidechain"] == true)) {
            continue;
        }
        let anchored = anchor.is_some_and(|anchor| entry["uuid"].as_str() == Some(anchor));
        anchor_found |= anchored;
        if entry.get("toolContextVersion").is_some()
            && ![
                "user",
                "assistant",
                "assistant_metadata",
                "compact_checkpoint",
            ]
            .contains(&entry["type"].as_str().unwrap_or(""))
        {
            tool_context = true;
            tool_context_damaged = true;
            damaged += 1;
            if anchored {
                break;
            }
            continue;
        }
        match entry["type"].as_str().unwrap_or("") {
            "empty_history" => empty_history = true,
            "user" | "assistant" | "compact_checkpoint" => empty_history = false,
            "system" if entry["subtype"] == "compact_boundary" => empty_history = false,
            _ => {}
        }
        if entry["type"] == "compact_checkpoint" {
            let new_format = entry["checkpointVersion"].as_f64() != Some(1.0);
            let snapshot_valid = entry["messages"].as_array().is_some_and(|messages| {
                read_snapshot(messages).is_ok_and(|snapshot| {
                    snapshot.is_some() == (entry["checkpointVersion"].as_f64() == Some(2.0))
                })
            });
            if ![Some(1.0), Some(2.0)].contains(&entry["checkpointVersion"].as_f64())
                || !entry["summary"].is_string()
                || !entry["uuid"].is_string()
                || count > MAX_CHECKPOINT_BYTES
                || entry["messages"].as_array().is_none_or(|messages| {
                    messages.is_empty()
                        || messages.len() > MAX_HISTORY_MESSAGES
                        || !messages.iter().all(valid_message)
                })
                || !snapshot_valid
                || (tool_context && !new_format)
            {
                damaged += 1;
                tool_context_damaged |= new_format || tool_context;
            } else {
                tool_context = entry["checkpointVersion"].as_f64() == Some(2.0);
                tool_context_damaged = false;
                records.clear();
                if let Some(reader) = &mut input_origins { reader.reset(); }
                metadata_bytes = 0;
                bytes = 0;
                omitted = 0;
                damaged = 0;
                sidechain.get_or_insert(entry["isSidechain"] == true);
                let messages = entry["messages"].as_array().unwrap();
                let mut rows = input_origins.as_mut().and_then(|reader| {
                    let value = entry.get("inputOrigins")?;
                    let rows = checkpoint_rows(value, messages.len());
                    reader.invalid += usize::from(rows.is_none());
                    rows
                });
                for (index, message) in messages.iter().enumerate() {
                    let origin = input_origins.as_mut().and_then(|reader| {
                        let row = rows.as_mut().and_then(|rows| rows.remove(&index)).unwrap_or(&Value::Null);
                        reader.read(message, row, true)
                    });
                    let size = stringify(message).len() * 2;
                    bytes += size;
                    records.push_back(Record {
                        message: message.clone(),
                        bytes: size,
                        reply: None,
                        attached: false,
                        checkpoint: true,
                        origin,
                        origin_bytes: 0,
                    });
                }
            }
        } else if entry["type"] == "system" && entry["subtype"] == "compact_boundary" {
            if tool_context {
                damaged += 1;
                tool_context_damaged = true;
            } else {
                records.clear();
                if let Some(reader) = &mut input_origins { reader.reset(); }
                metadata_bytes = 0;
                bytes = 0;
                omitted = 0;
                damaged = 0;
            }
        } else if ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
            && valid_message(&entry["message"])
        {
            if entry.get("toolContextVersion").is_some()
                || entry["message"].get("toolContext").is_some()
            {
                tool_context = true;
                let requires = entry["message"].get("toolContext").is_some()
                    || entry["toolContextRecord"] != false;
                if entry
                    .get("toolContextVersion")
                    .is_some_and(|version| ![Some(1.0), Some(2.0)].contains(&version.as_f64()))
                    || entry
                        .get("toolContextRecord")
                        .is_some_and(|flag| !flag.is_boolean())
                    || (requires && !valid_record(&entry["message"]["toolContext"]))
                {
                    damaged += 1;
                    tool_context_damaged = true;
                    if anchored {
                        break;
                    }
                    continue;
                }
            }
            sidechain.get_or_insert(entry["isSidechain"] == true);
            // Optional metadata must not evict conversation content, even on an unobserved resume.
            let excluded = origin_bytes(&entry).min(MAX_ORIGIN_BYTES - metadata_bytes).min(count);
            metadata_bytes += excluded;
            let size = (count - excluded) * 2;
            while !records.is_empty()
                && (bytes + size > MAX_HISTORY_BYTES || records.len() >= MAX_HISTORY_MESSAGES)
            {
                let removed = records.pop_front().unwrap();
                if let (Some(reader), Some(origin)) = (&mut input_origins, removed.origin) { reader.release(&origin); }
                metadata_bytes -= removed.origin_bytes;
                bytes -= removed.bytes;
                omitted += 1;
            }
            let mut message =
                json!({"role":entry["message"]["role"],"content":entry["message"]["content"]});
            for key in ["toolContext", "isMeta"] {
                if let Some(value) = entry["message"].get(key) {
                    message[key] = value.clone();
                }
            }
            let reply = if message["role"] == "assistant" {
                let local = entry["responseUuid"].as_str().filter(|s| !s.is_empty());
                let provider = entry["message"]["id"].as_str().filter(|s| !s.is_empty());
                local.or(provider).map(|id| {
                    stringify(&json!([
                        if local.is_some() {
                            "response"
                        } else {
                            "message"
                        },
                        id,
                        entry["sessionId"],
                        entry["parent_tool_use_id"]
                    ]))
                })
            } else {
                None
            };
            let attached = message["role"] == "user"
                && (entry["isMeta"] == true
                    || message["content"].as_array().is_some_and(|blocks| {
                        !blocks.is_empty()
                            && blocks.iter().all(|block| block["type"] == "tool_result")
                    }));
            let origin = input_origins.as_mut().and_then(|reader| reader.read(&message, &entry["inputOrigin"], false));
            records.push_back(Record {
                message,
                origin,
                bytes: size,
                reply,
                attached,
                checkpoint: false,
                origin_bytes: excluded,
            });
            bytes += size;
        } else if ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
            && (entry.get("toolContextVersion").is_some()
                || entry["message"].get("toolContext").is_some())
        {
            tool_context = true;
            tool_context_damaged = true;
            damaged += 1;
        }
        if anchored {
            break;
        }
    }
    if let Some(reader) = input_origins { reader.report(); }
    let mut messages = match group_records(records.clone(), origins.as_deref_mut(), usize::from(omitted > 0)) {
        Ok(messages) => messages,
        Err(error) => {
            if let Some(origins) = origins { origins.clear(); }
            tracing::warn!(code=%error.code,"Tool context history records could not be grouped");
            damaged += 1;
            tool_context_damaged = true;
            records.into_iter().map(|record| record.message).collect()
        }
    };
    if tool_context
        && (damaged > 0 || !read_snapshot(&messages).is_ok_and(|snapshot| snapshot.is_some()))
    {
        tool_context_damaged = true;
    }
    if omitted > 0 {
        messages.insert(0, json!({"role":"user","content":harness.text(TextId::ContextHistoryBoundedOmission)}));
    }
    if damaged > 0 || omitted > 0 {
        tracing::warn!(
            damaged,
            omitted,
            "History restored with bounded or incomplete records"
        );
    }
    let empty_history = empty_history && messages.is_empty() && damaged == 0;
    Ok(ReadReport {
        messages,
        damaged,
        omitted,
        anchor_found,
        tool_context,
        tool_context_damaged,
        empty_history,
    })
}

fn valid_message(value: &Value) -> bool {
    ["user", "assistant"].contains(&value["role"].as_str().unwrap_or(""))
        && (value["content"].is_string()
            || value["content"].as_array().is_some_and(|blocks| {
                blocks
                    .iter()
                    .all(|block| block.is_object() && block["type"].is_string())
            }))
        && value.get("toolContext").is_none_or(valid_record)
}

fn blocks(content: &Value) -> Vec<Value> {
    if let Some(text) = content.as_str() {
        if text.is_empty() {
            vec![]
        } else {
            vec![json!({"type":"text","text":text})]
        }
    } else {
        content.as_array().cloned().unwrap_or_default()
    }
}

fn checkpoint_rows(value: &Value, length: usize) -> Option<BTreeMap<usize, &Value>> {
    let rows = value.as_array()?;
    if rows.len() > length { return None; }
    let mut result = BTreeMap::new();
    for row in rows {
        let index = usize::try_from(row[0].as_u64()?).ok()?;
        if index >= length || row.as_array()?.len() != 2 || result.insert(index, &row[1]).is_some() { return None; }
    }
    Some(result)
}

fn group_records(records: VecDeque<Record>, mut origins: Option<&mut BTreeMap<usize, Origin>>, offset: usize) -> Result<Vec<Value>> {
    let mut messages: Vec<Value> = Vec::new();
    let mut open: Option<(String, usize, Option<usize>)> = None;
    for record in records {
        if record.checkpoint {
            if let (Some(origins), Some(origin)) = (origins.as_deref_mut(), record.origin) {
                origins.insert(messages.len() + offset, *origin);
            }
            messages.push(record.message);
            open = None;
            continue;
        }
        if record.message["role"] == "assistant" {
            if let Some((key, reply, results)) = &open {
                if record.reply.as_ref() == Some(key)
                    && (messages.len() - 1 == *reply || Some(messages.len() - 1) == *results)
                {
                    messages[*reply]["content"]
                        .as_array_mut()
                        .unwrap()
                        .extend(blocks(&record.message["content"]));
                    if let Some(metadata) = merge(
                        messages[*reply].get("toolContext"),
                        record.message.get("toolContext"),
                    )? {
                        messages[*reply]["toolContext"] = metadata;
                    }
                    continue;
                }
            }
            if record.reply.is_some() && record.message["content"].is_array() {
                open = Some((record.reply.unwrap(), messages.len(), None));
            } else {
                open = None;
            }
            messages.push(record.message);
        } else {
            if let Some((_, reply, results)) = &mut open {
                if record.attached
                    && record.message["isMeta"] != true
                    && record.message["toolContext"].get("baseline").is_none()
                    && (messages.len() - 1 == *reply || Some(messages.len() - 1) == *results)
                {
                    let result = *results.get_or_insert_with(|| {
                        let index = messages.len();
                        messages.push(json!({"role":"user","content":[]}));
                        index
                    });
                    if let (Some(origins), Some(origin)) = (origins.as_deref_mut(), record.origin) {
                        let base = messages[result]["content"].as_array().unwrap().len();
                        let grouped = origins.entry(result + offset).or_default();
                        grouped.historical = true;
                        grouped.results.extend(origin.results.into_iter().map(|(index, source)| (base + index, source)));
                    }
                    messages[result]["content"]
                        .as_array_mut()
                        .unwrap()
                        .extend(blocks(&record.message["content"]));
                    if let Some(metadata) = merge(
                        messages[result].get("toolContext"),
                        record.message.get("toolContext"),
                    )? {
                        messages[result]["toolContext"] = metadata;
                    }
                    continue;
                }
            }
            if let (Some(origins), Some(origin)) = (origins.as_deref_mut(), record.origin) {
                origins.insert(messages.len() + offset, *origin);
            }
            messages.push(record.message);
            open = None;
        }
    }
    for (index, message) in messages.iter_mut().enumerate() {
        if message["role"] == "user" {
            if let Some(content) = message["content"].as_array_mut() {
                if let Some(origins) = origins.as_deref_mut() {
                    if !content.is_sorted_by_key(|block| block["type"] != "tool_result") {
                        origins.remove(&(index + offset));
                    }
                }
                content.sort_by_key(|block| block["type"] != "tool_result");
            }
        }
    }
    Ok(messages)
}

pub async fn read_session_tool_context_mode(session_id: &str, options: Value) -> Result<String> {
    if trim_js(session_id).is_empty()
        || options["cwd"]
            .as_str()
            .is_none_or(|cwd| trim_js(cwd).is_empty())
        || options["resumeSessionAt"] == ""
    {
        return Err(Error::new("INVALID_ARGUMENT", "Session context inspection requires a session ID, working directory and nonempty optional anchor").with_details(json!({"name":"TypeError"})));
    }
    let report = read_report(
        &transcript_path(session_id, &options),
        options["resumeSessionAt"].as_str(),
    )
    .await?;
    if !report.anchor_found || report.damaged > 0 || report.tool_context_damaged {
        return Err(resume_error("incomplete"));
    }
    if report.messages.is_empty() && !report.empty_history {
        return Err(resume_error("unreadable"));
    }
    // An empty recorded history holds no legacy records; resuming it adopts discovery like a new session.
    Ok(if report.tool_context || report.empty_history {
        "deferred"
    } else {
        "full"
    }
    .into())
}

#[cfg(test)]
mod tests;
