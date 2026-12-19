import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ANIMATION_POLL_INTERVAL_MS = 25;
const MAX_ANIMATION_POLL_ATTEMPTS = 80; // max ~2s fallback for GNOME 45-49 / settling windows
const DYNAMIC_APPEND_FALLBACK_MS = 200;

export default class AutoReorderWorkspace extends Extension {
    enable() {
        this._wm = global.workspace_manager;
        this._shellWm = global.window_manager;
        this._windowTracker = Shell.WindowTracker.get_default();
        this._mutterSettings = this.getSettings('org.gnome.mutter');

        this._dynamicWorkspaces = this._mutterSettings.get_boolean('dynamic-workspaces');
        this._reordering = false;
        this._deferredForStartup = false;

        this._idleMoveId = 0;
        this._animationPollId = 0;
        this._animationPollAttempts = 0;
        this._dynamicAppendFallbackId = 0;

        this._trackedWorkspace = null;
        this._trackedWorkspaceWindowAddedId = 0;

        this._dynamicWorkspacesSignalId = this._mutterSettings.connect(
            'changed::dynamic-workspaces',
            () => {
                this._dynamicWorkspaces = this._mutterSettings.get_boolean('dynamic-workspaces');
            }
        );

        this._activeWorkspaceSignalId = this._wm.connect(
            'active-workspace-changed',
            () => {
                this._trackActiveWorkspace();
                this._requestMove();
            }
        );

        /*
         * Pada mode dynamic workspace desktop, ketika window baru masuk ke
         * workspace kosong terakhir, WorkspaceTracker akan menambahkan
         * workspace kosong baru di akhir (memicu workspace-added).
         * Begitu event ini muncul, workspace aktif bukan lagi yang terakhir
         * dan bisa langsung dipindahkan ke depan tanpa race condition.
         */
        this._workspaceAddedSignalId = this._wm.connect(
            'workspace-added',
            () => {
                if (this._wm && this._wm.get_active_workspace_index() > 0)
                    this._requestMove();
            }
        );

        this._workspaceRemovedSignalId = this._wm.connect(
            'workspace-removed',
            () => {
                this._trackActiveWorkspace();
                if (this._wm && this._wm.get_active_workspace_index() > 0)
                    this._requestMove();
            }
        );

        /*
         * Listener permanen untuk 'hidden' di Main.overview.
         * Pada GNOME Shell 45-49 ini menangani selesai tutup Overview.
         * Pada GNOME Shell 51 / Mobile, ini juga dipicu tepat saat animasi
         * swipe gesture workspace maupun switchToActiveWorkspace selesai.
         */
        this._overviewHiddenSignalId = Main.overview.connect(
            'hidden',
            () => {
                this._requestMove();
            }
        );

        /*
         * Menangkap window baru yang selesai di-map (termasuk Wayland &
         * startup aplikasi lambat di mode single-window-workspaces).
         * Jika sebelumnya ada reorder yang ditunda karena app startup di
         * workspace lain, map di workspace mana pun akan memicu evaluasi ulang.
         */
        this._windowMapSignalId = this._shellWm.connect(
            'map',
            (_shellwm, actor) => {
                if (!this._wm || this._wm.get_active_workspace_index() === 0)
                    return;

                const win = actor?.meta_window;
                if (!win || !this._isRealWindow(win))
                    return;

                const activeWs = this._wm.get_active_workspace();
                if (this._deferredForStartup || (activeWs && win.get_workspace() === activeWs))
                    this._requestMove();
            }
        );

        /*
         * Saat startup sequence selesai/berubah, evaluasi ulang jika reorder
         * sempat ditunda untuk melindungi index workspace startup.
         */
        this._startupSequenceSignalId = this._windowTracker.connect(
            'startup-sequence-changed',
            () => {
                if (this._deferredForStartup && this._wm && this._wm.get_active_workspace_index() > 0)
                    this._requestMove();
            }
        );

        this._trackActiveWorkspace();
    }

    disable() {
        this._clearPendingSources();
        this._untrackActiveWorkspace();

        if (this._activeWorkspaceSignalId) {
            this._wm?.disconnect(this._activeWorkspaceSignalId);
            this._activeWorkspaceSignalId = 0;
        }

        if (this._workspaceAddedSignalId) {
            this._wm?.disconnect(this._workspaceAddedSignalId);
            this._workspaceAddedSignalId = 0;
        }

        if (this._workspaceRemovedSignalId) {
            this._wm?.disconnect(this._workspaceRemovedSignalId);
            this._workspaceRemovedSignalId = 0;
        }

        if (this._overviewHiddenSignalId) {
            Main.overview?.disconnect(this._overviewHiddenSignalId);
            this._overviewHiddenSignalId = 0;
        }

        if (this._windowMapSignalId) {
            this._shellWm?.disconnect(this._windowMapSignalId);
            this._windowMapSignalId = 0;
        }

        if (this._startupSequenceSignalId) {
            this._windowTracker?.disconnect(this._startupSequenceSignalId);
            this._startupSequenceSignalId = 0;
        }

        if (this._dynamicWorkspacesSignalId) {
            this._mutterSettings?.disconnect(this._dynamicWorkspacesSignalId);
            this._dynamicWorkspacesSignalId = 0;
        }

        this._mutterSettings = null;
        this._windowTracker = null;
        this._shellWm = null;
        this._wm = null;
        this._reordering = false;
        this._deferredForStartup = false;
    }

