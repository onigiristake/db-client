import { describe, expect, it } from "vitest";
import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { MySQL, SQLite, schemaCompletionSource, sql, type SQLDialect } from "@codemirror/lang-sql";
import { EditorState } from "@codemirror/state";
import { languageSchema, sqlCompletionSource, tableInitials } from "./sqlCompletion";

const SCHEMA: Record<string, string[]> = {
  product_stock_changes: ["id", "quantity"],
  product_sales: ["id", "amount"],
  users: ["id", "name", "email"],
  orders: ["id", "user_id", "total"],
  Order_Items: ["id", "unit price"],
};

/**
 * `|` の位置にカーソルを置いて補完ソースを呼ぶ。
 *
 * @param doc `|` でカーソル位置を示した SQL
 * @param options 方言・明示的な呼び出しか・スキーマ
 * @returns 補完の結果
 */
async function complete(
  doc: string,
  {
    dialect = MySQL,
    explicit = false,
    schema = SCHEMA,
  }: { dialect?: SQLDialect; explicit?: boolean; schema?: Record<string, string[]> } = {},
): Promise<CompletionResult | null> {
  const pos = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    extensions: [sql({ dialect, schema })],
  });
  return sqlCompletionSource(dialect, schema)(new CompletionContext(state, pos, explicit));
}

/**
 * 補完の候補のラベルを返す。
 *
 * @param result 補完の結果
 * @returns ラベルの並び（結果がなければ null）
 */
function labels(result: CompletionResult | null): string[] | null {
  return result ? result.options.map((option) => option.label) : null;
}

describe("tableInitials", () => {
  it("_ で区切った各部分の 1 文字目を小文字でつなぐ", () => {
    expect(tableInitials("product_stock_changes")).toBe("psc");
    expect(tableInitials("users")).toBe("u");
    expect(tableInitials("Product_Sales")).toBe("ps");
  });

  it("先頭・末尾・連続の _ は無視する", () => {
    expect(tableInitials("_product__sales_")).toBe("ps");
    expect(tableInitials("___")).toBe("");
  });
});

describe("sqlCompletionSource のテーブルの位置", () => {
  it("頭文字が一致するテーブルを別名付きで、絞り込みなしで返す", async () => {
    const result = await complete("select psc.id from psc|");
    expect(result?.filter).toBe(false);
    expect(result?.from).toBe("select psc.id from ".length);
    expect(result?.options).toEqual([
      { label: "product_stock_changes psc", apply: "product_stock_changes psc", type: "type" },
    ]);
  });

  it("文中で別名が使われていなくても返す", async () => {
    expect(labels(await complete("select * from psc|"))).toEqual(["product_stock_changes psc"]);
  });

  it("JOIN・UPDATE・DELETE FROM と FROM 句の , の後でも返す", async () => {
    expect(labels(await complete("SELECT * FROM users u JOIN psc|"))).toEqual([
      "product_stock_changes psc",
    ]);
    expect(labels(await complete("UPDATE psc|"))).toEqual(["product_stock_changes psc"]);
    expect(labels(await complete("DELETE FROM psc|"))).toEqual(["product_stock_changes psc"]);
    expect(labels(await complete("SELECT * FROM users u, psc|"))).toEqual([
      "product_stock_changes psc",
    ]);
  });

  it("別名を書けない INSERT・REPLACE の INTO の後ろでは返さない", async () => {
    expect(await complete("INSERT INTO psc|")).toBeNull();
    expect(await complete("REPLACE INTO psc|")).toBeNull();
  });

  it("SQLite の UPDATE と DELETE FROM では AS を付け、SELECT の FROM では付けない", async () => {
    const options = { dialect: SQLite };
    expect((await complete("UPDATE psc|", options))?.options[0]).toEqual({
      label: "product_stock_changes AS psc",
      apply: "product_stock_changes AS psc",
      type: "type",
    });
    expect(labels(await complete("DELETE FROM psc|", options))).toEqual([
      "product_stock_changes AS psc",
    ]);
    expect(labels(await complete("SELECT * FROM psc|", options))).toEqual([
      "product_stock_changes psc",
    ]);
  });

  it("同じ頭文字のテーブルはすべて返す", async () => {
    const schema = { ...SCHEMA, purchase_status_codes: ["id"] };
    expect(labels(await complete("select * from psc|", { schema }))).toEqual([
      "product_stock_changes psc",
      "purchase_status_codes psc",
    ]);
  });

  it("大文字で打っても頭文字と比べ、別名は打ったままにする", async () => {
    const result = await complete("SELECT * FROM PSC|");
    expect(result?.options[0]?.apply).toBe("product_stock_changes PSC");
  });

  it("引用符が必要なテーブル名は方言の引用符で囲む", async () => {
    expect((await complete("SELECT * FROM oi|"))?.options[0]?.apply).toBe("`Order_Items` oi");
    const sqlite = await complete("SELECT * FROM oi|", { dialect: SQLite });
    expect(sqlite?.options[0]?.apply).toBe("`Order_Items` oi");
  });

  it("頭文字が一致しない語・空の語・列の位置では返さない", async () => {
    expect(await complete("SELECT * FROM xyz|")).toBeNull();
    expect(await complete("SELECT * FROM |", { explicit: true })).toBeNull();
    expect(labels(await complete("SELECT psc| FROM users"))).not.toContain(
      "product_stock_changes psc",
    );
  });
});

