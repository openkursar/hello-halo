use crate::harness::{fixed_text, ResolvedHarness, ResourceId, TextId};
use crate::skills::listing;
use serde_json::{json, Value};
use std::collections::HashMap;

fn active_reminder(text: &str) -> Value {
    let open = fixed_text(ResourceId::SkillProtocol, &["reminder", "open"]);
    let close = fixed_text(ResourceId::SkillProtocol, &["reminder", "close"]);
    json!({"role":"user","content":[{"type":"text","text":format!("{open}\n{text}\n{close}")}]})
}

pub fn build(catalog: &Value, context_window: f64) -> Option<Value> {
    build_with_harness(catalog, context_window, &crate::harness::baseline())
}
pub fn build_with_harness(
    catalog: &Value,
    context_window: f64,
    harness: &ResolvedHarness,
) -> Option<Value> {
    let entries = catalog.as_array().filter(|entries| !entries.is_empty())?;
    let lines = vec![
        harness.text(TextId::ContextSkillsHeading).to_owned(),
        harness
            .text(TextId::ContextSkillsCatalogGuidance)
            .to_owned(),
    ];
    let entries = entries
        .iter()
        .map(|entry| {
            let name = entry["name"].as_str().unwrap_or("");
            listing::Entry {
                described: harness.render(
                    TextId::ContextSkillsCatalogEntry,
                    &[
                        ("name", name),
                        (
                            "description",
                            &crate::js::collapse_whitespace(
                                entry["description"].as_str().unwrap_or(""),
                            ),
                        ),
                    ],
                ),
                named: harness.render(TextId::ContextSkillsCatalogNameEntry, &[("name", name)]),
            }
        })
        .collect();
    let lines = listing::render(
        lines,
        entries,
        listing::budget(context_window),
        0,
        listing::Notices {
            names_only: TextId::ContextSkillsCatalogNamesOnly,
            omitted: TextId::ContextSkillsCatalogOmitted,
        },
        harness,
    );
    let text = harness.render(
        TextId::ContextSkillsCatalogWrapper,
        &[("catalog", &lines.join("\n"))],
    );
    Some(json!({"role":"user","content":[{"type":"text","text":text}]}))
}

fn add_reference(references: &mut Vec<Value>, value: &Value) {
    let Some(name) = value
        .as_str()
        .and_then(crate::skills::normalize_name)
        .filter(|name| name != "list" && name.len() <= 256)
    else {
        return;
    };
    references.retain(|reference| {
        reference["name"].as_str().unwrap_or("").to_lowercase() != name.to_lowercase()
    });
    references.push(json!({"name":name}));
    if references.len() > 3 {
        references.remove(0);
    }
}

fn collect_marked_text(text: &str, references: &mut Vec<Value>) {
    if let Some(after) = text.strip_prefix(fixed_text(
        ResourceId::SkillProtocol,
        &["invocation", "name_prefix"],
    )) {
        if let Some((name, _)) = after
            .split_once(fixed_text(
                ResourceId::SkillProtocol,
                &["invocation", "body_prefix"],
            ))
            .filter(|(name, _)| !name.is_empty() && !name.contains(['\n', '"']))
        {
            add_reference(references, &json!(name));
        }
    }
    let Some(after) =
        text.strip_prefix(fixed_text(ResourceId::SkillProtocol, &["reminder", "open"]))
    else {
        return;
    };
    let Some(after) = crate::js::trim_start_js(after)
        .strip_prefix(fixed_text(ResourceId::SkillProtocol, &["active", "open"]))
    else {
        return;
    };
    let Some((encoded, _)) = after
        .split_once(fixed_text(ResourceId::SkillProtocol, &["active", "close"]))
        .filter(|(encoded, _)| {
            !encoded.is_empty() && !encoded.contains('\n') && crate::js::utf16_len(encoded) <= 1024
        })
    else {
        return;
    };
    if let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(encoded) {
        for entry in entries.iter().skip(entries.len().saturating_sub(3)) {
            add_reference(references, &entry["name"]);
        }
    }
}

