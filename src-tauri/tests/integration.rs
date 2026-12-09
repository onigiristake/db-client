use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use db_client_lib::config::model::{
    DEFAULT_MYSQL_PORT, DEFAULT_SSH_PORT, SshAuth, SshHop, SslMode,
};
use db_client_lib::db::dump::{
    DumpControl, DumpObject, DumpOptions, DumpPlan, ProgressFn, create_dump_sink,
};
use db_client_lib::db::edit::{
    ChangeSet, ColumnKind, FieldValue, RowChange, column_kind, plan_changes,
};
use db_client_lib::db::export::{ExportFormat, ExportOptions, create_sink};
use db_client_lib::db::ident::Dialect;
use db_client_lib::db::mysql::{MysqlConnectParams, MysqlDb};
use db_client_lib::db::value::CellValue;
use db_client_lib::db::{DbConnection, StatementOutput, StatementResult, TableKind};
use db_client_lib::error::ErrorKind;
use db_client_lib::prompt::{PromptEvent, PromptHub, PromptRequest, PromptResponse};
use db_client_lib::ssh::config::SshConfig;
use db_client_lib::ssh::route::{TokenEnv, build_route};
use db_client_lib::ssh::tunnel::{SshTunnel, TunnelDeps};

const MYSQL_PORT: u16 = 13306;
const MARIADB_PORT: u16 = 13307;
const BASTION_PORT: u16 = 2222;
const TEST_DATABASE: &str = "dbclient_it";
const RESTORE_DATABASE: &str = "dbclient_it_restore";
const CONNECT_ATTEMPTS: u32 = 30;
const CONNECT_RETRY_DELAY: Duration = Duration::from_secs(2);
const CANCEL_DELAY: Duration = Duration::from_millis(500);
const CANCEL_DEADLINE: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const ROW_LIMIT: usize = 100;
const SLOW_QUERY: &str = "SELECT BENCHMARK(5000000000, SHA2('x', 256))";

/// 結合テストを実行するかを決め、テスト用のパスワードを返す。`DBCLIENT_IT=1` のときだけ実行する。
///
/// 戻り値: 実行するならパスワード、しないなら `None`。
fn test_password() -> Option<String> {
    if std::env::var("DBCLIENT_IT").as_deref() != Ok("1") {
        eprintln!("DBCLIENT_IT=1 が設定されていないため、結合テストを飛ばします");
        return None;
    }
    Some(std::env::var("DBCLIENT_IT_PASSWORD").expect("DBCLIENT_IT_PASSWORD を設定してください"))
}

/// コンテナの起動を待ちながら MySQL/MariaDB に接続する。
///
/// 引数: `port` は接続先のポート、`password` は root のパスワード。
/// 戻り値: 接続済みの DB。
async fn connect_with_retry(port: u16, password: &str) -> MysqlDb {
    let mut last_error = None;
    for _ in 0..CONNECT_ATTEMPTS {
        let params = MysqlConnectParams {
            host: "127.0.0.1".into(),
            port,
            user: "root".into(),
            password: password.into(),
            database: None,
            ssl_mode: SslMode::Disabled,
            tls_hostname: None,
            connect_timeout: CONNECT_TIMEOUT,
        };
        match MysqlDb::connect(params).await {
            Ok(db) => return db,
            Err(err) => last_error = Some(err),
        }
        tokio::time::sleep(CONNECT_RETRY_DELAY).await;
    }
    panic!("DB に接続できません: {last_error:?}");
}

/// 実行結果にエラーがないことを確かめる。
///
/// 引数: `results` は実行結果、`expected` は期待する文の数。
fn assert_all_ok(results: &[StatementResult], expected: usize) {
    for result in results {
        assert!(
            result.error.is_none(),
            "#{} でエラー: {:?}",
            result.index + 1,
            result.error
        );
    }
    assert_eq!(results.len(), expected);
}

/// 結果セットの値を取り出す。
///
/// 引数: `result` は 1 文の実行結果。
/// 戻り値: 行の値。
fn rows_of(result: &StatementResult) -> &Vec<Vec<CellValue>> {
    match result.outputs.first() {
        Some(StatementOutput::Rows { rows, .. }) => rows,
        other => panic!("結果セットではありません: {other:?}"),
    }
}

