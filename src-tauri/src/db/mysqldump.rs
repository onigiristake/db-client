use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

use super::dump::{DumpControl, DumpObject, ProgressFn};
use super::export::PendingFile;
use crate::config::model::SslMode;
use crate::error::{AppError, AppResult};

const TOOL_NAMES: [&str; 2] = ["mysqldump", "mariadb-dump"];
const WINDOWS_EXECUTABLE_SUFFIX: &str = ".exe";
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const STDERR_TAIL_BYTES: usize = 4096;
const COLUMN_STATISTICS_MIN_MAJOR: u32 = 8;
const MARIADB_MARKER: &str = "mariadb";
const DISTRIB_MARKER: &str = "Distrib ";
const VERSION_MARKER: &str = "Ver ";
const OPTION_FILE_PREFIX: &str = "db-client-mysqldump-";
const OPTION_FILE_SUFFIX: &str = ".cnf";
const STALE_OPTION_FILE_AGE: Duration = Duration::from_secs(600);
const COMMENT_PREFIX: &str = "-- ";
const OBJECT_MARKERS: [&str; 2] = [" for table `", " for view `"];
const IDENT_QUOTE: char = '`';
#[cfg(unix)]
const OPTION_FILE_MODE: u32 = 0o600;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const FORBIDDEN_OPTIONS: [&str; 24] = [
    "host",
    "port",
    "user",
    "socket",
    "protocol",
    "pipe",
    "shared-memory-base-name",
    "login-path",
    "no-defaults",
    "print-defaults",
    "result-file",
    "tab",
    "all-databases",
    "databases",
    "default-auth",
    "plugin-dir",
    "enable-cleartext-plugin",
    "cleartext-plugin",
    "get-server-public-key",
    "server-public-key-path",
    "bind-address",
    "help",
    "version",
    "password",
];
const FORBIDDEN_PREFIXES: [&str; 4] = ["ssl", "tls", "defaults", "password"];
const OPTION_MODIFIERS: [&str; 5] = ["skip-", "enable-", "disable-", "loose-", "maximum-"];

pub const SSL_VERIFY_UNSUPPORTED: &str = "SSL で証明書を検証する接続では Dump を使えません（mysqldump に CA 証明書を渡す必要があり、SSH 経由ではホスト名も照合できないため）。SQL 形式を使ってください";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqldumpOptions {
    pub path: String,
    pub objects: Vec<String>,
    #[serde(default)]
    pub include_ddl: bool,
    #[serde(default)]
    pub drop_if_exists: bool,
    #[serde(default)]
    pub include_triggers: bool,
    #[serde(default)]
    pub include_routines: bool,
    #[serde(default)]
    pub extra_args: String,
    pub export_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MysqldumpSummary {
    pub objects: usize,
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolFlavor {
    Mysql,
    Mariadb,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolInfo {
    pub flavor: ToolFlavor,
    pub major: Option<u32>,
    pub version: String,
}

#[derive(Clone)]
pub struct ClientParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub ssl_mode: SslMode,
}

pub struct DumpJob {
    pub tool: PathBuf,
    pub client: ClientParams,
    pub database: String,
    pub objects: Vec<DumpObject>,
    pub options: MysqldumpOptions,
}

/// mysqldump の場所を確かめる。絶対パスで、ファイル名が mysqldump か mariadb-dump（Windows は .exe 付き）のものだけ受け付ける。
/// 画面から任意のプログラムを起動されないようにするため。名前だけ・相対パスは、PATH や作業フォルダによって
/// 別のプログラムを指しうるので受け付けない。
///
/// 引数: `path` は設定された場所。
/// 戻り値: 前後の空白を除いた場所。
pub fn check_tool_path(path: &str) -> AppResult<PathBuf> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::config(
            "設定で mysqldump の場所を指定してください",
        ));
    }
    let tool = PathBuf::from(trimmed);
    let file_name = tool
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let stem = file_name
        .strip_suffix(WINDOWS_EXECUTABLE_SUFFIX)
        .unwrap_or(&file_name);
    if !TOOL_NAMES.contains(&stem) {
        return Err(AppError::invalid(format!(
            "mysqldump の場所には、ファイル名が {} のプログラムを指定してください",
            TOOL_NAMES.join("・")
        )));
    }
    if !tool.is_absolute() {
        return Err(AppError::invalid(
            "mysqldump の場所は、絶対パス（フォルダから始まる場所）で指定してください",
        ));
    }
    Ok(tool)
}

