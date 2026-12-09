/// `*`（0文字以上）と `?`（1文字）を使ったワイルドカード照合を行う。大文字小文字は区別しない。
///
/// 引数: `pattern` はパターン、`text` は照合する文字列。
/// 戻り値: 一致すれば `true`。
pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    let text: Vec<char> = text.to_lowercase().chars().collect();
    let (mut p, mut t) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut star_text = 0usize;
    while t < text.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            star_text = t;
            p += 1;
        } else if let Some(star_pos) = star {
            p = star_pos + 1;
            star_text += 1;
            t = star_text;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

/// 否定（`!`）を含むパターンの並びと照合する。OpenSSH と同じく、否定に一致したら不一致、
/// それ以外は肯定のパターンのどれかに一致すれば一致とする。
///
/// 引数: `patterns` は `(パターン, 否定かどうか)` の並び、`text` は照合する文字列。
/// 戻り値: 一致すれば `true`。
pub fn match_pattern_list<'a>(
    patterns: impl IntoIterator<Item = (&'a str, bool)>,
    text: &str,
) -> bool {
    let mut matched = false;
    for (pattern, negated) in patterns {
        if wildcard_match(pattern, text) {
            if negated {
                return false;
            }
            matched = true;
        }
    }
    matched
}

/// パターン文字列を `(本体, 否定かどうか)` に分ける。
///
/// 引数: `raw` は `!` が付いているかもしれないパターン。
/// 戻り値: 先頭の `!` を除いた本体と否定フラグ。
pub fn split_negation(raw: &str) -> (&str, bool) {
    match raw.strip_prefix('!') {
        Some(rest) => (rest, true),
        None => (raw, false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ワイルドカードの基本的な一致・不一致を確かめる。
    #[test]
    fn wildcard_basics() {
        assert!(wildcard_match("*", "anything"));
        assert!(wildcard_match("*.example.com", "db.example.com"));
        assert!(!wildcard_match("*.example.com", "example.com"));
        assert!(wildcard_match("web-?", "web-1"));
        assert!(!wildcard_match("web-?", "web-10"));
        assert!(wildcard_match("BASTION", "bastion"));
        assert!(wildcard_match("a*b*c", "aXXbYYc"));
        assert!(!wildcard_match("a*b*c", "aXXbYY"));
        assert!(wildcard_match("[10.0.0.1]:2222", "[10.0.0.1]:2222"));
    }

    /// 否定パターンが肯定より優先されることを確かめる。
    #[test]
    fn negation_wins() {
        let patterns = [("*.example.com", false), ("secret.example.com", true)];
        assert!(match_pattern_list(patterns, "db.example.com"));
        assert!(!match_pattern_list(patterns, "secret.example.com"));
        assert!(!match_pattern_list(
            [("!only", false)].map(|(p, _)| split_negation(p)),
            "x"
        ));
    }
}
