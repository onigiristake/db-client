import { create } from "zustand";
import { api, type RowKey } from "../lib/ipc";

interface RowKeysState {
  rowKeys: RowKey[];
  load: () => Promise<void>;
  save: (sessionId: string, database: string, table: string, columns: string[]) => Promise<void>;
}

export const useRowKeys = create<RowKeysState>((set) => ({
  rowKeys: [],
  load: async () => set({ rowKeys: await api.rowKeysGet() }),
  save: async (sessionId, database, table, columns) =>
    set({ rowKeys: await api.rowKeySave(sessionId, database, table, columns) }),
}));
