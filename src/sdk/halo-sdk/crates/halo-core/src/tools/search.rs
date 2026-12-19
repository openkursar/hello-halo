mod ripgrep_pattern;

use super::{failure, file, success, ToolContext};
use crate::filesystem::bounded::{self, Lane, Progress, Stall};
use crate::harness::{ResolvedHarness, TextId};
use serde_json::Value;
use std::{borrow::Cow, path::Path, process::Stdio};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

const ERROR_EXAMPLES: usize = 3;
const ERROR_LINE_BYTES: usize = 1024;

#[derive(Default)]
struct SearchErrors {
    total: usize,
    examples: Vec<String>,
}

impl SearchErrors {
    fn record(&mut self, describe: impl FnOnce() -> String) {
        self.total += 1;
        if self.examples.len() < ERROR_EXAMPLES {
            self.examples.push(describe());
        }
    }

    async fn stderr(mut source: impl AsyncRead + Unpin) -> Self {
        let mut errors = Self::default();
        let mut line = Vec::new();
        let mut continued = false;
        let mut buffer = [0; 8192];
        loop {
            let read = match source.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) => {
                    tracing::warn!(error=%error, "Content search stderr could not be read");
                    break;
                }
            };
            for part in buffer[..read].split_inclusive(|&b| b == b'\n') {
                let terminated = part.ends_with(b"\n");
                let content = if terminated { &part[..part.len() - 1] } else { part };
                if errors.examples.len() < ERROR_EXAMPLES {
                    let take = content.len().min(ERROR_LINE_BYTES + 1 - line.len());
                    line.extend_from_slice(&content[..take]);
                }
                continued = !terminated;
                if terminated {
                    errors.record(|| diagnostic_line(&line));
                    line.clear();
                }
            }
        }
        if continued { errors.record(|| diagnostic_line(&line)); }
        errors
    }

    fn grep_summary(&self, harness: &crate::harness::ResolvedHarness) -> String {
        let mut text = self.examples.join("\n");
        let omitted = self.total - self.examples.len();
        if omitted > 0 {
            text.push_str(&harness.render(TextId::ToolsGrepMoreErrors, &[("count", &omitted.to_string())]));
        }
        text
    }
}

fn diagnostic_line(line: &[u8]) -> String {
    if line.len() <= ERROR_LINE_BYTES {
        String::from_utf8_lossy(line.strip_suffix(b"\r").unwrap_or(line)).into_owned()
    } else {
        format!("{}…", String::from_utf8_lossy(&line[..ERROR_LINE_BYTES]))
    }
}

/// An explicit search root resolves as a file tool path does, so the search
/// covers the location the host approved; without one, the working directory.
fn search_root(cwd: &str, path: Option<&str>) -> std::path::PathBuf {
    match path.filter(|path| !path.is_empty()) {
        Some(path) => file::resolve_tool_path(cwd, path),
        None => file::resolve(cwd, "."),
    }
}

pub async fn glob(input: &Value, ctx: &ToolContext, denials: &[std::path::PathBuf]) -> Value {
    let harness = &ctx.harness;
    let Some(pattern) = input["pattern"].as_str().filter(|s| !s.is_empty()) else {
        return failure(harness.text(TextId::ToolsSearchMissingPattern));
    };
    let cwd = ctx.cwd.clone();
    let path = input["path"].as_str().map(str::to_owned);
    let worker_harness = ctx.harness.clone();
    let pattern = pattern.to_owned();
    let denials = denials.to_vec();
    let matches = std::sync::Arc::new(std::sync::Mutex::new(GlobMatches::default()));
    let snapshot = matches.clone();
    let idle = bounded::IDLE;
    #[cfg(test)]
    let pause = bounded::pause::take(path.as_deref().map(Path::new));
    #[cfg(test)]
    let idle = if pause.is_some() { std::time::Duration::from_millis(300) } else { idle };
    match bounded::run_with_idle(&ctx.cancellation, Lane::Search, idle, move |progress| {
        let base = search_root(&cwd, path.as_deref());
        #[cfg(test)]
        if let Some(pause) = pause {
            pause();
        }
        if !progress.advance() {
            return failure(worker_harness.text(TextId::ToolsGlobAborted));
        }
        walk(&base, &pattern, &denials, &worker_harness, progress, &snapshot)
    }).await {
        Ok(result) => result,
        Err(reason @ Stall::Timeout(_)) => {
            let mut partial = matches.lock().unwrap_or_else(|e| e.into_inner());
            let message = reason.text(harness);
            if partial.entries.is_empty() {
                failure(message)
            } else {
                failure(format!("{message}\n{}", partial.list(harness)))
            }
        }
        Err(reason) => failure(reason.text(harness)),
    }
}

#[derive(Default)]
struct GlobMatches {
    entries: Vec<(std::path::PathBuf, f64)>,
    total: usize,
}

