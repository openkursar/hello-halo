use globset::GlobBuilder;
use serde_json::Value;
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Copy)]
pub(crate) enum PathCheck {
    Read,
    TeeWrite,
    OutputWrite,
    DirectoryUnchanged,
}

pub(super) fn permits(
    cwd: PathBuf,
    options: &Value,
    read_denied: &[PathBuf],
    checks: &[(PathCheck, String)],
    require_approval: bool,
) -> bool {
    let Ok(cwd) = fs::canonicalize(cwd) else {
        return false;
    };
    let Some(root) = options["cwd"].as_str().filter(|path| !path.is_empty()) else {
        return false;
    };
    let Ok(root) = fs::canonicalize(root) else {
        return false;
    };
    let additional = rules(options, "additionalDirectories")
        .filter_map(|path| fs::canonicalize(root.join(path)).ok())
        .collect::<Vec<_>>();
    checks.iter().all(|(check, spelling)| {
        let Some(path) = shell_path(&cwd, spelling) else {
            return false;
        };
        let Some(real) = canonical_target(&path) else {
            return false;
        };
        let within = real.starts_with(&root)
            || additional
                .iter()
                .any(|directory| real.starts_with(directory));
        match check {
            PathCheck::DirectoryUnchanged => real == cwd,
            PathCheck::Read => {
                !super::file::denied_real(&real, read_denied)
                    && !matches_rules(options, "disallowedTools", "Read", &root, &path, &real)
                    && (!require_approval
                        || within
                        || matches_rules(options, "allowedTools", "Read", &root, &path, &real))
            }
            PathCheck::TeeWrite | PathCheck::OutputWrite => {
                !matches_rules(options, "disallowedTools", "Edit", &root, &path, &real)
                    && (!require_approval
                        || (!protected(&path)
                            && !protected(&real)
                            && (matches_rules(
                                options,
                                "allowedTools",
                                "Edit",
                                &root,
                                &path,
                                &real,
                            ) || (within
                                && (matches!(check, PathCheck::TeeWrite)
                                    || options["permissionMode"] == "acceptEdits")))))
            }
        }
    })
}

fn rules<'a>(options: &'a Value, key: &str) -> impl Iterator<Item = &'a str> {
    options[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(crate::js::trim_js)
}

fn shell_path(cwd: &Path, path: &str) -> Option<PathBuf> {
    if path.is_empty()
        || path.starts_with('~')
        || path.starts_with("//")
        || path.starts_with("\\\\")
    {
        return None;
    }
    #[cfg(windows)]
    {
        if path.starts_with('/') {
            let path = path.strip_prefix('/')?;
            let (drive, tail) = path.split_once('/').unwrap_or((path, ""));
            if drive.len() != 1 || !drive.as_bytes()[0].is_ascii_alphabetic() || tail.contains(':')
            {
                return None;
            }
            return Some(PathBuf::from(format!("{drive}:/{tail}")));
        }
        if path.contains(':')
            && !(path.as_bytes().get(1) == Some(&b':')
                && path
                    .get(2..)
                    .is_some_and(|tail| tail.starts_with(['/', '\\']) && !tail.contains(':')))
        {
            return None;
        }
    }
    Some(cwd.join(path))
}

fn canonical_target(path: &Path) -> Option<PathBuf> {
    match fs::symlink_metadata(path) {
        Ok(_) => fs::canonicalize(path).ok(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = fs::canonicalize(path.parent()?).ok()?;
            let name = path.file_name()?;
            parent.is_dir().then(|| parent.join(name))
        }
        Err(_) => None,
    }
}

fn matches_rules(
    options: &Value,
    key: &str,
    tool: &str,
    root: &Path,
    path: &Path,
    real: &Path,
) -> bool {
    rules(options, key).any(|rule| {
        let Some(pattern) = rule
            .strip_prefix(tool)
            .and_then(|rule| rule.strip_prefix('('))
            .and_then(|rule| rule.strip_suffix(')'))
        else {
            return false;
        };
        let pattern = crate::js::trim_js(pattern);
        if pattern.is_empty() || pattern.len() > 4096 || pattern.starts_with('!') {
            return false;
        }
        let home = options["nativeHomeDirectory"]
            .as_str()
            .or_else(|| options["env"]["HOME"].as_str());
        let (anchor, relative) = if let Some(pattern) = pattern.strip_prefix("//") {
            #[cfg(windows)]
            if let Some((drive, tail)) = pattern
                .split_once('/')
                .filter(|(drive, _)| drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic())
            {
                return matches_from(Path::new(&format!("{drive}:/")), tail, path, real);
            }
            (Path::new("/"), pattern)
        } else if let Some(pattern) = pattern.strip_prefix("~/") {
            let Some(home) = home else { return false };
            (Path::new(home), pattern)
        } else {
            (
                root,
                pattern
                    .strip_prefix('/')
                    .or_else(|| pattern.strip_prefix("./"))
                    .unwrap_or(pattern),
            )
        };
        matches_from(anchor, relative, path, real)
    })
}