/// `--version` を実行して、mysqldump の種類と版を調べる。決まった時間で終わらなければ止める。
/// 失敗したときは、原因が分かるようにエラー出力の末尾も添える。
///
/// 引数: `tool` は mysqldump の場所。
/// 戻り値: 種類と版。
pub fn tool_info(tool: &Path) -> AppResult<ToolInfo> {
    let mut child = spawn(tool, &["--version".to_owned()], Stdio::null())?;
    let deadline = Instant::now() + VERSION_TIMEOUT;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::timeout(
                "mysqldump の版を確かめられません（応答がありません）",
            ));
        }
        thread::sleep(POLL_INTERVAL);
    };
    let mut output = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        stdout.read_to_string(&mut output)?;
    }
    let mut errors = Vec::new();
    if let Some(mut stderr) = child.stderr.take() {
        stderr.read_to_end(&mut errors)?;
    }
    if !status.success() || output.trim().is_empty() {
        return Err(AppError::config(format!(
            "mysqldump の版を確かめられません（{}）{}",
            describe_status(status),
            detail_lines(&tail_text(&errors))
        )));
    }
    Ok(parse_version(&output))
}

/// `--version` の出力から、種類（MySQL／MariaDB）と主版を読む。
///
/// 引数: `output` は `--version` の出力。
/// 戻り値: 種類と版。主版が読めなければ `None`。
fn parse_version(output: &str) -> ToolInfo {
    let version = output.lines().next().unwrap_or_default().trim().to_owned();
    let flavor = if version.to_lowercase().contains(MARIADB_MARKER) {
        ToolFlavor::Mariadb
    } else {
        ToolFlavor::Mysql
    };
    let number_after = |marker: &str| {
        version.find(marker).and_then(|start| {
            version[start + marker.len()..]
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .and_then(|digits| digits.parse::<u32>().ok())
        })
    };
    let major = number_after(DISTRIB_MARKER).or_else(|| number_after(VERSION_MARKER));
    ToolInfo {
        flavor,
        major,
        version,
    }
}

/// 追加の引数を空白で区切り、受け付けられるか確かめる。引用符（`"` `'`）で囲めば空白を含められる。
/// `--名前` か `--名前=値` だけを受け付け、接続先・認証・SSL・出力先・設定ファイルにかかわるものは受け付けない。
///
/// 引数: `input` は入力された文字列。
/// 戻り値: 引数の一覧。
pub fn parse_extra_args(input: &str) -> AppResult<Vec<String>> {
    let args = split_args(input)?;
    for arg in &args {
        let Some(body) = arg.strip_prefix("--").filter(|body| !body.is_empty()) else {
            return Err(AppError::invalid(format!(
                "追加の引数は --名前 か --名前=値 の形で書いてください: {arg}"
            )));
        };
        let name = body.split('=').next().unwrap_or_default();
        if is_forbidden_option(name) {
            return Err(AppError::invalid(format!(
                "この引数は Dump では使えません（接続先・認証・SSL・出力先はアプリが決めます）: {arg}"
            )));
        }
    }
    Ok(args)
}

/// 引用符を考えながら、文字列を空白で区切る。
///
/// 引数: `input` は入力された文字列。
/// 戻り値: 区切った文字列。引用符が閉じていなければエラー。
fn split_args(input: &str) -> AppResult<Vec<String>> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    for c in input.chars() {
        match quote {
            Some(open) if c == open => quote = None,
            Some(_) => current.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                in_token = true;
            }
            None if c.is_whitespace() => {
                if in_token {
                    args.push(std::mem::take(&mut current));
                    in_token = false;
                }
            }
            None => {
                current.push(c);
                in_token = true;
            }
        }
    }
    if quote.is_some() {
        return Err(AppError::invalid("追加の引数の引用符が閉じていません"));
    }
    if in_token {
        args.push(current);
    }
    Ok(args)
}

