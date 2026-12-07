mod deny;
mod syntax;
pub(super) use deny::{check_denials, Denial};

use crate::tools::ShellPathCheck as PathCheck;

const MAX_COMMAND_BYTES: usize = 10_000;
const MAX_RULES: usize = 512;
const MATCH_BUDGET: usize = 2_000_000;

pub(super) fn static_targets(command: &str) -> Option<Vec<(PathCheck, String)>> {
    if command.len() > MAX_COMMAND_BYTES {
        return None;
    }
    let command = join_continuations(command)?;
    let layout = syntax::layout(&command)?;
    let mut targets: Vec<_> = layout
        .targets
        .into_iter()
        .map(|(kind, value)| (kind, value.to_owned()))
        .collect();
    let mut directories = Vec::new();
    for (segment, _, _) in layout.commands {
        let Some((command, program)) = simple_command(segment) else {
            return None;
        };
        let program = program.rsplit('/').next()?;
        if program == "tee" {
            targets.extend(
                syntax::tee_paths(command)?
                    .into_iter()
                    .map(|path| (PathCheck::TeeWrite, path.to_owned())),
            );
        }
        if program == "cd" {
            directories.push(take_word(command).1);
        }
    }
    if !targets.is_empty() {
        for directory in directories {
            targets.push((
                PathCheck::DirectoryUnchanged,
                syntax::literal_path(directory)?.to_owned(),
            ));
        }
    }
    Some(targets)
}

#[cfg(test)]
pub(super) fn allows<'a>(command: &str, rules: impl Iterator<Item = &'a str>) -> bool {
    allows_with_context(command, rules, |_, _| false)
}

pub(super) fn allows_with_context<'a>(
    command: &str,
    rules: impl Iterator<Item = &'a str>,
    mut check: impl FnMut(PathCheck, &str) -> bool,
) -> bool {
    let mut patterns = Vec::new();
    for rule in rules {
        if rule == "Bash(*)" {
            return true;
        }
        if let Some(pattern) = rule.strip_prefix("Bash(").and_then(|s| s.strip_suffix(')')) {
            if patterns.len() >= MAX_RULES {
                return false;
            }
            if !pattern.is_empty() && pattern.len() <= MAX_COMMAND_BYTES {
                patterns.push(pattern);
            }
        }
    }
    if patterns.is_empty() || command.len() > MAX_COMMAND_BYTES {
        return false;
    }
    let mut budget = MATCH_BUDGET;
    let mut directories = Vec::new();
    let mut uses_git = false;
    let Some(command) = join_continuations(command) else {
        return false;
    };
    let Some(layout) = syntax::layout(&command) else {
        return false;
    };
    let multiple = layout.commands.len() > 1;
    let exact_list = multiple
        && layout.exact_list
        && !command.contains('*')
        && patterns.contains(&command.as_ref());
    let mut relative_target = false;
    for (kind, target) in layout.targets {
        relative_target |= !target.starts_with('/');
        if !check(kind, target) {
            return false;
        }
    }
    let mut matched_rule = false;
    let covered = layout
        .commands
        .into_iter()
        .all(|(segment, original, expanded)| {
            let admit = |segment: &str, mut exact_only: bool| {
                let written = original;
                let inner = segment
                    .strip_prefix("sh -c '")
                    .and_then(|script| script.strip_suffix('\''));
                let source = if let Some(inner) = inner {
                    if inner.is_empty()
                        || !inner
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b" _./+-".contains(&b))
                    {
                        return false;
                    }
                    exact_only = true;
                    inner
                } else {
                    segment
                };
                let Some((command, program)) = simple_command(source) else {
                    return false;
                };
                let program = program.rsplit('/').next().unwrap_or(program);
                if program == "cd" {
                    let (_, target) = take_word(command);
                    directories.push(syntax::literal_path(target).map(str::to_owned));
                }
                uses_git |= program == "git";
                if program == "tee" {
                    let Some(paths) = syntax::tee_paths(command) else {
                        return false;
                    };
                    for path in paths {
                        relative_target |= !path.starts_with('/');
                        if !check(PathCheck::TeeWrite, path) {
                            return false;
                        }
                    }
                }
                let covered_expansion = expanded
                    && inner.is_none()
                    && !matches!(
                        program,
                        "git" | "find" | "sort" | "sed" | "watch" | "setsid" | "ionice" | "flock"
                    );
                if exact_list && !exact_only {
                    return true;
                }
                let wildcard_allowed = match program {
                    "find" => syntax::readonly_find(command),
                    "watch" | "setsid" | "ionice" | "flock" => false,
                    _ => true,
                };
                let explicit = patterns.iter().any(|pattern| {
                    let Some(remaining) = budget.checked_sub(command.len() + pattern.len()) else {
                        return false;
                    };
                    budget = remaining;
                    if exact_only {
                        let covers_args = covered_expansion
                            && pattern
                                .strip_suffix(":*")
                                .or_else(|| pattern.strip_suffix(" *"))
                                .is_some_and(|prefix| {
                                    !prefix.contains('*')
                                        && command
                                            .strip_prefix(prefix)
                                            .is_some_and(|rest| rest.starts_with([' ', '\t']))
                                });
                        return (*pattern == written || covers_args)
                            && (!pattern.contains('*') || wildcard_allowed);
                    }
                    if !pattern.contains('*') || pattern.contains("\\*") {
                        return *pattern == command || *pattern == written;
                    }
                    wildcard_allowed && matches_pattern(pattern, command)
                });
                matched_rule |= explicit;
                explicit
                    || (multiple
                        && program == "cd"
                        && syntax::literal_path(take_word(command).1).is_some_and(|path| {
                            path == "." && check(PathCheck::DirectoryUnchanged, path)
                        }))
            };
            let mut admit = admit;
            if expanded {
                admit(segment, true)
            } else {
                visit_segments(segment, |s, _, exact_only| admit(s, exact_only))
            }
        });
    covered
        && (matched_rule || exact_list)
        && (!(uses_git || relative_target)
            || directories.into_iter().all(|path| {
                path.as_deref()
                    .is_some_and(|path| check(PathCheck::DirectoryUnchanged, path))
            }))
}

