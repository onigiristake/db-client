import { describe, expect, it } from "vitest";
import { splitStatements, statementAt, stripLeadingComments } from "./splitStatements";

/**
 * 文の本文だけを取り出す。
 *
 * @param sql SQL
 * @param dialect 方言
 * @returns 文の本文の並び
 */
function texts(sql: string, dialect: "mysql" | "sqlite" = "mysql"): string[] {
  return splitStatements(sql, dialect).map((s) => s.text);
}

describe("splitStatements", () => {
  it("セミコロンで区切り、空の文とコメントだけの区間は除く", () => {
    expect(texts("SELECT 1; SELECT 2;;\n-- end\n")).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("引用符・バッククォート・コメントの中のセミコロンでは区切らない", () => {
    const sql = "SELECT 'a;b', \"c;d\", `e;f` -- x;y\nFROM t /* ; */ WHERE n = 'it''s;'; SELECT 2";
    expect(texts(sql)).toEqual([
      "SELECT 'a;b', \"c;d\", `e;f` -- x;y\nFROM t /* ; */ WHERE n = 'it''s;'",
      "SELECT 2",
    ]);
  });

  it("MySQL ではバックスラッシュのエスケープと # コメントを扱う", () => {
    expect(texts("SELECT 'a\\';b'; # c;d\nSELECT 3")).toEqual([
      "SELECT 'a\\';b'",
      "# c;d\nSELECT 3",
    ]);
    expect(texts("SELECT 'a\\'; SELECT 2", "sqlite")).toEqual(["SELECT 'a\\'", "SELECT 2"]);
  });

  it("MySQL では -- の後に空白がなければコメントにしない", () => {
    expect(texts("SELECT 1--1; SELECT 2")).toEqual(["SELECT 1--1", "SELECT 2"]);
    expect(texts("SELECT 1--1; SELECT 2", "sqlite")).toEqual(["SELECT 1--1; SELECT 2"]);
  });

  it("トリガーの BEGIN〜END の中では区切らない", () => {
    const trigger =
      "CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW BEGIN\n  IF NEW.a > 0 THEN SET @x = CASE WHEN 1 THEN 2 ELSE 3 END; END IF;\n  INSERT INTO log VALUES (1);\nEND";
    expect(texts(`${trigger}; SELECT 1`)).toEqual([trigger, "SELECT 1"]);
  });

  it("列名・変数として使われた BEGIN・END はブロックとして数えない", () => {
    const mysqlTrigger =
      "CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN IF NEW.end < NEW.start THEN SET NEW.end = NEW.start; END IF; END";
    expect(texts(`${mysqlTrigger}; SELECT 1`)).toEqual([mysqlTrigger, "SELECT 1"]);
    const sqliteTrigger =
      "CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE log SET begin = 1; INSERT INTO log (begin, end) VALUES (1, 2); END";
    expect(texts(`${sqliteTrigger}; SELECT 1`, "sqlite")).toEqual([sqliteTrigger, "SELECT 1"]);
  });

  it("CASE 式の END の後に , や ) が続いても閉じる", () => {
    const proc =
      "CREATE PROCEDURE p() BEGIN SELECT (CASE WHEN a THEN 1 ELSE 2 END), CASE WHEN b THEN 3 END AS c FROM t; END";
    expect(texts(`${proc}; SELECT 2`)).toEqual([proc, "SELECT 2"]);
  });

  it("BEGIN の直後にコメントがあってもブロックとして数える", () => {
    const lineComment =
      "CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW\nBEGIN\n  -- note\n  INSERT INTO log VALUES (NEW.id);\n  INSERT INTO c VALUES (1);\nEND";
    expect(texts(`${lineComment};\nSELECT 1`)).toEqual([lineComment, "SELECT 1"]);
    const blockComment =
      "CREATE TRIGGER trg AFTER INSERT ON t BEGIN /* note */ INSERT INTO c VALUES (1); END";
    expect(texts(`${blockComment}; SELECT 1`, "sqlite")).toEqual([blockComment, "SELECT 1"]);
  });

  it("CASE 式の END の後に演算子やコメントが続いても閉じ、列リストの end は数えない", () => {
    const proc =
      "CREATE PROCEDURE p() BEGIN SELECT * FROM t WHERE CASE WHEN a THEN 1 ELSE 0 END = 1; SELECT CASE WHEN b THEN 2 END -- c\n * 2 FROM t; END";
    expect(texts(`${proc}; SELECT 2`)).toEqual([proc, "SELECT 2"]);
    const trigger =
      "CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW BEGIN INSERT INTO log SELECT start, end FROM t; END";
    expect(texts(`${trigger}; SELECT 3`)).toEqual([trigger, "SELECT 3"]);
  });

  it("CASE の直後が変数（@var・@@sysvar）でもブロックとして数える", () => {
    const userVar =
      "CREATE PROCEDURE p() BEGIN\n  SET @x = CASE @mode WHEN 1 THEN 'a' ELSE 'b' END;\n  SELECT 1;\nEND";
    expect(texts(`${userVar}; SELECT 2`)).toEqual([userVar, "SELECT 2"]);
    const sysVar =
      "CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.s = CASE @@session.sql_mode WHEN '' THEN 1 END; END";
    expect(texts(`${sysVar}; SELECT 3`)).toEqual([sysVar, "SELECT 3"]);
  });

  it("BEGIN TRANSACTION は通常の文として区切る", () => {
    expect(texts("BEGIN; UPDATE t SET a = 1; COMMIT;", "sqlite")).toEqual([
      "BEGIN",
      "UPDATE t SET a = 1",
      "COMMIT",
    ]);
  });

  it("文の位置を元の文字列の位置で返す", () => {
    const sql = "  SELECT 1;\n\nSELECT 2";
    const statements = splitStatements(sql, "mysql");
    expect(statements.map((s) => sql.slice(s.from, s.to))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("MySQL の実行可能コメントはコードとして扱う", () => {
    expect(texts("/*!40101 SET NAMES utf8 */;")).toEqual(["/*!40101 SET NAMES utf8 */"]);
  });
});

describe("statementAt", () => {
  const sql = "SELECT 1;\n\nSELECT 2;";
  const statements = splitStatements(sql, "mysql");

  it("カーソルのある文を返す", () => {
    expect(statementAt(statements, 3)?.text).toBe("SELECT 1");
    expect(statementAt(statements, sql.indexOf("2"))?.text).toBe("SELECT 2");
  });

  it("文の直後や間の空白では直前の文を返す", () => {
    expect(statementAt(statements, sql.indexOf(";") + 1)?.text).toBe("SELECT 1");
    expect(statementAt(statements, sql.indexOf("\n\n") + 1)?.text).toBe("SELECT 1");
  });

  it("先頭の空白では直後の文を返す", () => {
    const leading = splitStatements("\n\nSELECT 9", "mysql");
    expect(statementAt(leading, 0)?.text).toBe("SELECT 9");
    expect(statementAt([], 0)).toBeUndefined();
  });
});

describe("stripLeadingComments", () => {
  it("先頭のコメントと空白を取り除く", () => {
    expect(stripLeadingComments("  -- a\n/* b */\n# c\nCREATE TABLE t (a int)", "mysql")).toBe(
      "CREATE TABLE t (a int)",
    );
    expect(stripLeadingComments("# c\nSELECT 1", "sqlite")).toBe("# c\nSELECT 1");
    expect(stripLeadingComments("/*!40101 SET NAMES utf8 */", "mysql")).toBe(
      "/*!40101 SET NAMES utf8 */",
    );
    expect(stripLeadingComments("-- only", "mysql")).toBe("");
  });
});