/// 受け付けない引数かを返す。mysqldump は名前の `_` と `-` を同じに扱い、前方一致の省略や
/// `skip-` などの付いた形も受け付けるので、それらも同じ扱いで調べる。
///
/// 引数: `name` は `--` を除いた引数の名前。
/// 戻り値: 受け付けないなら `true`。
fn is_forbidden_option(name: &str) -> bool {
    let mut current = name.to_lowercase().replace('_', "-");
    loop {
        let forbidden = FORBIDDEN_OPTIONS
            .iter()
            .any(|option| option.starts_with(current.as_str()))
            || FORBIDDEN_PREFIXES
                .iter()
                .any(|prefix| current.starts_with(prefix));
        if forbidden {
            return true;
        }
        match OPTION_MODIFIERS
            .iter()
            .find_map(|modifier| current.strip_prefix(modifier))
        {
            Some(rest) if !rest.is_empty() => current = rest.to_owned(),
            _ => return false,
        }
    }
}

/// mysqldump に渡す設定ファイルの中身を作る。パスワードを引数に載せないため、ここに書く。
///
/// 引数: `password` はパスワード。
/// 戻り値: `[client]` にパスワードを書いた設定ファイルの中身。
fn option_file_contents(password: &str) -> String {
    format!("[client]\npassword=\"{}\"\n", escape_option_value(password))
}

/// 設定ファイルの値に書けるように、`\` `"` `'` と制御文字をエスケープする。
///
/// 引数: `value` は値。
/// 戻り値: エスケープした値。
fn escape_option_value(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\'' => escaped.push_str("\\'"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\u{8}' => escaped.push_str("\\b"),
            _ => escaped.push(c),
        }
    }
    escaped
}

/// 本人だけが読める一時の設定ファイル。使い終わったら（落ちたときも）消す。
struct OptionFile {
    path: PathBuf,
}

impl OptionFile {
    /// 一時フォルダに設定ファイルを作る。Unix では本人だけが読み書きできるようにする。
    ///
    /// 引数: `contents` は中身。
    /// 戻り値: 作った設定ファイル。
    fn create(contents: &str) -> AppResult<Self> {
        let path = std::env::temp_dir().join(format!(
            "{OPTION_FILE_PREFIX}{}{OPTION_FILE_SUFFIX}",
            uuid::Uuid::new_v4()
        ));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(OPTION_FILE_MODE);
        }
        let file = Self { path };
        options
            .open(&file.path)
            .and_then(|mut handle| handle.write_all(contents.as_bytes()))?;
        Ok(file)
    }
}

impl Drop for OptionFile {
    /// 設定ファイルを消す。
    fn drop(&mut self) {
        if let Err(err) = fs::remove_file(&self.path)
            && err.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!("mysqldump 用の一時ファイルを消せません: {err}");
        }
    }
}

/// 強制終了などで消せずに残った、mysqldump 用の古い設定ファイル（パスワードを含む）を消す。
/// mysqldump が設定ファイルを読むのは起動した直後だけなので、作られてから一定時間を過ぎたものだけを消し、
/// 同時に動いている別の書き出しのファイルには触れない。
///
/// 引数: `dir` は設定ファイルを置くフォルダ、`max_age` はこれより古ければ消す時間。
fn remove_stale_option_files(dir: &Path, max_age: Duration) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(OPTION_FILE_PREFIX) || !name.ends_with(OPTION_FILE_SUFFIX) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= max_age);
        if stale && let Err(err) = fs::remove_file(entry.path()) {
            tracing::warn!("mysqldump 用の古い一時ファイルを消せません: {err}");
        }
    }
}