fn join_continuations(command: &str) -> Option<std::borrow::Cow<'_, str>> {
    if !command.contains("\\\n") {
        return Some(command.into());
    }
    // Only remove unquoted continuations. Other escapes can change the quote state.
    if command.contains(['\'', '"']) {
        return None;
    }
    let mut joined = String::with_capacity(command.len());
    let mut parts = command.split('\\');
    joined.push_str(parts.next()?);
    for part in parts {
        joined.push_str(part.strip_prefix('\n')?);
    }
    Some(joined.into())
}

fn matches_pattern(pattern: &str, command: &str) -> bool {
    if let Some(prefix) = pattern
        .strip_suffix(":*")
        .or_else(|| pattern.strip_suffix(" *"))
    {
        if !prefix.contains('*') {
            return command
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '\t']));
        }
    }
    if let Some((left, right)) = pattern.split_once(" * ") {
        if !left.contains('*') && !right.contains('*') {
            let Some(middle) = command
                .strip_prefix(left)
                .and_then(|s| s.strip_suffix(right))
            else {
                return false;
            };
            return middle.starts_with([' ', '\t'])
                && middle.ends_with([' ', '\t'])
                && !middle.trim_matches([' ', '\t']).is_empty();
        }
    }
    // A literal chunk can take its first available position: the next star absorbs any gap.
    let translated;
    let pattern = if let Some(prefix) = pattern.strip_suffix(":*") {
        translated = format!("{prefix} *");
        &translated
    } else {
        pattern
    };
    let mut chunks = pattern.split('*');
    let Some(rest) = command.strip_prefix(chunks.next().unwrap()) else {
        return false;
    };
    let Some(mut rest) = rest.strip_suffix(chunks.next_back().unwrap()) else {
        return false;
    };
    for chunk in chunks.filter(|chunk| !chunk.is_empty()) {
        let Some(next) = rest.split_once(chunk) else {
            return false;
        };
        rest = next.1;
    }
    true
}

fn simple_command(mut command: &str) -> Option<(&str, &str)> {
    loop {
        let (word, rest) = take_word(command);
        let Some((name, value)) = word.split_once('=') else {
            break;
        };
        if !matches!(name, "NODE_ENV" | "CI" | "LANG")
            || value.is_empty()
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return None;
        }
        command = rest;
    }
    command = unwrap_process(command)?;
    let (word, _) = take_word(command);
    if word.is_empty()
        || !word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_./+-".contains(&b))
    {
        return None;
    }
    if opaque_program(word) {
        return None;
    }
    Some((command, word))
}

