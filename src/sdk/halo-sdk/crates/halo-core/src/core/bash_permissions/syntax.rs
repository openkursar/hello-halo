use super::unwrap_process;
use tree_sitter::{Node, ParseOptions, Parser, Tree};

fn parse(text: &str) -> Option<Tree> {
    if text.len() > super::MAX_COMMAND_BYTES
        || text
            .bytes()
            .any(|b| b.is_ascii_control() && !matches!(b, b'\n' | b'\t'))
    {
        return None;
    }
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .ok()?;
    let start = std::time::Instant::now();
    let mut expired =
        |_: &tree_sitter::ParseState| start.elapsed() > std::time::Duration::from_millis(20);
    parser.parse_with_options(
        &mut |offset, _| text.as_bytes().get(offset..).unwrap_or_default(),
        None,
        Some(ParseOptions::new().progress_callback(&mut expired)),
    )
}

pub(super) struct CommandView<'a> {
    pub written: &'a str,
    pub executable: &'a str,
    pub underlying: &'a str,
}

pub(super) struct Analysis<'a> {
    pub commands: Vec<CommandView<'a>>,
    pub complete: bool,
}

pub(super) fn analyze(text: &str) -> Option<Analysis<'_>> {
    let tree = parse(text)?;
    let root = tree.root_node();
    let mut result = Analysis {
        commands: Vec::new(),
        complete: !root.has_error(),
    };
    let mut cursor = root.walk();
    let mut seen = 0;
    loop {
        let node = cursor.node();
        seen += 1;
        if seen > 4096 {
            result.complete = false;
            break;
        }
        match node.kind() {
            "command" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let executable = &text[name.start_byte()..node.end_byte()];

                    let underlying = unwrap_process(executable);
                    result.commands.push(CommandView {
                        written: &text[node.byte_range()],
                        executable,
                        underlying: underlying.unwrap_or(executable),
                    });
                    if underlying.is_none()
                        || !literal_name(name, text)
                        || underlying.is_none_or(|s| super::opaque_program(super::take_word(s).0))
                    {
                        result.complete = false;
                    }
                } else {
                    result.complete = false;
                }
            }
            "word"
                if text[node.byte_range()].contains([
                    '\\', '$', '`', '{', '}', '(', ')', '~', '!', '<', '>', '[', ']',
                ]) || text[node.byte_range()].starts_with('=') =>
            {
                result.complete = false
            }
            "program"
            | "list"
            | "pipeline"
            | "subshell"
            | "compound_statement"
            | "if_statement"
            | "elif_clause"
            | "else_clause"
            | "while_statement"
            | "for_statement"
            | "case_statement"
            | "case_item"
            | "redirected_statement"
            | "file_redirect"
            | "command_substitution"
            | "process_substitution"
            | "command_name"
            | "word"
            | "number"
            | "string"
            | "raw_string"
            | "string_content"
            | "simple_expansion"
            | "variable_name"
            | "variable_assignment"
            | "concatenation"
            | "comment"
            | "file_descriptor" => {}
            _ if node.is_named() => result.complete = false,
            _ => {}
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Some(result);
            }
        }
    }
    Some(result)
}

pub(super) struct Layout<'a> {
    pub commands: Vec<(&'a str, &'a str, bool)>,
    pub targets: Vec<(super::PathCheck, &'a str)>,
    pub exact_list: bool,
}

