use super::{
    join_continuations, matches_pattern, syntax, MATCH_BUDGET, MAX_COMMAND_BYTES, MAX_RULES,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::core) enum Denial {
    Match,
    NoMatch,
    Unknown,
}

pub(in crate::core) fn check_denials<'a>(
    command: &str,
    rules: impl Iterator<Item = &'a str>,
) -> Denial {
    let mut patterns = Vec::new();
    for rule in rules {
        if rule == "Bash" || rule == "Bash(*)" {
            return Denial::Match;
        }
        if let Some(pattern) = rule.strip_prefix("Bash(").and_then(|s| s.strip_suffix(')')) {
            if pattern.len() > MAX_COMMAND_BYTES || patterns.len() >= MAX_RULES {
                return Denial::Unknown;
            }
            if !pattern.is_empty() {
                patterns.push(pattern);
            }
        }
    }
    if patterns.is_empty() {
        return Denial::NoMatch;
    }
    if command.len() > MAX_COMMAND_BYTES {
        return Denial::Unknown;
    }
    let Some(command) = join_continuations(command) else {
        return Denial::Unknown;
    };
    let Some(analysis) = syntax::analyze(&command) else {
        return Denial::Unknown;
    };
    let mut budget = MATCH_BUDGET;
    for candidate in std::iter::once(command.as_ref()).chain(
        analysis
            .commands
            .iter()
            .flat_map(|v| [v.written, v.executable, v.underlying]),
    ) {
        for pattern in &patterns {
            let Some(next) = budget.checked_sub(candidate.len() + pattern.len()) else {
                return Denial::Unknown;
            };
            budget = next;
            if if pattern.contains('*') && !pattern.contains("\\*") {
                matches_pattern(pattern, candidate)
            } else {
                *pattern == candidate
            } {
                return Denial::Match;
            }
        }
    }
    if analysis.complete {
        Denial::NoMatch
    } else {
        Denial::Unknown
    }
}
