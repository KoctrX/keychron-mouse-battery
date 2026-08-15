import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {readBattery} from './hidBattery.js';

const POLL_INTERVAL_S = 60;
// The level moves noticeably faster while charging.
const CHARGING_POLL_INTERVAL_S = 30;
// The mouse sleeps when idle; retry sooner rather than waiting a full minute.
const RETRY_INTERVAL_S = 10;

// How far back readings are kept to estimate the discharge rate.
const HISTORY_WINDOW_S = 6 * 3600;
// Readings must span at least this long before a rate estimate is trustworthy.
const MIN_SPAN_FOR_ESTIMATE_S = 10 * 60;

// Warn once at this level, then stay quiet until it recovers well above it.
const LOW_BATTERY_THRESHOLD = 30;
const LOW_BATTERY_HYSTERESIS = 5;

const LAUNCHER_URL = 'https://launcher.keychron.com/#/mouse/key';
// Chrome's --app mode puts the origin in the WM_CLASS *instance* part, which is
// how the launcher window is told apart from ordinary browser windows.
const LAUNCHER_WM_CLASS = 'launcher.keychron.com';
const LAUNCHER_TITLE = 'keychron launcher';
const LAUNCHER_WIDTH = 1600;
const LAUNCHER_HEIGHT = 900;
// Give up watching if the window never appears (launch failed, etc).
const LAUNCHER_WATCH_TIMEOUT_S = 20;

// The launcher needs WebHID, which only Chromium-based browsers implement;
// Firefox and WebKit have none, so they cannot reach the mouse at all.
const CHROMIUM_BINARIES = [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'brave-browser',
    'microsoft-edge',
];

function iconNameForLevel(level, charging) {
    const step = Math.min(100, Math.max(0, Math.round(level / 10) * 10));
    return `battery-level-${step}${charging ? '-charging' : ''}-symbolic`;
}

/** Substitutes %s placeholders in order; %% becomes a literal percent sign. */
function fmt(template, ...values) {
    let i = 0;
    return template.replace(/%s/g, () => String(values[i++])).replace(/%%/g, '%');
}

function formatDuration(hours) {
    const totalMinutes = Math.round(hours * 60);
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    if (h === 0)
        return fmt(_('%s min'), m);
    if (m === 0)
        return fmt(_('%s h'), h);
    return fmt(_('%s h %s min'), h, m);
}

