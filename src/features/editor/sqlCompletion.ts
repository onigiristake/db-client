import type { Completion, CompletionSource } from "@codemirror/autocomplete";
import { SQLite, type SQLConfig, type SQLDialect } from "@codemirror/lang-sql";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];
type Expect = "none" | "table" | "alias" | "aliasAfterAs";
type CursorPosition = "table" | "alias" | "other";
type AliasStyle = "plain" | "as" | "none";

interface StatementScan {
  tables: string[];
  updateAliases: Map<string, string>;
  position: CursorPosition;
  aliasStyle: AliasStyle;
}

const TABLE_KEYWORDS = new Set(["from", "join", "update", "into"]);
const NON_TABLE_UPDATE_PREFIXES = new Set(["key", "on"]);
const UPDATE_MODIFIERS = new Set([
  "low_priority",
  "ignore",
  "or",
  "replace",
  "abort",
  "fail",
  "rollback",
]);
const IDENTIFIER_NODES = new Set(["Identifier", "QuotedIdentifier"]);
const TABLE_NAME_NODES = new Set([...IDENTIFIER_NODES, "CompositeIdentifier", "Builtin", "Type"]);
const ALIAS_AFTER_AS_NODES = new Set([...IDENTIFIER_NODES, "Keyword", "Builtin", "Type"]);
const SKIPPED_NODES = new Set(["String", "LineComment", "BlockComment", "QuotedIdentifier"]);
const QUOTED_NAME = /^[`'"[](.*)[`'"\]]$/s;
const PLAIN_IDENTIFIER = /^[a-z_][a-z_\d]*$/;
const WORD = /\w*/;
const VALID_WORD = /^\w*$/;
const COLUMN_BOOST = 1;

/**
 * テーブル名の頭文字を返す。`_` で区切った各部分の 1 文字目をつないで小文字にする。
 *
 * @param name テーブル名
 * @returns 頭文字（例: `product_stock_changes` は `psc`）
 */
export function tableInitials(name: string): string {
  return name
    .split("_")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0))
    .join("")
    .toLowerCase();
}

/**
 * テーブル名の後ろに別名をどう書けるかを返す。INSERT・REPLACE の INTO の後ろは別名を書けない。
 * SQLite の UPDATE と DELETE FROM の後ろは `AS` が必要。
 *
 * @param keyword テーブルの前のキーワード（小文字）
 * @param previousKeyword その前のキーワード（小文字）
 * @param strictAlias UPDATE・DELETE の別名に `AS` が必要な方言か
 * @returns 別名の書き方
 */
function aliasStyleFor(keyword: string, previousKeyword: string, strictAlias: boolean): AliasStyle {
  if (keyword === "into") return "none";
  const updateOrDelete =
    keyword === "update" || (keyword === "from" && previousKeyword === "delete");
  return strictAlias && updateOrDelete ? "as" : "plain";
}

/**
 * lang-sql の補完に渡すスキーマを作る。DB 名があれば、テーブルをその DB の下に入れて既定の DB にする。
 * `db.table` と書いたテーブルや、それに付けた別名（`FROM db.table t` の `t.`）でも列を出せるようにするため。
 * 既定の DB にしておくので、DB 名を書かない `table.` や `FROM table t` の `t.` も今までどおり列を出せる。
 *
 * @param schema テーブル名から列名の一覧への対応
 * @param database スキーマを取得した DB 名（なければ null）
 * @returns lang-sql の設定のうちスキーマと既定の DB
 */
export function languageSchema(
  schema: Record<string, string[]>,
  database: string | null,
): Pick<SQLConfig, "schema" | "defaultSchema"> {
  return database ? { schema: { [database]: schema }, defaultSchema: database } : { schema };
}

/**
 * 識別子のノードから名前を返す。引用符で囲まれていれば外す。
 *
 * @param state エディタの状態
 * @param node 識別子のノード
 * @returns 名前
 */
