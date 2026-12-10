import { describe, expect, it } from "vitest";
import { tabTarget } from "./cellNavigation";

describe("tabTarget", () => {
  it("Tab は右のセル、Shift+Tab は左のセルへ移る", () => {
    expect(tabTarget({ row: 1, col: 1 }, 3, 3, false)).toEqual({ row: 1, col: 2 });
    expect(tabTarget({ row: 1, col: 1 }, 3, 3, true)).toEqual({ row: 1, col: 0 });
  });

  it("行の端からは次の行の先頭・前の行の末尾へ回り込む", () => {
    expect(tabTarget({ row: 0, col: 2 }, 3, 3, false)).toEqual({ row: 1, col: 0 });
    expect(tabTarget({ row: 1, col: 0 }, 3, 3, true)).toEqual({ row: 0, col: 2 });
  });

  it("表の最後のセルの Tab と最初のセルの Shift+Tab は移る先がない", () => {
    expect(tabTarget({ row: 2, col: 2 }, 3, 3, false)).toBeNull();
    expect(tabTarget({ row: 0, col: 0 }, 3, 3, true)).toBeNull();
  });

  it("列が 1 つなら上下の行へ移る", () => {
    expect(tabTarget({ row: 0, col: 0 }, 2, 1, false)).toEqual({ row: 1, col: 0 });
    expect(tabTarget({ row: 1, col: 0 }, 2, 1, true)).toEqual({ row: 0, col: 0 });
  });

  it("行か列がなければ移る先がない", () => {
    expect(tabTarget({ row: 0, col: 0 }, 0, 3, false)).toBeNull();
    expect(tabTarget({ row: 0, col: 0 }, 3, 0, false)).toBeNull();
  });
});