export default class KeychronMouseBatteryExtension extends Extension {
    enable() {
        this._history = [];
        this._lowBatteryNotified = false;
        this._notificationSource = null;
        this._sourceDestroyId = 0;
        this._launcherItemId = 0;
        this._timeouts = new Set();
        this._pollTimeoutId = 0;
        this._windowCreatedId = 0;
        this._watchTimeoutId = 0;
        this._pendingWindowWatch = null;
        this._pendingActorWatch = null;
        this._destroyed = false;

        this._icon = new St.Icon({
            icon_name: 'battery-missing-symbolic',
            style_class: 'system-status-icon',
        });

        this._label = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'margin-left: 4px;',
        });

        const box = new St.BoxLayout();
        box.add_child(this._icon);
        box.add_child(this._label);

        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._indicator.add_child(box);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        this._statusItem = new PopupMenu.PopupMenuItem(_('Connecting…'), {reactive: false});
        this._indicator.menu.addMenuItem(this._statusItem);

        this._etaItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._etaItem.visible = false;
        this._indicator.menu.addMenuItem(this._etaItem);

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._launcherItem = new PopupMenu.PopupMenuItem(_('Open Keychron Launcher'));
        this._launcherItemId = this._launcherItem.connect('activate',
            () => this._openLauncher());
        this._indicator.menu.addMenuItem(this._launcherItem);

        this._poll();
    }

    disable() {
        this._destroyed = true;

        this._stopWatchingForLauncherWindow();

        if (this._pollTimeoutId) {
            GLib.Source.remove(this._pollTimeoutId);
            this._pollTimeoutId = 0;
        }

        for (const id of this._timeouts)
            GLib.Source.remove(id);
        this._timeouts.clear();

        if (this._notificationSource) {
            if (this._sourceDestroyId) {
                this._notificationSource.disconnect(this._sourceDestroyId);
                this._sourceDestroyId = 0;
            }
            this._notificationSource.destroy();
            this._notificationSource = null;
        }

        if (this._launcherItemId) {
            this._launcherItem.disconnect(this._launcherItemId);
            this._launcherItemId = 0;
        }

        // Destroying the indicator would take these down with it, but they are
        // released explicitly so the ownership stays obvious.
        this._launcherItem?.destroy();
        this._launcherItem = null;
        this._etaItem?.destroy();
        this._etaItem = null;
        this._statusItem?.destroy();
        this._statusItem = null;
        this._label?.destroy();
        this._label = null;
        this._icon?.destroy();
        this._icon = null;

        this._indicator?.destroy();
        this._indicator = null;
        this._history = null;
    }

    _addTimeout(seconds, callback) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._timeouts.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
        return id;
    }

    _schedulePoll(seconds) {
        if (this._destroyed)
            return;
        this._pollTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._pollTimeoutId = 0;
            this._poll();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _poll() {
        let result;
        try {
            result = await readBattery();
        } catch (e) {
            result = {status: 'error', message: e.message};
        }

        // disable() may have run while the read was in flight.
        if (this._destroyed)
            return;

        this._applyResult(result);

        let next = RETRY_INTERVAL_S;
        if (result.status === 'ok')
            next = result.charging ? CHARGING_POLL_INTERVAL_S : POLL_INTERVAL_S;
        this._schedulePoll(next);
    }

    _applyResult(result) {
        switch (result.status) {
        case 'ok': {
            const {level, charging} = result;
            this._setState(iconNameForLevel(level, charging), `${level}%`);
            this._statusItem.label.text = charging
                ? fmt(_('Charging: %s%%'), level)
                : fmt(_('Battery: %s%%'), level);

            if (charging) {
                // A rising level makes the discharge history meaningless, and a
                // mouse on the cable needs no low-battery warning.
                this._history = [];
                this._lowBatteryNotified = false;
                this._etaItem.visible = false;
            } else {
                this._recordLevel(level);
                this._updateEta(level);
                this._checkLowBattery(level);
            }
            break;
        }
        case 'not_found':
            this._history = [];
            this._setState('battery-missing-symbolic', '—');
            this._statusItem.label.text = _('Mouse not connected');
            this._etaItem.visible = false;
            break;
        case 'no_response':
            this._setState('battery-missing-symbolic', '…');
            this._statusItem.label.text = _('Waiting for the mouse…');
            this._etaItem.visible = false;
            break;
        case 'permission_denied':
            this._setState('dialog-warning-symbolic', '!');
            this._statusItem.label.text = _('No access to the device (udev rule needed)');
            this._etaItem.visible = false;
            break;
        default:
            this._setState('dialog-warning-symbolic', '!');
            this._statusItem.label.text = fmt(_('Error: %s'), result.message ?? '');
            this._etaItem.visible = false;
        }
    }

    _setState(iconName, labelText) {
        if (!this._icon)
            return;
        this._icon.icon_name = iconName;
        this._label.set_text(labelText);
        this._indicator.set_accessible_name(this._statusItem?.label.text ?? labelText);
    }

    _recordLevel(level) {
        const now = GLib.get_monotonic_time() / 1e6;
        this._history.push({time: now, level});
        this._history = this._history.filter(p => now - p.time <= HISTORY_WINDOW_S);
    }

    _updateEta(level) {
        this._etaItem.visible = true;

        const history = this._history;
        const first = history[0];
        const last = history[history.length - 1];
        const spanS = history.length < 2 ? 0 : last.time - first.time;

        if (spanS < MIN_SPAN_FOR_ESTIMATE_S) {
            this._etaItem.label.text = _('Time estimate: collecting data…');
            return;
        }

        const drop = first.level - last.level;
        if (drop <= 0) {
            this._etaItem.label.text = _('Time estimate: level is steady');
            return;
        }

        const dropPerHour = drop / (spanS / 3600);
        this._etaItem.label.text = fmt(_('About %s left'), formatDuration(level / dropPerHour));
    }

    _checkLowBattery(level) {
        if (level <= LOW_BATTERY_THRESHOLD) {
            if (!this._lowBatteryNotified) {
                this._lowBatteryNotified = true;
                this._notify(_('Mouse battery low'),
                    fmt(_('Mouse battery is at %s%%. Time to charge it.'), level),
                    'battery-caution-symbolic');
            }
        } else if (level > LOW_BATTERY_THRESHOLD + LOW_BATTERY_HYSTERESIS) {
            this._lowBatteryNotified = false;
        }
    }

    _notify(title, body, iconName = 'input-mouse-symbolic') {
        if (!this._notificationSource) {
            this._notificationSource = new MessageTray.Source({
                title: this.metadata.name,
                iconName: 'input-mouse-symbolic',
            });
            this._sourceDestroyId = this._notificationSource.connect('destroy', () => {
                this._sourceDestroyId = 0;
                this._notificationSource = null;
            });
            Main.messageTray.add(this._notificationSource);
        }
        this._notificationSource.addNotification(new MessageTray.Notification({
            source: this._notificationSource,
            title,
            body,
            iconName,
        }));
    }

    _openLauncher() {
        const browser = CHROMIUM_BINARIES
            .map(name => GLib.find_program_in_path(name))
            .find(path => path !== null);

        if (!browser) {
            this._notify(_('Keychron Launcher'),
                _('A Chromium-based browser is required: the launcher talks to the mouse over WebHID, which Firefox does not implement.'));
            return;
        }

        try {
            Gio.Subprocess.new([
                browser,
                `--app=${LAUNCHER_URL}`,
                `--window-size=${LAUNCHER_WIDTH},${LAUNCHER_HEIGHT}`,
            ], Gio.SubprocessFlags.NONE);
        } catch (e) {
            this._notify(_('Keychron Launcher'),
                fmt(_('Could not start the browser: %s'), e.message));
            return;
        }

        this._watchForLauncherWindow();
    }

    /*
     * Chrome ignores --window-size when it reuses an already running instance,
     * so the window is sized from the compositor side once it shows up.
     */
    _watchForLauncherWindow() {
        this._stopWatchingForLauncherWindow();

        this._windowCreatedId = global.display.connect('window-created',
            (_display, window) => this._considerLauncherWindow(window));

        this._watchTimeoutId = this._addTimeout(LAUNCHER_WATCH_TIMEOUT_S,
            () => this._stopWatchingForLauncherWindow());
    }

    _considerLauncherWindow(window) {
        /*
         * WM_CLASS is an (instance, class) pair. Chrome puts the origin in the
         * instance and leaves the class generic ("Google-chrome"), so matching
         * on get_wm_class() alone never identifies the app window.
         */
        const matches = () => {
            const instance = (window.get_wm_class_instance?.() ?? '').toLowerCase();
            const wmClass = (window.get_wm_class() ?? '').toLowerCase();
            if (instance.includes(LAUNCHER_WM_CLASS) || wmClass.includes(LAUNCHER_WM_CLASS))
                return true;
            // Fallback for browsers that set no per-app instance.
            return (window.get_title() ?? '').toLowerCase().includes(LAUNCHER_TITLE);
        };

        if (matches()) {
            this._stopWatchingForLauncherWindow();
            this._applyLauncherGeometry(window);
            return;
        }

        // Either property may still be filled in after the window is created.
        const ids = ['notify::wm-class', 'notify::title'].map(signal =>
            window.connect(signal, () => {
                if (!matches())
                    return;
                this._stopWatchingForLauncherWindow();
                this._applyLauncherGeometry(window);
            }));
        this._pendingWindowWatch = {window, ids};
    }

    _stopWatchingForLauncherWindow() {
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }
        if (this._pendingWindowWatch) {
            const {window, ids} = this._pendingWindowWatch;
            for (const id of ids) {
                try {
                    window.disconnect(id);
                } catch (e) {
                    // window already gone
                }
            }
            this._pendingWindowWatch = null;
        }
        if (this._pendingActorWatch) {
            const {actor, id} = this._pendingActorWatch;
            try {
                actor.disconnect(id);
            } catch (e) {
                // actor already gone
            }
            this._pendingActorWatch = null;
        }
        if (this._watchTimeoutId) {
            if (this._timeouts.has(this._watchTimeoutId)) {
                GLib.Source.remove(this._watchTimeoutId);
                this._timeouts.delete(this._watchTimeoutId);
            }
            this._watchTimeoutId = 0;
        }
    }

    _addTimeoutMs(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
        return id;
    }

    /*
     * Geometry is applied only once the window has actually been painted.
     * Touching it earlier is fatal: mutter's meta_window_get_workspaces()
     * aborts the whole process when a window has no workspace yet and is no
     * longer "constructing", and that abort cannot be caught from JS.
     */
    _applyLauncherGeometry(window) {
        const actor = window.get_compositor_private();
        if (!actor) {
            this._addTimeoutMs(500, () => this._resizeLauncherWindow(window));
            return;
        }

        const id = actor.connect('first-frame', () => {
            actor.disconnect(id);
            this._pendingActorWatch = null;
            this._resizeLauncherWindow(window);
            // Chrome may set its own geometry right after mapping.
            this._addTimeoutMs(600, () => this._resizeLauncherWindow(window));
        });
        this._pendingActorWatch = {actor, id};
    }

    /*
     * Returns true only when mutter can safely be asked to move the window.
     * The workspace check is the one that matters: without it the call path
     * reaches g_assert_not_reached() and takes GNOME Shell down with it.
     */
    _canPlaceWindow(window) {
        try {
            if (!window || !window.get_compositor_private())
                return false;
            if (window.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            if (window.is_override_redirect?.())
                return false;
            return window.is_on_all_workspaces() || window.get_workspace() !== null;
        } catch (e) {
            return false;
        }
    }

    _resizeLauncherWindow(window) {
        if (!this._canPlaceWindow(window))
            return;

        try {
            const monitor = Main.layoutManager.primaryMonitor;
            if (!monitor)
                return;

            // A maximized window ignores move_resize_frame outright.
            if (window.get_maximized())
                window.unmaximize(Meta.MaximizeFlags.BOTH);

            const x = monitor.x + Math.floor((monitor.width - LAUNCHER_WIDTH) / 2);
            const y = monitor.y + Math.floor((monitor.height - LAUNCHER_HEIGHT) / 2);
            window.move_resize_frame(true, x, y, LAUNCHER_WIDTH, LAUNCHER_HEIGHT);
        } catch (e) {
            // Window may have been closed already; nothing to fix up.
        }
    }
}