describe("sqlCompletionSource の列の位置", () => {
  it("文中のテーブルの列を、テーブル名を添えて返す", async () => {
    const result = await complete("SELECT na| FROM users");
    expect(result?.from).toBe("SELECT ".length);
    expect(result?.options).toContainEqual({
      label: "name",
      apply: undefined,
      type: "property",
      detail: "users",
      boost: 1,
    });
    expect(labels(result)).toEqual(["id", "name", "email"]);
  });

  it("JOIN した複数のテーブルの列を返す", async () => {
    const result = await complete("SELECT i| FROM users u LEFT JOIN orders o ON o.user_id = u.id");
    expect(result?.options.map((o) => `${o.detail}.${o.label}`)).toEqual([
      "users.id",
      "users.name",
      "users.email",
      "orders.id",
      "orders.user_id",
      "orders.total",
    ]);
  });

  it("WHERE・ORDER BY・UPDATE の SET・INSERT の列一覧・サブクエリの中で返す", async () => {
    expect(labels(await complete("SELECT * FROM users u WHERE na|"))).toContain("name");
    expect(labels(await complete("SELECT * FROM users ORDER BY na|"))).toContain("name");
    expect(labels(await complete("UPDATE users SET na|"))).toContain("name");
    expect(labels(await complete("INSERT INTO users (id, na|"))).toContain("name");
    expect(
      labels(await complete("SELECT * FROM users WHERE id IN (SELECT us| FROM orders)")),
    ).toContain("user_id");
  });

  it("大文字小文字の違うテーブル名と、DB 名で修飾したテーブル名も読む", async () => {
    expect(labels(await complete("SELECT na| FROM USERS"))).toContain("name");
    expect(labels(await complete("SELECT na| FROM shop.users AS u"))).toContain("name");
  });

  it("文末の空白で明示的に呼ぶと、直前の文のテーブルの列を返す", async () => {
    expect(labels(await complete("SELECT * FROM users WHERE |", { explicit: true }))).toEqual([
      "id",
      "name",
      "email",
    ]);
  });

  it("引用符が必要な列名は方言の引用符で囲む", async () => {
    const result = await complete("SELECT un| FROM Order_Items");
    expect(result?.options.find((o) => o.label === "unit price")?.apply).toBe("`unit price`");
  });

  it("; で区切った別の文のテーブルは混ぜない", async () => {
    expect(labels(await complete("SELECT * FROM orders;\nSELECT na| FROM users"))).toEqual([
      "id",
      "name",
      "email",
    ]);
  });

  it("テーブルが書かれていない・別名の位置・修飾の後・文字列の中・空の語の暗黙の呼び出しでは返さない", async () => {
    expect(await complete("SELECT na|")).toBeNull();
    expect(await complete("SELECT * FROM users us|")).toBeNull();
    expect(await complete("SELECT * FROM users AS us|")).toBeNull();
    expect(await complete("SELECT u.na| FROM users u")).toBeNull();
    expect(await complete("SELECT * FROM users WHERE name = 'na|'")).toBeNull();
    expect(await complete("SELECT * FROM users WHERE |")).toBeNull();
  });

  it("ON DUPLICATE KEY UPDATE の後はテーブルではなく列の位置として扱う", async () => {
    const result = await complete("INSERT INTO users (id) VALUES (1) ON DUPLICATE KEY UPDATE na|");
    expect(labels(result)).toContain("name");
  });
});

