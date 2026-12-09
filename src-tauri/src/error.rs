use serde::Serialize;
use serde::ser::SerializeStruct;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    Config,
    Ssh,
    HostKey,
    Auth,
    Db,
    Io,
    Secret,
    Cancelled,
    NotFound,
    Invalid,
    Corrupt,
    Timeout,
    Internal,
}

#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct AppError {
    pub kind: ErrorKind,
    pub message: String,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    /// 種類とメッセージを指定してエラーを作る。
    ///
    /// 引数: `kind` はエラーの種類、`message` は利用者に見せる説明。
    /// 戻り値: 作成したエラー。
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    /// 入力値が不正なときのエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Invalid` のエラー。
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Invalid, message)
    }

    /// 対象が見つからないときのエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `NotFound` のエラー。
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }

    /// 設定ファイルや ssh config に関するエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Config` のエラー。
    pub fn config(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Config, message)
    }

    /// SSH 接続のエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Ssh` のエラー。
    pub fn ssh(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Ssh, message)
    }

    /// ホスト鍵の検証で接続を止めたときのエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `HostKey` のエラー。
    pub fn host_key(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::HostKey, message)
    }

    /// 認証に失敗したときのエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Auth` のエラー。
    pub fn auth(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Auth, message)
    }

    /// データベース操作のエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Db` のエラー。
    pub fn db(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Db, message)
    }

    /// キーチェーン操作のエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Secret` のエラー。
    pub fn secret(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Secret, message)
    }

    /// 時間切れのエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Timeout` のエラー。
    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Timeout, message)
    }

    /// 内部の想定外のエラーを作る。
    ///
    /// 引数: `message` は説明。
    /// 戻り値: 種類が `Internal` のエラー。
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Internal, message)
    }

    /// 利用者が操作を取り消したときのエラーを作る。
    ///
    /// 戻り値: 種類が `Cancelled` のエラー。
    pub fn cancelled() -> Self {
        Self::new(ErrorKind::Cancelled, "操作を取り消しました")
    }
}

impl Serialize for AppError {
    /// `{ kind, message }` の形でフロントへ渡す。
    ///
    /// 引数: `serializer` は出力先。
    /// 戻り値: シリアライズの結果。
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("AppError", 2)?;
        state.serialize_field("kind", &self.kind)?;
        state.serialize_field("message", &self.message)?;
        state.end()
    }
}

impl From<std::io::Error> for AppError {
    /// 入出力エラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Io` のエラー。
    fn from(err: std::io::Error) -> Self {
        Self::new(ErrorKind::Io, err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    /// JSON の読み書きエラーを変換する。書き込みの失敗は `Io`、形式の誤りは `Corrupt` にする。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 変換したエラー。
    fn from(err: serde_json::Error) -> Self {
        if err.is_io() {
            Self::new(ErrorKind::Io, err.to_string())
        } else {
            Self::new(
                ErrorKind::Corrupt,
                format!("データの形式が正しくありません: {err}"),
            )
        }
    }
}

impl From<mysql_async::Error> for AppError {
    /// MySQL ドライバのエラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Db` のエラー。中断された場合は `Cancelled`。
    fn from(err: mysql_async::Error) -> Self {
        const ER_QUERY_INTERRUPTED: u16 = 1317;
        match &err {
            mysql_async::Error::Server(server) if server.code == ER_QUERY_INTERRUPTED => {
                Self::new(ErrorKind::Cancelled, "クエリの実行を中止しました")
            }
            mysql_async::Error::Server(server) => Self::db(format!(
                "[{}] ({}) {}",
                server.code, server.state, server.message
            )),
            _ => Self::db(err.to_string()),
        }
    }
}

impl From<rusqlite::Error> for AppError {
    /// SQLite のエラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Db` のエラー。中断された場合は `Cancelled`。
    fn from(err: rusqlite::Error) -> Self {
        if err.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            return Self::new(ErrorKind::Cancelled, "クエリの実行を中止しました");
        }
        Self::db(err.to_string())
    }
}

impl From<russh::Error> for AppError {
    /// SSH ライブラリのエラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Ssh` のエラー。
    fn from(err: russh::Error) -> Self {
        Self::ssh(err.to_string())
    }
}

impl From<keyring::Error> for AppError {
    /// キーチェーンのエラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Secret` のエラー。
    fn from(err: keyring::Error) -> Self {
        Self::secret(format!("キーチェーンを操作できません: {err}"))
    }
}

impl From<tauri::Error> for AppError {
    /// Tauri のエラーを変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Internal` のエラー。
    fn from(err: tauri::Error) -> Self {
        Self::internal(err.to_string())
    }
}

impl From<tokio::task::JoinError> for AppError {
    /// バックグラウンド処理の異常終了を変換する。
    ///
    /// 引数: `err` は元のエラー。
    /// 戻り値: 種類が `Internal` のエラー。
    fn from(err: tokio::task::JoinError) -> Self {
        Self::internal(format!("内部処理が異常終了しました: {err}"))
    }
}