fn unwrap_process(mut command: &str) -> Option<&str> {
    for _ in 0..16 {
        let (name, rest) = take_word(command);
        let (arg, after) = take_word(rest);
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        command = match name {
            "time" | "command" | "nohup" | "builtin" | "noglob" => rest,
            "nice" => {
                if arg == "-n" {
                    let (value, next) = take_word(after);
                    if !digits(value.strip_prefix('-').unwrap_or(value)) {
                        return None;
                    }
                    next
                } else if arg.strip_prefix('-').is_some_and(digits) {
                    after
                } else {
                    rest
                }
            }
            "stdbuf" if matches!(arg, "-oL" | "-eL" | "-o0" | "-e0" | "-i0") => after,
            "timeout" if digits(arg.strip_suffix(['s', 'm', 'h', 'd']).unwrap_or(arg)) => after,
            _ => return Some(command),
        };
        if command.is_empty() || command.starts_with(['-', '+']) {
            return None;
        }
    }
    None
}

fn opaque_program(word: &str) -> bool {
    matches!(
        word.rsplit('/').next().unwrap_or(word),
        "" | "."
            | "if"
            | "then"
            | "elif"
            | "else"
            | "fi"
            | "for"
            | "foreach"
            | "end"
            | "while"
            | "until"
            | "do"
            | "done"
            | "select"
            | "case"
            | "in"
            | "esac"
            | "function"
            | "coproc"
            | "repeat"
            | "nocorrect"
            | "eval"
            | "source"
            | "exec"
            | "env"
            | "alias"
            | "trap"
            | "let"
            | "declare"
            | "typeset"
            | "local"
            | "export"
            | "readonly"
            | "unset"
            | "read"
            | "set"
            | "shopt"
            | "setopt"
            | "unsetopt"
            | "emulate"
            | "enable"
            | "autoload"
            | "zmodload"
            | "bash"
            | "dash"
            | "sh"
            | "ksh"
            | "zsh"
            | "csh"
            | "tcsh"
            | "fish"
            | "time"
            | "command"
            | "builtin"
            | "noglob"
            | "nice"
            | "nohup"
            | "stdbuf"
            | "xargs"
            | "timeout"
    )
}

fn take_word(command: &str) -> (&str, &str) {
    let (word, rest) = command.split_once([' ', '\t']).unwrap_or((command, ""));
    (word, rest.trim_start_matches([' ', '\t']))
}

