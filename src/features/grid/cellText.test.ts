import { describe, expect, it } from "vitest";
import { cellText, isTruncated, toTsv } from "./cellText";

describe("cellText", () => {
  it("NULL・文字列・長い文字列・バイナリを文字列にする", () => {
    expect(cellText(null)).toBe("");
    expect(cellText("a")).toBe("a");
    expect(cellText({ kind: "longText", preview: "abc", length: 99 })).toBe("abc");
    expect(cellText({ kind: "binary", hex: "00ff", length: 2 })).toBe("0x00ff");
  });

  it("切り詰め済みの値を判定する", () => {
    expect(isTruncated("a")).toBe(false);
    expect(isTruncated(null)).toBe(false);
    expect(isTruncated({ kind: "longText", preview: "abc", length: 99 })).toBe(true);
    expect(isTruncated({ kind: "binary", hex: "00ff", length: 2 })).toBe(false);
    expect(isTruncated({ kind: "binary", hex: "00ff", length: 100 })).toBe(true);
  });

  it("TSV ではタブと改行を空白にする", () => {
    expect(
      toTsv([
        ["a\tb", null],
        ["c\nd", "e"],
      ]),
    ).toBe("a b\t\nc d\te");
  });
});
