/**
 * Waveform Viewer Pro - LTspice Live File Watch & Auto-Reload Manager
 *
 * - Inside Tauri v2 Desktop EXE: uses native Rust single-file picker (`pick_single_watch_file`)
 *   and lightweight OS metadata polling (`stat_local_file`) with zero browser permission popups.
 * - In Web browsers: uses File System Access API (`showOpenFilePicker`) when available.
 */

import {
  isTauriDesktop,
  pickSingleWatchFileNative,
  readLocalFileAsBrowserFile,
  statLocalFileNative,
  type NativePickedFileInfo,
} from './desktopBridge';

export interface WatchedFileEntry {
  tabId: string;
  fileName: string;
  handle?: any; // FileSystemFileHandle (Web)
  nativePath?: string; // Absolute OS path (Tauri EXE)
  nativeExt?: string;
  lastModified: number;
  lastSize: number;
  autoReload: boolean;
}

export class LtspiceFileWatcher {
  private watchedByTab = new Map<string, WatchedFileEntry>();
  private timerId: number | null = null;
  private pollingInFlight = false;
  private onReloadCallback: (tabId: string, file: File) => Promise<void>;
  private onStatusChangeCallback: () => void;
  private onNativeReloadCallback?: (tabId: string, info: NativePickedFileInfo) => Promise<void>;

  constructor(
    onReload: (tabId: string, file: File) => Promise<void>,
    onStatusChange: () => void,
    onNativeReload?: (tabId: string, info: NativePickedFileInfo) => Promise<void>
  ) {
    this.onReloadCallback = onReload;
    this.onStatusChangeCallback = onStatusChange;
    this.onNativeReloadCallback = onNativeReload;
  }

  public static isSupported(): boolean {
    if (isTauriDesktop()) return true;
    return typeof (window as any).showOpenFilePicker === 'function';
  }

  public async pickAndWatch(
    tabIdResolver: (file: File) => Promise<string | null>,
    nativeTabIdResolver?: (info: NativePickedFileInfo) => Promise<string | null>
  ): Promise<{ ok: boolean; reason?: string }> {
    if (isTauriDesktop()) {
      try {
        const picked = await pickSingleWatchFileNative();
        if (!picked) return { ok: false };
        const stat = await statLocalFileNative(picked.path);
        let tabId: string | null = null;
        if (nativeTabIdResolver) {
          tabId = await nativeTabIdResolver(picked);
        } else {
          const browserFile = await readLocalFileAsBrowserFile(picked);
          tabId = await tabIdResolver(browserFile);
        }
        if (!tabId) return { ok: false };

        this.watchedByTab.set(tabId, {
          tabId,
          fileName: picked.fileName,
          nativePath: picked.path,
          nativeExt: picked.ext,
          lastModified: stat.modifiedMs,
          lastSize: stat.sizeBytes || picked.sizeBytes,
          autoReload: true,
        });

        this.ensurePolling();
        this.onStatusChangeCallback();
        return { ok: true };
      } catch (err: any) {
        return { ok: false, reason: err?.message || '无法开启原生文件监听。' };
      }
    }

    if (!LtspiceFileWatcher.isSupported()) {
      return {
        ok: false,
        reason: '实时监听需要桌面便携版 EXE，或在桌面版 Chrome/Edge 浏览器中使用 File System Access API。',
      };
    }

    try {
      const handles = await (window as any).showOpenFilePicker({
        multiple: false,
        types: [
          {
            description: 'LTspice & Waveform Files (.raw, .txt, .csv)',
            accept: {
              'application/octet-stream': ['.raw'],
              'text/plain': ['.txt', '.csv'],
            },
          },
        ],
      });
      const handle = handles?.[0];
      if (!handle) return { ok: false };

      const file: File = await handle.getFile();
      const tabId = await tabIdResolver(file);
      if (!tabId) return { ok: false };

      this.watchedByTab.set(tabId, {
        tabId,
        fileName: file.name,
        handle,
        lastModified: file.lastModified,
        lastSize: file.size,
        autoReload: true,
      });

      this.ensurePolling();
      this.onStatusChangeCallback();
      return { ok: true };
    } catch (err: any) {
      if (err?.name === 'AbortError') return { ok: false };
      return { ok: false, reason: err?.message || 'Unable to access file handle.' };
    }
  }