function identifierName(state: EditorState, node: SyntaxNode): string {
  const text = state.sliceDoc(node.from, node.to);
  const quoted = QUOTED_NAME.exec(text);
  return quoted ? quoted[1]! : text;
}

/**
 * テーブル名として書かれたノードから名前を返す。`db.table` の形なら最後の部分を返す。
 *
 * @param state エディタの状態
 * @param node テーブル名のノード
 * @returns テーブル名（名前の部分がなければ null）
 */
function tableNameOf(state: EditorState, node: SyntaxNode): string | null {
  if (node.name !== "CompositeIdentifier") return identifierName(state, node);
  let last: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (IDENTIFIER_NODES.has(child.name)) last = child;
  }
  return last ? identifierName(state, last) : null;
}

/**
 * `.` の前に書かれた修飾の名前を返す。`db.alias.` のような 2 段以上の修飾や、識別子ではないものの後なら null を返す。
 *
 * @param state エディタの状態
 * @param dotPos `.` の位置
 * @returns 修飾の名前（読めなければ null）
 */
function qualifierBefore(state: EditorState, dotPos: number): string | null {
  const node = syntaxTree(state).resolveInner(dotPos, -1);
  if (!IDENTIFIER_NODES.has(node.name) || node.prevSibling?.name === ".") return null;
  return identifierName(state, node);
}

/**
 * カーソルのある文のノードを返す。文末の空白にカーソルがあるときは、`;` で閉じていない直前の文を返す。
 *
 * @param state エディタの状態
 * @param pos カーソルの位置
 * @returns 文のノード（文の外なら null）
 */
function statementAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (node.name !== "Statement") continue;
    const last = node.lastChild;
    return last?.name === ";" && pos >= last.to ? null : node;
  }
  const before = tree.topNode.childBefore(pos);
  return before?.name === "Statement" && before.lastChild?.name !== ";" ? before : null;
}

/**
 * 文を読み、FROM・JOIN・UPDATE・INTO に書かれたテーブル（サブクエリの中も含む）と、UPDATE のテーブル指定
 * （UPDATE から SET まで）でテーブルに付けた別名、打っている語の位置の種類、テーブルの位置ならそこでの別名の書き方を求める。
 * 括弧の中は括弧ごとに読む。テーブル名は schema にあるものだけを、schema の名前に直して集める。
 * FROM と UPDATE の後ろは `,` で区切った次もテーブルとして読み、UPDATE の直後の修飾語（IGNORE・OR REPLACE など）は読み飛ばす。
 *
 * @param state エディタの状態
 * @param statement 文のノード
 * @param wordFrom 打っている語の開始位置
 * @param resolveTable 書かれた名前から schema のテーブル名を求める処理（なければ undefined）
 * @param strictAlias UPDATE・DELETE の別名に `AS` が必要な方言か
 * @returns 文中のテーブルと、UPDATE の別名から schema のテーブル名への対応と、打っている語の位置の種類と、別名の書き方
 */