impl GlobMatches {
    fn keep_newest(&mut self) {
        self.entries.sort_by(|a, b| b.1.total_cmp(&a.1));
        self.entries.truncate(250);
    }

    fn add(&mut self, path: std::path::PathBuf, modified: f64) {
        self.entries.push((path, modified));
        self.total += 1;
        if self.entries.len() == 500 {
            self.keep_newest();
        }
    }

    fn list(&mut self, harness: &ResolvedHarness) -> String {
        self.keep_newest();
        let mut output = self.entries.iter().map(|(p, _)| format!("{}\n", p.display())).collect::<String>();
        if self.total > 250 {
            output.push_str(&harness.render(TextId::ToolsGlobTruncated, &[
                ("omitted", &(self.total - 250).to_string()),
                ("total", &self.total.to_string()),
            ]));
        }
        output
    }
}

fn queued_directory(path: &Path, expected: Option<&Path>) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.is_dir() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    // A parent of the queued directory may also have been redirected.
    expected.is_none_or(|root| std::fs::canonicalize(path).is_ok_and(|actual| actual == root))
}

fn walk(
    base: &Path,
    pattern: &str,
    denials: &[std::path::PathBuf],
    harness: &ResolvedHarness,
    progress: &Progress,
    matches: &std::sync::Mutex<GlobMatches>,
) -> Value {
    let metadata = match std::fs::metadata(base) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return failure(harness.render(TextId::ToolsGlobDirectoryMissing, &[("path", &base.to_string_lossy())]));
        }
        Err(error) => {
            tracing::warn!(kind=?error.kind(), "Glob root could not be inspected");
            return failure(harness.render(TextId::ToolsGlobFailed, &[("error", &error.to_string())]));
        }
    };
    if !progress.advance() {
        return failure(harness.text(TextId::ToolsGlobAborted));
    }
    if !metadata.is_dir() {
        return failure(harness.render(
            TextId::ToolsGlobNotDirectory,
            &[("path", &base.to_string_lossy())],
        ));
    }
    let real_base = if denials.is_empty() { base.to_owned() } else { file::real_path(base) };
    if file::denied_real(&real_base, denials) {
        return failure(harness.render(
            TextId::ToolsSearchDenied,
            &[("path", &base.to_string_lossy())],
        ));
    }
    let matcher = match super::glob_matcher::Matcher::new(pattern, cfg!(windows)) {
        Ok(matcher) => matcher,
        Err(e) => {
            return failure(harness.render(TextId::ToolsGlobFailed, &[("error", &e.to_string())]))
        }
    };
    let skip = [
        "node_modules",
        "__pycache__",
        "target",
        "dist",
        "build",
        ".next",
        ".nuxt",
        ".git",
        ".hg",
        ".svn",
        ".npm",
        ".yarn",
        ".cache",
        ".cargo",
        ".gradle",
    ];
    let mut pending = vec![(base.to_owned(), real_base, true, 0)];
    let mut unreadable = SearchErrors::default();
    let mut uninspected = 0usize;
    while let Some((path, real_path, directory, depth)) = pending.pop() {
        if !progress.advance() {
            return failure(harness.text(TextId::ToolsGlobAborted));
        }
        if file::denied_real(&real_path, denials) {
            continue;
        }
        if directory {
            if depth > 0 {
                #[cfg(test)]
                if let Some(pause) = bounded::pause::take(Some(&path)) {
                    pause();
                }
                let expected = (!denials.is_empty()).then_some(real_path.as_path());
                if !queued_directory(&path, expected) {
                    uninspected += 1;
                    continue;
                }
                if !progress.advance() {
                    return failure(harness.text(TextId::ToolsGlobAborted));
                }
            }
            let reader = match std::fs::read_dir(&path) {
                Ok(reader) => reader,
                Err(_) if depth > 0 => {
                    unreadable.record(|| diagnostic_line(path.to_string_lossy().as_bytes()));
                    continue;
                }
                Err(error) => {
                    tracing::warn!(kind=?error.kind(), "Glob root could not be opened");
                    return failure(
                        harness.render(TextId::ToolsGlobFailed, &[("error", &error.to_string())]),
                    )
                }
            };
            let mut children = Vec::new();
            for entry in reader {
                if !progress.advance() {
                    return failure(harness.text(TextId::ToolsGlobAborted));
                }
                match entry {
                    Ok(entry) => children.push(entry),
                    Err(_) if depth > 0 => {
                        unreadable.record(|| diagnostic_line(path.to_string_lossy().as_bytes()));
                        break;
                    }
                    Err(error) => {
                        tracing::warn!(kind=?error.kind(), "Glob root enumeration failed");
                        return failure(
                            harness
                                .render(TextId::ToolsGlobFailed, &[("error", &error.to_string())]),
                        )
                    }
                }
            }
            children.sort_by_key(|entry| entry.file_name());
            for entry in children.into_iter().rev() {
                let name = entry.file_name();
                if !progress.advance() {
                    return failure(harness.text(TextId::ToolsGlobAborted));
                }
                let kind = match entry.file_type() {
                    Ok(kind) => kind,
                    Err(_) => {
                        uninspected += 1;
                        continue;
                    }
                };
                if kind.is_dir() {
                    let display = name.to_string_lossy();
                    if !skip.contains(&display.as_ref()) && matcher.can_descend(depth, &display) {
                        pending.push((entry.path(), real_path.join(&name), true, depth + 1));
                    }
                } else if kind.is_file() {
                    pending.push((entry.path(), real_path.join(&name), false, depth + 1));
                }
            }
        } else if matcher.matches(&path.strip_prefix(base).unwrap_or(&path).to_string_lossy()) {
            match std::fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_file() => {
                    matches.lock().unwrap().add(path, file::modified(&metadata));
                }
                _ => uninspected += 1,
            }
        }
    }
    let mut matches = std::mem::take(&mut *matches.lock().unwrap());
    if matches.total == 0 && unreadable.total == 0 && uninspected == 0 {
        return success(
            harness.render(
                TextId::ToolsGlobNoFiles,
                &[("pattern", pattern), ("path", &base.to_string_lossy())],
            ),
            None,
        );
    }
    let mut output = matches.list(harness);
    if uninspected > 0 {
        tracing::warn!(entries = uninspected, "Glob could not inspect all entries");
        output.push_str(&harness.render(TextId::ToolsGlobUninspected, &[("count", &uninspected.to_string())]));
        output.push('\n');
    }
    if unreadable.total > 0 {
        tracing::warn!(directories = unreadable.total, "Glob could not read all directories");
        if matches.total == 0 && uninspected == 0 {
            output.push_str(harness.text(TextId::ToolsGlobNoReadableMatches));
            output.push('\n');
        }
        output.push_str(&harness.render(TextId::ToolsGlobPartial, &[
            ("count", &unreadable.total.to_string()), ("paths", &unreadable.examples.join("\n")),
        ]));
    }
    success(output, None)
}

