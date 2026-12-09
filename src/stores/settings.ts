import { create } from "zustand";
import { api, type Settings } from "../lib/ipc";
import { DEFAULT_ROW_LIMIT, DEFAULT_SKIN } from "../lib/defaults";

interface SettingsState {
  settings: Settings;
  load: () => Promise<void>;
  save: (settings: Settings) => Promise<void>;
}

export const useSettings = create<SettingsState>((set) => ({
  settings: {
    rowLimit: DEFAULT_ROW_LIMIT,
    historyEnabled: true,
    reduceTransparency: false,
    skin: DEFAULT_SKIN,
    mysqldumpPath: null,
    shortcuts: {},
    profiles: [],
    sqlFormat: { keywordCase: "upper", indent: "spaces2" },
  },
  load: async () => set({ settings: await api.settingsGet() }),
  save: async (settings) => set({ settings: await api.settingsSave(settings) }),
}));