    _trackActiveWorkspace() {
        if (!this._wm)
            return;

        const activeWs = this._wm.get_active_workspace();
        if (activeWs === this._trackedWorkspace)
            return;

        this._untrackActiveWorkspace();

        if (!activeWs)
            return;

        this._trackedWorkspace = activeWs;
        this._trackedWorkspaceWindowAddedId = activeWs.connect(
            'window-added',
            (_ws, win) => {
                if (!this._wm || this._wm.get_active_workspace_index() === 0)
                    return;

                if (!win || !this._isRealWindow(win))
                    return;

                this._requestMove();
            }
        );
    }

    _untrackActiveWorkspace() {
        if (this._trackedWorkspace && this._trackedWorkspaceWindowAddedId) {
            this._trackedWorkspace.disconnect(this._trackedWorkspaceWindowAddedId);
        }

        this._trackedWorkspace = null;
        this._trackedWorkspaceWindowAddedId = 0;
    }

    _clearPendingSources() {
        if (this._idleMoveId) {
            GLib.Source.remove(this._idleMoveId);
            this._idleMoveId = 0;
        }

        this._clearFallbackTimers();
    }

    _clearFallbackTimers() {
        if (this._animationPollId) {
            GLib.Source.remove(this._animationPollId);
            this._animationPollId = 0;
        }
        this._animationPollAttempts = 0;

        if (this._dynamicAppendFallbackId) {
            GLib.Source.remove(this._dynamicAppendFallbackId);
            this._dynamicAppendFallbackId = 0;
        }
    }