fn grep_glob(pattern: &str, windows: bool) -> Cow<'_, str> {
    if windows && pattern.contains('\\') {
        pattern.replace('\\', "/").into()
    } else {
        pattern.into()
    }
}

fn grep_file_matches(glob: &str, relative: &Path) -> Result<bool, globset::Error> {
    let (exclude, glob) = glob.strip_prefix('!').map_or((false, glob), |glob| (true, glob));
    let directories_only = glob.ends_with('/');
    let anchored = glob.trim_end_matches('/').contains('/');
    let matcher = globset::GlobBuilder::new(glob.trim_matches('/'))
        .literal_separator(true)
        .backslash_escape(true)
        .build()?
        .compile_matcher();
    let matches = |path: &Path| {
        let candidate = if anchored { path } else { Path::new(path.file_name().unwrap_or_default()) };
        matcher.is_match(candidate)
    };
    let matched = !directories_only && matches(relative);
    let excluded_parent = exclude && relative.ancestors().skip(1).any(matches);
    Ok((matched || excluded_parent) != exclude)
}

pub async fn grep(
    input: &Value,
    ctx: &ToolContext,
    denials: &[std::path::PathBuf],
    processes: std::sync::Arc<crate::processes::OwnedProcesses>,
    base_environment: &Value,
) -> Value {
    let harness = &ctx.harness;
    let Some(pattern) = input["pattern"].as_str().filter(|s| !s.is_empty()) else {
        return failure(harness.text(TextId::ToolsSearchMissingPattern));
    };
    let cwd = ctx.cwd.clone();
    let requested = input["path"].as_str().map(str::to_owned);
    let glob = input["glob"].as_str().filter(|value| !value.is_empty())
        .map(|glob| grep_glob(glob, cfg!(windows)).into_owned());
    let restrictions = denials.to_vec();
    let worker_harness = harness.clone();
    let prepared = bounded::run(&ctx.cancellation, Lane::Search, move |progress| {
        let path = search_root(&cwd, requested.as_deref());
        SearchScope::prepare(path, &cwd, glob, &restrictions, &worker_harness, progress)
    }).await;
    let scope = match prepared {
        Ok(Ok(scope)) => scope,
        Ok(Err(result)) => return result,
        Err(reason) => return grep_stall(reason, harness),
    };
    let kind = input["type"].as_str().filter(|value| !value.is_empty() && !scope.file);
    let env =
        crate::core::conventions::merged_environment(base_environment, &[&ctx.env], cfg!(windows));
    let executable = env
        .get("AGENT_RIPGREP_PATH")
        .map(String::as_str)
        .filter(|path| Path::new(path).is_absolute())
        .unwrap_or("rg");
    #[cfg(windows)]
    let program = if executable == "rg" {
        let path = env.get("PATH").filter(|path| !path.is_empty()).cloned();
        let resolved = if let Some(path) = path {
            let timeout = std::time::Duration::from_secs(5);
            let deadline = std::time::Instant::now() + timeout;
            let lookup = bounded::run(&ctx.cancellation, Lane::Search, move |progress| {
                super::windows_executable::resolve("rg", &path, Some(".EXE"), || {
                    progress.advance() && std::time::Instant::now() < deadline
                })
            });
            match tokio::time::timeout(timeout, lookup).await {
                Ok(Ok(path)) => path,
                Ok(Err(reason)) => return grep_stall(reason, harness),
                Err(_) => {
                    tracing::warn!(reason = "deadline", "Content search executable lookup timed out");
                    return failure(harness.text(TextId::ToolsGrepUnavailable));
                }
            }
        } else {
            None
        };
        let Some(program) = resolved else {
            tracing::warn!(reason = "not_found", "Ripgrep is not available on the session PATH");
            return failure(harness.text(TextId::ToolsGrepUnavailable));
        };
        program
    } else {
        std::path::PathBuf::from(executable)
    };
    #[cfg(not(windows))]
    let program = executable;
    let (program, expression) = tokio::select! {
        biased;
        _ = ctx.cancellation.cancelled() => {
            tracing::warn!("Content search interrupted during pattern preparation");
            return failure(harness.text(TextId::ToolsGrepAborted));
        }
        result = ripgrep_pattern::prepare(
            pattern, Path::new(&program), env.get("PATH").map(String::as_str),
            scope.directory(), &processes, &ctx.cancellation,
        ) => result,
    };
    let mut cmd = Command::new(program.as_ref());
    cmd.arg("--no-config");
    let mode = input["output_mode"]
        .as_str()
        .filter(|mode| !mode.is_empty())
        .unwrap_or("files_with_matches");
    match mode {
        "files_with_matches" => {
            cmd.arg("-l");
        }
        "count" => {
            cmd.arg("-c");
        }
        "content" if input["-n"] != false => {
            cmd.arg("-n");
        }
        _ => {}
    }
    if crate::js::truthy(&input["-i"]) {
        cmd.arg("-i");
    }
    if crate::js::truthy(&input["multiline"]) {
        cmd.args(["-U", "--multiline-dotall"]);
    }
    if let Some(n) = input.get("-C").or_else(|| input.get("context")) {
        cmd.args(["-C", &crate::js::to_string(n)]);
    } else {
        for key in ["-A", "-B"] {
            if let Some(n) = input.get(key) {
                cmd.args([key, &crate::js::to_string(n)]);
            }
        }
    }
    if let Some(kind) = kind {
        let normalized = kind.to_lowercase();
        let kind = match normalized.as_str() {
            "rs" => "rust",
            "shell" | "bash" => "sh",
            "yml" => "yaml",
            "rb" => "ruby",
            "kt" => "kotlin",
            other => other,
        };
        if kind == "css" {
            cmd.args(["--type-add", "css:*.sass", "--type-add", "css:*.less"]);
        }
        cmd.args(["--type", kind]);
    }
    if let Some(glob) = &scope.glob {
        cmd.arg("--glob").arg(glob);
    }
    for denied in denials.iter().filter(|_| scope.inside) {
        if let Ok(relative) = denied.strip_prefix(&scope.root) {
            if !relative.as_os_str().is_empty() {
                let relative = relative.to_string_lossy();
                let relative = if cfg!(windows) {
                    relative.replace('\\', "/")
                } else {
                    relative.into_owned()
                };
                let escaped: String = relative
                    .chars()
                    .map(|character| match character {
                        '\\' => "\\\\".into(),
                        '*' | '?' | '[' | ']' | '{' | '}' => format!("[{character}]"),
                        _ => character.to_string(),
                    })
                    .collect();
                cmd.args(["--glob", &format!("!/{escaped}")]);
            }
        }
    }
    // rg reads globs relative to its working directory: start it where the search starts.
    cmd.arg("--").arg(expression.as_ref()).arg(scope.argument());
    if let Some(directory) = scope.directory() {
        cmd.current_dir(directory);
    }
    cmd.env_clear().envs(&env).stdin(Stdio::null());
    let checked_root = (!denials.is_empty()).then(|| CheckedRoot {
        path: scope.shown.clone(),
        expected: scope.root.clone(),
        directory: scope.inside,
    });
    let child = match spawn_ripgrep(cmd, &processes, &ctx.cancellation, checked_root).await {
        Ok(Ok(child)) => child,
        Err(reason) => return grep_stall(reason, harness),
        Ok(Err(error)) => {
            tracing::warn!(%error, "Content search failed to start");
            return if error.kind() == std::io::ErrorKind::NotFound && executable == "rg" {
                failure(harness.text(TextId::ToolsGrepUnavailable))
            } else {
                failure(harness.render(TextId::ToolsGrepFailed, &[("error", &error.to_string())]))
            };
        }
    };
    let GrepOutput { bytes, early, status, errors } = match child.capture(ctx, GREP_TIMEOUT).await {
        Ok(output) => output,
        Err(result) => return result,
    };
    let exit_code = status.as_ref().ok().and_then(|status| status.code());
    let partial = exit_code == Some(2) && !bytes.is_empty();
    if partial {
        tracing::warn!(exit_code = 2, "Content search returned partial results");
    } else if !early && !matches!(exit_code, Some(0 | 1)) {
        let code = exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "null".into());
        let signal = status
            .as_ref()
            .ok()
            .and_then(status_signal)
            .map(|signal| format!(" ({signal})"))
            .unwrap_or_default();
        tracing::warn!(reason = "exit", exit_code = code, "Content search failed");
        return failure(harness.render(
            TextId::ToolsGrepExit,
            &[
                ("code", &code),
                ("signal", &signal),
                ("error", &errors.grep_summary(harness)),
            ],
        ));
    }
    if !early && exit_code == Some(1) {
        let shown = scope.shown.to_string_lossy();
        let filters = [("glob", &input["glob"]), ("type", &input["type"])]
            .iter()
            .filter_map(|(name, value)| value.as_str().filter(|value| !value.is_empty()).map(|value| format!("{name} \"{value}\"")))
            .collect::<Vec<_>>()
            .join(" and ");
        return success(
            if filters.is_empty() {
                harness.render(TextId::ToolsGrepNoMatches, &[("pattern", pattern), ("path", &shown)])
            } else {
                harness.render(
                    TextId::ToolsGrepNoMatchesFiltered,
                    &[("pattern", pattern), ("path", &shown), ("filters", &filters)],
                )
            },
            None,
        );
    }
    if bytes.is_empty() {
        return success(harness.text(TextId::ToolsGrepEmptyOutput), None);
    }
    let output = scope.display(&String::from_utf8_lossy(&bytes));
    let lines: Vec<_> = output.lines().collect();
    let offset = input["offset"].as_f64().unwrap_or(0.0);
    let limit = input["head_limit"].as_f64().unwrap_or(250.0);
    let shown: Vec<_> = lines
        .iter()
        .skip(if offset > 0.0 { offset as usize } else { 0 })
        .take(if limit > 0.0 {
            limit as usize
        } else {
            usize::MAX
        })
        .copied()
        .collect();
    let mut result = if matches!(shown.as_slice(), [""]) {
        harness.text(TextId::ToolsGrepEmptyLine).to_owned()
    } else {
        shown.join("\n")
    };
    if offset > 0.0 || shown.len() < lines.len() || early {
        let first = crate::js::to_string(&serde_json::json!(offset + 1.0));
        let last = crate::js::to_string(&serde_json::json!(offset + shown.len() as f64));
        result.push_str(&harness.render(
            TextId::ToolsGrepPagination,
            &[
                ("first", &first),
                ("last", &last),
                (
                    "lower_bound",
                    if early {
                        harness.text(TextId::ToolsGrepLowerBound)
                    } else {
                        ""
                    },
                ),
                ("total", &lines.len().to_string()),
            ],
        ));
    }
    if partial {
        let note = harness.render(TextId::ToolsGrepPartial, &[
            ("error", &errors.grep_summary(harness)),
        ]);
        result = format!("{note}\n\n{result}");
    }
    let result = crate::core::truncate::truncate_content_with_harness(
        &result, 50000, harness.text(TextId::ToolsGrepRecovery), harness,
    );
    if partial { failure(result) } else { success(result, None) }
}

