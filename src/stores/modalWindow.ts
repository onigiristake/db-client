import { create } from "zustand";
import { api, type ModalRequest } from "../lib/ipc";

interface ModalWindowState {
  open: boolean;
  openModal: (request: ModalRequest) => Promise<void>;
  markClosed: () => void;
}

/**
 * メインの上に重ねて出す別ウィンドウ（設定・接続の編集）を開いているか。開いている間、メインは操作を受け付けない。
 * 開けなかったときは閉じた扱いに戻してエラーを投げ、閉じたことは Rust からの通知で知る。
 */
export const useModalWindow = create<ModalWindowState>((set) => ({
  open: false,
  openModal: async (request) => {
    set({ open: true });
    try {
      await api.windowOpenModal(request);
    } catch (error) {
      set({ open: false });
      throw error;
    }
  },
  markClosed: () => set({ open: false }),
}));
