import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_CLI = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const FLAG_SEPARATOR = "\x1f";
const HOME_ALIAS = "~";

/**
 * 今の環境の rustc のフラグを、cargo と同じ優先順（CARGO_ENCODED_RUSTFLAGS → RUSTFLAGS）で読む。
 *
 * @param {NodeJS.ProcessEnv} env 環境変数
 * @returns {string[]} フラグの並び
 */
function currentRustFlags(env) {
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined) {
    return env.CARGO_ENCODED_RUSTFLAGS === ""
      ? []
      : env.CARGO_ENCODED_RUSTFLAGS.split(FLAG_SEPARATOR);
  }
  return (env.RUSTFLAGS ?? "").split(/\s+/).filter((flag) => flag.length > 0);
}

/**
 * ホームのパスを `~` に置き換えるフラグを足した環境変数を作る。空白を含むパスでも崩れないよう、
 * CARGO_ENCODED_RUSTFLAGS（区切りは 0x1F）で渡す。
 *
 * @param {NodeJS.ProcessEnv} env 元の環境変数
 * @param {string} home ホームのパス
 * @returns {NodeJS.ProcessEnv} tauri build に渡す環境変数
 */
function releaseEnv(env, home) {
  const flags = [...currentRustFlags(env), `--remap-path-prefix=${home}=${HOME_ALIAS}`];
  return { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join(FLAG_SEPARATOR) };
}

const home = os.homedir();
if (!home) {
  console.error("ホームのパスがわからないため、ビルドを止めました");
  process.exit(1);
}

const result = spawnSync(process.execPath, [TAURI_CLI, "build", ...process.argv.slice(2)], {
  cwd: ROOT,
  env: releaseEnv(process.env, home),
  stdio: "inherit",
});
if (result.error) {
  console.error(`tauri build を起動できませんでした: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