const GREP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const CLEANUP_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

fn grep_stall(reason: Stall, harness: &ResolvedHarness) -> Value {
    failure(match reason {
        Stall::Cancelled => harness.text(TextId::ToolsGrepAborted).to_owned(),
        _ => reason.text(harness),
    })
}

struct Ripgrep {
    process: SearchProcess,
    stdin: Option<tokio::process::ChildStdin>,
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
}

struct CheckedRoot {
    path: std::path::PathBuf,
    expected: std::path::PathBuf,
    directory: bool,
}

async fn spawn_ripgrep(
    mut cmd: Command,
    processes: &std::sync::Arc<crate::processes::OwnedProcesses>,
    cancel: &tokio_util::sync::CancellationToken,
    checked_root: Option<CheckedRoot>,
) -> Result<std::io::Result<Ripgrep>, Stall> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let runtime = tokio::runtime::Handle::current();
    let processes = processes.clone();
    bounded::run(cancel, Lane::Search, move |progress| {
        // Probe and queue delays can invalidate the root used for exclusion globs.
        if let Some(root) = checked_root {
            if file::real_path(&root.path) != root.expected || root.path.is_dir() != root.directory {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
        }
        // The blocking pool has no I/O driver. Register the pipes with the caller's runtime.
        let _entered = runtime.enter();
        if !progress.advance() {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let owned = processes.track(child, cfg!(unix));
        if !progress.advance() {
            owned.abort_now();
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        Ok(Ripgrep {
            process: SearchProcess { owned: Some(owned), runtime: runtime.clone() },
            stdin,
            stdout,
            stderr,
        })
    }).await
}

// The tool scheduler can drop the entire execution future before its cancellation
// branch runs. OwnedProcess drops synchronously, including Windows tree cleanup.
struct SearchProcess {
    owned: Option<crate::processes::OwnedProcess>,
    runtime: tokio::runtime::Handle,
}

impl SearchProcess {
    async fn read_output(&self, mut stdout: tokio::process::ChildStdout) -> std::io::Result<(Vec<u8>, bool)> {
        let mut bytes = Vec::new();
        let mut next_size_check = 100_000;
        let mut buffer = vec![0u8; 65536];
        loop {
            let count = stdout.read(&mut buffer).await?;
            if count == 0 {
                return Ok((bytes, false));
            }
            bytes.extend_from_slice(&buffer[..count]);
            if bytes.len() > next_size_check {
                let units = String::from_utf8_lossy(&bytes).encode_utf16().count();
                if units > 100_000 {
                    self.owned.as_ref().unwrap().terminate(false).await;
                    return Ok((bytes, true));
                }
                next_size_check = bytes.len() + (100_000 - units);
            }
        }
    }

    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let result = self.owned.as_ref().unwrap().wait().await;
        self.owned.take();
        result
    }

    fn cleanup(&mut self) -> Option<tokio::task::JoinHandle<()>> {
        let process = self.owned.take()?;
        // Session shutdown can reap a finished wrapper before the cleanup thread runs.
        #[cfg(unix)]
        process.signal_group_before_reap();
        Some(self.runtime.spawn_blocking(move || process.abort_now()))
    }

    async fn stop(&mut self) {
        if let Some(task) = self.cleanup() {
            match tokio::time::timeout(CLEANUP_GRACE, task).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::warn!(%error, "Content search cleanup task failed"),
                Err(_) => tracing::warn!("Content search cleanup is still pending after its deadline"),
            }
        }
    }
}

