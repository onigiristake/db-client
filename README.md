# DB Client

MySQL・MariaDB・SQLite に接続するデスクトップの DB クライアントです。Tauri 2（Rust）と React で作っています。対象 OS は macOS 13 以降と Windows 10（1803 以降）/ 11 です。

## できること

- 接続先を登録してグループに分け、複数を同時に開く
- 多段 SSH（`~/.ssh/config` の Host と ProxyJump をそのまま使える）
- 接続ごとの色と、使える機能を制限するプロファイル（読み取り専用など）
- スキーマツリー、SQL エディタ（補完・整形）、結果グリッド
- テーブルデータとクエリ結果の閲覧・編集
- CSV / JSON / SQL へのエクスポート（テーブル・クエリ結果・DB 単位）と、PC の mysqldump での書き出し
- 実行履歴と保存クエリ

PostgreSQL など他の DB、インポート、GUI でのテーブル定義の変更、自動更新には対応しません。

## 開発の準備

1. Rust を入れる（rustup）: <https://rustup.rs/>
2. Node 24 をこのプロジェクトで使う（Volta の場合。Node の既定は変えない）

   ```sh
   volta fetch node@24
   volta pin node@24
   ```

3. 依存を入れる: `npm install`
4. Windows では「Desktop development with C++」（Visual Studio Build Tools）が必要です。Rust は MSVC 版を使います（`rustup default stable-msvc`）。

## コマンド

| 目的                     | コマンド                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 開発用に起動             | `npm run tauri dev`                                                                                                                                 |
| インストーラを作る       | `npm run release`（Windows 用は Windows 上で実行）                                                                                                  |
| ライセンス表記を作り直す | `npm run licenses`（依存を足す・更新したら実行し、できた `THIRD_PARTY_LICENSES.txt` もコミットする。Windows 用の crate の取得にネットワークを使う） |
| フロントの単体テスト     | `npm test`                                                                                                                                          |
| フロントの型検査・lint   | `npm run typecheck && npm run lint`                                                                                                                 |
| Rust の単体テスト        | `cd src-tauri && cargo test`                                                                                                                        |
| Rust の静的検査          | `cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo fmt --check`                                                                    |

## ドキュメント

| ファイル                                 | 内容                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| [機能と操作](docs/features.md)           | できることの詳細・キーボード操作・対応しないこと               |
| [ビルドとテスト](docs/build.md)          | 配布用のビルド・Windows でのビルドと導入・結合テスト・アイコン |
| [リリースの手順](docs/release.md)        | 検査・版・タグ・macOS 版と Windows 版の作成・配布              |
| [SSH・エクスポートの仕様](docs/specs.md) | SSH・エクスポート・Dump（mysqldump）                           |
| [データの保存先](docs/data.md)           | 設定・パスワード・ログの場所                                   |

## macOS


### 入れ方

1. dmg を開き、`DB Client` を「アプリケーション」フォルダへドラッグします。
2. コード署名・公証をしていないため、初めて開くときに macOS に止められます。表示に応じて次のどちらかで開いてください。
   - 「開発元を確認できない」などと表示されたとき: 「システム設定」→「プライバシーとセキュリティ」を開き、下のほうにある DB Client の「このまま開く」を押します。
   - 「壊れているため開けません」と表示されたとき: ターミナルで次を実行してから開き直します。

     ```sh
     xattr -dr com.apple.quarantine "/Applications/DB Client.app"
     ```

## ライセンス

MIT