    _requestMove() {
        if (this._reordering || !this._wm)
            return;

        if (this._idleMoveId)
            return;

        /*
         * PRIORITY_DEFAULT_IDLE berjalan tepat setelah stack sinyal saat ini
         * (active-workspace-changed -> switch-workspace) dan Meta.LaterType.BEFORE_REDRAW
         * selesai, sehingga status animasi GNOME sudah akurat dan reorder
         * langsung dieksekusi tanpa delay buatan.
         */
        this._idleMoveId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleMoveId = 0;
            this._tryMoveToFront(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleAnimationPoll() {
        if (this._animationPollId)
            return;

        this._animationPollAttempts = 0;
        this._animationPollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            ANIMATION_POLL_INTERVAL_MS,
            () => {
                if (!this._wm) {
                    this._animationPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }

                // Jika overview aktif/terbuka, hentikan polling dan tunggu event 'hidden'
                if (this._isOverviewBusy()) {
                    this._animationPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }

                const activeWs = this._wm.get_active_workspace();
                const stillBusy =
                    this._isWorkspaceAnimationBusy() ||
                    this._isWorkspaceUpdatesBlocked() ||
                    this._workspaceHasSettlingWindow(activeWs);

                if (stillBusy) {
                    this._animationPollAttempts++;
                    if (this._animationPollAttempts >= MAX_ANIMATION_POLL_ATTEMPTS) {
                        this._animationPollId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                }

                this._animationPollId = 0;
                this._tryMoveToFront(false);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _scheduleDynamicAppendFallback() {
        if (this._dynamicAppendFallbackId)
            return;

        this._dynamicAppendFallbackId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            DYNAMIC_APPEND_FALLBACK_MS,
            () => {
                this._dynamicAppendFallbackId = 0;
                this._tryMoveToFront(true);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _tryMoveToFront(allowLastWithWindows = false) {
        if (this._reordering || !this._wm)
            return;

        const activeWs = this._wm.get_active_workspace();
        if (!activeWs)
            return;

        // Sudah paling depan
        if (activeWs.index() === 0) {
            this._deferredForStartup = false;
            this._clearFallbackTimers();
            return;
        }

        // Jangan reorder saat Overview atau animasi transisi/gesture sedang berjalan
        if (this._isOverviewBusy()) {
            this._clearFallbackTimers();
            return;
        }

        if (this._isWorkspaceAnimationBusy() || this._isWorkspaceUpdatesBlocked()) {
            this._scheduleAnimationPoll();
            return;
        }

        /*
         * Jangan geser workspace jika ada workspace pada index [0 .. activeIndex]
         * yang masih dalam proses startup aplikasi / splashscreen grace / jadwal
         * penghapusan. Menggeser index saat startup-sequence aktif menyebabkan
         * Mutter mendaratkan window baru ke workspace yang salah dan meninggalkan
         * workspace kosong.
         */
        if (this._hasPendingStartupConflict(activeWs)) {
            this._deferredForStartup = true;
            return;
        }

        const isSingleWindowMode = this._isSingleWindowWorkspaces();

        if (isSingleWindowMode) {
            /*
             * Pada mode single-window-workspaces (GNOME Mobile/Phone mode),
             * pastikan workspace aktif sudah punya window nyata yang sudah di-map
             * dan selesai diproses oleh WorkspaceTracker (bukan splashscreen /
             * window sementara yang belum exposed).
             */
            if (!this._workspaceHasSettledRealWindow(activeWs)) {
                if (this._workspaceHasSettlingWindow(activeWs))
                    this._scheduleAnimationPoll();
                return;
            }
        } else if (this._dynamicWorkspaces) {
            /*
             * Pada mode dynamic workspaces desktop, jangan pernah memindahkan
             * workspace kosong (baik di posisi terakhir maupun di tengah setelah
             * window ditutup) agar tidak menimbulkan workspace kosong tertinggal.
             */
            if (!this._workspaceHasRealWindows(activeWs))
                return;

            const lastIndex = this._wm.get_n_workspaces() - 1;
            if (activeWs.index() === lastIndex) {
                /*
                 * Workspace terakhir baru mendapat window nyata, beri kesempatan
                 * WorkspaceTracker menambahkan workspace kosong baru di belakang
                 * (event workspace-added akan memicu reorder segera).
                 */
                if (!allowLastWithWindows) {
                    if (this._workspaceHasSettledRealWindow(activeWs))
                        this._scheduleDynamicAppendFallback();
                    else if (this._workspaceHasSettlingWindow(activeWs))
                        this._scheduleAnimationPoll();
                    return;
                }
            }
        }

        this._deferredForStartup = false;
        this._clearFallbackTimers();

        try {
            this._reordering = true;
            this._wm.reorder_workspace(activeWs, 0);
        } catch (e) {
            console.error(e, 'AutoReorderWorkspace: reorder failed');
        } finally {
            this._reordering = false;
        }
    }

    _isOverviewBusy() {
        const overview = Main.overview;
        if (!overview)
            return false;

        if (overview.visible || overview.animationInProgress)
            return true;

        if (overview._shown)
            return true;

        if (overview._shownState && overview._shownState !== 'HIDDEN')
            return true;

        return false;
    }

    _isWorkspaceAnimationBusy() {
        const wsAnim = Main.wm?._workspaceAnimation;
        if (!wsAnim)
            return false;

        return Boolean(wsAnim._switchData || wsAnim.movingWindow);
    }

    _isWorkspaceUpdatesBlocked() {
        return Boolean(Main.wm?.workspaceTracker?._updatesBlocked);
    }

    _isSingleWindowWorkspaces() {
        return Boolean(Main.wm?.workspaceTracker?.singleWindowWorkspaces);
    }

    _isWorkspaceLifecycleBusy(ws) {
        if (!ws)
            return false;

        return Boolean(
            ws._newTilingWorkspaceTimeoutId ||
            ws._startupSequenceTimeoutId ||
            ws._splashscreenGraceTimeoutId ||
            ws._removeWorkspaceId
        );
    }

    _hasPendingStartupConflict(activeWs) {
        if (!this._wm || !activeWs)
            return false;

        const activeIndex = activeWs.index();
        if (activeIndex <= 0)
            return false;

        for (let i = 0; i <= activeIndex; i++) {
            const ws = this._wm.get_workspace_by_index(i);
            if (this._isWorkspaceLifecycleBusy(ws))
                return true;
        }

        return false;
    }

    _workspaceHasRealWindows(workspace) {
        if (!workspace)
            return false;

        if (typeof workspace.has_own_windows === 'function')
            return workspace.has_own_windows();

        const windows = workspace.list_windows();
        for (let i = 0; i < windows.length; i++) {
            if (this._isRealWindow(windows[i]))
                return true;
        }

        return false;
    }

    _workspaceHasSettledRealWindow(workspace) {
        if (!workspace)
            return false;

        const windows = workspace.list_windows();
        for (let i = 0; i < windows.length; i++) {
            const win = windows[i];
            if (!this._isRealWindow(win))
                continue;

            if (win.window_type === Meta.WindowType.SPLASHSCREEN)
                continue;

            if (win._addedLater)
                continue;

            if (typeof win.get_compositor_private === 'function' && !win.get_compositor_private())
                continue;

            return true;
        }

        return false;
    }

    _workspaceHasSettlingWindow(workspace) {
        if (!workspace)
            return false;

        const windows = workspace.list_windows();
        for (let i = 0; i < windows.length; i++) {
            const win = windows[i];
            if (this._isRealWindow(win) && win._addedLater)
                return true;
        }

        return false;
    }

    _isRealWindow(win) {
        if (!win)
            return false;

        if (typeof win.is_override_redirect === 'function' && win.is_override_redirect())
            return false;

        if (this._isWindowOnAllWorkspaces(win))
            return false;

        return true;
    }

    _isWindowOnAllWorkspaces(win) {
        if (!win)
            return false;

        if (typeof win.is_on_all_workspaces === 'function')
            return win.is_on_all_workspaces();

        return !!win.on_all_workspaces;
    }
}