function scanStatement(
  state: EditorState,
  statement: SyntaxNode,
  wordFrom: number,
  resolveTable: (name: string) => string | undefined,
  strictAlias: boolean,
): StatementScan {
  const tables = new Set<string>();
  const updateAliases = new Map<string, string>();
  let position: CursorPosition | null = null;
  let aliasStyle: AliasStyle = "plain";

  /**
   * 次に来るものの予想から、位置の種類を返す。
   *
   * @param expect 次に来るものの予想
   * @returns 位置の種類
   */
  const positionOf = (expect: Expect): CursorPosition =>
    expect === "table" ? "table" : expect === "none" ? "other" : "alias";

  /**
   * 打っている語の位置の種類と、そこでの別名の書き方を記録する。
   *
   * @param expect 次に来るものの予想
   * @param style 直前のテーブルのキーワードから決まる別名の書き方
   */
  const capture = (expect: Expect, style: AliasStyle) => {
    position = positionOf(expect);
    aliasStyle = style;
  };

  /**
   * 文または括弧の中を 1 段読む。
   *
   * @param parent 文または括弧のノード
   */
  const scanLevel = (parent: SyntaxNode) => {
    let expect: Expect = "none";
    let inTableList = false;
    let inUpdateTargets = false;
    let aliasTarget: string | undefined;
    let previousKeyword = "";
    let tableAliasStyle: AliasStyle = "plain";

    /**
     * UPDATE のテーブル指定の中なら、直前のテーブルに付けた別名を記録する。
     *
     * @param node 別名のノード
     */
    const recordAlias = (node: SyntaxNode) => {
      if (inUpdateTargets && aliasTarget !== undefined) {
        updateAliases.set(identifierName(state, node), aliasTarget);
      }
    };

    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (position === null && node.from >= wordFrom) capture(expect, tableAliasStyle);
      if (node.type.isError) continue;
      if (node.name === "Parens") {
        const derivedTable: boolean = expect === "table";
        scanLevel(node);
        expect = derivedTable ? "alias" : "none";
        aliasTarget = undefined;
        continue;
      }
      const text = state.sliceDoc(node.from, node.to);
      const keyword = node.name === "Keyword" ? text.toLowerCase() : "";
      if (expect === "table" && inUpdateTargets && UPDATE_MODIFIERS.has(keyword)) {
        previousKeyword = keyword;
        continue;
      }
      if (expect === "table") {
        const named = TABLE_NAME_NODES.has(node.name) ? tableNameOf(state, node) : null;
        const table =
          named !== null ? resolveTable(named) : keyword ? resolveTable(text) : undefined;
        if (named !== null || table !== undefined) {
          if (table !== undefined) tables.add(table);
          aliasTarget = table;
          expect = "alias";
          continue;
        }
      }
      if (expect === "aliasAfterAs" && ALIAS_AFTER_AS_NODES.has(node.name)) {
        recordAlias(node);
        expect = "none";
        continue;
      }
      if (expect === "alias" && IDENTIFIER_NODES.has(node.name)) {
        recordAlias(node);
        expect = "none";
        continue;
      }
      if (keyword) {
        const introducesTable =
          TABLE_KEYWORDS.has(keyword) &&
          !(keyword === "update" && NON_TABLE_UPDATE_PREFIXES.has(previousKeyword));
        if (introducesTable) {
          expect = "table";
          inTableList = keyword === "from" || keyword === "update";
          if (keyword === "update") inUpdateTargets = true;
          tableAliasStyle = aliasStyleFor(keyword, previousKeyword, strictAlias);
        } else if (keyword === "as" && expect === "alias") {
          expect = "aliasAfterAs";
        } else {
          expect = "none";
          inTableList = false;
          if (keyword === "set") inUpdateTargets = false;
        }
        previousKeyword = keyword;
        continue;
      }
      expect = text === "," && inTableList ? "table" : "none";
    }
    if (position === null && parent.lastChild?.name !== ")") capture(expect, tableAliasStyle);
  };

  scanLevel(statement);
  return { tables: [...tables], updateAliases, position: position ?? "other", aliasStyle };
}

/**
 * schema を使った補完ソースを作る。lang-sql の補完に次の 3 つを足す。
 * - FROM・JOIN・UPDATE の位置で打った語がテーブル名の頭文字と一致したら、`テーブル名 打った語` を別名付きの候補として先頭に出す
 *   （SQLite の UPDATE・DELETE FROM では `テーブル名 AS 打った語`。別名を書けない INTO の後ろでは出さない）。
 * - 修飾なしの列の位置では、文中の FROM・JOIN・UPDATE・INTO に書かれたテーブルの列名を出す（テーブルが書かれていなければ出さない）。
 * - UPDATE のテーブル指定で付けた別名の後の `.` では、そのテーブルの列名を出す（lang-sql は FROM の後ろの別名しか読まないため）。
 *   それ以外の `.` の後は lang-sql に任せる。
 *
 * @param dialect SQL の方言（識別子を囲む引用符に使う）
 * @param schema テーブル名から列名の一覧への対応
 * @returns 補完ソース
 */
