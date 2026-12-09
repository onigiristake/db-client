use crate::config::settings::{Restrictions, Settings};
use crate::db::ident::Dialect;
use crate::error::{AppError, AppResult};

const MISSING_PROFILE_NAME: &str = "（見つからないプロファイル）";
const UNKNOWN_CONNECTION_NAME: &str = "（見つからない接続）";
const SCHEMA_STATEMENTS: [&str; 9] = [
    "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE", "ATTACH", "DETACH",
];
const READ_STATEMENTS: [&str; 8] = [
    "SHOW",
    "HELP",
    "USE",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "END",
];
const EXPLAIN_STATEMENTS: [&str; 3] = ["EXPLAIN", "DESCRIBE", "DESC"];
const WRITE_VERBS: [&str; 4] = ["INSERT", "UPDATE", "DELETE", "REPLACE"];
const QUERY_VERBS: [&str; 3] = ["SELECT", "TABLE", "VALUES"];
const FILE_TARGETS: [&str; 2] = ["OUTFILE", "DUMPFILE"];
const GUARDED_SETTINGS: [&str; 6] = [
    "TRANSACTION",
    "GLOBAL",
    "PERSIST",
    "PASSWORD",
    "READ_ONLY",
    "ROLE",
];
const READ_PRAGMAS_WITH_ARGUMENT: [&str; 10] = [
    "TABLE_INFO",
    "TABLE_XINFO",
    "TABLE_LIST",
    "INDEX_LIST",
    "INDEX_INFO",
    "INDEX_XINFO",
    "FOREIGN_KEY_LIST",
    "FOREIGN_KEY_CHECK",
    "INTEGRITY_CHECK",
    "QUICK_CHECK",
];
const WRITE_PRAGMAS: [&str; 3] = ["OPTIMIZE", "INCREMENTAL_VACUUM", "WAL_CHECKPOINT"];
const EXECUTABLE_COMMENT_MARKERS: [&str; 2] = ["/*!", "/*M!"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatementKind {
    Read,
    Write,
    Schema,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Word(String),
    Semicolon,
    Open,
    Close,
    Equals,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Access {
    pub profile_name: Option<String>,
    pub restrictions: Restrictions,
}

impl Access {
    /// 接続に付けたプロファイルから、効いている制限を求める。プロファイルなしは制限なし、
    /// 見つからないプロファイル（設定ファイルを手で書き換えた場合など）は安全側に倒してすべて禁止にする。
    ///
    /// 引数: `settings` は設定、`profile_id` は接続に付けたプロファイルの ID。
    /// 戻り値: プロファイル名と制限。
    pub fn of(settings: &Settings, profile_id: Option<&str>) -> Self {
        let Some(id) = profile_id else {
            return Self {
                profile_name: None,
                restrictions: Restrictions::default(),
            };
        };
        match settings.profile(id) {
            Some(profile) => Self {
                profile_name: Some(profile.name.clone()),
                restrictions: profile.restrictions,
            },
            None => Self {
                profile_name: Some(MISSING_PROFILE_NAME.to_owned()),
                restrictions: Restrictions::all(),
            },
        }
    }

    /// 接続定義が見つからないセッション用に、すべてを禁止する制限を返す。
    ///
    /// 戻り値: すべて禁止の制限。
    pub fn unknown_connection() -> Self {
        Self {
            profile_name: Some(UNKNOWN_CONNECTION_NAME.to_owned()),
            restrictions: Restrictions::all(),
        }
    }

    /// DB の読み取り専用モードを使うかを返す。モードは書き込みとスキーマの変更を区別できないため、両方を禁止したときだけ使う。
    ///
    /// 戻り値: SQL での書き込みとスキーマの変更の両方を禁止していれば true。
    pub fn read_only_mode(&self) -> bool {
        self.restrictions.sql_write && self.restrictions.schema_change
    }

    /// 禁止されている種類の文がないかを確かめる。1 つでもあれば、どの文も実行しないようにエラーにする。
    ///
    /// 引数: `dialect` は SQL の方言、`statements` は実行する文。
    /// 戻り値: 問題がなければ `()`。禁止されている文があれば、何文目のどの文かを添えた `Invalid`。
    pub fn check_statements(&self, dialect: Dialect, statements: &[String]) -> AppResult<()> {
        if !self.restrictions.sql_write && !self.restrictions.schema_change {
            return Ok(());
        }
        for (index, sql) in statements.iter().enumerate() {
            for (kind, verb) in classify(dialect, sql) {
                let denied = match kind {
                    StatementKind::Read => None,
                    StatementKind::Write => {
                        self.restrictions.sql_write.then_some("データを変える SQL")
                    }
                    StatementKind::Schema => self
                        .restrictions
                        .schema_change
                        .then_some("スキーマを変える SQL"),
                };
                if let Some(what) = denied {
                    return Err(AppError::invalid(format!(
                        "プロファイル「{}」では、{what}は実行できません（{} 文目: {verb}）",
                        self.name(),
                        index + 1
                    )));
                }
            }
        }
        Ok(())
    }

    /// テーブルデータの編集ができるかを確かめる。
    ///
    /// 戻り値: 編集できれば `()`。禁止されていれば `Invalid`。
    pub fn check_data_edit(&self) -> AppResult<()> {
        if self.restrictions.data_edit {
            return Err(AppError::invalid(format!(
                "プロファイル「{}」では、テーブルデータの編集はできません",
                self.name()
            )));
        }
        Ok(())
    }

    /// エラーに出すプロファイル名を返す。
    ///
    /// 戻り値: プロファイル名（なしなら空文字）。
    fn name(&self) -> &str {
        self.profile_name.as_deref().unwrap_or_default()
    }
}

/// SQL を `;` で区切った文ごとに、読む・書く・スキーマを変えるのどれかに分ける。
/// 文字列・識別子・コメントの中は読み飛ばし、MySQL・MariaDB の実行されるコメント（`/*! … */`）の中はコードとして読む。
/// わからない文は「書く」として扱う（止める側に倒す）。
///
/// 引数: `dialect` は SQL の方言、`sql` は SQL。
/// 戻り値: 文ごとの種類と、先頭の語（大文字）。
pub fn classify(dialect: Dialect, sql: &str) -> Vec<(StatementKind, String)> {
    tokenize(dialect, sql)
        .split(|token| *token == Token::Semicolon)
        .filter(|tokens| !tokens.is_empty())
        .map(classify_tokens)
        .collect()
}

/// 1 文分の字句から、文の種類を決める。
///
/// 引数: `tokens` は 1 文分の字句（`;` を含まない）。
/// 戻り値: 文の種類と、先頭の語。
fn classify_tokens(tokens: &[Token]) -> (StatementKind, String) {
    let words = words_with_depth(tokens);
    let Some((first, _)) = words.first() else {
        return (StatementKind::Read, String::new());
    };
    let has = |word: &str| words.iter().any(|(w, _)| w == word);
    let kind = match first.as_str() {
        word if QUERY_VERBS.contains(&word) => query_kind(&words),
        "WITH" => with_kind(&words),
        "BEGIN" => {
            if words.get(1).is_some_and(|(w, _)| w == "NOT") {
                StatementKind::Write
            } else {
                StatementKind::Read
            }
        }
        "START" => {
            let transaction = words.get(1).is_some_and(|(w, _)| w == "TRANSACTION");
            if transaction && !has("WRITE") {
                StatementKind::Read
            } else {
                StatementKind::Write
            }
        }
        "SET" => {
            let guarded = words
                .iter()
                .any(|(w, _)| GUARDED_SETTINGS.iter().any(|g| w.contains(g)));
            if guarded {
                StatementKind::Write
            } else {
                StatementKind::Read
            }
        }
        "PRAGMA" => pragma_kind(tokens, &words),
        word if EXPLAIN_STATEMENTS.contains(&word) => {
            if has("ANALYZE") && WRITE_VERBS.iter().any(|verb| has(verb)) {
                StatementKind::Write
            } else {
                StatementKind::Read
            }
        }
        word if READ_STATEMENTS.contains(&word) => StatementKind::Read,
        word if SCHEMA_STATEMENTS.contains(&word) => StatementKind::Schema,
        _ => StatementKind::Write,
    };
    (kind, first.clone())
}

/// 字句から語だけを取り出し、それぞれの括弧の深さを添える。
///
/// 引数: `tokens` は字句。
/// 戻り値: 語と括弧の深さ（いちばん外が 0）。
fn words_with_depth(tokens: &[Token]) -> Vec<(String, usize)> {
    let mut depth = 0usize;
    let mut words = Vec::new();
    for token in tokens {
        match token {
            Token::Open => depth += 1,
            Token::Close => depth = depth.saturating_sub(1),
            Token::Word(word) => words.push((word.clone(), depth)),
            Token::Semicolon | Token::Equals => {}
        }
    }
    words
}

/// 問い合わせの文（SELECT など）の種類を返す。結果をファイルへ書き出す文（INTO OUTFILE・DUMPFILE）は「書く」にする。
///
/// 引数: `words` は文の語。
/// 戻り値: 文の種類。
fn query_kind(words: &[(String, usize)]) -> StatementKind {
    let writes_file = words
        .windows(2)
        .any(|pair| pair[0].0 == "INTO" && FILE_TARGETS.contains(&pair[1].0.as_str()));
    if writes_file {
        StatementKind::Write
    } else {
        StatementKind::Read
    }
}

/// WITH で始まる文の種類を、括弧の外にある最初の動詞で決める。動詞が見つからなければ「書く」にする。
///
/// 引数: `words` は文の語。
/// 戻り値: 文の種類。
fn with_kind(words: &[(String, usize)]) -> StatementKind {
    let main_verb = words.iter().skip(1).find(|(word, depth)| {
        *depth == 0
            && (QUERY_VERBS.contains(&word.as_str()) || WRITE_VERBS.contains(&word.as_str()))
    });
    match main_verb {
        Some((verb, _)) if QUERY_VERBS.contains(&verb.as_str()) => query_kind(words),
        _ => StatementKind::Write,
    }
}

/// SQLite の PRAGMA の種類を返す。値を設定するもの（`=` や引数付きで、読むだけのもの以外）と、
/// ファイルを書き換えるものは「書く」にする。
///
/// 引数: `tokens` は文の字句、`words` は文の語。
/// 戻り値: 文の種類。
fn pragma_kind(tokens: &[Token], words: &[(String, usize)]) -> StatementKind {
    if tokens.contains(&Token::Equals) {
        return StatementKind::Write;
    }
    let name = words
        .get(1)
        .map(|(word, _)| word.rsplit('.').next().unwrap_or_default())
        .unwrap_or_default();
    if WRITE_PRAGMAS.contains(&name) {
        return StatementKind::Write;
    }
    if tokens.contains(&Token::Open) && !READ_PRAGMAS_WITH_ARGUMENT.contains(&name) {
        return StatementKind::Write;
    }
    StatementKind::Read
}

/// SQL を字句に分ける。文字列・引用符で囲んだ識別子・コメントは読み飛ばす。
/// MySQL では、`--` の後に空白がないものはコメントにせず、`#` から行末までをコメントにし、
/// 実行されるコメント（`/*! … */`・`/*M! … */`）の中身はコードとして読む。
///
/// 引数: `dialect` は SQL の方言、`sql` は SQL。
/// 戻り値: 字句（語は大文字にする）。
fn tokenize(dialect: Dialect, sql: &str) -> Vec<Token> {
    let mysql = dialect == Dialect::Mysql;
    let chars: Vec<char> = sql.chars().collect();
    let mut tokens = Vec::new();
    let mut in_executable_comment = false;
    let mut index = 0;
    while index < chars.len() {
        let current = chars[index];
        let next = chars.get(index + 1).copied();
        if current.is_whitespace() {
            index += 1;
        } else if current == '\'' || current == '"' {
            index = skip_quoted(&chars, index, current, mysql);
        } else if current == '`' {
            index = skip_quoted(&chars, index, current, false);
        } else if current == '[' && !mysql {
            index = skip_past(&chars, index + 1, ']');
        } else if is_line_comment(&chars, index, mysql) {
            index = skip_past(&chars, index, '\n');
        } else if current == '/' && next == Some('*') {
            match executable_comment_body(&chars, index).filter(|_| mysql) {
                Some(body) => {
                    in_executable_comment = true;
                    index = body;
                }
                None => index = skip_block_comment(&chars, index + 2),
            }
        } else if current == '*' && next == Some('/') && in_executable_comment {
            in_executable_comment = false;
            index += 2;
        } else if is_word_char(current) {
            let start = index;
            while index < chars.len() && is_word_char(chars[index]) {
                index += 1;
            }
            let word: String = chars[start..index].iter().collect();
            tokens.push(Token::Word(word.to_uppercase()));
        } else {
            match current {
                ';' => tokens.push(Token::Semicolon),
                '(' => tokens.push(Token::Open),
                ')' => tokens.push(Token::Close),
                '=' => tokens.push(Token::Equals),
                _ => {}
            }
            index += 1;
        }
    }
    tokens
}

/// 語に使う文字かを返す（英数字・`_`・`$`・`@`・`.`）。
///
/// 引数: `c` は文字。
/// 戻り値: 語に使う文字なら true。
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$' | '@' | '.')
}

/// 行コメント（`--`、MySQL では `#` も）の始まりかを返す。MySQL の `--` は、後ろが空白・制御文字・終わりのときだけコメント。
///
/// 引数: `chars` は SQL の文字、`index` は調べる位置、`mysql` は MySQL・MariaDB の方言か。
/// 戻り値: 行コメントの始まりなら true。
fn is_line_comment(chars: &[char], index: usize, mysql: bool) -> bool {
    match chars[index] {
        '#' => mysql,
        '-' => {
            chars.get(index + 1) == Some(&'-')
                && (!mysql
                    || chars
                        .get(index + 2)
                        .is_none_or(|c| c.is_whitespace() || c.is_control()))
        }
        _ => false,
    }
}

/// 引用符で囲んだ部分を読み飛ばす。同じ引用符を 2 つ重ねたものは中身として扱う。
///
/// 引数: `chars` は SQL の文字、`start` は開きの引用符の位置、`quote` は引用符、`backslash` はバックスラッシュで次の文字を逃がすか。
/// 戻り値: 閉じの引用符の次の位置（閉じていなければ末尾）。
fn skip_quoted(chars: &[char], start: usize, quote: char, backslash: bool) -> usize {
    let mut index = start + 1;
    while index < chars.len() {
        let current = chars[index];
        if backslash && current == '\\' {
            index += 2;
        } else if current == quote {
            if chars.get(index + 1) == Some(&quote) {
                index += 2;
            } else {
                return index + 1;
            }
        } else {
            index += 1;
        }
    }
    chars.len()
}

/// 指定した文字の次まで読み飛ばす。
///
/// 引数: `chars` は SQL の文字、`from` は探し始める位置、`end` は探す文字。
/// 戻り値: 見つけた文字の次の位置（見つからなければ末尾）。
fn skip_past(chars: &[char], from: usize, end: char) -> usize {
    chars[from.min(chars.len())..]
        .iter()
        .position(|&c| c == end)
        .map_or(chars.len(), |offset| from + offset + 1)
}

/// ブロックコメントの終わり（`*/`）の次まで読み飛ばす。
///
/// 引数: `chars` は SQL の文字、`from` はコメントの中身の始まり。
/// 戻り値: `*/` の次の位置（閉じていなければ末尾）。
fn skip_block_comment(chars: &[char], from: usize) -> usize {
    (from..chars.len().saturating_sub(1))
        .find(|&index| chars[index] == '*' && chars[index + 1] == '/')
        .map_or(chars.len(), |index| index + 2)
}

/// MySQL・MariaDB の実行されるコメント（`/*!`・`/*M!` と、続く版番号）なら、中身の始まりの位置を返す。
///
/// 引数: `chars` は SQL の文字、`index` は `/*` の位置。
/// 戻り値: 実行されるコメントなら中身の始まりの位置。そうでなければ `None`。
fn executable_comment_body(chars: &[char], index: usize) -> Option<usize> {
    let marker = EXECUTABLE_COMMENT_MARKERS.iter().find(|marker| {
        marker
            .chars()
            .enumerate()
            .all(|(offset, c)| chars.get(index + offset) == Some(&c))
    })?;
    let mut body = index + marker.chars().count();
    while chars.get(body).is_some_and(char::is_ascii_digit) {
        body += 1;
    }
    Some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::AccessProfile;

    /// 1 文の種類を返す（テスト用）。
    ///
    /// 引数: `dialect` は SQL の方言、`sql` は SQL。
    /// 戻り値: 文ごとの種類。
    fn kinds(dialect: Dialect, sql: &str) -> Vec<StatementKind> {
        classify(dialect, sql)
            .into_iter()
            .map(|(kind, _)| kind)
            .collect()
    }

    /// 読む文を「読む」に分けることを確かめる。
    #[test]
    fn classifies_reads() {
        for sql in [
            "SELECT * FROM t",
            "  select 1",
            "(SELECT 1) UNION (SELECT 2)",
            "WITH c AS (SELECT 1) SELECT * FROM c",
            "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT * FROM c",
            "SHOW TABLES",
            "DESCRIBE t",
            "EXPLAIN SELECT 1",
            "EXPLAIN UPDATE t SET a = 1",
            "USE app",
            "BEGIN",
            "START TRANSACTION READ ONLY",
            "COMMIT",
            "SET NAMES utf8mb4",
            "SET @x = 'GLOBAL'",
            "SELECT 'DROP TABLE t'",
            "SELECT 1 -- DROP TABLE t",
            "SELECT 1 # DROP TABLE t",
            "SELECT 1 /* DROP TABLE t */",
            "SELECT `drop` FROM t",
            "SELECT * FROM t INTO @x",
            "-- comment only",
        ] {
            assert!(
                kinds(Dialect::Mysql, sql)
                    .iter()
                    .all(|kind| *kind == StatementKind::Read),
                "{sql}"
            );
        }
        for sql in [
            "PRAGMA table_info(t)",
            "PRAGMA main.index_list(t)",
            "PRAGMA query_only",
            "SELECT [drop] FROM t",
        ] {
            assert_eq!(
                kinds(Dialect::Sqlite, sql),
                vec![StatementKind::Read],
                "{sql}"
            );
        }
    }

    /// データを変える文と、わからない文を「書く」に分けることを確かめる。
    #[test]
    fn classifies_writes() {
        for sql in [
            "INSERT INTO t VALUES (1)",
            "update t set a = 1",
            "DELETE FROM t",
            "REPLACE INTO t VALUES (1)",
            "WITH c AS (SELECT 1) DELETE FROM t",
            "TABLE t INTO OUTFILE '/tmp/x'",
            "EXPLAIN ANALYZE UPDATE t SET a = 1",
            "SELECT * FROM t INTO OUTFILE '/tmp/x'",
            "START TRANSACTION READ WRITE",
            "SET SESSION TRANSACTION READ WRITE",
            "SET @@SESSION.transaction_read_only = 0",
            "SET GLOBAL max_connections = 10",
            "CALL p()",
            "LOAD DATA INFILE 'x' INTO TABLE t",
            "BEGIN NOT ATOMIC DELETE FROM t; END",
            "FROBNICATE t",
            "/*!50000 DELETE FROM t */",
        ] {
            assert!(
                kinds(Dialect::Mysql, sql).contains(&StatementKind::Write),
                "{sql}"
            );
        }
        for sql in [
            "PRAGMA query_only = 0",
            "PRAGMA query_only(0)",
            "PRAGMA optimize",
            "VACUUM",
        ] {
            assert_eq!(
                kinds(Dialect::Sqlite, sql),
                vec![StatementKind::Write],
                "{sql}"
            );
        }
    }

    /// スキーマを変える文を「スキーマの変更」に分け、実行されるコメントの中や、`;` の後ろの文も見ることを確かめる。
    #[test]
    fn classifies_schema_changes() {
        for sql in [
            "CREATE TABLE t (a INT)",
            "alter table t add b int",
            "DROP TABLE t",
            "TRUNCATE TABLE t",
            "RENAME TABLE a TO b",
            "GRANT SELECT ON *.* TO u",
            "/*!40000 DROP TABLE t */",
            "/*M!100100 DROP TABLE t */",
            "SELECT 1; DROP TABLE t",
        ] {
            assert!(
                kinds(Dialect::Mysql, sql).contains(&StatementKind::Schema),
                "{sql}"
            );
        }
        assert_eq!(
            kinds(Dialect::Sqlite, "ATTACH DATABASE 'x.db' AS x"),
            vec![StatementKind::Schema]
        );
        assert!(kinds(Dialect::Sqlite, "--DROP TABLE t").is_empty());
        assert_eq!(
            kinds(Dialect::Mysql, "--DROP TABLE t"),
            vec![StatementKind::Schema]
        );
    }

    /// 制限の組み合わせごとに、禁止された文だけを拒むことを確かめる。
    #[test]
    fn checks_statements_by_restrictions() {
        let access = |restrictions: Restrictions| Access {
            profile_name: Some("本番".to_owned()),
            restrictions,
        };
        let sql = |text: &str| vec![text.to_owned()];
        let write_only = access(Restrictions {
            sql_write: true,
            ..Restrictions::default()
        });
        assert!(
            write_only
                .check_statements(Dialect::Mysql, &sql("SELECT 1"))
                .is_ok()
        );
        assert!(
            write_only
                .check_statements(Dialect::Mysql, &sql("CREATE TABLE t (a INT)"))
                .is_ok()
        );
        let error = write_only
            .check_statements(
                Dialect::Mysql,
                &["SELECT 1".to_owned(), "UPDATE t SET a = 1".to_owned()],
            )
            .unwrap_err();
        assert!(
            error.message.contains("2 文目: UPDATE"),
            "{}",
            error.message
        );
        assert!(!write_only.read_only_mode());

        let schema_only = access(Restrictions {
            schema_change: true,
            ..Restrictions::default()
        });
        assert!(
            schema_only
                .check_statements(Dialect::Mysql, &sql("INSERT INTO t VALUES (1)"))
                .is_ok()
        );
        assert!(
            schema_only
                .check_statements(Dialect::Mysql, &sql("DROP TABLE t"))
                .is_err()
        );

        let all = access(Restrictions::all());
        assert!(all.read_only_mode());
        assert!(all.check_data_edit().is_err());
        assert!(access(Restrictions::default()).check_data_edit().is_ok());
        assert!(
            access(Restrictions::default())
                .check_statements(Dialect::Mysql, &sql("DROP TABLE t"))
                .is_ok()
        );
    }

    /// プロファイルなしは制限なし、見つからないプロファイルと接続はすべて禁止にすることを確かめる。
    #[test]
    fn resolves_profiles() {
        let settings = Settings {
            profiles: vec![AccessProfile {
                id: "p".to_owned(),
                name: "書き込み禁止".to_owned(),
                restrictions: Restrictions {
                    sql_write: true,
                    ..Restrictions::default()
                },
            }],
            ..Settings::default()
        };
        assert_eq!(
            Access::of(&settings, None).restrictions,
            Restrictions::default()
        );
        let found = Access::of(&settings, Some("p"));
        assert_eq!(found.profile_name.as_deref(), Some("書き込み禁止"));
        assert!(found.restrictions.sql_write && !found.restrictions.data_edit);
        assert_eq!(
            Access::of(&settings, Some("gone")).restrictions,
            Restrictions::all()
        );
        assert_eq!(
            Access::unknown_connection().restrictions,
            Restrictions::all()
        );
    }
}