// Admit only literal words and checked separators; unknown shell syntax needs host review.
fn visit_segments(command: &str, mut visit: impl FnMut(&str, &str, bool) -> bool) -> bool {
    let bytes = command.as_bytes();
    let mut pos = 0;
    let mut start = 0;
    let mut redirect_start = None;
    let mut exact_only = false;
    let mut quote = 0;
    let mut saw_command = false;
    let mut needs_next = false;
    while pos < bytes.len() {
        let b = bytes[pos];
        if quote != 0 {
            if b == quote {
                quote = 0;
            } else if quote == b'"' && b == b'$' {
                if !bytes
                    .get(pos + 1)
                    .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                {
                    return false;
                }
                while bytes
                    .get(pos + 1)
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                {
                    pos += 1;
                }
                if bytes.get(pos + 1) == Some(&b'/') {
                    while bytes
                        .get(pos + 1)
                        .is_some_and(|b| b.is_ascii_alphanumeric() || b"/._-".contains(b))
                    {
                        pos += 1;
                    }
                }
                if bytes.get(pos + 1) != Some(&b'"') {
                    return false;
                }
                exact_only = true;
            } else if b.is_ascii_control() || (quote == b'"' && b"`\\!".contains(&b)) {
                return false;
            }
        } else {
            match b {
                b' ' | b'\t' => {
                    let tail = &command[pos + 1..];
                    if let Some(form) = ["> /dev/null", "</dev/null", "2>/dev/null", "2>&1"]
                        .into_iter()
                        .find(|form| {
                            tail.strip_prefix(form).is_some_and(|after| {
                                after.is_empty()
                                    || after.starts_with([' ', '\t', '\n', '|', ';', '&'])
                            })
                        })
                    {
                        redirect_start.get_or_insert(pos);
                        pos += form.len();
                    }
                }
                b if redirect_start.is_some() && !b"\n&|;".contains(&b) => return false,
                b'*' => exact_only = true,
                b'\'' | b'"' => quote = b,
                b'\\' if matches!(bytes.get(pos + 1), Some(b' ' | b'*' | b';')) => pos += 1,
                b'\n' | b'&' | b'|' | b';' => {
                    let end = redirect_start.take().unwrap_or(pos);
                    let segment = command[start..end].trim_matches([' ', '\t']);
                    if !segment.is_empty() {
                        if !visit(
                            segment,
                            command[start..pos].trim_matches([' ', '\t']),
                            exact_only,
                        ) {
                            return false;
                        }
                        saw_command = true;
                        needs_next = false;
                    } else if b != b'\n' {
                        return false;
                    }
                    if b != b'\n' {
                        let pair = bytes.get(pos..pos + 2);
                        needs_next = b == b'|' || pair == Some(b"&&");
                        if matches!(pair, Some(b"&&" | b"||" | b"|&")) {
                            pos += 1;
                        }
                    }
                    exact_only = false;
                    start = pos + 1;
                }
                b if b.is_ascii_alphanumeric() || b >= 128 || b" \t-_/.,:+@%=".contains(&b) => {}
                _ => return false,
            }
        }
        pos += 1;
    }
    if quote != 0 {
        return false;
    }
    let last = command[start..redirect_start.unwrap_or(command.len())].trim_matches([' ', '\t']);
    if last.is_empty() {
        redirect_start.is_none() && saw_command && !needs_next
    } else {
        visit(last, command[start..].trim_matches([' ', '\t']), exact_only)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_whole_command_patterns() {
        assert!(allows("echo \"$HOME\" > out", ["Bash(*)"].into_iter()));
        assert!(allows(r"printf \*", [r"Bash(printf \*)"].into_iter()));
        assert!(!allows(r"printf \*more", [r"Bash(printf \*)"].into_iter()));
        for (pattern, yes, no) in [
            ("Bash(npm test)", "npm test", "npm test --watch"),
            ("Bash(ls:*)", "ls -l", "lsof"),
            ("Bash(ls *)", "ls", "lsof"),
            ("Bash(ls*)", "lsof", "xls"),
            (
                "Bash(git log * main)",
                "git log --oneline main",
                "git log main",
            ),
            ("Bash(* --version)", "node --version", "node --versions"),
            ("Bash(* --help *)", "npm --help x", "npm --help"),
        ] {
            assert!(allows(yes, [pattern].into_iter()), "{pattern}: {yes}");
            assert!(!allows(no, [pattern].into_iter()), "{pattern}: {no}");
        }
    }

    #[test]
    fn requires_coverage_for_every_command() {
        let rules = ["Bash(npm test *)", "Bash(printf *)"];
        for separator in [" && ", " ||\n", "\n", " | ", ";", " & ", " |& "] {
            assert!(allows(
                &format!("printf 'x ; y'{separator}npm test"),
                rules.into_iter()
            ));
            assert!(!allows(
                &format!("npm test{separator}other"),
                rules.into_iter()
            ));
        }
        assert!(allows(
            "NODE_ENV=test timeout 30 npm test",
            rules.into_iter()
        ));
        for wrapper in ["command", "nice", "timeout 30"] {
            assert!(allows(&format!("{wrapper} npm test"), rules.into_iter()));
        }
        assert!(!allows("xargs npm test", rules.into_iter()));
        assert!(allows("npm \\\ntest", ["Bash(npm test)"].into_iter()));
        assert!(allows(
            "printf one\\ two",
            ["Bash(printf one\\ two)"].into_iter()
        ));
        assert!(!allows("OTHER=test npm test", rules.into_iter()));
        assert!(!allows("npm test &&\n", rules.into_iter()));
    }

    #[test]
    fn checks_literal_and_redirect_forms_without_granting_other_operations() {
        for command in [
            "printf a*.txt",
            "printf \"$HOME\"",
            "sh -c 'printf A'",
            "printf A > /dev/null",
        ] {
            assert!(
                allows(command, [format!("Bash({command})").as_str()].into_iter()),
                "{command}"
            );
        }
        let rules = ["Bash(printf A)"];
        for redirect in ["> /dev/null", "2>&1", "</dev/null"] {
            assert!(allows(&format!("printf A {redirect}"), rules.into_iter()));
            assert!(!allows(
                &format!("printf A '{redirect}'"),
                rules.into_iter()
            ));
        }
        for command in [
            "printf A > /dev/null.txt",
            "printf A > /dev/null B",
            "printf A 2>&1 | other",
            "printf A </dev/null; other",
        ] {
            assert!(!allows(command, rules.into_iter()));
        }
        assert!(!allows(
            "sh -c 'printf A; other'",
            ["Bash(sh -c 'printf A; other')"].into_iter()
        ));
    }

    #[test]
    fn recognizes_static_suffixes_and_prefixed_filename_globs() {
        for command in ["CI=true printf A", "printf A 2>/dev/null"] {
            assert!(allows(command, ["Bash(printf A)"].into_iter()));
        }
        assert!(allows(
            r#"printf "$HOME/suffix""#,
            [r#"Bash(printf "$HOME/suffix")"#].into_iter()
        ));
        assert!(allows("printf file-*.txt", ["Bash(printf:*)"].into_iter()));
        for command in [
            "printf **/*.txt",
            "printf --*.txt",
            "printf file-*.txt(foo)",
            "printf file-*.txt && other",
            "printf file-*.txt -bad*.txt",
            "printf file-*.txt 2>/dev/null.extra",
        ] {
            assert!(!allows(command, ["Bash(printf:*)"].into_iter()));
        }
        assert!(!allows("file-*.txt", ["Bash(file-*)"].into_iter()));
        assert!(!allows(
            r#"printf "$HOME/$(other)""#,
            [r#"Bash(printf "$HOME/$(other)")"#].into_iter()
        ));
    }

    #[test]
    fn verifies_every_branch_and_wrapped_program() {
        let rules = ["Bash(printf A)"];
        for prefix in [
            "time",
            "nohup",
            "nice -5",
            "nice -n 1 nohup",
            "stdbuf -oL",
            "builtin",
            "noglob",
            "timeout 2s",
        ] {
            assert!(
                allows(&format!("{prefix} printf A"), rules.into_iter()),
                "{prefix}"
            );
        }
        assert!(allows("if printf A; then printf A; fi", rules.into_iter()));
        assert!(!allows("if printf A; then printf B; fi", rules.into_iter()));
        assert!(!allows("(printf A)", rules.into_iter()));
        assert!(allows("printf\tA", ["Bash(printf:*)"].into_iter()));
    }

    #[test]
    fn delegates_every_path_and_checks_directory_only_when_needed() {
        let rules = [
            "Bash(printf A)",
            "Bash(cd *)",
            "Bash(tee *)",
            "Bash(git status)",
        ];
        for command in [
            "printf A < data",
            "printf A > data",
            "tee -a -- data",
            "cd . && git status",
            "cd elsewhere",
        ] {
            assert!(
                allows_with_context(command, rules.into_iter(), |kind, path| match kind {
                    PathCheck::DirectoryUnchanged => path == ".",
                    _ => path == "data",
                }),
                "{command}"
            );
        }
        for command in [
            "tee -a -- data other",
            "if cd elsewhere; then printf A < data; fi",
            "cd elsewhere && tee data",
            "cd elsewhere && git status",
        ] {
            assert!(
                !allows_with_context(command, rules.into_iter(), |kind, path| match kind {
                    PathCheck::DirectoryUnchanged => path == ".",
                    _ => path == "data",
                }),
                "{command}"
            );
        }
    }

    #[test]
    fn checks_denials_on_nested_or_normalized_commands() {
        let rules = ["Bash(printf A)"];
        for command in [
            "X=test printf A",
            "if nice printf A; then date; fi",
            "echo \"$(printf A)\"",
            "(printf A)",
            "printf A > output",
        ] {
            assert_eq!(
                check_denials(command, rules.into_iter()),
                Denial::Match,
                "{command}"
            );
        }
        assert_eq!(
            check_denials("printf B", std::iter::repeat_n("Other", 1024).chain(rules)),
            Denial::NoMatch
        );
        assert_eq!(
            check_denials("printf B &&", rules.into_iter()),
            Denial::Unknown
        );
    }

    #[test]
    fn admits_supported_argument_expansions_only_with_fixed_command_scope() {
        for command in [
            "printf $HOME",
            "printf \"$HOME\"",
            "printf \"$HOME/suffix\"",
            "printf file-*.txt extra",
            "printf *.txt",
            "printf thing?.txt",
            "printf ~",
            r"printf A\;B",
        ] {
            assert!(allows(command, ["Bash(printf *)"].into_iter()), "{command}");
        }
        for command in [
            "printf $OTHER",
            "printf \"${HOME}\"",
            "printf $HOME[1]",
            "printf $(date)",
            "printf A; other",
        ] {
            assert!(
                !allows(command, ["Bash(printf *)"].into_iter()),
                "{command}"
            );
        }
        let rule = ["Bash(printf A)"];
        for command in [
            "LANG=C printf A",
            "CI=true NODE_ENV=test printf A",
            "for x in A B; do printf A; done",
        ] {
            assert!(allows(command, rule.into_iter()), "{command}");
        }
        assert!(allows("while false; do printf A; done", rule.into_iter()));
        for variable in ["marker", "item", "value", "item_2", "CI", "LOCAL_TOKEN"] {
            assert!(
                allows(
                    &format!("for {variable} in first second; do printf A; done"),
                    rule.into_iter()
                ),
                "{variable}"
            );
        }
        for variable in [
            "path",
            "status",
            "HOME",
            "LANG",
            "IFS",
            "fpath",
            "module_path",
            "options",
        ] {
            assert!(
                !allows(
                    &format!("for {variable} in first second; do printf A; done"),
                    rule.into_iter()
                ),
                "{variable}"
            );
        }
        for condition in [
            "until false;",
            "while false &",
            "while false || false;",
            "while false; true;",
            "while true;",
        ] {
            assert!(
                !allows(&format!("{condition} do printf A; done"), rule.into_iter()),
                "{condition}"
            );
        }
        assert!(!allows("while false; do printf B; done", rule.into_iter()));
        assert_eq!(
            check_denials(
                "while false; do printf A; done",
                ["Bash(false)"].into_iter()
            ),
            Denial::Match
        );
        assert!(allows(
            "while false; do printf A; done",
            ["Bash(false)", "Bash(printf A)"].into_iter()
        ));
        let inner = ["Bash(printf * END)"];
        assert!(allows("printf\tA\tEND", inner.into_iter()));
        assert!(!allows("printf  END", inner.into_iter()));
        for sep in [" && ", " || ", "; "] {
            let cmd = format!("printf A{sep}printf B");
            assert!(allows(&cmd, [format!("Bash({cmd})").as_str()].into_iter()));
        }
        assert!(!allows(
            "printf A | printf B",
            ["Bash(printf A | printf B)"].into_iter()
        ));
        assert!(allows_with_context(
            "cd '.' && printf A",
            rule.into_iter(),
            |kind, path| matches!(kind, PathCheck::DirectoryUnchanged) && path == "."
        ));
        assert!(!allows_with_context(
            "cd . && cd .",
            rule.into_iter(),
            |_, _| true
        ));
    }

    #[test]
    fn find_wildcards_cover_queries_without_approving_actions() {
        let rules = ["Bash(find *)"];
        for command in [
            "find",
            "find . -name plain.txt",
            "find . -type f -name '*.txt' -print0",
            "find . -name '-delete'",
        ] {
            assert!(allows(command, rules.into_iter()), "{command}");
            assert!(!allows(command, std::iter::empty()), "{command}");
        }
        for command in [
            "find . -delete",
            "find . -fprint out.txt",
            "find . -files0-from list.txt",
            "find . -name $HOME",
            "find . -name *.txt",
        ] {
            assert!(!allows(command, rules.into_iter()), "{command}");
        }
    }

    #[test]
    fn delegates_unknown_grammar_and_path_checks() {
        for command in [
            "",
            "echo $word",
            "echo \"$word\"",
            "echo <input",
            "echo >file",
            "echo # comment",
            "echo 'unfinished",
            "echo `date`",
            "echo $(date)",
            "echo *",
            "echo '\\\nword'",
            "echo &&& echo",
            "time -o file echo",
            "tee file",
            "for x in words; do echo \"$x\"; done",
            "find . -delete",
            "cd dir && git status",
        ] {
            assert!(!allows(command, ["Bash(**)"].into_iter()), "{command:?}");
        }
        assert!(allows(
            "find build -type f -delete",
            ["Bash(find build -type f -delete)"].into_iter()
        ));
        assert!(!allows(
            &"a".repeat(MAX_COMMAND_BYTES + 1),
            ["Bash(a*)"].into_iter()
        ));
    }
}
