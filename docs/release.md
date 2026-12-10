# リリースの手順

CI はないので、手で macOS 版と Windows 版を作って配る。`npm run release` の中身は [配布用のビルド](build.md#配布用のビルド) にある。

以下の `X.Y.Z` は出す版（例: `0.1.0`）に置き換える。

## 1. テストと検査を通す（Mac）

- `git status` に何も出ず、`main` が出したいコミットになっていることを確かめる
- [README のコマンド](../README.md#コマンド) のテスト・検査 4 つと、`npm run format:check` を通す
- SSH や DB まわりを変えたときは、[結合テスト（Docker）](build.md) も流す
- 依存を変えたときは `npm run licenses` を実行してコミットする

## 2. 版をそろえる

- `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` の 3 か所と、`package-lock.json`・`src-tauri/Cargo.lock` の自分（`db-client`）の項目を同じ値にしてコミットする
- インストーラのファイル名と Windows での版の比較には `tauri.conf.json` の値が使われる。前に配った版より大きくする（小さいと古い版として扱われる）

## 3. push してタグを付ける

```sh
git push origin main
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

タグを付けておくと、配ったインストーラがどのコミットから作ったものか、あとで追える。

## 4. macOS 版を作る（Mac）

```sh
npm run release
```

- dmg の見た目を整えるために AppleScript で Finder を操作し、これに失敗すると dmg を作れない（`Failed running AppleScript`）。Finder を操作できる、自分のターミナルで実行する
- 途中で `npm run build`（tsc と vite）も走る
- できるもの: `src-tauri/target/release/bundle/dmg/DB Client_X.Y.Z_aarch64.dmg`
- Apple シリコンの Mac で作ると Apple シリコン用だけになる。Intel Mac 用も要るなら、`rustup target add x86_64-apple-darwin` のあとに `npm run release -- --target universal-apple-darwin` で作る。できるものは `src-tauri/target/universal-apple-darwin/release/bundle/` の下に置かれる（試していない）

## 5. Windows 版を作る（Windows の PC）

README の「開発の準備」を済ませた PC で実行する。依存は `npm ci` で lock ファイルどおりに入れる。

```sh
git fetch --tags
git checkout vX.Y.Z
npm ci
npm run release
```

- できるもの: `src-tauri\target\release\bundle\` の下の `nsis\`（`-setup.exe`）と `msi\`（`.msi`）。正確な場所はビルドの最後に表示される
- 配るのはどちらか一方。必要なもの・つまずきやすい点は [ビルドとテスト](build.md) の「Windows でのビルドと導入」にある

## 6. できたものを自分で入れて確かめる

- `src-tauri/target/release/bundle/` には前に作った版のファイルも残るので、ファイル名の版が `X.Y.Z` のものを使う
- インストーラで入れて、起動・接続・クエリの実行を試す
- コード署名・公証をしていないので、開くときに警告が出る
  - Windows の SmartScreen の進め方は [ビルドとテスト](build.md) の「導入」にある
  - macOS で警告を越えて開く方法は確かめていない。ダウンロードした dmg を別の Mac で一度開いて確かめる

## 7. 配る

- GitHub の Releases を使う場合: リポジトリの Releases で「Draft a new release」を押し、タグ `vX.Y.Z` を選んで、dmg と `-setup.exe`（または `.msi`）を添付して公開する
- 変更点は `git log --oneline 前のタグ..vX.Y.Z` で拾う（初回はすべてのコミット）
