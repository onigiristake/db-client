import { create } from "zustand";
import { api, type ConnectionPlacement, type ConnectionProfile } from "../lib/ipc";
import { DEFAULT_MYSQL_PORT } from "../lib/defaults";
import { DEFAULT_THEME_ID } from "../themes/themes";
import { applyPlacements } from "./connectionOrder";

interface ConnectionsState {
  profiles: ConnectionProfile[];
  loaded: boolean;
  load: () => Promise<void>;
  save: (profile: ConnectionProfile, password: string | null) => Promise<ConnectionProfile>;
  remove: (id: string) => Promise<void>;
  duplicate: (id: string) => Promise<ConnectionProfile>;
  arrange: (placements: ConnectionPlacement[]) => Promise<void>;
}

export const useConnections = create<ConnectionsState>((set, get) => ({
  profiles: [],
  loaded: false,
  load: async () => {
    const profiles = await api.connectionsList();
    set({ profiles, loaded: true });
  },
  save: async (profile, password) => {
    const saved = await api.connectionSave(profile, password);
    const exists = get().profiles.some((p) => p.id === saved.id);
    set({
      profiles: exists
        ? get().profiles.map((p) => (p.id === saved.id ? saved : p))
        : [...get().profiles, saved],
    });
    return saved;
  },
  remove: async (id) => {
    await api.connectionDelete(id);
    set({ profiles: get().profiles.filter((p) => p.id !== id) });
  },
  duplicate: async (id) => {
    const copy = await api.connectionDuplicate(id);
    set({ profiles: [...get().profiles, copy] });
    return copy;
  },
  arrange: async (placements) => {
    const previous = get().profiles.map((p) => ({ id: p.id, group: p.group ?? null }));
    set({ profiles: applyPlacements(get().profiles, placements) });
    try {
      await api.connectionsArrange(placements);
    } catch (error) {
      set({ profiles: applyPlacements(get().profiles, previous) });
      throw error;
    }
  },
}));

/**
 * 新規作成用の空の接続定義を作る。
 *
 * @returns 既定値を入れた接続定義
 */
export function emptyProfile(): ConnectionProfile {
  return {
    id: "",
    name: "",
    driver: "mysql",
    host: "127.0.0.1",
    port: DEFAULT_MYSQL_PORT,
    username: "",
    database: null,
    savePassword: true,
    sslMode: "disabled",
    sqlitePath: null,
    sshHops: [],
    themeId: DEFAULT_THEME_ID,
    appearance: "system",
    group: null,
    accessProfileId: null,
  };
}