pub fn collect_active(messages: &[Value], previous: &[Value]) -> Vec<Value> {
    let mut references = Vec::new();
    for entry in previous.iter().skip(previous.len().saturating_sub(3)) {
        add_reference(&mut references, &entry["name"]);
    }
    let mut pending = HashMap::new();
    for message in messages {
        if let Some(text) = message["content"].as_str() {
            if message["role"] == "user" {
                collect_marked_text(text, &mut references);
            }
            continue;
        }
        let Some(blocks) = message["content"].as_array() else {
            continue;
        };
        for block in blocks {
            if message["role"] == "assistant"
                && block["type"] == "tool_use"
                && block["name"] == "Skill"
            {
                if let Some(name) = block["input"]["skill"]
                    .as_str()
                    .and_then(crate::skills::normalize_name)
                    .filter(|name| name != "list")
                {
                    pending.insert(block["id"].as_str().unwrap_or("").to_owned(), name);
                }
            } else if message["role"] == "user" && block["type"] == "tool_result" {
                if let Some(name) = pending.remove(block["tool_use_id"].as_str().unwrap_or("")) {
                    if !crate::js::truthy(&block["is_error"]) {
                        add_reference(&mut references, &json!(name));
                    }
                }
            } else if message["role"] == "user" && block["type"] == "text" {
                if let Some(text) = block["text"].as_str() {
                    collect_marked_text(text, &mut references);
                }
            }
        }
    }
    references
}