  public getEntry(tabId: string | null): WatchedFileEntry | null {
    if (!tabId) return null;
    return this.watchedByTab.get(tabId) || null;
  }

  public toggleAutoReload(tabId: string): boolean {
    const entry = this.watchedByTab.get(tabId);
    if (!entry) return false;
    entry.autoReload = !entry.autoReload;
    this.ensurePolling();
    this.onStatusChangeCallback();
    return entry.autoReload;
  }

  public stopWatching(tabId: string): void {
    this.watchedByTab.delete(tabId);
    if (this.watchedByTab.size === 0 && this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.onStatusChangeCallback();
  }

  private async reloadEntry(entry: WatchedFileEntry, sizeBytes?: number): Promise<void> {
    if (entry.nativePath) {
      const info: NativePickedFileInfo = {
        path: entry.nativePath,
        fileName: entry.fileName,
        ext: entry.nativeExt || entry.fileName.split('.').pop()?.toLowerCase() || '',
        sizeBytes: sizeBytes ?? entry.lastSize,
      };
      if (this.onNativeReloadCallback) {
        await this.onNativeReloadCallback(entry.tabId, info);
      } else {
        const bf = await readLocalFileAsBrowserFile(info);
        await this.onReloadCallback(entry.tabId, bf);
      }
      return;
    }
    if (entry.handle) {
      const file: File = await entry.handle.getFile();
      entry.lastModified = file.lastModified;
      entry.lastSize = file.size;
      await this.onReloadCallback(entry.tabId, file);
    }
  }

  public async forceReload(tabId: string): Promise<boolean> {
    const entry = this.watchedByTab.get(tabId);
    if (!entry) return false;
    try {
      if (entry.nativePath) {
        const stat = await statLocalFileNative(entry.nativePath);
        if (!stat.exists) return false;
        entry.lastModified = stat.modifiedMs;
        entry.lastSize = stat.sizeBytes;
        await this.reloadEntry(entry, stat.sizeBytes);
        return true;
      }
      await this.reloadEntry(entry);
      return true;
    } catch {
      return false;
    }
  }

  private ensurePolling(): void {
    const anyAuto = Array.from(this.watchedByTab.values()).some((e) => e.autoReload);
    if (!anyAuto) {
      if (this.timerId !== null) {
        window.clearInterval(this.timerId);
        this.timerId = null;
      }
      return;
    }
    if (this.timerId !== null) return;

    this.timerId = window.setInterval(async () => {
      if (this.pollingInFlight) return;
      this.pollingInFlight = true;
      try {
        for (const entry of this.watchedByTab.values()) {
          if (!entry.autoReload) continue;
          try {
            if (entry.nativePath) {
              const stat = await statLocalFileNative(entry.nativePath);
              if (
                stat.exists &&
                stat.sizeBytes > 0 &&
                (stat.modifiedMs !== entry.lastModified || stat.sizeBytes !== entry.lastSize)
              ) {
                entry.lastModified = stat.modifiedMs;
                entry.lastSize = stat.sizeBytes;
                await this.reloadEntry(entry, stat.sizeBytes);
              }
            } else if (entry.handle) {
              const file: File = await entry.handle.getFile();
              if (file.lastModified !== entry.lastModified || file.size !== entry.lastSize) {
                entry.lastModified = file.lastModified;
                entry.lastSize = file.size;
                await this.onReloadCallback(entry.tabId, file);
              }
            }
          } catch {
            // Ignore transient lock while LTspice is writing
          }
        }
      } finally {
        this.pollingInFlight = false;
      }
    }, 1500);
  }
}
