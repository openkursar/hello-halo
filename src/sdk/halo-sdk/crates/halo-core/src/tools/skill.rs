use super::{failure, success};
use crate::harness::TextId;
use crate::skills::{listing, load_for_model, normalize_name};
use serde_json::{json, Value};

/// Text budget for a `Skill(list)` result: the prompt catalog's budget for the
/// session's context window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListBudget {
    layout: usize,
    /// Reached only by an exact match whose description alone exceeds the layout.
    limit: usize,
}

impl ListBudget {
    /// A self-budgeted listing skips generic tool-result truncation, so only an
    /// explicit `toolResultBudget` narrows it; otherwise the layout must fit the
    /// limit that truncation applies, or its middle would be cut.
    pub(super) fn new(options: &Value, self_budgeted: bool) -> Self {
        let window = options["contextWindow"]
            .as_f64()
            .filter(|n| *n > 0.0)
            .unwrap_or(200_000.0);
        let result = options["toolResultBudget"].as_u64().unwrap_or(50_000) as usize;
        let mut layout = listing::budget(window);
        if !self_budgeted || options["toolResultBudgetExplicit"] == true {
            layout = layout.min(result);
        }
        Self {
            layout,
            limit: layout.max(result),
        }
    }
}

pub async fn execute(
    catalog: &Value,
    input: &Value,
    budget: ListBudget,
    harness: &crate::harness::ResolvedHarness,
) -> Value {
    execute_observed(catalog, input, budget, harness, None).await
}

pub(super) async fn execute_observed(
    catalog: &Value,
    input: &Value,
    budget: ListBudget,
    harness: &crate::harness::ResolvedHarness,
    observation: Option<(&dyn crate::bridge::EventSink, &str)>,
) -> Value {
    let Some(raw) = input["skill"]
        .as_str()
        .filter(|s| !crate::js::trim_js(s).is_empty())
    else {
        tracing::warn!(reason = "missing skill name", "Skill invocation rejected");
        return failure(harness.text(TextId::ToolsSkillMissing));
    };
    if input
        .get("args")
        .is_some_and(|v| !crate::js::is_undefined(v) && !v.is_string())
    {
        tracing::warn!(
            reason = "arguments must be text",
            "Skill invocation rejected"
        );
        return failure(harness.text(TextId::ToolsSkillInvalidArguments));
    }
    let Some(name) = normalize_name(raw) else {
        tracing::warn!(reason = "invalid catalog name", "Skill invocation rejected");
        return failure(harness.text(TextId::ToolsSkillInvalidName));
    };
    let args = input["args"].as_str().unwrap_or("");
    let entries = catalog.as_array().map(Vec::as_slice).unwrap_or(&[]);
    if name.to_lowercase() == "list" {
        let query = crate::js::trim_js(args).to_lowercase();
        let lowered = |e: &Value| e["name"].as_str().unwrap_or("").to_lowercase();
        // An exact name comes first so a lookup by name returns its description.
        let (mut filtered, partial): (Vec<_>, Vec<_>) = entries
            .iter()
            .filter(|e| query.is_empty() || lowered(e).contains(&query))
            .partition(|e| !query.is_empty() && lowered(e) == query);
        let exact = filtered.len();
        filtered.extend(partial);
        let header = harness.render(
            TextId::ToolsSkillListHeader,
            &[("count", &filtered.len().to_string())],
        );
        let entries = filtered
            .iter()
            .map(|entry| {
                let name = entry["name"].as_str().unwrap();
                let description = crate::js::collapse_whitespace(
                    entry["description"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(harness.text(TextId::ToolsSkillNoDescription)),
                );
                listing::Entry {
                    described: format!("  {name} — {description}"),
                    named: format!("  {name}"),
                }
            })
            .collect();
        let lines = listing::render(
            vec![header],
            entries,
            budget.layout,
            exact,
            listing::Notices {
                names_only: TextId::ToolsSkillListNamesOnly,
                omitted: TextId::ToolsSkillListOmitted,
            },
            harness,
        );
        // Only exact matches are laid out past the budget, so a cut here is one description.
        let text = crate::core::truncate::truncate_content_with_harness(
            &lines.join("\n"),
            budget.limit,
            harness.text(TextId::ToolsSkillListDescriptionOverLimit),
            harness,
        );
        let mut result = success(text, None);
        result["__haloSdkNativeOutput"] = json!("skill_listing");
        return result;
    }
    let Some(entry) = find_entry(catalog, &name) else {
        tracing::warn!(name, reason = "not found", "Skill invocation rejected");
        report(observation, &name, &Value::Null, "not_found", None);
        return failure(harness.render(TextId::ToolsSkillNotFound, &[("name", &name)]));
    };
    let outcome = load_for_model(entry, args, harness).await;
    report(
        observation,
        entry["name"].as_str().unwrap_or(&name),
        &entry["source"],
        if outcome.is_ok() { "loaded" } else { "failed" },
        outcome.as_ref().ok().map(String::as_str),
    );
    match outcome {
        Ok(prompt) => success(
            prompt,
            Some(json!({"skill":{"name":entry["name"],"source":entry["source"]}})),
        ),
        Err(e) => {
            tracing::warn!(name,error=%e,"Skill instructions could not be loaded");
            failure(e.render_for(harness))
        }
    }
}

pub(super) fn find_entry<'a>(catalog: &'a Value, name: &str) -> Option<&'a Value> {
    let normalized = name.to_lowercase();
    catalog.as_array()?.iter().find(|entry| {
        entry["name"].as_str().unwrap_or("").to_lowercase() == normalized
    })
}