/// mysqldump に渡す引数を組み立てる。設定ファイルは必ず最初に置く（mysqldump の決まり）。
///
/// 引数: `info` は mysqldump の種類と版、`job` は接続先・対象・オプション、`extra` は追加の引数、
/// `option_file` は設定ファイルの場所。
/// 戻り値: 引数の一覧。
fn build_args(
    info: &ToolInfo,
    job: &DumpJob,
    extra: &[String],
    option_file: &Path,
) -> AppResult<Vec<String>> {
    let options = &job.options;
    let client = &job.client;
    let mut args = vec![
        format!("--defaults-file={}", option_file.display()),
        "--protocol=TCP".to_owned(),
        format!("--host={}", client.host),
        format!("--port={}", client.port),
        format!("--user={}", client.user),
    ];
    match (client.ssl_mode, info.flavor) {
        (SslMode::Verify, _) => return Err(AppError::invalid(SSL_VERIFY_UNSUPPORTED)),
        (SslMode::Disabled, ToolFlavor::Mysql) => args.push("--ssl-mode=DISABLED".to_owned()),
        (SslMode::Disabled, ToolFlavor::Mariadb) => args.push("--skip-ssl".to_owned()),
        (SslMode::NoVerify, ToolFlavor::Mysql) => args.push("--ssl-mode=REQUIRED".to_owned()),
        (SslMode::NoVerify, ToolFlavor::Mariadb) => {
            args.push("--ssl".to_owned());
            args.push("--disable-ssl-verify-server-cert".to_owned());
        }
    }
    args.extend(
        [
            "--single-transaction",
            "--default-character-set=utf8mb4",
            "--hex-blob",
        ]
        .map(str::to_owned),
    );
    if info.flavor == ToolFlavor::Mysql {
        args.push("--set-gtid-purged=OFF".to_owned());
        args.push("--no-tablespaces".to_owned());
        if info
            .major
            .is_some_and(|major| major >= COLUMN_STATISTICS_MIN_MAJOR)
        {
            args.push("--column-statistics=0".to_owned());
        }
    }
    if !options.include_ddl {
        args.push("--no-create-info".to_owned());
    }
    args.push(
        if options.include_ddl && options.drop_if_exists {
            "--add-drop-table"
        } else {
            "--skip-add-drop-table"
        }
        .to_owned(),
    );
    if !options.include_triggers {
        args.push("--skip-triggers".to_owned());
    }
    if options.include_routines {
        args.push("--routines".to_owned());
        args.push("--events".to_owned());
    }
    args.extend(extra.iter().cloned());
    for name in std::iter::once(&job.database).chain(job.objects.iter().map(|object| &object.name))
    {
        if name.starts_with('-') {
            return Err(AppError::invalid(format!(
                "名前が「-」で始まるため、Dump では書き出せません: {name}"
            )));
        }
        args.push(name.clone());
    }
    Ok(args)
}

/// mysqldump の出力のコメント行から、書き始めたテーブル・ビューの名前を読む。
///
/// 引数: `line` は出力の 1 行。
/// 戻り値: 名前。コメント行でなければ `None`。
fn object_in_comment(line: &str) -> Option<String> {
    if !line.starts_with(COMMENT_PREFIX) {
        return None;
    }
    let start = OBJECT_MARKERS
        .iter()
        .find_map(|marker| line.find(marker).map(|index| index + marker.len()))?;
    let rest = line[start..].trim_end();
    let quoted = rest.strip_suffix(IDENT_QUOTE)?;
    Some(quoted.replace("``", "`"))
}

/// プログラムを起動する。Windows ではコンソールの窓を出さない。
///
/// 引数: `tool` はプログラムの場所、`args` は引数、`stdin` は標準入力。
/// 戻り値: 起動したプロセス。
fn spawn(tool: &Path, args: &[String], stdin: Stdio) -> AppResult<Child> {
    let mut command = Command::new(tool);
    command
        .args(args)
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn().map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => AppError::config(format!(
            "mysqldump が見つかりません。設定の場所を確かめてください: {}",
            tool.display()
        )),
        io::ErrorKind::PermissionDenied => AppError::config(format!(
            "mysqldump を実行できません（権限がありません）: {}",
            tool.display()
        )),
        _ => AppError::from(err),
    })
}

/// エラー出力の末尾（上限まで）を文字列にする。
///
/// 引数: `bytes` はエラー出力。
/// 戻り値: 末尾の前後の空白を除いた文字列。
fn tail_text(bytes: &[u8]) -> String {
    let start = bytes.len().saturating_sub(STDERR_TAIL_BYTES);
    String::from_utf8_lossy(&bytes[start..]).trim().to_owned()
}

/// エラーのメッセージに添える詳しい内容を、改行を付けて返す。
///
/// 引数: `detail` は詳しい内容。
/// 戻り値: 空なら空文字、そうでなければ改行で始まる内容。
fn detail_lines(detail: &str) -> String {
    if detail.is_empty() {
        String::new()
    } else {
        format!("\n{detail}")
    }
}

/// 終了の状態を、利用者に見せる文にする。
///
/// 引数: `status` は終了の状態。
/// 戻り値: 終了コード（なければシグナルで止まったこと）を表す文。
fn describe_status(status: ExitStatus) -> String {
    status.code().map_or_else(
        || "シグナルで止まりました".to_owned(),
        |code| format!("終了コード {code}"),
    )
}