pub fn build_active(references: &[Value]) -> Option<Value> {
    build_active_with_harness(references, &crate::harness::baseline())
}
pub fn build_active_with_harness(references: &[Value], harness: &ResolvedHarness) -> Option<Value> {
    let mut bounded = Vec::new();
    for reference in references.iter().skip(references.len().saturating_sub(3)) {
        add_reference(&mut bounded, &reference["name"]);
    }
    while !bounded.is_empty() {
        let mut message = active_reminder(&format!(
            "{}{}{}\n{}",
            fixed_text(ResourceId::SkillProtocol, &["active", "open"]),
            crate::js::stringify(&Value::Array(bounded.clone())),
            fixed_text(ResourceId::SkillProtocol, &["active", "close"]),
            harness.text(TextId::ContextSkillsReloadGuidance)
        ));
        if message["content"][0]["text"].as_str().unwrap().len() <= 1024 {
            message["isMeta"] = json!(true);
            return Some(message);
        }
        bounded.remove(0);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loaded(name: &str, id: &str, failed: bool) -> Vec<Value> {
        vec![
            json!({"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Skill","input":{"skill":name}}]}),
            json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"Instruction body","is_error":failed}]}),
        ]
    }
    const WINDOW: f64 = 200_000.0;
    const WRAPPER: usize = "<system-reminder>\n\n</system-reminder>".len();

    fn rendered(catalog: &Value, context_window: f64) -> String {
        let message = build(catalog, context_window).unwrap();
        let text = message["content"][0]["text"].as_str().unwrap().to_owned();
        assert!(crate::js::utf16_len(&text) <= listing::budget(context_window) + WRAPPER);
        text
    }
    /// Indexes of entries shown whole and by name only.
    fn shown(text: &str, count: usize, description: &str) -> (Vec<usize>, Vec<usize>) {
        let lines: Vec<_> = text.lines().collect();
        let whole = (0..count)
            .filter(|index| lines.contains(&format!("- skill-{index}: {description}").as_str()))
            .collect();
        let named = (0..count)
            .filter(|index| lines.contains(&format!("- skill-{index}").as_str()))
            .collect();
        (whole, named)
    }
    #[test]
    fn catalogs_preserve_whitespace_and_budget_contracts() {
        let message = build(
            &json!([{"name":"sample","description":"\u{feff}one\n\t two \u{0085}"}]),
            WINDOW,
        )
        .unwrap();
        assert_eq!(message["content"][0]["text"], "<system-reminder>\n# skills\nAvailable workflows. Load a matching entry with Skill before using its instructions.\n- sample:  one two \u{0085}\n</system-reminder>");
        let description = format!("{}Do not use for Word reports.", "读取、整理和生成表格工作簿。".repeat(60));
        let text = rendered(&json!([{"name":"xlsx","description":description}]), WINDOW);
        assert!(text.contains(&format!("\n- xlsx: {description}\n")));
    }
    #[test]
    fn catalogs_over_budget_keep_every_name_and_never_cut_a_description() {
        let description = "x".repeat(300);
        let entries: Vec<_> = (0..200)
            .map(|index| json!({"name":format!("skill-{index}"),"description":description}))
            .collect();
        let text = rendered(&json!(entries), WINDOW);
        let (whole, named) = shown(&text, 200, &description);
        assert!(!whole.is_empty() && !named.is_empty());
        assert_eq!(whole.len() + named.len(), 200);
        assert!(whole.iter().max() < named.iter().min());
        assert!(!text.lines().any(|line| line.starts_with("- skill-") && line.contains(':') && !line.ends_with(&description)));
        assert!(text.contains(&format!("\nName-only entries above: {}. Their descriptions did not fit here;", named.len())));
        assert!(!text.contains("more skills are available"));

        let entries: Vec<_> = (0..2000)
            .map(|index| json!({"name":format!("{index:04}-{}", "n".repeat(40)),"description":"d"}))
            .collect();
        let text = rendered(&json!(entries), WINDOW);
        assert!(text.contains("\nName-only entries above: "));
        assert!(text.contains("more skills are available through Skill with skill=\"list\"."));
    }
    #[test]
    fn larger_context_windows_show_more_descriptions_whole() {
        let description = "x".repeat(300);
        let entries = json!((0..200)
            .map(|index| json!({"name":format!("skill-{index}"),"description":description}))
            .collect::<Vec<_>>());
        assert_eq!(rendered(&entries, 32_000.0), rendered(&entries, WINDOW));
        let mut previous = 0;
        for window in [WINDOW, 400_000.0, 1_000_000.0] {
            let (whole, named) = shown(&rendered(&entries, window), 200, &description);
            assert_eq!(whole.len() + named.len(), 200);
            assert!(whole.len() > previous);
            previous = whole.len();
        }
        assert_eq!(previous, 200);
    }
    #[test]
    fn an_oversized_description_does_not_hide_the_descriptions_after_it() {
        let description = "x".repeat(300);
        let mut entries: Vec<_> = (0..20)
            .map(|index| json!({"name":format!("skill-{index}"),"description":description}))
            .collect();
        entries[2]["description"] = json!("y".repeat(20_000));
        let text = rendered(&json!(entries), WINDOW);
        let (whole, named) = shown(&text, 20, &description);
        assert_eq!(named, [2]);
        assert_eq!(whole.len(), 19);
        assert!(text.contains("\n- skill-2\n- skill-3: x"));
        assert!(text.contains("\nName-only entries above: 1. Their descriptions did not fit here;"));
    }
    #[test]
    fn successful_skill_references_survive_repeated_history_rewrites() {
        let mut history = loaded("commit", "first", false);
        history.extend(loaded("list", "listing", false));
        history.extend(loaded("missing", "failed", true));
        assert_eq!(
            collect_active(&history, &[]),
            vec![json!({"name":"commit"})]
        );
        let previous = vec![json!({"name":"old"}), json!({"name":"commit"})];
        let mut history = loaded("review", "review", false);
        history.extend(loaded("tests", "tests", false));
        history.extend(loaded("commit", "again", false));
        let references = collect_active(&history, &previous);
        assert_eq!(
            references,
            vec![
                json!({"name":"review"}),
                json!({"name":"tests"}),
                json!({"name":"commit"})
            ]
        );
        let reminder = build_active(&references).unwrap();
        assert_eq!(reminder["isMeta"], true);
        assert_eq!(collect_active(&[reminder], &[]), references);
        let references: Vec<_> = ['一', '二', '三']
            .iter()
            .map(|character| json!({"name":character.to_string().repeat(80)}))
            .collect();
        let reminder = build_active(&references).unwrap();
        assert!(reminder["content"][0]["text"].as_str().unwrap().len() <= 1024);
        assert_eq!(collect_active(&[reminder], &[]).last(), references.last());
    }
    #[test]
    fn recovery_ignores_unresolved_and_malformed_calls_and_non_invocation_text() {
        let mut history = loaded("commit", "complete", false);
        history.push(json!({"role":"assistant","content":[{"type":"tool_use","id":"pending","name":"Skill","input":{"skill":"unresolved"}}]}));
        history.push(json!({"role":"assistant","content":[{"type":"tool_use","id":"bad","name":"Skill","input":null}]}));
        history.push(json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"bad","content":"Old output"}]}));
        assert_eq!(collect_active(&history, &[]), vec![json!({"name":"commit"})]);
        assert_eq!(collect_active(&[json!({"role":"user","content":"<skill-instructions name=\"review\">\nReview the selected changes.\n</skill-instructions>"})], &[]), vec![json!({"name":"review"})]);
        let malformed = vec![
            json!({"role":"user","content":"Example: <skill-instructions name=\"commit\">\nDo this."}),
            json!({"role":"user","content":"<system-reminder>\n<active-skills>{invalid}</active-skills>\n</system-reminder>"}),
            json!({"role":"assistant","content":"<skill-instructions name=\"commit\">\nDiscussing a skill."}),
        ];
        assert!(collect_active(&malformed, &[]).is_empty());
        assert!(build_active(&[]).is_none());
        let previous = vec![json!({"name":"old"}), json!({"name":"commit"})];
        let before = previous.clone();
        let references = collect_active(&history, &previous);
        assert_eq!(previous, before);
        let reminder = build_active(&references).unwrap();
        let text = reminder["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("Instruction body"));
        assert!(text.contains("does not authorize"));
    }

    #[test]
    fn skill_protocol_parsing_and_reminders_match_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("fixtures/skill-protocol.json")).unwrap();
        for fixture in fixtures["marked"].as_array().unwrap() {
            let actual = collect_active(
                fixture["messages"].as_array().unwrap(),
                fixture["previous"].as_array().unwrap(),
            );
            assert_eq!(json!(actual), fixture["expected"]);
        }
        for fixture in fixtures["active"].as_array().unwrap() {
            assert_eq!(
                build_active(fixture["references"].as_array().unwrap()),
                fixture
                    .get("expected")
                    .filter(|value| !value.is_null())
                    .cloned()
            );
        }
    }
    #[test]
    fn model_catalog_framing_does_not_change_the_skill_recovery_protocol() {
        let harness = crate::harness::Harness::from_config(&json!({"models":{"fixture":{
            "context.skills.catalog_wrapper":"Selected catalog: {catalog}",
            "context.skills.reload_guidance":"Reload the recorded skill when needed."
        }}}))
        .unwrap()
        .for_model("fixture");
        let catalog = build_with_harness(
            &json!([{"name":"sample","description":"Sample instructions"}]),
            WINDOW,
            &harness,
        )
        .unwrap();
        assert!(catalog["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Selected catalog: # skills\n"));
        let references = vec![json!({"name":"sample"})];
        let active = build_active_with_harness(&references, &harness).unwrap();
        assert_eq!(active["content"][0]["text"], "<system-reminder>\n<active-skills>[{\"name\":\"sample\"}]</active-skills>\nReload the recorded skill when needed.\n</system-reminder>");
        assert_eq!(collect_active(&[active], &[]), references);
    }
}
