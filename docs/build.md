# ビルドとテスト

開発の準備とよく使うコマンドは [README](../README.md) にあります。

## アイコンを作り直す

`npm run tauri icon src-tauri/icons/app-icon.svg` で作り直す。元の絵は `app-icon.svg`。文字に macOS の Helvetica Neue を使うので macOS で実行する。一緒にできる `64x64.png`・`android`・`ios` は使わないので消す。

## 配布用のビルド

- 配るインストーラは `npm run release` で作る。`tauri build` に、ビルドした PC のホームのパスを `~` に置き換える rustc のフラグ（`--remap-path-prefix`）を足して実行する
- Rust はエラー時に表示するため依存のソースのパス（`~/.cargo/registry/...`）をバイナリに入れる。`npm run tauri build` で作ると、そこにホームのパス（PC のユーザー名）が残る
- `tauri build` の引数は `npm run release -- --bundles dmg` のように `--` の後ろに書く
- 既に `RUSTFLAGS`・`CARGO_ENCODED_RUSTFLAGS` を設定していれば、そのフラグに足して渡す。Cargo の設定ファイルの rustflags（`build.rustflags` など）は使われなくなる
- 初めて `npm run release` を実行したときは、依存も含めてすべてビルドし直す（フラグごとに別に保存されるので、2 回目以降は変わったところだけ）

## Windows でのビルドと導入

### ビルド

- Windows 上で `npm run release` を実行する。MSI を作る WiX は Windows でしか動かないため、macOS からは作れない
- できるもの: `src-tauri/target/release/bundle/` の下の `nsis/`（`-setup.exe`）と `msi/`（`.msi`）。正確な場所はビルドの最後に表示される
- WiX・NSIS が PC になければ、初回のビルドで Tauri が取得する（ネットワークを使う）
- MSI の作成で `failed to run light.exe` が出たら、Windows のオプション機能の VBSCRIPT を有効にする（必要なら再起動する）
- WebView2 は Windows 10 1803 以降なら入っている

### 導入

- 配るのは `-setup.exe`（NSIS）か `.msi` のどちらか一方。`-setup.exe` は管理者権限なしで、今のユーザーの `%LOCALAPPDATA%` の下に入る（Tauri の既定）
- コード署名をしていないため、受け取ったインストーラを開くと SmartScreen の「Windows によって PC が保護されました」が出ることがある。「詳細情報」→「実行」で進む
- WebView2 が入っていない PC では、インストーラが WebView2 を取得して入れる（ネットワークを使う）
- 新しい版は、前と同じ形式のインストーラを実行して入れる（自動更新はない）
- 使い方は macOS と同じ。キーは [キーボード操作](features.md#キーボード操作) の Windows の列を見る

### アンインストール

- Windows の設定の「インストールされているアプリ」（Windows 10 は「アプリと機能」）から DB Client をアンインストールする
- 資格情報マネージャーの項目（`io.github.onigiristake.dbclient`）はアンインストールでは消えない。これと [データの保存先](data.md) のフォルダが残っていれば、不要なら手で削除する

## 多段 SSH と MySQL/MariaDB の結合テスト（Docker）

`dev/docker-compose.yml` で、踏み台 SSH 2 台・MySQL 8.4・MariaDB 11.4 を起動します。DB へは 2 台目の踏み台からしか届かないネットワーク構成です。ポートはすべて `127.0.0.1` だけに開きます。パスワードはファイルに書かず、環境変数で渡します。

```sh
export DBCLIENT_IT_PASSWORD='（テスト用の任意の値）'
docker compose -f dev/docker-compose.yml up -d --build
cd src-tauri && DBCLIENT_IT=1 cargo test --test integration
docker compose -f dev/docker-compose.yml down
```
