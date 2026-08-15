/*
 * Reads the battery level of a Keychron mouse straight from /dev/hidraw.
 *
 * Protocol (reverse-engineered):
 *   - Write a 64-byte report starting with 0xB3 0x06 (status request).
 *   - The device answers with a report starting with 0xB4 0x06; byte 20 holds
 *     the battery field.
 *
 * Battery field encoding (verified by switching between the 2.4GHz dongle and
 * USB at the same charge level: the dongle reported 51 while USB reported 151
 * seconds later):
 *   - value <= 100 -> discharging, percentage == value
 *   - value >  100 -> charging,    percentage == value - 100
 *
 * Only the vendor-specific HID interface answers this report, so the sysfs
 * entry is matched on its interface number rather than just the ids.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'open_readwrite_async', 'open_readwrite_finish');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async', 'write_all_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');

const VENDOR_ID = 0x3434;
const PRODUCT_IDS = [0xD028, 0xD034, 0xD037, 0xD048, 0xD050];
// The vendor interface is number 4; sysfs spells it out in HID_PHYS.
const VENDOR_INTERFACE_SUFFIX = 'input4';

const REPORT_SIZE = 64;
const REPORT_ID_REQUEST = 0xB3;
const REPORT_ID_RESPONSE = 0xB4;
const CMD_STATUS = 0x06;
const BATTERY_OFFSET = 20;

// The mouse sleeps when idle, so give up rather than wait forever.
const RESPONSE_TIMEOUT_MS = 1500;
// A sleeping mouse may answer with unrelated reports first.
const MAX_READS = 4;

const HIDRAW_CLASS_PATH = '/sys/class/hidraw';
const BATCH_SIZE = 32;

async function listHidrawNames(cancellable) {
    const dir = Gio.File.new_for_path(HIDRAW_CLASS_PATH);
    const enumerator = await dir.enumerate_children_async('standard::name',
        Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);

    const names = [];
    for (;;) {
        const infos = await enumerator.next_files_async(BATCH_SIZE,
            GLib.PRIORITY_DEFAULT, cancellable);
        if (infos.length === 0)
            break;
        for (const info of infos)
            names.push(info.get_name());
    }
    enumerator.close(null);
    return names;
}

/** Resolves to the /dev/hidrawN path of the vendor interface, or null. */
export async function findDeviceNode(cancellable = null) {
    let names;
    try {
        names = await listHidrawNames(cancellable);
    } catch (e) {
        return null;
    }

    for (const name of names) {
        let contents;
        try {
            const file = Gio.File.new_for_path(
                `${HIDRAW_CLASS_PATH}/${name}/device/uevent`);
            const [bytes] = await file.load_contents_async(cancellable);
            contents = new TextDecoder().decode(bytes);
        } catch (e) {
            continue;
        }

        const id = /HID_ID=[0-9A-Fa-f]+:([0-9A-Fa-f]+):([0-9A-Fa-f]+)/.exec(contents);
        const phys = /HID_PHYS=(.*)/.exec(contents);
        if (!id || !phys)
            continue;

        if (parseInt(id[1], 16) !== VENDOR_ID)
            continue;
        if (!PRODUCT_IDS.includes(parseInt(id[2], 16)))
            continue;
        if (!phys[1].trim().endsWith(VENDOR_INTERFACE_SUFFIX))
            continue;

        return `/dev/${name}`;
    }

    return null;
}

/*
 * On the dongle the field is a plain percentage. On the cable it is not: two
 * measured points, 151 at a real 51% and 228 at a real 100%, differ by no
 * single offset (slope ~0.64), so it reads like a voltage. Those two points
 * are used as a linear calibration; 100% is anchored exactly, which is what
 * matters for deciding when to unplug. Mid-range is interpolated.
 * ponytail: two-point fit, add more (raw, real%) pairs here if it drifts.
 */
const WIRED_CAL = [[151, 51], [228, 100]];

export function decodeBattery(raw) {
    if (raw <= 100)
        return {level: raw, charging: false};

    const [[r0, p0], [r1, p1]] = WIRED_CAL;
    const pct = p0 + (raw - r0) * (p1 - p0) / (r1 - r0);
    return {level: Math.min(100, Math.max(0, Math.round(pct))), charging: true};
}

/**
 * Queries the mouse.
 * Resolves to {status: 'ok', level, charging} or {status} describing why not:
 * 'not_found', 'no_response', 'permission_denied' or 'error'.
 */
export async function readBattery() {
    const cancellable = new Gio.Cancellable();
    const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESPONSE_TIMEOUT_MS, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });

    let stream = null;
    let input = null;
    let output = null;
    try {
        const node = await findDeviceNode(cancellable);
        if (node === null)
            return {status: 'not_found'};

        stream = await Gio.File.new_for_path(node)
            .open_readwrite_async(GLib.PRIORITY_DEFAULT, cancellable);

        /*
         * Both directions go through pollable Unix streams. A GFileInputStream
         * reads in a worker thread, where a blocking read(2) on a sleeping
         * mouse cannot be interrupted -- cancelling it leaves the thread stuck
         * forever and the query never completes. Over the same fd, a
         * GUnixInputStream is pollable, so the cancellable takes effect.
         */
        const fd = stream.get_input_stream().get_fd();
        input = new Gio.UnixInputStream({fd, close_fd: false});
        output = new Gio.UnixOutputStream({fd, close_fd: false});

        const request = new Uint8Array(REPORT_SIZE);
        request[0] = REPORT_ID_REQUEST;
        request[1] = CMD_STATUS;
        await output.write_all_async(request, GLib.PRIORITY_DEFAULT, cancellable);

        for (let i = 0; i < MAX_READS; i++) {
            const bytes = await input.read_bytes_async(REPORT_SIZE,
                GLib.PRIORITY_DEFAULT, cancellable);
            const data = bytes.toArray();

            if (data.length > BATTERY_OFFSET &&
                data[0] === REPORT_ID_RESPONSE && data[1] === CMD_STATUS) {
                return {status: 'ok', ...decodeBattery(data[BATTERY_OFFSET])};
            }
        }
        return {status: 'no_response'};
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return {status: 'no_response'};
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED))
            return {status: 'permission_denied'};
        return {status: 'error', message: e.message};
    } finally {
        GLib.Source.remove(timeoutId);
        try {
            output?.close(null);
            input?.close(null);
            stream?.close(null);
        } catch (e) {
            // already gone
        }
    }
}
