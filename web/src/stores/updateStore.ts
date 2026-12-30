import { create } from "zustand";
import { api } from "../api/client";
import { resolveLocale } from "../i18n";
import type { AppUpdateConfigPatch, AppUpdateStatus } from "../types";
import { quitDesktopAppForUpdate } from "../utils/desktopNotify";
import { loadUiPrefs } from "../utils/uiPrefs";
import { useRunStore } from "./runStore";

function pickMsg(zh: string, en: string): string {
  return resolveLocale(loadUiPrefs().locale) === "en-US" ? en : zh;
}

interface UpdateStoreState {
  status: AppUpdateStatus | null;
  loading: boolean;
  installing: boolean;
  modalOpen: boolean;
  hydrated: boolean;

  setModalOpen: (open: boolean) => void;
  applyServerStatus: (next: AppUpdateStatus) => void;
  refreshStatus: () => Promise<AppUpdateStatus | null>;
  checkNow: (opts?: { auto_download?: boolean; ignore_skipped?: boolean; silentToast?: boolean }) => Promise<AppUpdateStatus | null>;
  downloadNow: () => Promise<AppUpdateStatus | null>;
  cancelDownload: () => Promise<AppUpdateStatus | null>;
  installNow: (opts?: { silent?: boolean }) => Promise<boolean>;
  revealDownloaded: () => Promise<void>;
  skipCurrentLatest: () => Promise<void>;
  updateConfig: (patch: AppUpdateConfigPatch) => Promise<AppUpdateStatus | null>;
}

let activePollTimer: number | null = null;

function isTransientUpdateStatus(st?: string): boolean {
  return st === "checking" || st === "downloading" || st === "verifying";
}

