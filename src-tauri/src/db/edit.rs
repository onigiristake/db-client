use std::collections::HashMap;

use serde::Deserialize;

use super::ident::{Dialect, looks_numeric, qualified, quote_ident, string_literal};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    pub column: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowChange {
    Update {
        key: Vec<Option<String>>,
        values: Vec<FieldValue>,
    },
    Insert {
        values: Vec<FieldValue>,
    },
    Delete {
        key: Vec<Option<String>>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSet {
    pub database: String,
    pub table: String,
    pub key_columns: Vec<String>,
    pub changes: Vec<RowChange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColumnKind {
    Integer,
    Numeric,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Param {
    Null,
    Text(String),
    Int(i64),
    UInt(u64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedStatement {
    pub sql: String,
    pub params: Vec<Param>,
    pub preview: String,
}

/// 列の型名から、値をどう渡すか（整数・数値・その他）を決める。
///
/// 引数: `dialect` は DB の種類、`data_type` は列の型名（例: `bigint(20) unsigned`、`INTEGER`）。
/// 戻り値: 列の種類。
pub fn column_kind(dialect: Dialect, data_type: &str) -> ColumnKind {
    let lower = data_type.to_ascii_lowercase();
    let base = lower
        .split(|c: char| c == '(' || c.is_whitespace())
        .next()
        .unwrap_or("");
    match dialect {
        Dialect::Mysql => match base {
            "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" => {
                ColumnKind::Integer
            }
            "decimal" | "numeric" | "float" | "double" | "real" | "year" => ColumnKind::Numeric,
            _ => ColumnKind::Other,
        },
        Dialect::Sqlite => {
            if lower.contains("int") {
                ColumnKind::Integer
            } else if ["real", "floa", "doub", "num", "dec"]
                .iter()
                .any(|t| lower.contains(t))
            {
                ColumnKind::Numeric
            } else {
                ColumnKind::Other
            }
        }
    }
}

/// 編集内容から、実行する SQL（プレースホルダ付き）と確認用の SQL を組み立てる。
///
/// 引数: `dialect` は DB の種類、`change_set` は編集内容、`columns` は列名と種類の対応（存在確認にも使う）。
/// 戻り値: 実行順の文。
pub fn plan_changes(
    dialect: Dialect,
    change_set: &ChangeSet,
    columns: &HashMap<String, ColumnKind>,
) -> AppResult<Vec<PlannedStatement>> {
    if change_set.changes.is_empty() {
        return Err(AppError::invalid("適用する変更がありません"));
    }
    let table = qualified(dialect, &change_set.database, &change_set.table);
    let limit_one = if dialect == Dialect::Mysql {
        " LIMIT 1"
    } else {
        ""
    };
    let mut planned = Vec::with_capacity(change_set.changes.len());
    for change in &change_set.changes {
        let mut builder = StatementBuilder::new(dialect);
        match change {
            RowChange::Update { key, values } => {
                if values.is_empty() {
                    continue;
                }
                builder.push_sql(&format!("UPDATE {table} SET "));
                for (index, field) in values.iter().enumerate() {
                    let kind = known_column(columns, &field.column)?;
                    if index > 0 {
                        builder.push_sql(", ");
                    }
                    builder.push_sql(&format!("{} = ", quote_ident(dialect, &field.column)));
                    builder.push_value(kind, &field.value);
                }
                builder.push_where(&change_set.key_columns, key, columns)?;
                builder.push_sql(limit_one);
            }
            RowChange::Insert { values } => {
                if values.is_empty() {
                    let sql = match dialect {
                        Dialect::Mysql => format!("INSERT INTO {table} () VALUES ()"),
                        Dialect::Sqlite => format!("INSERT INTO {table} DEFAULT VALUES"),
                    };
                    builder.push_sql(&sql);
                } else {
                    let names = values
                        .iter()
                        .map(|field| {
                            known_column(columns, &field.column)?;
                            Ok(quote_ident(dialect, &field.column))
                        })
                        .collect::<AppResult<Vec<_>>>()?;
                    builder.push_sql(&format!(
                        "INSERT INTO {table} ({}) VALUES (",
                        names.join(", ")
                    ));
                    for (index, field) in values.iter().enumerate() {
                        if index > 0 {
                            builder.push_sql(", ");
                        }
                        builder.push_value(known_column(columns, &field.column)?, &field.value);
                    }
                    builder.push_sql(")");
                }
            }
            RowChange::Delete { key } => {
                builder.push_sql(&format!("DELETE FROM {table}"));
                builder.push_where(&change_set.key_columns, key, columns)?;
                builder.push_sql(limit_one);
            }
        }
        planned.push(builder.finish());
    }
    if planned.is_empty() {
        return Err(AppError::invalid("適用する変更がありません"));
    }
    Ok(planned)
}

/// 列が存在するかを確かめ、その種類を返す。
///
/// 引数: `columns` は列名と種類の対応、`name` は列名。
/// 戻り値: 列の種類。
fn known_column(columns: &HashMap<String, ColumnKind>, name: &str) -> AppResult<ColumnKind> {
    columns
        .get(name)
        .copied()
        .ok_or_else(|| AppError::invalid(format!("列 {name} はテーブルにありません")))
}

/// 文字列の値を、列の種類に合わせたバインド値にする。整数列は精度を落とさないよう整数で渡す。
///
/// 引数: `kind` は列の種類、`value` は値（`None` は NULL）。
/// 戻り値: バインド値。
fn make_param(kind: ColumnKind, value: &Option<String>) -> Param {
    match value {
        None => Param::Null,
        Some(text) if kind == ColumnKind::Integer => {
            if let Ok(int) = text.trim().parse::<i64>() {
                Param::Int(int)
            } else if let Ok(uint) = text.trim().parse::<u64>() {
                Param::UInt(uint)
            } else {
                Param::Text(text.clone())
            }
        }
        Some(text) => Param::Text(text.clone()),
    }
}

struct StatementBuilder {
    dialect: Dialect,
    sql: String,
    preview: String,
    params: Vec<Param>,
}

impl StatementBuilder {
    /// 空の文から始める。
    ///
    /// 引数: `dialect` は DB の種類。
    /// 戻り値: 組み立て役。
    fn new(dialect: Dialect) -> Self {
        Self {
            dialect,
            sql: String::new(),
            preview: String::new(),
            params: Vec::new(),
        }
    }

    /// 実行用と確認用の両方に同じ SQL 片を足す。
    ///
    /// 引数: `fragment` は SQL 片。
    fn push_sql(&mut self, fragment: &str) {
        self.sql.push_str(fragment);
        self.preview.push_str(fragment);
    }

    /// 値を足す。実行用はプレースホルダ、確認用はリテラルにする。
    ///
    /// 引数: `kind` は列の種類、`value` は値。
    fn push_value(&mut self, kind: ColumnKind, value: &Option<String>) {
        let param = make_param(kind, value);
        self.sql.push('?');
        self.preview.push_str(&self.preview_literal(kind, &param));
        self.params.push(param);
    }

    /// キー列で行を特定する WHERE 句を足す。NULL のキーは `IS NULL` で比べる。
    ///
    /// 引数: `key_columns` はキー列、`key` はキーの値、`columns` は列名と種類の対応。
    /// 戻り値: 成功時は `()`。
    fn push_where(
        &mut self,
        key_columns: &[String],
        key: &[Option<String>],
        columns: &HashMap<String, ColumnKind>,
    ) -> AppResult<()> {
        if key_columns.is_empty() {
            return Err(AppError::invalid(
                "主キーかユニークキーがないテーブルは編集できません",
            ));
        }
        if key_columns.len() != key.len() {
            return Err(AppError::invalid("キーの値の数が列の数と合いません"));
        }
        self.push_sql(" WHERE ");
        for (index, (column, value)) in key_columns.iter().zip(key).enumerate() {
            let kind = known_column(columns, column)?;
            if index > 0 {
                self.push_sql(" AND ");
            }
            let quoted = quote_ident(self.dialect, column);
            match value {
                None => self.push_sql(&format!("{quoted} IS NULL")),
                Some(_) => {
                    self.push_sql(&format!("{quoted} = "));
                    self.push_value(kind, value);
                }
            }
        }
        Ok(())
    }

    /// 確認用に値をリテラルにする。
    ///
    /// 引数: `kind` は列の種類、`param` はバインド値。
    /// 戻り値: SQL リテラル。
    fn preview_literal(&self, kind: ColumnKind, param: &Param) -> String {
        match param {
            Param::Null => "NULL".to_owned(),
            Param::Int(value) => value.to_string(),
            Param::UInt(value) => value.to_string(),
            Param::Text(text) if kind != ColumnKind::Other && looks_numeric(text) => text.clone(),
            Param::Text(text) => string_literal(self.dialect, text),
        }
    }

    /// 組み立てた文を返す。
    ///
    /// 戻り値: 実行用と確認用の SQL とバインド値。
    fn finish(self) -> PlannedStatement {
        PlannedStatement {
            sql: self.sql,
            params: self.params,
            preview: self.preview,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用の列の対応を作る。
    ///
    /// 戻り値: `id`（整数）・`name`・`price`（数値）・`code` の対応。
    fn columns() -> HashMap<String, ColumnKind> {
        HashMap::from([
            ("id".to_owned(), ColumnKind::Integer),
            ("name".to_owned(), ColumnKind::Other),
            ("price".to_owned(), ColumnKind::Numeric),
            ("code".to_owned(), ColumnKind::Other),
        ])
    }

    /// 変更を 1 件だけ持つ編集内容を作る。
    ///
    /// 引数: `key_columns` はキー列、`change` は変更。
    /// 戻り値: 編集内容。
    fn change_set(key_columns: &[&str], change: RowChange) -> ChangeSet {
        ChangeSet {
            database: "shop".into(),
            table: "items".into(),
            key_columns: key_columns.iter().map(|c| (*c).to_owned()).collect(),
            changes: vec![change],
        }
    }

    /// 値の組を作る。
    ///
    /// 引数: `pairs` は列名と値。
    /// 戻り値: 値の並び。
    fn fields(pairs: &[(&str, Option<&str>)]) -> Vec<FieldValue> {
        pairs
            .iter()
            .map(|(column, value)| FieldValue {
                column: (*column).to_owned(),
                value: value.map(str::to_owned),
            })
            .collect()
    }

    /// MySQL の UPDATE が LIMIT 1 付き・バインド値付きで組み立てられることを確かめる。
    #[test]
    fn plans_mysql_update() {
        let set = change_set(
            &["id"],
            RowChange::Update {
                key: vec![Some("9007199254740993".into())],
                values: fields(&[("name", Some("O'Reilly")), ("price", None)]),
            },
        );
        let planned = plan_changes(Dialect::Mysql, &set, &columns()).unwrap();
        assert_eq!(
            planned[0].sql,
            "UPDATE `shop`.`items` SET `name` = ?, `price` = ? WHERE `id` = ? LIMIT 1"
        );
        assert_eq!(
            planned[0].params,
            vec![
                Param::Text("O'Reilly".into()),
                Param::Null,
                Param::Int(9_007_199_254_740_993)
            ]
        );
        assert_eq!(
            planned[0].preview,
            "UPDATE `shop`.`items` SET `name` = 'O''Reilly', `price` = NULL WHERE `id` = 9007199254740993 LIMIT 1"
        );
    }

    /// SQLite の DELETE で NULL のキーを `IS NULL` にすることを確かめる。
    #[test]
    fn plans_sqlite_delete_with_null_key() {
        let set = change_set(
            &["id", "code"],
            RowChange::Delete {
                key: vec![Some("3".into()), None],
            },
        );
        let planned = plan_changes(Dialect::Sqlite, &set, &columns()).unwrap();
        assert_eq!(
            planned[0].sql,
            "DELETE FROM \"shop\".\"items\" WHERE \"id\" = ? AND \"code\" IS NULL"
        );
        assert_eq!(planned[0].params, vec![Param::Int(3)]);
    }

    /// INSERT と、値がない INSERT を確かめる。
    #[test]
    fn plans_inserts() {
        let set = change_set(
            &[],
            RowChange::Insert {
                values: fields(&[("name", Some("x")), ("price", Some("1.50"))]),
            },
        );
        let planned = plan_changes(Dialect::Sqlite, &set, &columns()).unwrap();
        assert_eq!(
            planned[0].sql,
            "INSERT INTO \"shop\".\"items\" (\"name\", \"price\") VALUES (?, ?)"
        );
        assert_eq!(
            planned[0].preview,
            "INSERT INTO \"shop\".\"items\" (\"name\", \"price\") VALUES ('x', 1.50)"
        );
        let empty = change_set(&[], RowChange::Insert { values: vec![] });
        assert_eq!(
            plan_changes(Dialect::Mysql, &empty, &columns()).unwrap()[0].sql,
            "INSERT INTO `shop`.`items` () VALUES ()"
        );
    }

    /// キーがない・列名が存在しない・キーの数が合わない場合を拒否することを確かめる。
    #[test]
    fn rejects_invalid_changes() {
        let no_key = change_set(&[], RowChange::Delete { key: vec![] });
        assert!(plan_changes(Dialect::Mysql, &no_key, &columns()).is_err());
        let unknown = change_set(
            &["id"],
            RowChange::Update {
                key: vec![Some("1".into())],
                values: fields(&[("nope", Some("x"))]),
            },
        );
        assert!(plan_changes(Dialect::Mysql, &unknown, &columns()).is_err());
        let mismatch = change_set(&["id"], RowChange::Delete { key: vec![] });
        assert!(plan_changes(Dialect::Mysql, &mismatch, &columns()).is_err());
    }

    /// 型名から列の種類を判定できることを確かめる。
    #[test]
    fn classifies_columns() {
        assert_eq!(
            column_kind(Dialect::Mysql, "bigint(20) unsigned"),
            ColumnKind::Integer
        );
        assert_eq!(
            column_kind(Dialect::Mysql, "decimal(10,2)"),
            ColumnKind::Numeric
        );
        assert_eq!(column_kind(Dialect::Mysql, "point"), ColumnKind::Other);
        assert_eq!(
            column_kind(Dialect::Mysql, "varchar(255)"),
            ColumnKind::Other
        );
        assert_eq!(column_kind(Dialect::Sqlite, "INTEGER"), ColumnKind::Integer);
        assert_eq!(
            column_kind(Dialect::Sqlite, "DOUBLE PRECISION"),
            ColumnKind::Numeric
        );
        assert_eq!(column_kind(Dialect::Sqlite, "TEXT"), ColumnKind::Other);
    }
}