/// 直結の MySQL/MariaDB で、実行・編集・エクスポート・中止を一通り確かめる。
///
/// 引数: `port` は接続先のポート。
async fn run_db_scenario(port: u16) {
    let Some(password) = test_password() else {
        return;
    };
    let db = Arc::new(DbConnection::Mysql(
        connect_with_retry(port, &password).await,
    ));

    let setup = db
        .execute(
            vec![
                format!("DROP DATABASE IF EXISTS {TEST_DATABASE}"),
                format!("CREATE DATABASE {TEST_DATABASE}"),
                format!("USE {TEST_DATABASE}"),
                "DROP TABLE IF EXISTS items".into(),
                "CREATE TABLE items (id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, name VARCHAR(50) NOT NULL, price DECIMAL(10,2), data BLOB, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, total DECIMAL(10,2) GENERATED ALWAYS AS (price * 2) VIRTUAL)".into(),
                "INSERT INTO items (name, price, data) VALUES ('apple', 1.50, x'0102'), ('pear', NULL, NULL)".into(),
                "SELECT id, name, price, data FROM items ORDER BY id".into(),
            ],
            ROW_LIMIT,
        )
        .await;
    assert_all_ok(&setup, 7);
    let rows = rows_of(&setup[6]);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0][1], CellValue::Text("apple".into()));
    assert_eq!(rows[0][2], CellValue::Text("1.50".into()));
    assert!(matches!(rows[0][3], CellValue::Binary { length: 2, .. }));
    assert_eq!(rows[1][2], CellValue::Null);

    let aliased = db
        .execute(
            vec!["SELECT name AS n, price * 2 AS doubled FROM items AS i".into()],
            ROW_LIMIT,
        )
        .await;
    assert_all_ok(&aliased, 1);
    match aliased[0].outputs.first() {
        Some(StatementOutput::Rows { columns, .. }) => {
            let origin = columns[0]
                .origin
                .as_ref()
                .expect("列の出どころがありません");
            assert_eq!(
                (
                    origin.database.as_str(),
                    origin.table.as_str(),
                    origin.table_alias.as_str(),
                    origin.column.as_str()
                ),
                (TEST_DATABASE, "items", "i", "name")
            );
            assert_eq!(columns[1].origin, None);
        }
        other => panic!("結果セットではありません: {other:?}"),
    }
    assert_eq!(
        db.current_database().await.unwrap().as_deref(),
        Some(TEST_DATABASE)
    );

    let detail = db.table_detail(TEST_DATABASE, "items").await.unwrap();
    assert_eq!(detail.key_columns, vec!["id"]);
    let generated: Vec<(&str, bool)> = detail
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.generated))
        .collect();
    assert_eq!(
        generated,
        vec![
            ("id", false),
            ("name", false),
            ("price", false),
            ("data", false),
            ("created_at", false),
            ("total", true)
        ]
    );
    let kinds: HashMap<String, ColumnKind> = detail
        .columns
        .iter()
        .map(|c| (c.name.clone(), column_kind(Dialect::Mysql, &c.data_type)))
        .collect();
    let change_set = ChangeSet {
        database: TEST_DATABASE.into(),
        table: "items".into(),
        key_columns: vec!["id".into()],
        changes: vec![
            RowChange::Update {
                key: vec![Some("1".into())],
                values: vec![FieldValue {
                    column: "name".into(),
                    value: Some("green apple".into()),
                }],
            },
            RowChange::Insert {
                values: vec![FieldValue {
                    column: "name".into(),
                    value: Some("melon".into()),
                }],
            },
        ],
    };
    let affected = db
        .apply(plan_changes(Dialect::Mysql, &change_set, &kinds).unwrap())
        .await
        .unwrap();
    assert_eq!(affected, 2);

    let missing = ChangeSet {
        changes: vec![RowChange::Delete {
            key: vec![Some("999".into())],
        }],
        ..change_set
    };
    assert!(
        db.apply(plan_changes(Dialect::Mysql, &missing, &kinds).unwrap())
            .await
            .is_err()
    );

    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("items.csv");
    let options = ExportOptions {
        format: ExportFormat::Csv,
        path: out.display().to_string(),
        table_name: None,
        include_ddl: false,
        exclude_generated: None,
    };
    let sink = create_sink(&options, Dialect::Mysql, "items", None).unwrap();
    let exported = db
        .export(
            format!("SELECT id, name FROM {TEST_DATABASE}.items ORDER BY id"),
            sink,
        )
        .await
        .unwrap();
    assert_eq!(exported, 3);
    assert!(
        std::fs::read_to_string(&out)
            .unwrap()
            .contains("green apple")
    );

    let view = db
        .execute(
            vec![format!(
                "CREATE VIEW {TEST_DATABASE}.cheap AS SELECT id, name FROM {TEST_DATABASE}.items WHERE price < 10"
            )],
            ROW_LIMIT,
        )
        .await;
    assert_all_ok(&view, 1);
    let dump_path = dir.path().join("dump.sql");
    let dump_options = DumpOptions {
        format: ExportFormat::Sql,
        path: dump_path.display().to_string(),
        objects: Vec::new(),
        include_ddl: true,
        drop_if_exists: true,
        exclude_generated: true,
        export_id: "it".into(),
    };
    let sink = create_dump_sink(&dump_options, Dialect::Mysql, TEST_DATABASE).unwrap();
    let plan = DumpPlan {
        database: TEST_DATABASE.into(),
        objects: vec![
            DumpObject {
                name: "items".into(),
                kind: TableKind::Table,
            },
            DumpObject {
                name: "cheap".into(),
                kind: TableKind::View,
            },
        ],
        exclude_generated: true,
    };
    let progress: ProgressFn = Arc::new(|_, _| {});
    let dumped = db
        .dump(plan, sink, Arc::new(DumpControl::default()), progress)
        .await
        .unwrap();
    assert_eq!(dumped, 3);
    let script = std::fs::read_to_string(&dump_path).unwrap();
    assert!(!script.contains("DEFINER="), "DEFINER が残っています");
    assert!(
        !script.contains(&format!("`{TEST_DATABASE}`")),
        "DB 名付きの参照が残っています"
    );
    let mut restore = vec![
        format!("DROP DATABASE IF EXISTS {RESTORE_DATABASE}"),
        format!("CREATE DATABASE {RESTORE_DATABASE}"),
        format!("USE {RESTORE_DATABASE}"),
    ];
    restore.extend(
        script
            .split(";\n")
            .map(str::trim)
            .filter(|statement| !statement.is_empty())
            .map(str::to_owned),
    );
    let restored = db.execute(restore.clone(), ROW_LIMIT).await;
    assert_all_ok(&restored, restore.len());
    let check = db
        .execute(
            vec![
                format!("SELECT count(*), sum(total) FROM {RESTORE_DATABASE}.items"),
                format!("SELECT count(*) FROM {RESTORE_DATABASE}.cheap"),
                format!("DROP DATABASE {RESTORE_DATABASE}"),
            ],
            ROW_LIMIT,
        )
        .await;
    assert_all_ok(&check, 3);
    assert_eq!(rows_of(&check[0])[0][0], CellValue::Text("3".into()));
    assert_eq!(rows_of(&check[0])[0][1], CellValue::Text("3.00".into()));
    assert_eq!(rows_of(&check[1])[0][0], CellValue::Text("1".into()));

    let running = {
        let db = db.clone();
        tokio::spawn(async move {
            let started = Instant::now();
            let results = db.execute(vec![SLOW_QUERY.into()], ROW_LIMIT).await;
            (results, started.elapsed())
        })
    };
    tokio::time::sleep(CANCEL_DELAY).await;
    db.cancel().await.unwrap();
    let (results, elapsed) = running.await.unwrap();
    assert!(
        elapsed < CANCEL_DEADLINE,
        "中止までに {elapsed:?} かかりました"
    );
    if let Some(error) = &results[0].error {
        assert_eq!(error.kind, ErrorKind::Cancelled);
    }

    let procedure = db
        .execute(
            vec![
                format!("USE {TEST_DATABASE}"),
                "CREATE PROCEDURE fails_late() BEGIN SELECT 1; SELECT * FROM missing_table; END"
                    .into(),
                "CALL fails_late()".into(),
            ],
            ROW_LIMIT,
        )
        .await;
    assert_eq!(procedure.len(), 3);
    assert!(procedure[0].error.is_none() && procedure[1].error.is_none());
    assert!(
        procedure[2].error.is_some(),
        "途中の結果セットで出たエラーが返っていません"
    );
    let after = db.execute(vec!["SELECT 1".into()], ROW_LIMIT).await;
    assert_all_ok(&after, 1);

    let cleanup = db
        .execute(vec![format!("DROP DATABASE {TEST_DATABASE}")], ROW_LIMIT)
        .await;
    assert_all_ok(&cleanup, 1);
    if let Ok(db) = Arc::try_unwrap(db) {
        db.close().await;
    }
}