function shouldIgnoreStaleTransient(
  current: AppUpdateStatus | null,
  incoming: AppUpdateStatus
): boolean {
  if (!current) return false;
  if (
    current.status === "ready" &&
    (incoming.status === "downloading" || incoming.status === "verifying") &&
    current.latest_version &&
    current.latest_version === incoming.latest_version
  ) {
    return true;
  }
  return false;
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => {
  const stopPoll = () => {
    if (activePollTimer !== null) {
      window.clearInterval(activePollTimer);
      activePollTimer = null;
    }
  };

  const ensurePollForStatus = (st?: string) => {
    if (typeof window === "undefined") return;
    if (!isTransientUpdateStatus(st)) {
      stopPoll();
      return;
    }
    if (activePollTimer !== null) return;
    activePollTimer = window.setInterval(() => {
      void api
        .getUpdateStatus()
        .then((fresh) => {
          set({ status: fresh, hydrated: true });
          if (!isTransientUpdateStatus(fresh.status)) {
            stopPoll();
          }
        })
        .catch(() => {
          stopPoll();
        });
    }, 350);
  };

  return {
  status: null,
  loading: false,
  installing: false,
  modalOpen: false,
  hydrated: false,

  setModalOpen: (open) => set({ modalOpen: open }),

  applyServerStatus: (next) => {
    if (shouldIgnoreStaleTransient(get().status, next)) return;
    set({ status: next, hydrated: true });
    ensurePollForStatus(next.status);
  },

  refreshStatus: async () => {
    try {
      const snap = await api.getUpdateStatus();
      set({ status: snap, hydrated: true });
      ensurePollForStatus(snap.status);
      return snap;
    } catch {
      return null;
    }
  },

  checkNow: async (opts) => {
    set({ loading: true });
    try {
      const snap = await api.checkForUpdates({
        auto_download: opts?.auto_download,
        ignore_skipped: opts?.ignore_skipped ?? true,
      });
      const current = get().status;
      const effective = shouldIgnoreStaleTransient(current, snap) ? current! : snap;
      set({ status: effective, loading: false, hydrated: true });
      ensurePollForStatus(effective.status);
      if (!opts?.silentToast) {
        const showToast = useRunStore.getState().showToast;
        if (effective.status === "error") {
          showToast(effective.error || pickMsg("检查更新失败", "Update check failed"), "error");
        } else if (effective.status === "up_to_date") {
          showToast(
            pickMsg(
              `当前已是最新版本 v${effective.current_version}`,
              `You're up to date (v${effective.current_version})`
            ),
            "ok"
          );
        } else if (effective.status === "downloading") {
          showToast(
            pickMsg(
              `发现新版本 v${effective.latest_version}，正在自动下载更新包…`,
              `Found v${effective.latest_version}, downloading package automatically…`
            ),
            "info"
          );
        } else if (effective.status === "ready") {
          showToast(
            pickMsg(
              `v${effective.latest_version} 更新包已下载并就绪，可随时安装`,
              `v${effective.latest_version} package is downloaded and ready to install`
            ),
            "ok"
          );
        } else if (effective.status === "available") {
          showToast(
            pickMsg(`发现新版本 v${effective.latest_version}`, `New release available: v${effective.latest_version}`),
            "info"
          );
        }
      }
      return effective;
    } catch (err: any) {
      set({ loading: false });
      if (!opts?.silentToast) {
        useRunStore.getState().showToast(err?.message || pickMsg("检查更新失败", "Update check failed"), "error");
      }
      return null;
    }
  },

  downloadNow: async () => {
    set({ loading: true });
    try {
      const snap = await api.downloadUpdate();
      const current = get().status;
      const effective = shouldIgnoreStaleTransient(current, snap) ? current! : snap;
      set({ status: effective, loading: false, hydrated: true });
      ensurePollForStatus(effective.status);
      return effective;
    } catch (err: any) {
      set({ loading: false });
      useRunStore.getState().showToast(err?.message || pickMsg("下载更新包失败", "Failed to download update package"), "error");
      return null;
    }
  },

  cancelDownload: async () => {
    stopPoll();
    try {
      const snap = await api.cancelUpdateDownload();
      set({ status: snap, hydrated: true });
      useRunStore.getState().showToast(pickMsg("已取消更新包下载", "Update download cancelled"), "info");
      return snap;
    } catch (err: any) {
      useRunStore.getState().showToast(err?.message || pickMsg("取消下载失败", "Failed to cancel download"), "error");
      return null;
    }
  },

  installNow: async (opts) => {
    set({ installing: true });
    try {
      const res = await api.installUpdate(opts);
      set({ installing: false });
      if (res.launched) {
        useRunStore.getState().showToast(
          res.should_quit_desktop
            ? pickMsg("安装程序已启动，桌面端即将退出以完成更新…", "Installer launched; exiting desktop app to finish updating…")
            : pickMsg("更新包已启动", "Update package launched"),
          "ok"
        );
        if (res.should_quit_desktop) {
          window.setTimeout(() => {
            void quitDesktopAppForUpdate();
          }, 600);
        }
        return true;
      }
      return false;
    } catch (err: any) {
      set({ installing: false });
      useRunStore.getState().showToast(err?.message || pickMsg("启动安装程序失败", "Failed to launch installer"), "error");
      return false;
    }
  },

  revealDownloaded: async () => {
    try {
      await api.revealUpdatePackage();
    } catch (err: any) {
      useRunStore.getState().showToast(err?.message || pickMsg("打开更新包目录失败", "Failed to reveal update package"), "error");
    }
  },

  skipCurrentLatest: async () => {
    const latest = get().status?.latest_version;
    if (!latest) return;
    const snap = await get().updateConfig({ skipped_version: latest });
    if (snap) {
      set({ modalOpen: false });
      useRunStore.getState().showToast(
        pickMsg(`已跳过版本 v${latest}`, `Skipped release v${latest}`),
        "info"
      );
    }
  },

  updateConfig: async (patch) => {
    try {
      const snap = await api.updateUpdateConfig(patch);
      set({ status: snap, hydrated: true });
      return snap;
    } catch (err: any) {
      useRunStore.getState().showToast(err?.message || pickMsg("保存更新设置失败", "Failed to save update settings"), "error");
      return null;
    }
  },
};
});
