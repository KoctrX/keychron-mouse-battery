# Keychron Mouse Battery

GNOME Shell extension that shows the battery level of Keychron wireless mice
(M3 8K and relatives) in the top bar. These mice are not supported by UPower,
so nothing shows up in the standard power menu.

Works over the 2.4 GHz dongle and while charging over USB, estimates the
remaining runtime, and warns when the battery gets low. A menu entry opens the
official web launcher in a separate window.

## Requirements

- GNOME Shell 45–48
- Read/write access to the mouse device node (see below)
- Optional: a Chromium-based browser for the launcher button

No Python, no pip packages, no external binaries — the mouse is queried
directly from GJS through `/dev/hidraw`.

## Device access

`/dev/hidraw*` nodes are root-only by default, so a udev rule is needed:

```bash
sudo tee /etc/udev/rules.d/99-keychron-mouse.rules >/dev/null <<'EOF'
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3434", ATTRS{idProduct}=="d028", MODE="0660", TAG+="uaccess"
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3434", ATTRS{idProduct}=="d034", MODE="0660", TAG+="uaccess"
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3434", ATTRS{idProduct}=="d037", MODE="0660", TAG+="uaccess"
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3434", ATTRS{idProduct}=="d048", MODE="0660", TAG+="uaccess"
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3434", ATTRS{idProduct}=="d050", MODE="0660", TAG+="uaccess"
EOF
sudo udevadm control --reload-rules
sudo udevadm trigger
```

Reconnect the mouse or dongle afterwards. Without the rule the indicator shows
a warning icon and "No access to the device".

## How it works

The mouse exposes no standard HID battery usage. Its vendor interface answers a
vendor-specific status report instead:

1. Write a 64-byte report starting with `0xB3 0x06` (status request).
2. The device replies with a report starting with `0xB4 0x06`; byte 20 carries
   the battery field.

A plain `write()` to `/dev/hidraw` is enough — no `ioctl`/feature report — which
is what makes a pure GJS implementation possible.

### Battery field encoding

| Value at offset 20 | Meaning |
|---|---|
| `<= 100` | discharging, percentage = value |
| `> 100` | charging, percentage = value − 100 |

Verified by switching between the dongle and USB at the same charge level: the
dongle reported `51` while USB reported `151` seconds later.

The official Keychron web launcher shows no percentage at all in USB mode, so
this extension reports more than the vendor tool does.

All device I/O is asynchronous with a timeout — the mouse sleeps when idle, and
a blocking read would freeze GNOME Shell.

## Launcher button

The menu entry opens <https://launcher.keychron.com> as a separate window via
Chrome's `--app` mode.

A browser cannot be embedded into the popup menu itself: extensions run inside
the `gnome-shell` process and draw with Clutter/St, which cannot host a GTK
widget such as WebKitGTK. Independently of that, the launcher needs **WebHID**,
implemented only by Chromium-based browsers — Firefox and WebKit have none, so
an embedded WebKit view could not reach the mouse anyway.

The window size is not set by `--window-size`: when Chrome is already running it
reuses the existing process and ignores the flag (observed: a 1246x1369 window).
The extension therefore recognises its own window by the *instance* part of
`WM_CLASS` (`launcher.keychron.com`) and sets the geometry through Mutter.
Note that `meta_window_get_wm_class()` returns the *class* part, which stays
generic (`Google-chrome`) — `get_wm_class_instance()` is the one that
identifies the app window.

## Manual installation

```bash
UUID=keychron-mouse-battery@KoctrX.github.io
mkdir -p ~/.local/share/gnome-shell/extensions/$UUID
cp -r metadata.json extension.js hidBattery.js LICENSE locale \
   ~/.local/share/gnome-shell/extensions/$UUID/
```

Then restart GNOME Shell (X11: <kbd>Alt</kbd>+<kbd>F2</kbd>, `r`, Enter;
Wayland: log out and back in) and enable it:

```bash
gnome-extensions enable keychron-mouse-battery@KoctrX.github.io
```

Do not use `gnome-shell --replace` to reload: an unclean restart makes GNOME set
`disable-user-extensions=true`, which switches off every user extension at once.
If that happens:

```bash
gsettings set org.gnome.shell disable-user-extensions false
```

## Translations

Strings are in English with a Ukrainian translation in `po/uk.po`. To rebuild
after editing:

```bash
msgfmt po/uk.po -o locale/uk/LC_MESSAGES/keychron-mouse-battery.mo
```

## Credits

The vendor protocol was pieced together with help from two open source
projects, whose code was reviewed but not copied:

- [csutcliff/keychron-battery-dkms](https://github.com/csutcliff/keychron-battery-dkms) (GPL-2.0) — report ids and command byte
- [byte-bandit/keychron-m3-linux](https://github.com/byte-bandit/keychron-m3-linux) (MIT) — device ids and interface layout

## License

[MIT](LICENSE)