/// MySQL に直結して一通り確かめる。
#[tokio::test]
async fn mysql_direct() {
    run_db_scenario(MYSQL_PORT).await;
}

/// MariaDB に直結して一通り確かめる。
#[tokio::test]
async fn mariadb_direct() {
    run_db_scenario(MARIADB_PORT).await;
}

/// 確認要求に自動で答える仲介役を作る。ホスト鍵は承認し、パスワードは保存せずに答える。
///
/// 引数: `password` は SSH のパスワード。
/// 戻り値: 仲介役と、ホスト鍵の確認を求められた回数。
fn auto_prompts(password: String) -> (Arc<PromptHub>, Arc<AtomicUsize>) {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<PromptEvent>();
    let hub = Arc::new(PromptHub::new(move |event| {
        sender.send(event.clone()).expect("確認要求を送れません");
        Ok(())
    }));
    let host_key_prompts = Arc::new(AtomicUsize::new(0));
    let responder = hub.clone();
    let counter = host_key_prompts.clone();
    tokio::spawn(async move {
        while let Some(event) = receiver.recv().await {
            let response = match event.request {
                PromptRequest::HostKey { .. } => {
                    counter.fetch_add(1, Ordering::SeqCst);
                    PromptResponse::HostKey { accept: true }
                }
                PromptRequest::Secret { .. } => PromptResponse::Secret {
                    value: password.clone(),
                    save: false,
                },
                PromptRequest::KeyboardInteractive { prompts, .. } => {
                    PromptResponse::KeyboardInteractive {
                        answers: prompts.iter().map(|_| password.clone()).collect(),
                    }
                }
            };
            responder
                .respond(&event.id, response)
                .expect("応答を返せません");
        }
    });
    (hub, host_key_prompts)
}