pub(super) fn layout(text: &str) -> Option<Layout<'_>> {
    let tree = parse(text)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut layout = Layout {
        commands: Vec::new(),
        targets: Vec::new(),
        exact_list: true,
    };
    let mut pending = vec![(root, None)];
    let mut count = 0;
    while let Some((node, original)) = pending.pop() {
        count += 1;
        if count > 4096 {
            return None;
        }
        layout.exact_list &= matches!(node.kind(), "command" | "program" | "list");
        match node.kind() {
            "command" => {
                let source = &text[node.byte_range()];
                if !literal_name(node.child_by_field_name("name")?, text) {
                    return None;
                }
                let expanded = has_simple_argument_expansion(node, text);
                layout
                    .commands
                    .push((source, original.unwrap_or(source), expanded));
            }
            "for_statement" => {
                let var = &text[node.child_by_field_name("variable")?.byte_range()];
                if !ordinary_loop_variable(var) {
                    return None;
                }
                let mut cursor = node.walk();
                if !node
                    .children_by_field_name("value", &mut cursor)
                    .all(|value| {
                        value.kind() == "word"
                            && text[value.byte_range()]
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
                    })
                {
                    return None;
                }
                let body = node.child_by_field_name("body")?;
                if text[body.byte_range()].contains(['$', '`']) {
                    return None;
                }
                pending.push((body, None));
            }
            "while_statement" if has_literal_false_condition(node, text) => {
                pending.push((node.child_by_field_name("body")?, None));
            }
            "program" | "list" | "pipeline" | "if_statement" | "else_clause" | "elif_clause"
            | "while_statement" | "do_group" => {
                for i in (0..node.child_count()).rev() {
                    let child = node.child(i)?;
                    if !child.is_named() && !matches!(child.kind(), "&&" | "||" | ";") {
                        layout.exact_list = false;
                    }
                    if child.is_named() {
                        pending.push((child, None));
                    } else if !matches!(
                        child.kind(),
                        "&&" | "||"
                            | "|"
                            | "|&"
                            | ";"
                            | "&"
                            | "if"
                            | "then"
                            | "else"
                            | "elif"
                            | "fi"
                            | "while"
                            | "until"
                            | "do"
                            | "done"
                    ) {
                        return None;
                    }
                }
            }
            "redirected_statement" => {
                let body = node.child_by_field_name("body")?;
                if body.kind() != "command" {
                    return None;
                }
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    if child == body {
                        continue;
                    }
                    let dest = child.child_by_field_name("destination")?;
                    if child.kind() != "file_redirect"
                        || child.start_byte() < body.end_byte()
                        || child.end_byte() != dest.end_byte()
                    {
                        return None;
                    }
                    let prefix =
                        text[child.start_byte()..dest.start_byte()].trim_end_matches([' ', '\t']);
                    let target = &text[dest.byte_range()];
                    let op = prefix.trim_start_matches(|c: char| c.is_ascii_digit());
                    if matches!(op, ">&" | "<&")
                        && !target.is_empty()
                        && target.bytes().all(|b| b.is_ascii_digit())
                    {
                        continue;
                    }
                    let kind = match op {
                        "<" => super::PathCheck::Read,
                        ">" | ">>" => super::PathCheck::OutputWrite,
                        _ => return None,
                    };
                    let path = literal_path(target)?;
                    if path != "/dev/null" {
                        layout.targets.push((kind, path));
                    }
                }
                pending.push((body, Some(&text[node.byte_range()])));
            }
            _ => return None,
        }
    }
    (!layout.commands.is_empty()).then_some(layout)
}

fn has_literal_false_condition(node: Node<'_>, text: &str) -> bool {
    let Some(keyword) = node.child(0) else {
        return false;
    };
    let Some(condition) = node.child_by_field_name("condition") else {
        return false;
    };
    let Some(body) = node.child_by_field_name("body") else {
        return false;
    };
    keyword.kind() == "while"
        && node.named_child_count() == 2
        && condition.kind() == "command"
        && &text[condition.byte_range()] == "false"
        && matches!(
            text[condition.end_byte()..body.start_byte()].trim_matches([' ', '\t', '\n']),
            "" | ";"
        )
}

fn ordinary_loop_variable(name: &str) -> bool {
    if matches!(name, "CI" | "LOCAL_TOKEN") {
        return true;
    }
    if !name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return false;
    }
    // zsh exposes shell state through lowercase parameters, including tied path arrays.
    !name.starts_with("zsh_")
        && !matches!(
            name,
            "aliases"
                | "argv"
                | "builtins"
                | "cdpath"
                | "commands"
                | "coproc"
                | "dirstack"
                | "dis_aliases"
                | "dis_builtins"
                | "dis_functions"
                | "dis_functions_source"
                | "dis_galiases"
                | "dis_patchars"
                | "dis_reswords"
                | "dis_saliases"
                | "fignore"
                | "fpath"
                | "funcfiletrace"
                | "funcsourcetrace"
                | "funcstack"
                | "functions"
                | "functions_source"
                | "functrace"
                | "galiases"
                | "histchars"
                | "history"
                | "historywords"
                | "jobdirs"
                | "jobstates"
                | "jobtexts"
                | "keymaps"
                | "mailpath"
                | "manpath"
                | "module_path"
                | "modules"
                | "nameddirs"
                | "options"
                | "parameters"
                | "patchars"
                | "path"
                | "pipestatus"
                | "prompt"
                | "prompt2"
                | "prompt3"
                | "prompt4"
                | "psvar"
                | "reply"
                | "reswords"
                | "rprompt"
                | "rprompt2"
                | "saliases"
                | "signals"
                | "status"
                | "termcap"
                | "terminfo"
                | "userdirs"
                | "usergroups"
                | "watch"
                | "widgets"
                | "zle_bracketed_paste"
                | "zle_highlight"
                | "zle_suffix_chars"
                | "zle_space_suffix_chars"
        )
}

