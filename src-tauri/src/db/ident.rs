use serde::Serialize;

use super::value::{RawCell, hex_encode};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Dialect {
    Mysql,
    Sqlite,
}

/// 識別子（テーブル名・列名）を DB ごとの引用符で囲む。
///
/// 引数: `dialect` は DB の種類、`name` は識別子。
/// 戻り値: 引用符で囲んだ識別子。
pub fn quote_ident(dialect: Dialect, name: &str) -> String {
    match dialect {
        Dialect::Mysql => format!("`{}`", name.replace('`', "``")),
        Dialect::Sqlite => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// スキーマ（DB）名付きのテーブル名を作る。
///
/// 引数: `dialect` は DB の種類、`schema` はスキーマ名、`table` はテーブル名。
/// 戻り値: `schema.table` の形の引用済み名前。
pub fn qualified(dialect: Dialect, schema: &str, table: &str) -> String {
    format!(
        "{}.{}",
        quote_ident(dialect, schema),
        quote_ident(dialect, table)
    )
}

/// 文字列リテラルを作る。引用符は `''` で重ねるため、`NO_BACKSLASH_ESCAPES` の有無にかかわらず文字列は閉じない。
/// MySQL では制御文字とバックスラッシュをバックスラッシュでエスケープする（SQL 形式のエクスポートは
/// 先頭で SQL_MODE を設定し、この解釈を前提にする）。
///
/// 引数: `dialect` は DB の種類、`text` は値。
/// 戻り値: 引用符で囲んだリテラル。
pub fn string_literal(dialect: Dialect, text: &str) -> String {
    match dialect {
        Dialect::Sqlite => format!("'{}'", text.replace('\'', "''")),
        Dialect::Mysql => {
            let mut out = String::with_capacity(text.len() + 2);
            out.push('\'');
            for ch in text.chars() {
                match ch {
                    '\\' => out.push_str("\\\\"),
                    '\'' => out.push_str("''"),
                    '\0' => out.push_str("\\0"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\u{1a}' => out.push_str("\\Z"),
                    other => out.push(other),
                }
            }
            out.push('\'');
            out
        }
    }
}

/// 値を SQL リテラルにする。数値列で数値の形をしていれば引用符を付けない。
///
/// 引数: `dialect` は DB の種類、`cell` は値、`numeric` は数値列かどうか。
/// 戻り値: SQL リテラル。
pub fn sql_literal(dialect: Dialect, cell: &RawCell, numeric: bool) -> String {
    match cell {
        RawCell::Null => "NULL".to_owned(),
        RawCell::Text(text) if numeric && looks_numeric(text) => text.clone(),
        RawCell::Text(text) => string_literal(dialect, text),
        RawCell::Binary(bytes) => format!("X'{}'", hex_encode(bytes)),
    }
}

/// 数値リテラルとしてそのまま書ける形か（符号・整数部・小数部・指数）を返す。
///
/// 引数: `text` は値。
/// 戻り値: 数値の形なら `true`。
pub fn looks_numeric(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0;
    if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
        i += 1;
    }
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let mut digits = i - int_start;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        digits += i - frac_start;
    }
    if digits == 0 {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 識別子の引用符を中身ごとエスケープすることを確かめる。
    #[test]
    fn quotes_identifiers() {
        assert_eq!(quote_ident(Dialect::Mysql, "a`b"), "`a``b`");
        assert_eq!(quote_ident(Dialect::Sqlite, "a\"b"), "\"a\"\"b\"");
        assert_eq!(qualified(Dialect::Mysql, "db", "t"), "`db`.`t`");
    }

    /// 文字列リテラルのエスケープを DB ごとに確かめる。
    #[test]
    fn escapes_string_literals() {
        assert_eq!(string_literal(Dialect::Sqlite, "it's"), "'it''s'");
        assert_eq!(
            string_literal(Dialect::Mysql, "a'b\\c\nd\0\""),
            "'a''b\\\\c\\nd\\0\"'"
        );
    }

    /// 数値列の値・NULL・バイナリのリテラルを確かめる。
    #[test]
    fn builds_literals() {
        assert_eq!(sql_literal(Dialect::Mysql, &RawCell::Null, true), "NULL");
        assert_eq!(
            sql_literal(Dialect::Mysql, &RawCell::Text("12.5".into()), true),
            "12.5"
        );
        assert_eq!(
            sql_literal(Dialect::Mysql, &RawCell::Text("12".into()), false),
            "'12'"
        );
        assert_eq!(
            sql_literal(Dialect::Mysql, &RawCell::Text("1; DROP".into()), true),
            "'1; DROP'"
        );
        assert_eq!(
            sql_literal(Dialect::Sqlite, &RawCell::Binary(vec![0, 255]), false),
            "X'00ff'"
        );
    }

    /// 数値の形の判定を確かめる。
    #[test]
    fn numeric_shapes() {
        for ok in ["0", "-1", "+3.14", ".5", "5.", "1e10", "-2.5E-3"] {
            assert!(looks_numeric(ok), "{ok}");
        }
        for ng in ["", "-", ".", "1e", "abc", "1.2.3", "0x10", " 1", "NaN"] {
            assert!(!looks_numeric(ng), "{ng}");
        }
    }
}
