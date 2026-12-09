import { describe, expect, it } from "vitest";
import { defaultExcludeGenerated, exportFileName, exportTimestamp } from "./exportDefaults";

describe("defaultExcludeGenerated", () => {
  it("SQL だけ生成列を除く", () => {
    expect(defaultExcludeGenerated("sql")).toBe(true);
    expect(defaultExcludeGenerated("csv")).toBe(false);
    expect(defaultExcludeGenerated("json")).toBe(false);
  });
});

describe("exportFileName", () => {
  const date = new Date(2026, 10, 19, 9, 5, 3);

  it("日時を現地時刻の 14 桁にする", () => {
    expect(exportTimestamp(date)).toBe("20261119090503");
  });

  it("接続名_対象_日時、対象がなければ接続名_日時にする", () => {
    expect(exportFileName("本番 shop", "orders", date)).toBe("本番 shop_orders_20261119090503");
    expect(exportFileName("本番 shop", "query", date)).toBe("本番 shop_query_20261119090503");
    expect(exportFileName("本番 shop", null, date)).toBe("本番 shop_20261119090503");
  });

  it("ファイル名に使えない文字を _ にし、前後の空白を除く", () => {
    expect(exportFileName(" a/b:c ", 'x*y?"z\u0001', date)).toBe("a_b_c_x_y__z__20261119090503");
    expect(exportFileName("   ", "t", date)).toBe("__t_20261119090503");
  });
});