fn matches_from(anchor: &Path, pattern: &str, path: &Path, real: &Path) -> bool {
    let Ok(matcher) = GlobBuilder::new(pattern)
        .literal_separator(true)
        .case_insensitive(cfg!(windows))
        .build()
        .map(|glob| glob.compile_matcher())
    else {
        return false;
    };
    if [path, real].iter().any(|path| {
        path.strip_prefix(anchor).is_ok_and(|relative| {
            !relative
                .components()
                .any(|part| matches!(part, Component::ParentDir))
                && matcher.is_match(relative)
        })
    }) {
        return true;
    }
    // Match the literal part through filesystem aliases before matching the suffix.
    let literal = pattern
        .split('/')
        .take_while(|part| !part.contains(['*', '?', '[', ']', '{', '}', '\\']));
    let prefix = literal.clone().collect::<Vec<_>>().join("/");
    if prefix.is_empty()
        || Path::new(&prefix)
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return false;
    }
    if prefix == pattern {
        return canonical_target(&anchor.join(prefix)).is_some_and(|target| target == real);
    }
    let Some(suffix) = pattern
        .strip_prefix(&prefix)
        .and_then(|tail| tail.strip_prefix('/'))
    else {
        return false;
    };
    let Ok(anchor) = fs::canonicalize(anchor.join(prefix)) else {
        return false;
    };
    let Ok(relative) = real.strip_prefix(anchor) else {
        return false;
    };
    GlobBuilder::new(suffix)
        .literal_separator(true)
        .case_insensitive(cfg!(windows))
        .build()
        .is_ok_and(|glob| glob.compile_matcher().is_match(relative))
}

fn protected(path: &Path) -> bool {
    path.components()
        .filter_map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .any(|name| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                ".git"
                    | ".claude"
                    | ".agents"
                    | ".codex"
                    | ".halo"
                    | ".mcp.json"
                    | "claude.md"
                    | "agents.md"
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    #[test]
    fn absolute_rules_resolve_literal_directory_aliases() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let workspace = folder.join("work");
        let actual = folder.join("actual");
        let alias = folder.join("alias");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&actual).unwrap();
        fs::write(actual.join("input.txt"), "data").unwrap();
        std::os::unix::fs::symlink(&actual, &alias).unwrap();
        for suffix in ["input.txt", "*.txt"] {
            let options = json!({"cwd":workspace,"allowedTools":[format!("Read(/{}/{suffix})", alias.display())]});
            assert!(permits(
                workspace.clone(),
                &options,
                &[],
                &[(PathCheck::Read, "../actual/input.txt".into())],
                true
            ));
        }
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn evaluates_stdin_tee_and_stdout_as_distinct_operations() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let workspace = folder.join("work");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("input"), "inside").unwrap();
        fs::write(folder.join("outside"), "outside").unwrap();
        let options = json!({"cwd":workspace,"allowedTools":["Edit(./approved.txt)"]});
        let check = |kind, path: &str| {
            permits(
                workspace.clone(),
                &options,
                &[],
                &[(kind, path.into())],
                true,
            )
        };
        assert!(check(PathCheck::Read, "input"));
        assert!(!check(PathCheck::Read, "../outside"));
        assert!(check(PathCheck::TeeWrite, "new.txt"));
        assert!(!check(PathCheck::TeeWrite, "../outside"));
        assert!(!check(PathCheck::OutputWrite, "new.txt"));
        assert!(check(PathCheck::OutputWrite, "approved.txt"));
        assert!(check(PathCheck::DirectoryUnchanged, "."));
        assert!(!check(PathCheck::DirectoryUnchanged, ".."));
        fs::remove_dir_all(folder).unwrap();
    }
}
