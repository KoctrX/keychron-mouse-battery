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
const CHARGING_BIAS = 100;

// The mouse sleeps when idle, so give up rather than wait forever.
const RESPONSE_TIMEOUT_MS = 1500;
// A sleeping mouse may answer with unrelated reports first.
const MAX_READS = 4;

const HIDRAW_CLASS_PATH = '/sys/class/hidraw';

/** Returns the /dev/hidrawN path of the vendor interface, or null. */
export function findDeviceNode() {
    let names;
    try {
        const dir = Gio.File.new_for_path(HIDRAW_CLASS_PATH);
        const enumerator = dir.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
        names = [];
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
    } catch (e) {
        return null;
    }

    for (const name of names) {
        // These sysfs files are tiny and local, so reading them synchronously
        // costs less than the machinery to do it asynchronously.
        let contents;
        try {
            const [ok, bytes] = GLib.file_get_contents(
                `${HIDRAW_CLASS_PATH}/${name}/device/uevent`);
            if (!ok)
                continue;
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

function decodeBattery(raw) {
    const charging = raw > CHARGING_BIAS;
    const level = charging ? raw - CHARGING_BIAS : raw;
    return level >= 0 && level <= 100 ? {level, charging} : null;
}

/**
 * Queries the mouse.
 * Resolves to {status: 'ok', level, charging} or {status} describing why not:
 * 'not_found', 'no_response', 'permission_denied' or 'error'.
 */
export async function readBattery() {
    const node = findDeviceNode();
    if (node === null)
        return {status: 'not_found'};

    const cancellable = new Gio.Cancellable();
    const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESPONSE_TIMEOUT_MS, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });

    let stream = null;
    let input = null;
    try {
        // Opening and writing to a hidraw node returns immediately, so the
        // synchronous calls cost nothing; only the read has to wait.
        stream = Gio.File.new_for_path(node).open_readwrite(null);

        const request = new Uint8Array(REPORT_SIZE);
        request[0] = REPORT_ID_REQUEST;
        request[1] = CMD_STATUS;
        stream.get_output_stream().write_all(request, null);

        /*
         * The read must happen on a pollable stream. A GFileInputStream reads
         * in a worker thread, where a blocking read(2) on a sleeping mouse
         * cannot be interrupted -- cancelling it leaves the thread stuck
         * forever and the query never completes. A GUnixInputStream over the
         * same fd is pollable, so the cancellable actually takes effect.
         */
        const fd = stream.get_input_stream().get_fd();
        input = new Gio.UnixInputStream({fd, close_fd: false});

        for (let i = 0; i < MAX_READS; i++) {
            const bytes = await input.read_bytes_async(REPORT_SIZE,
                GLib.PRIORITY_DEFAULT, cancellable);
            const data = bytes.toArray();

            if (data.length > BATTERY_OFFSET &&
                data[0] === REPORT_ID_RESPONSE && data[1] === CMD_STATUS) {
                const decoded = decodeBattery(data[BATTERY_OFFSET]);
                if (decoded !== null)
                    return {status: 'ok', ...decoded};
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
            input?.close(null);
            stream?.close(null);
        } catch (e) {
            // already gone
        }
    }
}
