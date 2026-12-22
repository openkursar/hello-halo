use super::SearchScope;
use crate::{
    harness::{ResolvedHarness, TextId},
    js::{utf16_len, utf16_prefix_without_split},
};
use tokio::io::{AsyncRead, AsyncReadExt};

const CAPTURE_UNITS: usize = 100_000;

#[derive(Default)]
pub(super) struct GrepPage {
    bytes: Vec<u8>,
    offset: usize,
    pub(super) more: bool,
}

impl GrepPage {
    pub(super) fn has_output(&self) -> bool {
        self.offset != 0 || !self.bytes.is_empty()
    }

    pub(super) async fn read(
        mut stdout: impl AsyncRead + Unpin,
        offset: usize,
    ) -> std::io::Result<Self> {
        let mut page = Self::default();
        let mut skip = offset;
        let mut next_check = CAPTURE_UNITS;
        let mut buffer = vec![0; 65536];
        'read: loop {
            let count = stdout.read(&mut buffer).await?;
            if count == 0 {
                return Ok(page);
            }
            page.offset = offset;
            let mut chunk = &buffer[..count];
            while skip > 0 {
                let Some(end) = chunk.iter().position(|&byte| byte == b'\n') else {
                    continue 'read;
                };
                chunk = &chunk[end + 1..];
                skip -= 1;
            }
            page.bytes.extend_from_slice(chunk);
            if page.bytes.len() <= next_check {
                continue;
            }
            let units = utf16_len(&String::from_utf8_lossy(&page.bytes));
            if units <= CAPTURE_UNITS {
                next_check = page.bytes.len() + CAPTURE_UNITS - units;
                continue;
            }
            // Leave the last (possibly incomplete) record for the next page.
            if let Some(end) = page.bytes[..page.bytes.len() - 1]
                .iter()
                .rposition(|&byte| byte == b'\n')
            {
                page.bytes.truncate(end + 1);
                page.more = true;
                return Ok(page);
            }
            // A single oversized record can only be previewed. Check for a successor
            // without retaining the rest of the record or advertising an empty page.
            let mut ended = page.bytes.ends_with(b"\n");
            loop {
                let count = stdout.read(&mut buffer).await?;
                if count == 0 {
                    return Ok(page);
                }
                if ended || buffer[..count - 1].contains(&b'\n') {
                    page.more = true;
                    return Ok(page);
                }
                ended = buffer[count - 1] == b'\n';
            }
        }
    }

    pub(super) fn render(
        &self,
        scope: &SearchScope,
        limit: usize,
        budget: usize,
        warning: Option<String>,
        harness: &ResolvedHarness,
    ) -> String {
        let mut prefix = String::new();
        if let Some(warning) = warning {
            let warning = if utf16_len(&warning) + 2 > budget / 2 {
                harness.text(TextId::ToolsGrepPartialShort)
            } else {
                &warning
            };
            if utf16_len(warning) + 2 >= budget {
                return utf16_prefix_without_split(warning, budget);
            }
            prefix = format!("{warning}\n\n");
        }
        let available = budget - utf16_len(&prefix);
        let output = String::from_utf8_lossy(&self.bytes);
        if output.is_empty() {
            let id = if self.has_output() {
                TextId::ToolsGrepPastEnd
            } else {
                TextId::ToolsGrepEmptyOutput
            };
            prefix.push_str(&utf16_prefix_without_split(harness.text(id), available));
            return prefix;
        }
        let total = self.offset + output.lines().count() + usize::from(self.more);
        let mut body = String::new();
        let mut units = 0;
        let mut shown = 0;
        for line in output
            .lines()
            .take(if limit == 0 { usize::MAX } else { limit })
        {
            let line = scope.display(line);
            let size = utf16_len(&line) + usize::from(shown > 0);
            if units + size > available {
                if shown == 0 {
                    prefix.push_str(&self.preview(&line, available, total, harness));
                    return prefix;
                }
                break;
            }
            if shown > 0 {
                body.push('\n');
            }
            body.push_str(&line);
            units += size;
            shown += 1;
        }
        let first = self.offset + 1;
        let more = self.offset + shown < total;
        let mut notice = String::new();
        if more {
            let bound = if self.more {
                harness.text(TextId::ToolsGrepLowerBound)
            } else {
                ""
            };
            loop {
                let last = self.offset + shown;
                notice = harness.render(
                    TextId::ToolsGrepPagination,
                    &[
                        ("first", &first.to_string()),
                        ("last", &last.to_string()),
                        ("lower_bound", bound),
                        ("total", &total.to_string()),
                    ],
                );
                let reserved = utf16_len(&notice);
                if units + reserved <= available || shown == 1 {
                    break;
                }
                // Refit the template when the number of digits changes, not for every row.
                while shown > 1 && units + reserved > available {
                    let end = body.rfind('\n').unwrap();
                    units -= utf16_len(&body[end..]);
                    body.truncate(end);
                    shown -= 1;
                    if (self.offset + shown).ilog10() != last.ilog10() {
                        break;
                    }
                }
            }
        } else if self.offset > 0 {
            notice = harness.render(
                TextId::ToolsGrepLastPage,
                &[
                    ("first", &first.to_string()),
                    ("last", &total.to_string()),
                    ("total", &total.to_string()),
                ],
            );
        }
        if shown == 1 && body.is_empty() {
            body = harness.text(TextId::ToolsGrepEmptyLine).to_owned();
            units = utf16_len(&body);
        }
        if units + utf16_len(&notice) > available {
            notice = if more {
                harness.render(TextId::ToolsGrepNextPage, &[("last", &first.to_string())])
            } else {
                String::new()
            };
        }
        if units + utf16_len(&notice) > available {
            prefix.push_str(&self.preview(&body, available, total, harness));
        } else {
            prefix.push_str(&body);
            prefix.push_str(&notice);
        }
        prefix
    }

    fn preview(
        &self,
        line: &str,
        budget: usize,
        total: usize,
        harness: &ResolvedHarness,
    ) -> String {
        let next = self.offset + 1;
        let notice = if next < total {
            harness.render(TextId::ToolsGrepSkipLine, &[("next", &next.to_string())])
        } else {
            harness.text(TextId::ToolsGrepRecovery).to_owned()
        };
        let remaining = budget.saturating_sub(utf16_len(&notice));
        let mut preview = utf16_prefix_without_split(line, remaining);
        if preview.is_empty() {
            let marker = harness.text(TextId::ContextTruncationMarker);
            if utf16_len(marker) <= budget {
                return marker.to_owned();
            }
            return utf16_prefix_without_split(
                harness.text(TextId::ContextTruncationEllipsis),
                budget,
            );
        }
        preview.push_str(&notice);
        preview
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> SearchScope {
        let path = std::env::current_exe().unwrap();
        SearchScope::new(path.clone(), path, None)
    }

    #[tokio::test]
    async fn skips_without_retaining_the_prefix_and_handles_crlf_and_unterminated_rows() {
        let source = format!("{}\r\n\r\nend\r", "界🦊".repeat(150_000));
        let page = GrepPage::read(source.as_bytes(), 1).await.unwrap();
        assert_eq!(page.bytes, b"\r\nend\r");
        assert!(page.bytes.capacity() < 65536);
        let harness = crate::harness::baseline();
        let text = page.render(&scope(), 1, 500, None, &harness);
        assert!(text.starts_with("The matching line is empty.\n\n[Showing lines 2-2 of 3"));
        assert!(text.contains("offset=2"));
        let page = GrepPage::read(source.as_bytes(), 2).await.unwrap();
        assert_eq!(page.render(&scope(), 0, 4, None, &harness), "end\r");
    }

    #[tokio::test]
    async fn a_last_page_needs_no_space_for_paging_advice() {
        let source = "skip\n🦊\r\n中";
        let harness = crate::harness::baseline();
        let page = GrepPage::read(source.as_bytes(), 1).await.unwrap();
        assert_eq!(page.render(&scope(), 0, 4, None, &harness), "🦊\n中");
        let page = GrepPage::read("🦊\n中".as_bytes(), 0).await.unwrap();
        assert_eq!(page.render(&scope(), 2, 4, None, &harness), "🦊\n中");
    }

    #[tokio::test]
    async fn tight_budgets_keep_the_next_offset_or_an_explicit_marker() {
        let harness = crate::harness::baseline();
        let page = GrepPage::read(&b"first\nsecond\nlast"[..], 0)
            .await
            .unwrap();
        let text = page.render(&scope(), 1, 32, None, &harness);
        assert_eq!(text, "first\n\n[Next: offset=1]");
        let partial = page.render(&scope(), 1, 80, Some("diagnostic".repeat(100)), &harness);
        assert_eq!(
            partial,
            "Incomplete search: exit code 2.\n\nfirst\n\n[Next: offset=1]"
        );
        for (budget, expected) in [(16, "[truncated]"), (1, "…"), (0, "")] {
            assert_eq!(page.render(&scope(), 1, budget, None, &harness), expected);
        }
    }
}
