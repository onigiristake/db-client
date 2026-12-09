import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(ROOT, "THIRD_PARTY_LICENSES.txt");
const TEMPLATE_DIR = path.join(ROOT, "scripts", "license-texts");
const CARGO_MANIFEST = path.join(ROOT, "src-tauri", "Cargo.toml");
const DEFAULT_RUST_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
];
const TARGETS_OPTION = "--targets=";
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([._-].*)?$/i;
const TEMPLATE_IDS = ["MIT", "Apache-2.0", "BSD-3-Clause", "MPL-2.0"];
const NO_NOTICE_REQUIRED = new Set(["CC0-1.0", "Unlicense", "0BSD", "MIT-0"]);
const CHOICE_ORDER = [
  "MIT",
  "MIT-0",
  "0BSD",
  "Unlicense",
  "CC0-1.0",
  "Apache-2.0",
  "BSD-3-Clause",
  "BSD-2-Clause",
  "ISC",
  "Zlib",
  "MPL-2.0",
];
const FILE_NAME_HINTS = {
  MIT: /mit(?!-0)/i,
  "MIT-0": /mit-0/i,
  "Apache-2.0": /apache/i,
  "BSD-3-Clause": /bsd/i,
  "BSD-2-Clause": /bsd/i,
  ISC: /isc/i,
  Zlib: /zlib/i,
  Unlicense: /unlicense/i,
  "CC0-1.0": /cc0/i,
  "MPL-2.0": /mpl|mozilla/i,
};
const COPYRIGHT_PLACEHOLDER = "{{copyright}}";
const MAX_COMMAND_OUTPUT = 512 * 1024 * 1024;
const RULE = "=".repeat(78);
const THIN_RULE = "-".repeat(78);

/**
 * コマンドを実行し、標準出力の JSON を返す。`npm ls` は入っていない任意の依存があると 0 以外で終わるが、
 * 一覧は出すので、標準出力に JSON があればそれを使う。
 *
 * @param {string} command コマンド
 * @param {string[]} args 引数
 * @returns {any} 読み取った JSON
 */