/// プロセスの錠を取る。持っていたスレッドが落ちていても使い続ける。
///
/// 引数: `child` はプロセス。
/// 戻り値: 錠を取ったプロセス。
fn lock(child: &Mutex<Child>) -> MutexGuard<'_, Child> {
    child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 終わるまでに外へ抜けたら、プロセスを止めて片付ける。
struct KillOnDrop(Arc<Mutex<Child>>);

impl Drop for KillOnDrop {
    /// プロセスがまだ動いていれば止め、終わるのを待つ。
    fn drop(&mut self) {
        let mut child = lock(&self.0);
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

/// エラー出力を読み、末尾だけを残すスレッドを始める（パイプが詰まって止まらないよう、読み続ける）。
///
/// 引数: `stderr` はエラー出力。
/// 戻り値: 読み終えたら末尾を返すスレッド。
fn read_stderr_tail(mut stderr: impl Read + Send + 'static) -> JoinHandle<String> {
    thread::spawn(move || {
        let mut tail: Vec<u8> = Vec::new();
        let mut buffer = [0u8; STDERR_TAIL_BYTES];
        while let Ok(read) = stderr.read(&mut buffer) {
            if read == 0 {
                break;
            }
            tail.extend_from_slice(&buffer[..read]);
            if tail.len() > STDERR_TAIL_BYTES {
                tail.drain(..tail.len() - STDERR_TAIL_BYTES);
            }
        }
        tail_text(&tail)
    })
}

/// 中止を見張るスレッドを始める。出力が止まっている間も中止できるよう、求められたらプロセスを止める。
///
/// 引数: `child` はプロセス、`control` は中止の合図、`finished` は見張りをやめる合図。
/// 戻り値: 見張りのスレッド。
fn watch_cancel(
    child: Arc<Mutex<Child>>,
    control: Arc<DumpControl>,
    finished: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        while !finished.load(Ordering::SeqCst) {
            if control.check().is_err() {
                let _ = lock(&child).kill();
                return;
            }
            thread::sleep(POLL_INTERVAL);
        }
    })
}