export function sqlCompletionSource(
  dialect: SQLDialect,
  schema: Record<string, string[]>,
): CompletionSource {
  const tablesByLowerName = new Map<string, string>();
  const tablesByInitials = new Map<string, string[]>();
  for (const table of Object.keys(schema)) {
    const lower = table.toLowerCase();
    if (!tablesByLowerName.has(lower)) tablesByLowerName.set(lower, table);
    const initials = tableInitials(table);
    if (!initials) continue;
    const sameInitials = tablesByInitials.get(initials);
    if (sameInitials) sameInitials.push(table);
    else tablesByInitials.set(initials, [table]);
  }
  const strictAlias = dialect === SQLite;
  const openingQuote = dialect.spec.identifierQuotes?.[0] ?? '"';
  const closingQuote = openingQuote === "[" ? "]" : openingQuote;
  const plainIdentifier = new RegExp(
    PLAIN_IDENTIFIER.source,
    dialect.spec.caseInsensitiveIdentifiers ? "i" : "",
  );

  /**
   * 書かれた名前から schema のテーブル名を求める。完全一致がなければ大文字小文字を無視して探す。
   *
   * @param name 書かれた名前
   * @returns schema のテーブル名（なければ undefined）
   */
  const resolveTable = (name: string) =>
    Object.hasOwn(schema, name) ? name : tablesByLowerName.get(name.toLowerCase());

  /**
   * 識別子を、必要なら方言の引用符で囲んで返す。
   *
   * @param name 識別子
   * @returns SQL に書く形
   */
  const quoteIdentifier = (name: string) =>
    plainIdentifier.test(name)
      ? name
      : openingQuote + name.replaceAll(closingQuote, closingQuote + closingQuote) + closingQuote;

  /**
   * テーブルの列を補完の候補にする。
   *
   * @param table schema のテーブル名
   * @returns 列の候補
   */
  const columnOptions = (table: string) =>
    (schema[table] ?? []).map((column): Completion => ({
      label: column,
      apply: plainIdentifier.test(column) ? undefined : quoteIdentifier(column),
      type: "property",
      detail: table,
      boost: COLUMN_BOOST,
    }));

  return (context) => {
    const word = context.matchBefore(WORD);
    const typed = word?.text ?? "";
    const wordFrom = word?.from ?? context.pos;
    const qualified = wordFrom > 0 && context.state.sliceDoc(wordFrom - 1, wordFrom) === ".";
    if (!typed && !context.explicit && !qualified) return null;
    const qualifier = qualified ? qualifierBefore(context.state, wordFrom - 1) : null;
    if (qualified && qualifier === null) return null;
    if (SKIPPED_NODES.has(syntaxTree(context.state).resolveInner(context.pos, -1).name)) {
      return null;
    }
    const statement = statementAt(context.state, context.pos);
    if (!statement) return null;
    const { tables, updateAliases, position, aliasStyle } = scanStatement(
      context.state,
      statement,
      wordFrom,
      resolveTable,
      strictAlias,
    );

    if (qualifier !== null) {
      const table = updateAliases.get(qualifier);
      if (table === undefined) return null;
      return { from: wordFrom, options: columnOptions(table), validFor: VALID_WORD };
    }
    if (position === "table") {
      const matched = typed ? tablesByInitials.get(typed.toLowerCase()) : undefined;
      if (!matched || aliasStyle === "none") return null;
      const separator = aliasStyle === "as" ? " AS " : " ";
      return {
        from: wordFrom,
        filter: false,
        options: matched.map((table): Completion => ({
          label: `${table}${separator}${typed}`,
          apply: `${quoteIdentifier(table)}${separator}${typed}`,
          type: "type",
        })),
      };
    }
    if (position === "alias" || tables.length === 0) return null;
    return { from: wordFrom, options: tables.flatMap(columnOptions), validFor: VALID_WORD };
  };
}