function runJson(command, args) {
  try {
    return JSON.parse(
      execFileSync(command, args, {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: MAX_COMMAND_OUTPUT,
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
  } catch (error) {
    if (typeof error?.stdout === "string" && error.stdout.trim().startsWith("{")) {
      return JSON.parse(error.stdout);
    }
    throw error;
  }
}

/**
 * 文字列を文字コードの順で比べる（PC の言語の設定に左右されない並びにするため）。
 *
 * @param {string} a 比べる文字列
 * @param {string} b 比べる文字列
 * @returns {number} a が先なら負、後なら正、同じなら 0
 */
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * フォルダの直下にあるライセンス本文のファイル（LICENSE・COPYING・NOTICE など）を読む。
 *
 * @param {string} dir パッケージのフォルダ
 * @param {string[]} extra 追加で読むファイル（フォルダからの相対パス）
 * @returns {{ name: string; text: string }[]} ファイル名と本文（ファイル名の順）
 */
function readLicenseFiles(dir, extra = []) {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(
    (name) => LICENSE_FILE.test(name) && statSync(path.join(dir, name)).isFile(),
  );
  return [...new Set([...names, ...extra])]
    .sort()
    .filter((name) => existsSync(path.join(dir, name)))
    .map((name) => ({
      name: path.basename(name),
      text: readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n").trim(),
    }))
    .filter((file) => file.text !== "");
}

/**
 * どれかを選べるライセンス（`MIT OR Apache-2.0` など）から、表示に使う 1 つを選ぶ。
 * 本文の短い MIT、表示の義務がないもの、Apache-2.0 の順に選ぶ。
 *
 * @param {string} expression ライセンスの表記
 * @returns {string | null} 選んだライセンス。選べる表記でなければ null
 */
function chosenLicense(expression) {
  const { ids, any } = licenseIds(expression);
  if (!any || ids.length < 2) return null;
  return CHOICE_ORDER.find((id) => ids.includes(id)) ?? null;
}

/**
 * 選んだライセンスに合う本文のファイルだけを残す。ファイル名で見分けられないときは、すべて残す。
 * 表示の義務がないライセンスを選んだときは、本文を残さない。
 *
 * @param {{ name: string; text: string }[]} files ライセンス本文のファイル
 * @param {string | null} chosen 選んだライセンス
 * @returns {string[]} 残す本文
 */
function selectTexts(files, chosen) {
  const hint = chosen ? FILE_NAME_HINTS[chosen] : undefined;
  const matched = hint ? files.filter((file) => hint.test(file.name)) : [];
  if (matched.length > 0) return matched.map((file) => file.text);
  if (chosen && NO_NOTICE_REQUIRED.has(chosen)) return [];
  return files.map((file) => file.text);
}

/**
 * ライセンスの表記（SPDX の式や `MIT/Apache-2.0` のような古い書き方）から、ライセンスの名前を取り出す。
 *
 * @param {string} expression ライセンスの表記
 * @returns {{ ids: string[]; any: boolean }} 名前と、どれか1つを選べる（OR）か
 */
function licenseIds(expression) {
  const ids = expression
    .replace(/[()]/g, " ")
    .split(/\s+(?:OR|AND|WITH)\s+|\//)
    .map((id) => id.trim())
    .filter((id) => id !== "" && !/exception$/i.test(id));
  return { ids, any: !/\bAND\b/.test(expression) };
}

/**
 * 本文ファイルがないパッケージに、ライセンスの表記から標準の本文を当てる。
 * どれかを選べる表記なら、表示の義務がないものを選べればそれを、なければ本文のあるもの（MIT → Apache-2.0 → BSD-3-Clause → MPL-2.0）を 1 つ選ぶ。
 * 著作権者の名前が入る本文には、作者を入れる。表示の義務がないライセンスは本文なしにする。
 *
 * @param {string} expression ライセンスの表記
 * @param {string} copyright 著作権者（作者の名前）
 * @returns {{ texts: string[]; note: string | null }} 本文と、本文を当てられなかったときの理由
 */
function templateTexts(expression, copyright) {
  const { ids, any } = licenseIds(expression);
  if (ids.length > 0 && ids.every((id) => NO_NOTICE_REQUIRED.has(id))) {
    return { texts: [], note: null };
  }
  const choice = chosenLicense(expression);
  if (choice && NO_NOTICE_REQUIRED.has(choice)) return { texts: [], note: null };
  const template = (id) =>
    readFileSync(path.join(TEMPLATE_DIR, `${id}.txt`), "utf8")
      .replaceAll(COPYRIGHT_PLACEHOLDER, copyright)
      .trim();
  if (any) {
    const chosen = TEMPLATE_IDS.find((id) => ids.includes(id));
    if (chosen) return { texts: [template(chosen)], note: null };
  } else if (ids.every((id) => TEMPLATE_IDS.includes(id) || NO_NOTICE_REQUIRED.has(id))) {
    return { texts: ids.filter((id) => !NO_NOTICE_REQUIRED.has(id)).map(template), note: null };
  }
  return { texts: [], note: `ライセンス「${expression}」の本文が見つかりません` };
}

/**
 * npm の作者の欄（文字列か { name }）を名前にする。
 *
 * @param {unknown} author 作者の欄
 * @returns {string} 名前（なければ空文字）
 */
function personName(author) {
  if (typeof author === "string") return author.replace(/\s*[<(].*$/, "").trim();
  if (author && typeof author === "object" && "name" in author) return String(author.name);
  return "";
}

/**
 * npm のリポジトリの欄を URL にする。
 *
 * @param {unknown} repository リポジトリの欄
 * @returns {string} URL（なければ空文字）
 */
function repositoryUrl(repository) {
  const url = typeof repository === "string" ? repository : repository?.url;
  return url
    ? String(url)
        .replace(/^git\+/, "")
        .replace(/\.git$/, "")
    : "";
}

/**
 * アプリに組み込まれる npm パッケージ（開発だけで使うものを除く）を集める。
 *
 * @returns {object[]} パッケージ（名前・版・ライセンス・URL・本文）
 */
function npmPackages() {
  const tree = runJson("npm", ["ls", "--omit=dev", "--all", "--long", "--json"]);
  const found = new Map();
  const walk = (node) => {
    for (const child of Object.values(node.dependencies ?? {})) {
      if (!child.path || !child.version || child.extraneous || found.has(child.path)) continue;
      found.set(child.path, child);
      walk(child);
    }
  };
  walk(tree);
  return [...found.values()].map((child) => {
    const manifest = JSON.parse(readFileSync(path.join(child.path, "package.json"), "utf8"));
    const license =
      typeof manifest.license === "string" ? manifest.license : (manifest.license?.type ?? "");
    const copyright = personName(manifest.author) || `${manifest.name} contributors`;
    return finish({
      ecosystem: "npm",
      name: manifest.name,
      version: manifest.version,
      license,
      url: repositoryUrl(manifest.repository) || manifest.homepage || "",
      files: readLicenseFiles(child.path),
      copyright,
    });
  });
}

/**
 * アプリに組み込まれる Rust の crate を、対象の OS ごとに集める（アプリ本体と開発だけの依存を除く）。
 *
 * @param {string[]} targets 対象の OS（ターゲットの三つ組）
 * @returns {object[]} crate（名前・版・ライセンス・URL・本文）
 */
function rustCrates(targets) {
  const metadata = runJson("cargo", [
    "metadata",
    "--format-version",
    "1",
    "--locked",
    "--manifest-path",
    CARGO_MANIFEST,
    ...targets.flatMap((target) => ["--filter-platform", target]),
  ]);
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const reached = new Set();
  const visit = (id) => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (dep.dep_kinds.some((kind) => kind.kind !== "dev")) visit(dep.pkg);
    }
  };
  visit(metadata.resolve.root);
  return [...reached]
    .map((id) => packages.get(id))
    .filter((pkg) => pkg && pkg.source !== null)
    .map((pkg) => {
      const dir = path.dirname(pkg.manifest_path);
      const authors = pkg.authors.map(personName).filter(Boolean).join(", ");
      return finish({
        ecosystem: "Rust",
        name: pkg.name,
        version: pkg.version,
        license: pkg.license ?? (pkg.license_file ? "ファイルを参照" : ""),
        url: pkg.repository ?? pkg.homepage ?? "",
        files: readLicenseFiles(dir, pkg.license_file ? [pkg.license_file] : []),
        copyright: authors || `${pkg.name} contributors`,
      });
    });
}

/**
 * 選べるライセンスなら 1 つを選んで本文を絞り、本文ファイルがないパッケージには標準の本文を当てて、出力用の形にそろえる。
 *
 * @param {object} pkg パッケージ（`files` はライセンス本文のファイル）
 * @returns {object} 本文・選んだライセンス・警告を足したパッケージ
 */
function finish(pkg) {
  const { files, ...rest } = pkg;
  const chosen = chosenLicense(pkg.license);
  if (files.length > 0) {
    return { ...rest, texts: selectTexts(files, chosen), chosen, standard: false, warning: null };
  }
  const { texts, note } = templateTexts(pkg.license, pkg.copyright);
  return { ...rest, texts, chosen, standard: texts.length > 0, warning: note };
}

/**
 * パッケージを、本文が同じものごとにまとめて、一覧の文字列にする。
 *
 * @param {object[]} packages パッケージ
 * @param {string[]} targets 対象の OS
 * @returns {string} 一覧
 */
function render(packages, targets) {
  const groups = new Map();
  for (const pkg of packages) {
    const key = pkg.texts.join("\n\f\n");
    groups.set(key, [...(groups.get(key) ?? []), pkg]);
  }
  const byName = (a, b) =>
    compareText(a.ecosystem, b.ecosystem) ||
    compareText(a.name, b.name) ||
    compareText(a.version, b.version);
  const sorted = [...groups.entries()]
    .map(([key, members]) => [key, members.sort(byName)])
    .sort((a, b) => byName(a[1][0], b[1][0]));
  const npmCount = packages.filter((pkg) => pkg.ecosystem === "npm").length;
  const rustCount = packages.length - npmCount;
  const lines = [
    "DB Client が使用しているサードパーティのソフトウェアと、そのライセンス",
    "",
    "このファイルは `npm run licenses`（scripts/generate-licenses.mjs）で生成しています。手で編集しないでください。",
    `対象: アプリに組み込まれる npm パッケージ ${npmCount} 個と Rust の crate ${rustCount} 個（${targets.join("・")}）`,
    "複数のライセンスから選べるもの（MIT OR Apache-2.0 など）は、MIT（なければ表示の義務がないもの、その次に Apache-2.0）を選び、その本文を載せています。",
    "本文ファイルがないパッケージには、ライセンスの表記に合う標準の本文を、作者を著作権者として添えています。",
    "",
  ];
  for (const [, members] of sorted) {
    lines.push(RULE);
    for (const pkg of members) {
      const parts = [
        `${pkg.ecosystem}: ${pkg.name} ${pkg.version}`,
        pkg.license || "ライセンス不明",
      ];
      if (pkg.chosen) parts.push(`${pkg.chosen} を選択`);
      if (pkg.url) parts.push(pkg.url);
      if (pkg.standard) parts.push("標準の本文");
      lines.push(parts.join(" | "));
    }
    lines.push(THIN_RULE);
    const texts = members[0].texts;
    lines.push(
      texts.length > 0 ? texts.join(`\n\n${THIN_RULE}\n\n`) : "（本文の表示は不要なライセンス）",
    );
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * コマンドラインの `--targets=a,b` を読む。指定がなければ macOS と Windows のすべてにする。
 *
 * @returns {string[]} 対象の OS
 */
function parseTargets() {
  const option = process.argv.find((arg) => arg.startsWith(TARGETS_OPTION));
  if (!option) return DEFAULT_RUST_TARGETS;
  return option
    .slice(TARGETS_OPTION.length)
    .split(",")
    .map((target) => target.trim())
    .filter(Boolean);
}

const targets = parseTargets();
const packages = [...npmPackages(), ...rustCrates(targets)];
for (const pkg of packages.filter((item) => item.warning)) {
  console.warn(`警告: ${pkg.ecosystem} ${pkg.name} ${pkg.version}: ${pkg.warning}`);
}
writeFileSync(OUTPUT, render(packages, targets));
console.log(
  `${path.relative(ROOT, OUTPUT)} に ${packages.length} 個のパッケージを書きました（標準の本文を当てたもの ${
    packages.filter((pkg) => pkg.standard).length
  } 個、警告 ${packages.filter((pkg) => pkg.warning).length} 個）`,
);
