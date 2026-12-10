# SSH・エクスポートの仕様

## SSH

- 認証: ssh-agent（macOS は `SSH_AUTH_SOCK`、Windows は OpenSSH の名前付きパイプか Pageant）、鍵ファイル（暗号化された鍵はパスフレーズを尋ねる）、パスワード、キーボードインタラクティブ
- ホスト鍵: `~/.ssh/known_hosts` などで照合し、未登録なら指紋を見せて確認する。承認した鍵はアプリ専用の known_hosts に保存し、`~/.ssh` は書き換えない。鍵が一致しない、または `@revoked` の場合は接続しない
- `~/.ssh/config` の Host: 接続設定の SSH で踏み台の認証方式を「ssh config に従う」にし、ホストに Host 名を入力する（一覧からは選ばない）。ポート・ユーザー・鍵は `~/.ssh/config` から読む。`~/.ssh/config` は接続テスト・接続のときにだけ読み、編集中は読まない。Host 名の誤りや `~/.ssh/config` の書き方の誤りは、接続テスト・接続のときにエラーになる（`~/.ssh/config` にない Host 名は、OpenSSH と同じくそのままホスト名として接続する）
- `~/.ssh/config` で対応する項目: Host（`*` `?` `!`）、Include、HostName、User、Port、IdentityFile（`%h` などのトークン）、IdentitiesOnly、IdentityAgent、ProxyJump、UserKnownHostsFile、ServerAliveInterval、ConnectTimeout
- 対応しない項目: Match（読み飛ばし、接続のときにログへ警告を残す）、ProxyCommand（使うとエラー）、証明書認証

## エクスポート

- 既定のファイル名: テーブルは `接続名_テーブル名_日時`、クエリ結果は `接続名_query_日時`、DB 単位は `接続名_日時`（1 つだけ選んだときは `接続名_テーブル名_日時`）。日時は PC の現地時刻の `YYYYMMDDHHmmss`。ファイル名に使えない文字は `_` にする
- DB 単位: サイドバー上部の「…」→「データベースをエクスポート…」（今の DB が対象）。対象のテーブル・ビューを選べる。書き出し中は進み具合を表示し、中止できる（中止・失敗した場合は既存のファイルを残す）
- 複数のテーブル: スキーマツリーでテーブルを 2 つ以上選び、選んだテーブルを右クリック →「選択した N 個をエクスポート…」。DB 単位と同じダイアログを、選んだテーブル・ビューにだけチェックを入れた状態で開く
- SQL: テーブル → ビューの順に書く。構造（CREATE 文）と DROP TABLE / VIEW IF EXISTS は選べる。MySQL / MariaDB は外部キーの検査を止めて書き、ビュー定義の `DEFINER` は除く。SQLite は全体を 1 つのトランザクションにまとめる
- JSON: `{"database": ..., "tables": {名前: [行…]}, "views": {名前: [行…]}}` の 1 ファイル
- CSV: テーブル・ビューごとの CSV（UTF-8・BOM 付き）を 1 つの ZIP にまとめる
- 生成列: 除くかを選べる。既定は SQL が「除く」、CSV・JSON が「含める」（生成列には INSERT できないため、SQL で含めると流し込むときにエラーになる）。テーブル単位のエクスポートも同じ
- 一貫性: MySQL / MariaDB はエディタとは別の接続で、一貫したスナップショットの読み取り専用トランザクションを使う（InnoDB のテーブルが対象）。SQLite はエディタ用の接続で、読み取りのトランザクションの中で書き出す
- 含めないもの（SQL・JSON・CSV）: MySQL / MariaDB のトリガー・プロシージャ・関数。SQLite の `sqlite_sequence`（AUTOINCREMENT の採番は既存の最大値から続く）。SQLite の仮想テーブル（FTS など）は正しく復元できない

### Dump（mysqldump）

- PC に入っている mysqldump で、DB 単位・選択した複数のテーブル・テーブル単位を 1 つの SQL ファイルに書き出す。MySQL / MariaDB の接続だけで使える
- mysqldump はアプリに同梱しない。設定の「mysqldump の場所」で、MySQL の `mysqldump` か MariaDB の `mariadb-dump` を指定する（ファイル名がこのどちらかのものだけ実行する）。「確認」で版を表示する
- 接続先は開いている接続と同じ。SSH 経由のときは、アプリが 127.0.0.1 に開いているトンネルを通る。パスワードはコマンドの引数に載せず、本人だけが読める一時ファイル（`--defaults-file`）で渡し、終わったら消す。このため `~/.my.cnf` などの設定ファイルは読まない（MySQL の `.mylogin.cnf` の `[client]` にパスワードがあると、そちらが優先されて認証に失敗することがある）
- SSL: 「使わない」「使う（証明書を検証しない）」の接続は同じ条件で接続する。「使う（証明書を検証）」の接続では使えない（mysqldump に CA 証明書を渡す必要があり、SSH 経由ではホスト名も照合できないため）
- 選べるもの: 構造（CREATE 文）・DROP TABLE IF EXISTS・トリガー・ルーチン（プロシージャ・関数）とイベント（DB 単位のみ）。構造を含めないときはビューを書き出さない
- 自動で付ける引数: `--single-transaction`・`--default-character-set=utf8mb4`・`--hex-blob`。MySQL の mysqldump では `--set-gtid-purged=OFF`・`--no-tablespaces`、8.0 以降は `--column-statistics=0` も付ける
- 追加の引数: `--名前=値` の形で、空白で区切って書ける（引用符で空白を含められる）。短い形（`-u` など）・DB 名などの位置の引数・接続先・認証・SSL・出力先・設定ファイルにかかわる引数（`--host`・`--password`・`--ssl-mode`・`--result-file`・`--defaults-file` など。省略形や `--skip-` などを付けた形も）は使えない
- 書き出し中は進み具合（出力のコメント行から読み取る）を表示し、中止できる。中止・失敗した場合は既存のファイルを残し、失敗したときは mysqldump のエラー出力を表示する。`--skip-comments`・`--compact` を付けると進み具合は進まない