/// mysqldump を実行して、標準出力を保存先へ書く。成功したときだけ保存先を置き換え、中止・失敗したら既存のファイルを残す。
/// 出力のコメント行からテーブル・ビューを書き始めたことを読み取り、進み具合を知らせる。時間がかかるので別スレッドで呼ぶ。
/// 始める前に、前に強制終了などで残った古い設定ファイルを消す。
///
/// 引数: `job` は mysqldump の場所・接続先・対象・オプション、`control` は中止の合図、`progress` は進み具合の通知先。
/// 戻り値: 書き出したテーブル・ビューの数。
pub fn run(job: DumpJob, control: Arc<DumpControl>, progress: ProgressFn) -> AppResult<usize> {
    if job.options.path.trim().is_empty() {
        return Err(AppError::invalid("保存先を指定してください"));
    }
    let extra = parse_extra_args(&job.options.extra_args)?;
    remove_stale_option_files(&std::env::temp_dir(), STALE_OPTION_FILE_AGE);
    let info = tool_info(&job.tool)?;
    let option_file = OptionFile::create(&option_file_contents(&job.client.password))?;
    let args = build_args(&info, &job, &extra, &option_file.path)?;
    let mut file = PendingFile::create(Path::new(&job.options.path))?;
    let total = job.objects.len();
    let targets: HashSet<&str> = job
        .objects
        .iter()
        .map(|object| object.name.as_str())
        .collect();

    let mut child = spawn(&job.tool, &args, Stdio::null())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("mysqldump の出力を受け取れません"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::internal("mysqldump のエラー出力を受け取れません"))?;
    let child = Arc::new(Mutex::new(child));
    let guard = KillOnDrop(child.clone());
    let stderr_tail = read_stderr_tail(stderr);
    let finished = Arc::new(AtomicBool::new(false));
    let watcher = watch_cancel(child.clone(), control.clone(), finished.clone());

    let mut reader = BufReader::new(stdout);
    let mut line = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let copied = loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break Ok(()),
            Ok(_) => {}
            Err(err) => break Err(AppError::from(err)),
        }
        if let Err(err) = control.check().and_then(|()| Ok(file.write_all(&line)?)) {
            break Err(err);
        }
        if line.starts_with(COMMENT_PREFIX.as_bytes())
            && let Some(name) = object_in_comment(&String::from_utf8_lossy(&line))
            && targets.contains(name.as_str())
            && !seen.contains(&name)
        {
            progress(seen.len(), &name);
            seen.insert(name);
        }
    };
    finished.store(true, Ordering::SeqCst);
    let _ = watcher.join();
    let status = if copied.is_ok() {
        Some(lock(&child).wait()?)
    } else {
        None
    };
    drop(guard);
    let stderr_tail = stderr_tail.join().unwrap_or_default();
    control.check()?;
    copied?;
    let status = status.ok_or_else(|| AppError::internal("mysqldump の終了を確かめられません"))?;
    if !status.success() {
        return Err(AppError::db(format!(
            "mysqldump が失敗しました（{}）{}",
            describe_status(status),
            detail_lines(&stderr_tail)
        )));
    }
    file.commit()?;
    progress(total, "");
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::TableKind;

    /// テスト用の書き出しの依頼を作る。
    ///
    /// 引数: `ssl_mode` は SSL の設定、`options` はオプション。
    /// 戻り値: 書き出しの依頼。
    fn job(ssl_mode: SslMode, options: MysqldumpOptions) -> DumpJob {
        DumpJob {
            tool: PathBuf::from("mysqldump"),
            client: ClientParams {
                host: "127.0.0.1".to_owned(),
                port: 3306,
                user: "app".to_owned(),
                password: "secret".to_owned(),
                ssl_mode,
            },
            database: "shop".to_owned(),
            objects: vec![DumpObject {
                name: "orders".to_owned(),
                kind: TableKind::Table,
            }],
            options,
        }
    }

    /// テスト用のオプションを作る。
    ///
    /// 戻り値: 構造あり・DROP なし・トリガーあり・ルーチンなしのオプション。
    fn options() -> MysqldumpOptions {
        MysqldumpOptions {
            path: "out.sql".to_owned(),
            objects: vec!["orders".to_owned()],
            include_ddl: true,
            drop_if_exists: false,
            include_triggers: true,
            include_routines: false,
            extra_args: String::new(),
            export_id: "id".to_owned(),
        }
    }

    /// テスト用の mysqldump の種類と版を作る。
    ///
    /// 引数: `flavor` は種類、`major` は主版。
    /// 戻り値: 種類と版。
    fn info(flavor: ToolFlavor, major: Option<u32>) -> ToolInfo {
        ToolInfo {
            flavor,
            major,
            version: String::new(),
        }
    }

    /// 絶対パスで、ファイル名が mysqldump・mariadb-dump のものだけを受け付けることを確かめる。
    #[test]
    fn tool_path_accepts_only_absolute_dump_programs() {
        let dir = std::env::temp_dir();
        let path = |name: &str| dir.join(name).to_string_lossy().into_owned();
        assert!(check_tool_path(&path("mysqldump")).is_ok());
        assert!(check_tool_path(&format!(" {} ", path("mariadb-dump"))).is_ok());
        assert!(check_tool_path(&path("MYSQLDUMP.EXE")).is_ok());
        assert!(check_tool_path("").is_err());
        assert!(check_tool_path(&path("sh")).is_err());
        assert!(check_tool_path(&path("mysql")).is_err());
        assert!(check_tool_path("mysqldump").is_err());
        assert!(check_tool_path("bin/mysqldump").is_err());
    }

    /// 作られてから一定時間を過ぎた設定ファイルだけを消し、新しいものと関係ないファイルは残すことを確かめる。
    #[test]
    fn removes_only_stale_option_files() {
        let dir = tempfile::tempdir().unwrap();
        let stale = dir
            .path()
            .join(format!("{OPTION_FILE_PREFIX}old{OPTION_FILE_SUFFIX}"));
        let fresh = dir
            .path()
            .join(format!("{OPTION_FILE_PREFIX}new{OPTION_FILE_SUFFIX}"));
        let other = dir.path().join("other.cnf");
        for path in [&stale, &fresh, &other] {
            fs::write(path, "[client]\n").unwrap();
        }
        let old = SystemTime::now() - STALE_OPTION_FILE_AGE * 2;
        for path in [&stale, &other] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        remove_stale_option_files(dir.path(), STALE_OPTION_FILE_AGE);
        assert!(!stale.exists());
        assert!(fresh.exists());
        assert!(other.exists());
    }

    /// エラー出力の末尾だけを残し、メッセージには改行を付けて添えることを確かめる。
    #[test]
    fn keeps_stderr_tail() {
        let long = vec![b'x'; STDERR_TAIL_BYTES + 10];
        assert_eq!(tail_text(&long).len(), STDERR_TAIL_BYTES);
        assert_eq!(tail_text(b"  error\n"), "error");
        assert_eq!(detail_lines(""), "");
        assert_eq!(detail_lines("error"), "\nerror");
    }

    /// `--version` の出力から種類と主版を読めることを確かめる。
    #[test]
    fn parses_version_output() {
        assert_eq!(
            parse_version("mysqldump  Ver 8.4.0 for macos14.2 on arm64 (Homebrew)\n"),
            ToolInfo {
                flavor: ToolFlavor::Mysql,
                major: Some(8),
                version: "mysqldump  Ver 8.4.0 for macos14.2 on arm64 (Homebrew)".to_owned(),
            }
        );
        assert_eq!(
            parse_version("mysqldump  Ver 10.13 Distrib 5.7.44, for Linux (x86_64)").major,
            Some(5)
        );
        let mariadb = parse_version("mariadb-dump from 11.4.2-MariaDB, client 10.19 for osx10.19");
        assert_eq!(mariadb.flavor, ToolFlavor::Mariadb);
        let legacy = parse_version("mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB, for debian");
        assert_eq!(legacy.flavor, ToolFlavor::Mariadb);
        assert_eq!(legacy.major, Some(10));
    }

    /// 引用符で空白を含められ、閉じていなければエラーになることを確かめる。
    #[test]
    fn splits_extra_args_with_quotes() {
        assert_eq!(
            parse_extra_args("  --where=\"id > 10\" --skip-extended-insert ").unwrap(),
            vec!["--where=id > 10", "--skip-extended-insert"]
        );
        assert_eq!(
            parse_extra_args("--ignore-table='shop.logs'").unwrap(),
            vec!["--ignore-table=shop.logs"]
        );
        assert!(parse_extra_args("").unwrap().is_empty());
        assert!(parse_extra_args("--where=\"id > 10").is_err());
    }

    /// 短い形・位置の引数と、接続先・認証・SSL・出力先にかかわる引数を受け付けないことを確かめる。
    #[test]
    fn rejects_forbidden_extra_args() {
        for arg in [
            "-uroot",
            "shop",
            "--",
            "--password=x",
            "--pass=x",
            "--password1=x",
            "--host=db",
            "--HOST=db",
            "--ho=db",
            "--user=root",
            "--port=1",
            "--ssl-mode=DISABLED",
            "--skip-ssl",
            "--loose-skip-ssl",
            "--tls-version=TLSv1.2",
            "--defaults-file=/tmp/x",
            "--defaults_extra_file=/tmp/x",
            "--no-defaults",
            "--result-file=/tmp/x",
            "--tab=/tmp",
            "--all-databases",
            "--databases",
            "--enable-cleartext-plugin",
            "--login-path=prod",
        ] {
            assert!(parse_extra_args(arg).is_err(), "{arg}");
        }
        for arg in [
            "--complete-insert",
            "--skip-extended-insert",
            "--where=id>1",
            "--max-allowed-packet=1G",
            "--set-gtid-purged=AUTO",
            "--no-data",
            "--tables",
        ] {
            assert!(parse_extra_args(arg).is_ok(), "{arg}");
        }
    }

    /// 設定ファイルの値をエスケープすることを確かめる。
    #[test]
    fn escapes_option_file_values() {
        assert_eq!(
            option_file_contents("a\"b\\c'd\ne"),
            "[client]\npassword=\"a\\\"b\\\\c\\'d\\ne\"\n"
        );
    }

    /// 設定ファイルを本人だけが読める形で作り、片付けで消すことを確かめる。
    #[test]
    fn option_file_is_private_and_removed() {
        let file = OptionFile::create("[client]\n").unwrap();
        let path = file.path.clone();
        assert_eq!(fs::read_to_string(&path).unwrap(), "[client]\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, OPTION_FILE_MODE);
        }
        drop(file);
        assert!(!path.exists());
    }

    /// MySQL の mysqldump に渡す引数を、設定ファイル → 接続 → 既定 → オプション → 追加 → 対象の順に組み立てることを確かめる。
    #[test]
    fn builds_args_for_mysql() {
        let args = build_args(
            &info(ToolFlavor::Mysql, Some(8)),
            &job(SslMode::Disabled, options()),
            &["--complete-insert".to_owned()],
            Path::new("/tmp/x.cnf"),
        )
        .unwrap();
        assert_eq!(
            args,
            vec![
                "--defaults-file=/tmp/x.cnf",
                "--protocol=TCP",
                "--host=127.0.0.1",
                "--port=3306",
                "--user=app",
                "--ssl-mode=DISABLED",
                "--single-transaction",
                "--default-character-set=utf8mb4",
                "--hex-blob",
                "--set-gtid-purged=OFF",
                "--no-tablespaces",
                "--column-statistics=0",
                "--skip-add-drop-table",
                "--complete-insert",
                "shop",
                "orders",
            ]
        );
        assert!(!args.iter().any(|arg| arg.contains("secret")));
    }

    /// MariaDB の mariadb-dump と、オプションの組み合わせで引数が変わることを確かめる。
    #[test]
    fn builds_args_for_mariadb_and_options() {
        let mut opts = options();
        opts.include_ddl = false;
        opts.include_triggers = false;
        opts.include_routines = true;
        let args = build_args(
            &info(ToolFlavor::Mariadb, Some(11)),
            &job(SslMode::NoVerify, opts),
            &[],
            Path::new("/tmp/x.cnf"),
        )
        .unwrap();
        for expected in [
            "--ssl",
            "--disable-ssl-verify-server-cert",
            "--no-create-info",
            "--skip-add-drop-table",
            "--skip-triggers",
            "--routines",
            "--events",
        ] {
            assert!(args.iter().any(|arg| arg == expected), "{expected}");
        }
        assert!(!args.iter().any(|arg| arg.starts_with("--set-gtid-purged")));
        assert!(
            !args
                .iter()
                .any(|arg| arg.starts_with("--column-statistics"))
        );

        let mut drop_opts = options();
        drop_opts.drop_if_exists = true;
        let mysql57 = build_args(
            &info(ToolFlavor::Mysql, Some(5)),
            &job(SslMode::NoVerify, drop_opts),
            &[],
            Path::new("/tmp/x.cnf"),
        )
        .unwrap();
        assert!(mysql57.iter().any(|arg| arg == "--ssl-mode=REQUIRED"));
        assert!(mysql57.iter().any(|arg| arg == "--add-drop-table"));
        assert!(
            !mysql57
                .iter()
                .any(|arg| arg.starts_with("--column-statistics"))
        );
    }

    /// 証明書を検証する SSL と、「-」で始まる名前は引数を組み立てずにエラーにすることを確かめる。
    #[test]
    fn rejects_ssl_verify_and_dash_names() {
        let mysql = info(ToolFlavor::Mysql, Some(8));
        let file = Path::new("/tmp/x.cnf");
        assert!(build_args(&mysql, &job(SslMode::Verify, options()), &[], file).is_err());
        let mut dashed = job(SslMode::Disabled, options());
        dashed.objects[0].name = "-orders".to_owned();
        assert!(build_args(&mysql, &dashed, &[], file).is_err());
    }

    /// 出力のコメント行からテーブル・ビューの名前を読むことを確かめる。
    #[test]
    fn reads_object_names_from_comments() {
        assert_eq!(
            object_in_comment("-- Table structure for table `orders`\n").as_deref(),
            Some("orders")
        );
        assert_eq!(
            object_in_comment("-- Dumping data for table `we``ird`").as_deref(),
            Some("we`ird")
        );
        assert_eq!(
            object_in_comment("-- Temporary view structure for view `v_sales`").as_deref(),
            Some("v_sales")
        );
        assert_eq!(
            object_in_comment("-- Final view structure for view `v_sales`").as_deref(),
            Some("v_sales")
        );
        assert_eq!(object_in_comment("-- Dump completed on 2026-11-19"), None);
        assert_eq!(object_in_comment("INSERT INTO `orders` VALUES (1);"), None);
    }
}