/// 踏み台 2 段を経由するトンネルを張る。
///
/// 引数: `home` は一時的なホームディレクトリ、`prompts` は確認要求の仲介役。
/// 戻り値: トンネル。
async fn open_two_hop_tunnel(home: &Path, prompts: Arc<PromptHub>) -> SshTunnel {
    let hops = vec![
        SshHop::Manual {
            id: "hop1".into(),
            host: "127.0.0.1".into(),
            port: BASTION_PORT,
            user: "tester".into(),
            auth: SshAuth::Password {
                save_password: false,
            },
        },
        SshHop::Manual {
            id: "hop2".into(),
            host: "bastion2".into(),
            port: DEFAULT_SSH_PORT,
            user: "tester".into(),
            auth: SshAuth::Password {
                save_password: false,
            },
        },
    ];
    let env = TokenEnv {
        home: home.to_path_buf(),
        local_user: "tester".into(),
    };
    let route = build_route(&hops, &SshConfig::default(), &env).unwrap();
    let deps = TunnelDeps {
        prompts,
        context: "integration".into(),
        home: home.to_path_buf(),
        app_known_hosts: home.join("app_known_hosts"),
    };
    SshTunnel::open(&route.hops, "mysql", DEFAULT_MYSQL_PORT, &deps)
        .await
        .expect("SSH トンネルを張れません")
}

/// 踏み台 2 段を経由して MySQL に接続できること、2 回目はホスト鍵を尋ねないことを確かめる。
#[tokio::test]
async fn mysql_via_two_ssh_hops() {
    let Some(password) = test_password() else {
        return;
    };
    let home = tempfile::tempdir().unwrap();
    let (prompts, host_key_prompts) = auto_prompts(password.clone());

    for round in 0..2 {
        let tunnel = open_two_hop_tunnel(home.path(), prompts.clone()).await;
        let db = DbConnection::Mysql(connect_with_retry(tunnel.local_port(), &password).await);
        let results = db.execute(vec!["SELECT 1 AS ok".into()], ROW_LIMIT).await;
        assert_all_ok(&results, 1);
        assert_eq!(rows_of(&results[0])[0][0], CellValue::Text("1".into()));
        db.close().await;
        assert!(tunnel.is_alive());
        tunnel.close().await;
        assert_eq!(
            host_key_prompts.load(Ordering::SeqCst),
            2,
            "{} 回目",
            round + 1
        );
    }
}