impl Drop for SearchProcess {
    fn drop(&mut self) {
        self.cleanup();
    }
}

struct GrepOutput {
    bytes: Vec<u8>,
    early: bool,
    status: std::io::Result<std::process::ExitStatus>,
    errors: SearchErrors,
}

impl Ripgrep {
    async fn capture(self, ctx: &ToolContext, timeout: std::time::Duration) -> Result<GrepOutput, Value> {
        let Self { mut process, stdout, stderr, .. } = self;
        let capture = async {
            // A wrapper can exit with a descendant still holding either pipe. Keep
            // the process group registered until both pipes have been drained.
            let ((bytes, early), errors) = tokio::try_join!(
                process.read_output(stdout),
                async { Ok(SearchErrors::stderr(stderr).await) },
            )?;
            let status = process.wait().await;
            Ok::<_, std::io::Error>(GrepOutput { bytes, early, status, errors })
        };
        let result = tokio::select! {
            biased;
            _ = ctx.cancellation.cancelled() => {
                tracing::warn!(reason = "aborted", "Content search interrupted");
                failure(ctx.harness.text(TextId::ToolsGrepAborted))
            }
            _ = tokio::time::sleep(timeout) => {
                tracing::warn!(?timeout, "Content search reached its deadline");
                failure(ctx.harness.render(TextId::ToolsGrepTimeout, &[
                    ("seconds", &timeout.as_secs_f64().to_string()),
                ]))
            }
            result = capture => match result {
                Ok(output) => return Ok(output),
                Err(error) => {
                    tracing::warn!(%error, "Content search stdout could not be read");
                    failure(ctx.harness.render(TextId::ToolsGrepFailed, &[("error", &error.to_string())]))
                }
            },
        };
        process.stop().await;
        Err(result)
    }
}