pub(super) fn literal_path(word: &str) -> Option<&str> {
    let path = word
        .strip_prefix('\'')
        .and_then(|p| p.strip_suffix('\''))
        .or_else(|| word.strip_prefix('"').and_then(|p| p.strip_suffix('"')))
        .unwrap_or(word);
    let quoted = path.len() != word.len();
    (!path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/+:-".contains(&b) || (quoted && b == b' ')))
    .then_some(path)
}

pub(super) fn readonly_find(command: &str) -> bool {
    let Some(tree) = parse(command) else {
        return false;
    };
    let root = tree.root_node();
    let Some(node) = root.named_child(0).filter(|node| {
        !root.has_error() && root.named_child_count() == 1 && node.kind() == "command"
    }) else {
        return false;
    };
    let mut cursor = node.walk();
    let arguments = node
        .children_by_field_name("argument", &mut cursor)
        .map(|arg| {
            let raw = &command[arg.byte_range()];
            match arg.kind() {
                "raw_string" => raw.strip_prefix('\'')?.strip_suffix('\''),
                "string" => raw
                    .strip_prefix('"')?
                    .strip_suffix('"')
                    .filter(|word| !word.contains(['$', '`', '\\', '!', '"'])),
                "word" | "number"
                    if raw.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || b"._/+-:=@%,".contains(&byte)
                    }) =>
                {
                    Some(raw)
                }
                "word" => match raw {
                    "\\(" => Some("("),
                    "\\)" => Some(")"),
                    "\\!" => Some("!"),
                    _ => None,
                },
                _ => None,
            }
        })
        .collect::<Option<Vec<_>>>();
    let Some(arguments) = arguments else {
        return false;
    };
    let mut arguments = arguments.into_iter().peekable();
    while arguments
        .next_if(|arg| matches!(*arg, "-H" | "-L" | "-P"))
        .is_some()
    {}
    while arguments
        .next_if(|arg| !arg.starts_with('-') && !matches!(*arg, "(" | ")" | "!" | ","))
        .is_some()
    {}
    while let Some(predicate) = arguments.next() {
        match predicate {
            "("
            | ")"
            | "!"
            | ","
            | "-a"
            | "-and"
            | "-o"
            | "-or"
            | "-not"
            | "-empty"
            | "-false"
            | "-true"
            | "-nouser"
            | "-nogroup"
            | "-readable"
            | "-writable"
            | "-executable"
            | "-print"
            | "-print0"
            | "-ls"
            | "-prune"
            | "-quit"
            | "-depth"
            | "-mount"
            | "-xdev"
            | "-ignore_readdir_race"
            | "-noignore_readdir_race"
            | "-daystart"
            | "-follow" => {}
            "-name" | "-iname" | "-path" | "-ipath" | "-wholename" | "-iwholename" | "-regex"
            | "-iregex" | "-regextype" | "-type" | "-xtype" | "-lname" | "-ilname" | "-atime"
            | "-ctime" | "-mtime" | "-amin" | "-cmin" | "-mmin" | "-newer" | "-anewer"
            | "-cnewer" | "-size" | "-user" | "-group" | "-uid" | "-gid" | "-perm" | "-links"
            | "-inum" | "-samefile" | "-maxdepth" | "-mindepth" | "-fstype" => {
                if arguments.next().is_none() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

pub(super) fn tee_paths(command: &str) -> Option<Vec<&str>> {
    let tree = parse(command)?;
    let node = tree.root_node().named_child(0)?;
    let mut cursor = node.walk();
    let mut options = true;
    let mut paths = Vec::new();
    for arg in node.children_by_field_name("argument", &mut cursor) {
        let word = literal_path(&command[arg.byte_range()])?;
        if options && word == "--" {
            options = false;
        } else if options && matches!(word, "-a" | "--append") {
            continue;
        } else if options && word.starts_with('-') {
            return None;
        } else {
            paths.push(word);
        }
    }
    Some(paths)
}

// Keep expansions in argv, never in the executable or an expression evaluated by the shell.
fn has_simple_argument_expansion(command: Node<'_>, text: &str) -> bool {
    let mut cursor = command.walk();
    let mut expanded = false;
    for arg in command.children_by_field_name("argument", &mut cursor) {
        let raw = &text[arg.byte_range()];
        match arg.kind() {
            "simple_expansion" | "string"
                if raw == "$HOME"
                    || raw
                        .strip_prefix("\"$HOME")
                        .and_then(|s| s.strip_suffix('\"'))
                        .is_some_and(|suffix| {
                            suffix.is_empty()
                                || (suffix.starts_with('/')
                                    && suffix
                                        .bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b)))
                        }) =>
            {
                expanded = true
            }
            "word" if raw == "~" => expanded = true,
            "word" if raw.contains(['*', '?']) => {
                if raw.starts_with('-')
                    || raw.contains("**")
                    || !raw
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._/-*?".contains(&b))
                {
                    return false;
                }
                expanded = true;
            }
            "word" | "number"
                if raw
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._/+-:=@".contains(&b)) => {}
            _ => return false,
        }
    }
    expanded
}

fn literal_name(name: Node<'_>, text: &str) -> bool {
    text[name.byte_range()]
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_./+-".contains(&b))
}
