import { describe, expect, it } from "vitest";
import { dumpUnavailableReason, offersDump } from "./dumpSupport";

describe("dumpSupport", () => {
  it("MySQL・MariaDB の接続だけに Dump を出す", () => {
    expect(offersDump({ driver: "mysql", sslMode: "disabled" })).toBe(true);
    expect(offersDump({ driver: "mariadb", sslMode: "noVerify" })).toBe(true);
    expect(offersDump({ driver: "sqlite", sslMode: "disabled" })).toBe(false);
  });

  it("SQLite・証明書を検証する SSL・場所が未設定のときは理由を返す", () => {
    const path = "/opt/homebrew/bin/mysqldump";
    expect(dumpUnavailableReason({ driver: "sqlite", sslMode: "disabled" }, path)).toMatch(
      /MySQL・MariaDB/,
    );
    expect(dumpUnavailableReason({ driver: "mysql", sslMode: "verify" }, path)).toMatch(
      /証明書を検証/,
    );
    expect(dumpUnavailableReason({ driver: "mysql", sslMode: "disabled" }, null)).toMatch(
      /場所を指定/,
    );
    expect(dumpUnavailableReason({ driver: "mysql", sslMode: "disabled" }, "  ")).toMatch(
      /場所を指定/,
    );
  });

  it("SSL を使わない・証明書を検証しない接続で、場所が設定されていれば使える", () => {
    const path = "/opt/homebrew/bin/mysqldump";
    expect(dumpUnavailableReason({ driver: "mysql", sslMode: "disabled" }, path)).toBeNull();
    expect(dumpUnavailableReason({ driver: "mariadb", sslMode: "noVerify" }, path)).toBeNull();
  });
});