/// A directory search runs inside the directory, so a glob is read relative to it; rg then prints
/// paths relative to it, and they are shown under the path the caller gave. Any other path is searched as given.
struct SearchScope {
    shown: std::path::PathBuf,
    root: std::path::PathBuf,
    inside: bool,
    file: bool,
    glob: Option<String>,
}
impl SearchScope {
    fn new(shown: std::path::PathBuf, root: std::path::PathBuf, glob: Option<String>) -> Self {
        let metadata = std::fs::metadata(&shown).ok();
        Self {
            inside: metadata.as_ref().is_some_and(|m| m.is_dir()),
            file: metadata.as_ref().is_some_and(|m| m.is_file()),
            shown,
            root,
            glob,
        }
    }

    fn prepare(
        path: std::path::PathBuf,
        cwd: &str,
        glob: Option<String>,
        denials: &[std::path::PathBuf],
        harness: &ResolvedHarness,
        progress: &Progress,
    ) -> Result<Self, Value> {
        let root = if denials.is_empty() { path.clone() } else { file::real_path(&path) };
        if !progress.advance() {
            return Err(failure(harness.text(TextId::ToolsGrepAborted)));
        }
        if file::denied_real(&root, denials) {
            return Err(failure(harness.render(
                TextId::ToolsSearchDenied,
                &[("path", &path.to_string_lossy())],
            )));
        }
        let scope = Self::new(path, root, glob);
        if !progress.advance() {
            return Err(failure(harness.text(TextId::ToolsGrepAborted)));
        }
        // rg bypasses globs for an explicit file. Only precheck a known relative path,
        // comparing the working directory in the same NFC form as explicit paths.
        if let Some(glob) = scope.glob.as_deref().filter(|_| scope.file) {
            let relative = scope.shown.strip_prefix(cwd)
                .or_else(|_| scope.shown.strip_prefix(file::resolve_tool_path(cwd, ".")));
            if let Ok(relative) = relative {
                match grep_file_matches(glob, relative) {
                    Ok(false) => return Err(success(harness.text(TextId::ToolsGrepFileExcluded), None)),
                    Err(error) => return Err(failure(harness.render(
                        TextId::ToolsGrepFailed, &[("error", &error.to_string())],
                    ))),
                    Ok(true) => {}
                }
            }
        }
        Ok(scope)
    }
    fn argument(&self) -> &std::ffi::OsStr {
        if self.inside { std::ffi::OsStr::new(".") } else { self.shown.as_os_str() }
    }
    fn directory(&self) -> Option<&std::path::Path> {
        self.inside.then_some(self.shown.as_path())
    }
    fn display(&self, output: &str) -> String {
        if !self.inside {
            return output.to_owned();
        }
        let separator = std::path::MAIN_SEPARATOR;
        let shown = self.shown.to_string_lossy();
        let shown = shown.trim_end_matches(separator);
        let prefix = format!(".{separator}");
        output
            .split_inclusive('\n')
            .map(|line| match line.strip_prefix(&prefix) {
                Some(rest) => format!("{shown}{separator}{rest}"),
                None => line.to_owned(),
            })
            .collect()
    }
}