describe("sqlCompletionSource の UPDATE", () => {
  const USER_COLUMNS = ["id", "name", "email"];
  const ORDER_COLUMNS = ["id", "user_id", "total"];

  it("UPDATE で付けた別名の後の . で、そのテーブルの列を返す", async () => {
    const result = await complete("UPDATE users u SET u.|");
    expect(result?.from).toBe("UPDATE users u SET u.".length);
    expect(result?.options[0]).toEqual({
      label: "id",
      apply: undefined,
      type: "property",
      detail: "users",
      boost: 1,
    });
    expect(labels(result)).toEqual(USER_COLUMNS);
    expect(labels(await complete("UPDATE users u SET u.name = 'x' WHERE u.|"))).toEqual(
      USER_COLUMNS,
    );
    expect(
      labels(await complete("UPDATE users u JOIN orders o ON o.user_id = u.id SET o.|")),
    ).toEqual(ORDER_COLUMNS);
    expect(labels(await complete("UPDATE users `u` SET `u`.|"))).toEqual(USER_COLUMNS);
    expect(labels(await complete("UPDATE shop.users u SET u.|"))).toEqual(USER_COLUMNS);
    expect(labels(await complete("UPDATE users AS u SET u.na|", { dialect: SQLite }))).toEqual(
      USER_COLUMNS,
    );
  });

  it("FROM の別名・テーブル名での修飾・知らない別名・派生表の別名・2 段の修飾・文字列の中では返さない", async () => {
    expect(await complete("SELECT * FROM users u WHERE u.|")).toBeNull();
    expect(await complete("UPDATE users SET users.|")).toBeNull();
    expect(await complete("UPDATE users u SET x.|")).toBeNull();
    expect(
      await complete("UPDATE users u JOIN (SELECT 1 AS id) d ON d.id = u.id SET d.|"),
    ).toBeNull();
    expect(await complete("UPDATE users u SET shop.u.|")).toBeNull();
    expect(await complete("UPDATE users u SET name = 'u.|'")).toBeNull();
  });

  it("カンマで区切った 2 つ目以降のテーブルも読む", async () => {
    expect(labels(await complete("UPDATE users u, orders o SET to|"))).toContain("total");
    expect(labels(await complete("UPDATE users u, orders o SET o.|"))).toEqual(ORDER_COLUMNS);
  });

  it("UPDATE の直後の修飾語を読み飛ばす", async () => {
    expect(labels(await complete("UPDATE IGNORE users SET na|"))).toContain("name");
    expect(labels(await complete("UPDATE LOW_PRIORITY IGNORE users SET na|"))).toContain("name");
    const sqlite = { dialect: SQLite };
    expect(labels(await complete("UPDATE OR IGNORE users SET na|", sqlite))).toContain("name");
    expect(labels(await complete("UPDATE OR REPLACE users AS u SET u.|", sqlite))).toEqual(
      USER_COLUMNS,
    );
    expect(labels(await complete("UPDATE IGNORE psc|"))).toEqual(["product_stock_changes psc"]);
  });
});

describe("languageSchema", () => {
  /**
   * `|` の位置で、languageSchema の設定を渡した lang-sql の補完ソースを呼ぶ。
   *
   * @param doc `|` でカーソル位置を示した SQL
   * @param database スキーマの DB 名
   * @param dialect 方言
   * @returns 候補のラベル（結果がなければ null）
   */
  async function completeFromLanguage(
    doc: string,
    database: string | null,
    dialect: SQLDialect = MySQL,
  ): Promise<string[] | null> {
    const pos = doc.indexOf("|");
    const config = { dialect, ...languageSchema(SCHEMA, database) };
    const state = EditorState.create({ doc: doc.replace("|", ""), extensions: [sql(config)] });
    return labels(await schemaCompletionSource(config)(new CompletionContext(state, pos, false)));
  }

  it("DB 名があれば、テーブルをその DB の下に入れて既定の DB にする", () => {
    expect(languageSchema(SCHEMA, "shop")).toEqual({
      schema: { shop: SCHEMA },
      defaultSchema: "shop",
    });
    expect(languageSchema(SCHEMA, null)).toEqual({ schema: SCHEMA });
  });

  it("DB 名で修飾したテーブルの別名でも列を出す", async () => {
    const columns = ["id", "name", "email"];
    expect(
      await completeFromLanguage("SELECT *\nFROM `shop`.`users` u\n  WHERE u.|", "shop"),
    ).toEqual(columns);
    expect(
      await completeFromLanguage("SELECT * FROM shop.users WHERE shop.users.|", "shop"),
    ).toEqual(columns);
    expect(
      await completeFromLanguage('SELECT * FROM "main"."users" u WHERE u.|', "main", SQLite),
    ).toEqual(columns);
  });

  it("DB 名を書かないテーブルとその別名でも、今までどおり列を出す", async () => {
    const columns = ["id", "name", "email"];
    expect(await completeFromLanguage("SELECT * FROM users u WHERE u.|", "shop")).toEqual(columns);
    expect(await completeFromLanguage("SELECT * FROM users WHERE users.|", "shop")).toEqual(
      columns,
    );
  });
});
