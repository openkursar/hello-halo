//! Fits a skill listing into a text budget without cutting any description:
//! entries are shown whole wherever they fit while every name stays visible,
//! the rest by name only, and a count only when even the names do not fit.

use crate::harness::{ResolvedHarness, TextId};

const MIN_BUDGET: usize = 16_000;

/// A listing may use 2% of the model's context window, at about four characters
/// per token, and never less than 16,000 characters: 80,000 at 1M.
pub(crate) fn budget(context_window: f64) -> usize {
    ((context_window * 0.02 * 4.0) as usize).max(MIN_BUDGET)
}

pub(crate) struct Entry {
    pub described: String,
    pub named: String,
}

pub(crate) struct Notices {
    pub names_only: TextId,
    pub omitted: TextId,
}

/// Appends the entries that fit to `lines`, followed by the notices they need.
/// The first `required` entries are shown whole even past the budget.
pub(crate) fn render(
    mut lines: Vec<String>,
    entries: Vec<Entry>,
    budget: usize,
    required: usize,
    notices: Notices,
    harness: &ResolvedHarness,
) -> Vec<String> {
    let notice = |id: TextId, count: usize| harness.render(id, &[("count", &count.to_string())]);
    let cost = |line: &String| crate::js::utf16_len(line) + 1;
    let forms = fit(
        budget,
        &Costs {
            used: crate::js::utf16_len(&lines.join("\n")),
            described: &entries.iter().map(|entry| cost(&entry.described)).collect::<Vec<_>>(),
            named: &entries.iter().map(|entry| cost(&entry.named)).collect::<Vec<_>>(),
            named_notice: cost(&notice(notices.names_only, entries.len())),
            omitted_notice: cost(&notice(notices.omitted, entries.len())),
        },
        required,
    );
    let named = forms.iter().filter(|form| **form == Form::Named).count();
    let omitted = entries.len() - forms.len();
    lines.extend(entries.into_iter().zip(&forms).map(|(entry, form)| match form {
        Form::Described => entry.described,
        Form::Named => entry.named,
    }));
    if named > 0 {
        lines.push(notice(notices.names_only, named));
    }
    if omitted > 0 {
        lines.push(notice(notices.omitted, omitted));
    }
    lines
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    Described,
    Named,
}

/// Rendered lengths, each including its line break.
struct Costs<'a> {
    used: usize,
    described: &'a [usize],
    named: &'a [usize],
    named_notice: usize,
    omitted_notice: usize,
}

/// One form per shown entry, in order; entries past the end are omitted.
fn fit(budget: usize, costs: &Costs, required: usize) -> Vec<Form> {
    let total = costs.described.len();
    let required = required.min(total);
    let upgrade = |index: usize| costs.described[index].saturating_sub(costs.named[index]);
    if costs.used + costs.described.iter().sum::<usize>() <= budget || required == total {
        return vec![Form::Described; total];
    }
    let mut forms = vec![Form::Described; required];
    let mut length = costs.used
        + costs.named.iter().sum::<usize>()
        + costs.named_notice
        + (0..required).map(upgrade).sum::<usize>();
    if length <= budget {
        // An entry that does not fit stays a name; later, shorter ones may still fit whole.
        for index in required..total {
            if length + upgrade(index) <= budget {
                length += upgrade(index);
                forms.push(Form::Described);
            } else {
                forms.push(Form::Named);
            }
        }
        return forms;
    }
    length = costs.used
        + costs.described[..required].iter().sum::<usize>()
        + costs.named_notice
        + costs.omitted_notice;
    for index in required..total {
        if length + costs.named[index] > budget {
            break;
        }
        length += costs.named[index];
        forms.push(Form::Named);
    }
    forms
}

#[cfg(test)]
mod tests {
    use super::*;
    use Form::{Described as D, Named as N};

    fn layout(budget: usize, described: &[usize], named: &[usize], required: usize) -> Vec<Form> {
        fit(
            budget,
            &Costs {
                used: 10,
                described,
                named,
                named_notice: 20,
                omitted_notice: 15,
            },
            required,
        )
    }

    #[test]
    fn the_budget_scales_with_the_context_window_above_a_floor() {
        assert_eq!(budget(33_000.0), 16_000);
        assert_eq!(budget(100_000.0), 16_000);
        assert_eq!(budget(200_000.0), 16_000);
        assert_eq!(budget(400_000.0), 32_000);
        assert_eq!(budget(1_000_000.0), 80_000);
    }

    #[test]
    fn whole_entries_fill_the_budget_while_every_name_stays_visible() {
        assert_eq!(layout(1000, &[100, 100, 100], &[5, 5, 5], 0), [D, D, D]);
        assert_eq!(layout(310, &[100, 100, 100], &[5, 5, 5], 0), [D, D, D]);
        assert_eq!(layout(250, &[100, 100, 100], &[5, 5, 5], 0), [D, D, N]);
        assert_eq!(layout(200, &[100, 100, 100], &[5, 5, 5], 0), [D, N, N]);
        assert_eq!(layout(60, &[100, 100, 100], &[5, 5, 5], 0), [N, N, N]);
    }

    #[test]
    fn an_oversized_entry_does_not_hide_the_descriptions_after_it() {
        assert_eq!(layout(300, &[50, 5000, 50, 50], &[5, 5, 5, 5], 0), [D, N, D, D]);
        assert_eq!(layout(100, &[50, 5000, 30, 50], &[5, 5, 5, 5], 0), [D, N, N, N]);
        assert_eq!(layout(130, &[5000, 80, 30], &[5, 5, 5], 0), [N, D, N]);
    }

    #[test]
    fn names_reduce_to_a_count_only_when_they_cannot_fit() {
        assert_eq!(layout(60, &[100; 4], &[10; 4], 0), [N]);
        assert_eq!(layout(40, &[100; 4], &[10; 4], 0), []);
        assert_eq!(layout(10, &[], &[], 0), []);
    }

    #[test]
    fn required_entries_are_shown_whole_past_the_budget() {
        assert_eq!(layout(50, &[5000, 100], &[5, 5], 1), [D]);
        assert_eq!(layout(50, &[5000], &[5], 1), [D]);
        assert_eq!(layout(50, &[], &[], 1), []);
        assert_eq!(layout(50, &[300, 300, 100], &[5, 5, 5], 2), [D, D]);
        assert_eq!(layout(5100, &[5000, 100, 100], &[5, 5, 5], 1), [D, N, N]);
        assert_eq!(layout(5160, &[5000, 100, 100], &[5, 5, 5], 1), [D, D, N]);
        assert_eq!(layout(5058, &[5000, 50, 50, 50], &[10; 4], 1), [D, N]);
    }
}