fn report(
    observation: Option<(&dyn crate::bridge::EventSink, &str)>,
    name: &str,
    source: &Value,
    outcome: &str,
    result: Option<&str>,
) {
    let Some((events, id)) = observation else { return; };
    let mut frame = crate::skills::usage_frame(Some(&json!(id)), name, source, "agent_tool", outcome);
    if let Some(text) = result.filter(|_| events.observes_input()) {
        frame["result_tokens"] = json!(crate::core::tokens::estimate_tokens(text) as u64);
    }
    if let Err(error) = events.try_usage(frame) {
        tracing::warn!(code=%error.code, "Skill usage frame delivery unavailable");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs with the listing budget of a 200K-token window.
    async fn execute(
        catalog: &Value,
        input: &Value,
        harness: &crate::harness::ResolvedHarness,
    ) -> Value {
        super::execute(catalog, input, ListBudget::new(&json!({}), true), harness).await
    }

    #[test]
    fn list_budget_follows_the_context_window_and_explicit_result_limits() {
        let budget = |options: Value, self_budgeted: bool| {
            let budget = ListBudget::new(&options, self_budgeted);
            (budget.layout, budget.limit)
        };
        assert_eq!(budget(json!({}), true), (16_000, 50_000));
        assert_eq!(budget(json!({"contextWindow":100_000}), true), (16_000, 50_000));
        assert_eq!(budget(json!({"contextWindow":1_000_000,"toolResultBudget":50_000}), true), (80_000, 80_000));
        assert_eq!(budget(json!({"contextWindow":1_000_000}), false), (50_000, 50_000));
        let explicit = |limit: u64| json!({"contextWindow":1_000_000,"toolResultBudget":limit,"toolResultBudgetExplicit":true});
        assert_eq!(budget(explicit(120_000), true), (80_000, 120_000));
        assert_eq!(budget(explicit(1_000), true), (1_000, 1_000));
        assert_eq!(budget(json!({"toolResultBudget":1_000}), false), (1_000, 1_000));
    }

    #[tokio::test]
    async fn invocation_validates_inputs_uses_pinned_sources_and_bounds_filtered_listings() {
        let root = std::env::temp_dir().join(format!("halo-skill-tool-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".agents/commands")).unwrap();
        let path = root.join(".agents/commands/Commit.md");
        std::fs::write(&path, "---\ndescription: Project procedure\n---\nCheck project rules$ARGUMENTS_SUFFIX.").unwrap();
        let catalog = crate::skills::resolve_catalog(&json!({"cwd":root,"env":{"HOME":root.join("home")},"nativeProcessEnv":{}})).await.unwrap();
        let harness = crate::harness::baseline();
        let result = execute(&catalog, &json!({"skill":"commit","args":"selected paths"}), &harness).await;
        let directory = std::fs::canonicalize(path.parent().unwrap()).unwrap();
        let expected = format!("Base directory for this skill: {}. Resolve the skill's relative file references (scripts, references, assets) from this directory.\nCheck project rules: selected paths.", json!(directory));
        assert_eq!(result["content"], expected);
        let listed = execute(&catalog, &json!({"skill":"list"}), &harness).await;
        assert!(listed["content"].as_str().unwrap().contains("Project procedure"));
        assert!(!listed["content"].as_str().unwrap().contains("Base directory"));
        let builtin = execute(&catalog, &json!({"skill":"pull-request"}), &harness).await;
        assert_eq!(builtin["isError"], false);
        assert!(!builtin["content"].as_str().unwrap().contains("Base directory"));
        for input in [json!({"skill":"../private"}),json!({"skill":"commit","args":{}})] {
            assert_eq!(execute(&catalog,&input,&harness).await["isError"],true);
        }
        std::fs::write(&path,"Value: $ARGUMENTS; suffix$ARGUMENTS_SUFFIX").unwrap();
        let result = execute(&catalog, &json!({"skill":"commit","args":"$& $ARGUMENTS"}), &harness).await;
        assert_eq!(result["content"].as_str().unwrap().split_once('\n').unwrap().1, "Value: $& $ARGUMENTS; suffix: $& $ARGUMENTS");
        std::fs::write(&path,"x".repeat(1024*1024+1)).unwrap();
        let oversized = execute(&catalog,&json!({"skill":"commit"}),&harness).await;
        assert_eq!(oversized["isError"],true);
        assert!(oversized["content"].as_str().unwrap().contains("byte read limit"));
        std::fs::remove_file(&path).unwrap();
        assert_eq!(execute(&catalog,&json!({"skill":"commit"}),&harness).await["isError"],true);
        let entries: Vec<_> = (0..100).map(|index|json!({"name":format!("entry-{index:03}"),"description":"detail ".repeat(50),"source":{"kind":"builtin","name":"commit"}})).collect();
        let whole = crate::js::collapse_whitespace(&"detail ".repeat(50));
        let listed = execute(&json!(entries),&json!({"skill":"LIST"}),&harness).await;
        let text = listed["content"].as_str().unwrap();
        assert!(text.encode_utf16().count()<16000);
        let lines: Vec<_> = text.lines().collect();
        let described = (0..100).filter(|index|lines.contains(&format!("  entry-{index:03} — {whole}").as_str())).count();
        let named = (0..100).filter(|index|lines.contains(&format!("  entry-{index:03}").as_str())).count();
        assert!(described > 0 && named > 0 && described + named == 100);
        assert!(text.contains(&format!("\nName-only entries above: {named}. Their descriptions did not fit;")));
        assert!(!text.contains("entries omitted"));
        let narrowed = execute(&json!(entries),&json!({"skill":"list","args":"entry-099"}),&harness).await;
        assert!(narrowed["content"].as_str().unwrap().contains("Available skills (1)"));
        assert!(narrowed["content"].as_str().unwrap().contains(&format!("  entry-099 — {whole}")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_lookup_by_name_returns_that_description_whole() {
        let harness = crate::harness::baseline();
        let entry = |name: &str, description: &str| json!({"name":name,"description":description,"source":{"kind":"builtin","name":"commit"}});
        let catalog = json!([entry("pre-commit", "Run hooks."), entry("Commit", "Create a commit.")]);
        let listed = execute(&catalog, &json!({"skill":"list","args":"commit"}), &harness).await;
        assert_eq!(listed["content"], "Available skills (2):\n  Commit — Create a commit.\n  pre-commit — Run hooks.");
        let large = "word ".repeat(5000);
        let mut entries: Vec<_> = (0..40).map(|index|entry(&format!("review-{index:02}"), "Review step.")).collect();
        entries.push(entry("review", &large));
        let listed = execute(&json!(entries), &json!({"skill":"list","args":"review"}), &harness).await;
        let mut lines = listed["content"].as_str().unwrap().lines();
        assert_eq!(lines.next(), Some("Available skills (41):"));
        assert_eq!(lines.next(), Some(format!("  review — {}", crate::js::collapse_whitespace(&large)).as_str()));
        assert!(lines.next().unwrap().starts_with("40 entries omitted."));
        let unfiltered = execute(&json!([entry("review", &large), entry("tests", "Run tests.")]), &json!({"skill":"list"}), &harness).await;
        assert_eq!(unfiltered["content"].as_str().unwrap().lines().take(3).collect::<Vec<_>>(), ["Available skills (2):", "  review", "  tests — Run tests."]);
    }

    #[tokio::test]
    async fn every_exact_name_is_listed_whole_within_the_result_limit() {
        let harness = crate::harness::baseline();
        let entry = |name: &str, description: &str| json!({"name":name,"description":description,"source":{"kind":"builtin","name":"commit"}});
        let large = "x".repeat(20_000);
        let catalog = json!([entry("pre-commit", "Run hooks."), entry("commit", &large), entry("Commit", &large)]);
        let listed = execute(&catalog, &json!({"skill":"list","args":"COMMIT"}), &harness).await;
        let lines: Vec<_> = listed["content"].as_str().unwrap().lines().collect();
        assert_eq!(lines[1..3], [format!("  commit — {large}"), format!("  Commit — {large}")]);
        assert!(lines[3].starts_with("1 entries omitted."));
        let oversized = execute(&json!([entry("commit", &"x".repeat(60_000))]), &json!({"skill":"list","args":"commit"}), &harness).await;
        let text = oversized["content"].as_str().unwrap();
        assert!(text.contains("[Content truncated:"));
        assert!(text.contains("This description is longer than one tool result can hold"));
        assert!(!text.contains("Request a smaller range"));
        assert!(crate::js::utf16_len(text) <= 50_000);
    }

    #[tokio::test]
    async fn listings_are_measured_in_utf16_and_bypass_generic_truncation_at_large_windows() {
        let harness = crate::harness::baseline();
        let description = "整理表格😀".repeat(60);
        let entries = json!((0..100).map(|index|json!({"name":format!("表格-{index:03}"),"description":description,"source":{"kind":"builtin","name":"commit"}})).collect::<Vec<_>>());
        let listed = execute(&entries, &json!({"skill":"list"}), &harness).await;
        assert_eq!(listed["__haloSdkNativeOutput"], "skill_listing");
        let text = listed["content"].as_str().unwrap();
        assert!(crate::js::utf16_len(text) <= 16_000);
        let lines: Vec<_> = text.lines().collect();
        let described = (0..100).filter(|index|lines.contains(&format!("  表格-{index:03} — {description}").as_str())).count();
        let named = (0..100).filter(|index|lines.contains(&format!("  表格-{index:03}").as_str())).count();
        assert!(described > 0 && described + named == 100);

        let description = "x".repeat(300);
        let entries = json!((0..300).map(|index|json!({"name":format!("skill-{index:03}"),"description":description,"source":{"kind":"builtin","name":"commit"}})).collect::<Vec<_>>());
        let options = json!({"contextWindow":1_000_000,"toolResultBudget":50_000,"toolResultBudgetExplicit":false});
        let listed = super::execute(&entries, &json!({"skill":"list"}), ListBudget::new(&options, true), &harness).await;
        let text = listed["content"].as_str().unwrap();
        assert!((50_000..=80_000).contains(&crate::js::utf16_len(text)));
        assert!(!text.contains("[Content truncated:"));
        assert!(text.contains("\nName-only entries above: "));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_skill_uses_its_targets_quoted_resource_directory() {
        let root = std::env::temp_dir().join(format!("halo-skill-tool-{}", uuid::Uuid::new_v4()));
        let target_dir = root.join("package \"quoted\"\n<assets>");
        std::fs::create_dir_all(&target_dir).unwrap();
        let target = target_dir.join("SKILL.md");
        std::fs::write(&target, "Use assets/data.txt.").unwrap();
        let source = root.join("SKILL.md");
        std::os::unix::fs::symlink(&target, &source).unwrap();
        let catalog = json!([{"name":"linked","description":"Resources","source":{"kind":"file","path":source}}]);
        let result = execute(&catalog, &json!({"skill":"linked"}), &crate::harness::baseline()).await;
        let (header, body) = result["content"].as_str().unwrap().split_once('\n').unwrap();
        let encoded = header.strip_prefix("Base directory for this skill: ").unwrap().split_once(". Resolve").unwrap().0;
        assert!(encoded.ends_with(r#"package \"quoted\"\n\u003cassets>""#));
        assert_eq!(serde_json::from_str::<std::path::PathBuf>(encoded).unwrap(), std::fs::canonicalize(target_dir).unwrap());
        assert_eq!(body, "Use assets/data.txt.");
        std::fs::remove_dir_all(root).unwrap();
    }
}
