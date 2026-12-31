use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

pub(super) type Category = &'static str;
type Key = (Category, i32);
const SLOTS: usize = 32;
const MAX_SOURCES: usize = 256;

#[derive(Default, Clone, Copy)]
pub(super) struct Amount {
    total: u64,
    first: u64,
    unknown: u64,
}

impl Amount {
    fn repeated(self) -> u64 { self.total - self.first - self.unknown }
    fn add(&mut self, other: Self) {
        self.total += other.total;
        self.first += other.first;
        self.unknown += other.unknown;
    }
}

#[derive(Clone, Copy)]
pub(super) enum Carry { First, Repeated, Unknown }

#[derive(Default, Clone)]
pub(super) struct Totals {
    categories: BTreeMap<Category, u64>,
    sources: BTreeMap<Key, Amount>,
    flags: BTreeSet<&'static str>,
}

impl Totals {
    pub(super) fn flag(&mut self, flag: &'static str) { self.flags.insert(flag); }

    pub(super) fn add(&mut self, category: Category, source: i32, tokens: u64, carry: Carry) {
        if tokens == 0 { return; }
        if category == "unknown" { self.flag("unclassified"); }
        *self.categories.entry(category).or_default() += tokens;
        if source != 0 {
            self.source((category, source), Amount {
                total: tokens,
                first: if matches!(carry, Carry::First) { tokens } else { 0 },
                unknown: if matches!(carry, Carry::Unknown) { tokens } else { 0 },
            });
        }
    }

    fn source(&mut self, key: Key, amount: Amount) {
        if self.sources.len() >= MAX_SOURCES && !self.sources.contains_key(&key) {
            self.flag("overflow");
        } else {
            self.sources.entry(key).or_default().add(amount);
        }
    }

    pub(super) fn include(&mut self, other: &Self) {
        for (&key, &tokens) in &other.categories { *self.categories.entry(key).or_default() += tokens; }
        for (&key, &amount) in &other.sources { self.source(key, amount); }
        self.flags.extend(&other.flags);
    }

    pub(super) fn submitted(&mut self) {
        for amount in self.sources.values_mut() { amount.first = 0; }
    }

    pub(super) fn unconfirmed(&mut self, prefix: &Self) {
        for (key, contribution) in &prefix.sources {
            if let Some(amount) = self.sources.get_mut(key) {
                let uncertain = contribution.first.min(amount.first);
                amount.first -= uncertain;
                amount.unknown += uncertain;
            }
        }
    }

    pub(super) fn snapshot(mut self, basis: &str, retry: bool, slots: &mut Slots) -> Value {
        if retry { self.flag("retry"); }
        let categories: Vec<_> = self.categories.iter().map(|(kind, tokens)| json!([kind, tokens])).collect();
        let mut sources = Vec::new();
        // Conservative JSON bound: fixed fields and all flags, then ASCII tuples with decimal numbers.
        let mut remaining = 4096usize.saturating_sub(320 + self.categories.keys().map(|kind| kind.len() + 28).sum::<usize>());
        for key in slots.select(&self.sources) {
            let amount = self.sources[&key];
            let numbers = [amount.total, amount.repeated(), amount.first, amount.unknown];
            let bytes = key.0.len() + 24 + numbers.iter().map(|n| 1 + n.checked_ilog10().unwrap_or(0) as usize).sum::<usize>();
            if bytes > remaining { break; }
            remaining -= bytes;
            sources.push(json!([key.0, key.1, amount.total, amount.repeated(), amount.first, amount.unknown]));
        }
        if sources.len() < self.sources.len() { self.flag("overflow"); }
        let partial = self.flags.iter().any(|flag| !matches!(*flag, "retry" | "transformed"));
        json!({"version":1, "basis":basis,"estimatorVersion":1,
            "coverage":if partial {"partial"} else {"complete"},
            "categories":categories,"sources":sources,"flags":self.flags})
    }
}

#[derive(Default)]
pub(super) struct Slots {
    previous: BTreeMap<Key, u16>,
    retained: BTreeSet<Key>,
}

impl Slots {
    fn select(&mut self, sources: &BTreeMap<Key, Amount>) -> Vec<Key> {
        let mut age = BTreeMap::new();
        let mut leaders = BTreeMap::new();
        let mut heap = BinaryHeap::new();
        for (&key, amount) in sources {
            let streak = self.previous.get(&key).copied().unwrap_or_default().saturating_add(1);
            age.insert(key, streak);
            // A recurring source can displace a larger one-off even if it missed the previous cut.
            let rank = (streak, self.retained.contains(&key), amount.total, key);
            let leader = leaders.entry(key.0).or_insert(rank);
            *leader = (*leader).max(rank);
            heap.push(std::cmp::Reverse(rank));
            if heap.len() > SLOTS { heap.pop(); }
        }
        self.previous = age;
        self.retained.clear();
        let mut selected = Vec::new();
        for (_, _, _, key) in leaders.into_values().chain(heap.into_sorted_vec().into_iter().map(|rank| rank.0)) {
            if self.retained.insert(key) { selected.push(key); }
            if selected.len() == SLOTS { break; }
        }
        selected
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retains_recurring_long_tail_and_bounds_the_snapshot() {
        let mut slots = Slots::default();
        for turn in 0..100 {
            let mut totals = Totals::default();
            for tool in 1..=32 { totals.add("mcp_result", -(turn * 32 + tool), 99, Carry::First); }
            totals.add("mcp_result", -99999, 1, Carry::Repeated);
            totals.add("skill_body", -99998, 1, Carry::First);
            let frame = totals.snapshot("anthropic", false, &mut slots);
            let sources = frame["sources"].as_array().unwrap();
            assert_eq!(sources.len(), 32);
            assert_eq!(frame["categories"][0][1], 3169);
            assert!(sources.iter().any(|row| row[1] == -99998));
            if turn > 0 { assert!(sources.iter().any(|row| row[1] == -99999)); }
            assert!(serde_json::to_vec(&frame).unwrap().len() <= 4096);
            assert_eq!(frame["coverage"], "partial");
        }
    }
}