fn status_signal(status: &std::process::ExitStatus) -> Option<&'static str> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        match status.signal()? {
            libc::SIGTERM => Some("SIGTERM"),
            libc::SIGKILL => Some("SIGKILL"),
            libc::SIGINT => Some("SIGINT"),
            libc::SIGABRT => Some("SIGABRT"),
            libc::SIGSEGV => Some("SIGSEGV"),
            libc::SIGPIPE => Some("SIGPIPE"),
            _ => Some("unknown"),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

#[cfg(test)]
mod grep_lifecycle_tests;
#[cfg(test)]
mod root_tests;
#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn glob_rechecks_queued_directories_without_rejecting_an_explicit_link_root() {
        use std::{fs, os::unix::fs::symlink, sync::Mutex};
        let root = std::env::temp_dir().join(format!("glob-links-{}", uuid::Uuid::new_v4()));
        let work = root.join("work");
        let outside = root.join("outside");
        let shown = root.join("alias");
        fs::create_dir_all(work.join("queued")).unwrap();
        fs::create_dir_all(work.join("kept")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(work.join("kept/visible.txt"), "visible").unwrap();
        fs::write(outside.join("secret.txt"), "private").unwrap();
        symlink(&work, &shown).unwrap();
        let denied = fs::canonicalize(&outside).unwrap();
        let queued = shown.join("queued");
        bounded::pause::install(queued.clone(), move || {
            fs::remove_dir(&queued).unwrap();
            symlink(&outside, &queued).unwrap();
        });
        let harness = crate::harness::baseline();
        let result = walk(
            &shown, "**/*.txt", &[denied], &harness,
            &Progress::new(tokio_util::sync::CancellationToken::new()),
            &Mutex::new(GlobMatches::default()),
        );
        fs::remove_dir_all(&root).unwrap();
        let output = result["content"].as_str().unwrap();
        assert!(output.contains(&shown.join("kept/visible.txt").display().to_string()));
        assert!(!output.contains("secret.txt"));
        assert!(output.contains(&harness.render(TextId::ToolsGlobUninspected, &[("count", "1")])));
    }

    #[tokio::test]
    async fn stderr_preview_drains_long_lines_and_counts_an_unterminated_tail() {
        let bytes = format!("first\r\n{}\nlast visible\n\nlast omitted", "x".repeat(40_000));
        let errors = SearchErrors::stderr(bytes.as_bytes()).await;
        assert_eq!(errors.total, 5);
        assert_eq!(errors.examples.len(), ERROR_EXAMPLES);
        assert_eq!(errors.examples[0], "first");
        assert_eq!(errors.examples[1], format!("{}…", "x".repeat(ERROR_LINE_BYTES)));
        assert_eq!(errors.examples[2], "last visible");
    }

    #[test]
    fn windows_grep_globs_use_path_separators_without_changing_posix_escapes() {
        assert_eq!(grep_glob(r"src\**\*.rs", true), "src/**/*.rs");
        assert_eq!(grep_glob(r"src/\*.rs", false), r"src/\*.rs");
    }

    #[test]
    fn grep_environment_inherits_without_mutating_and_removes_explicit_undefined() {
        let base = serde_json::json!({"PATH":"/system/bin","SHARED":"inherited","REMOVE":"remove"});
        let mut overrides = serde_json::json!({"PATH":"/session/bin"});
        overrides["REMOVE"] = crate::js::undefined();
        let mut actual = crate::core::conventions::merged_environment(&base, &[&overrides], false);
        assert_eq!(actual.get("PATH").map(String::as_str), Some("/session/bin"));
        assert_eq!(actual.get("SHARED").map(String::as_str), Some("inherited"));
        assert!(!actual.contains_key("REMOVE"));
        actual.insert("SHARED".into(), "changed".into());
        assert_eq!(base["SHARED"], "inherited");
        assert_eq!(overrides["PATH"], "/session/bin");
    }

    #[test]
    fn grep_environment_folds_windows_names_but_preserves_posix_case() {
        let base = serde_json::json!({"PATH":"system","SYSTEMROOT":"old"});
        let overrides = serde_json::json!({"Path":"session","agent_ripgrep_path":"host tools","SystemRoot":"new"});
        let windows = crate::core::conventions::merged_environment(&base, &[&overrides], true);
        assert_eq!(windows.get("PATH").map(String::as_str), Some("session"));
        assert_eq!(windows.get("SYSTEMROOT").map(String::as_str), Some("new"));
        assert_eq!(windows.get("AGENT_RIPGREP_PATH").map(String::as_str), Some("host tools"));
        assert_eq!(windows.len(), 3);
        let posix = crate::core::conventions::merged_environment(&base, &[&overrides], false);
        assert_eq!(posix.get("PATH").map(String::as_str), Some("system"));
        assert_eq!(posix.get("Path").map(String::as_str), Some("session"));
        assert!(!posix.contains_key("AGENT_RIPGREP_PATH"));
    }

    #[test]
    fn grep_override_requires_a_platform_absolute_path() {
        assert!(!std::path::Path::new("relative/rg").is_absolute());
        #[cfg(windows)]
        {
            assert!(!std::path::Path::new("C:relative\\rg.exe").is_absolute());
            assert!(std::path::Path::new(r"\\server\tools\rg.exe").is_absolute());
        }
        #[cfg(unix)]
        assert!(std::path::Path::new("/host tools/rg").is_absolute());
    }

    #[test]
    fn a_directory_search_starts_in_the_directory_and_restores_the_shown_path() {
        let root = std::env::temp_dir();
        let scope = SearchScope::new(root.clone(), root.clone(), None);
        assert_eq!(scope.argument(), ".");
        assert_eq!(scope.directory(), Some(root.as_path()));
        let sep = std::path::MAIN_SEPARATOR;
        let shown = root.to_string_lossy();
        let shown = shown.trim_end_matches(sep);
        let rg = format!(".{sep}src{sep}a.ts:3:needle\n.{sep}b.ts\n--\n.{sep}b.ts-4-context\nplain text\n");
        assert_eq!(scope.display(&rg), format!("{shown}{sep}src{sep}a.ts:3:needle\n{shown}{sep}b.ts\n--\n{shown}{sep}b.ts-4-context\nplain text\n"));
    }

    #[test]
    fn a_file_or_missing_path_is_searched_as_given() {
        for path in [std::env::current_exe().unwrap(), std::env::temp_dir().join("halo-grep-missing-path-for-test/nowhere")] {
            let scope = SearchScope::new(path.clone(), path.clone(), None);
            assert!(scope.directory().is_none());
            assert_eq!(scope.argument(), path.as_os_str());
            assert_eq!(scope.display("2:./not-a-path-prefix\n"), "2:./not-a-path-prefix\n");
            assert_eq!(scope.display("./looks-like-content\n"), "./looks-like-content\n");
        }
    }
}
