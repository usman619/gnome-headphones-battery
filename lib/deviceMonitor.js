import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ConnectionState,
    UPowerDeviceState,
    classifyBluezDevice,
    classifyUPowerDevice,
    classifyUsbAudioDevice,
    compareDevices,
    computeAggregatePercentage,
    hasHfpProfile,
    isGalaxyBudsDevice,
    normalizeMac,
} from './deviceUtils.js';

const BLUEZ_BUS_NAME = 'org.bluez';
const BLUEZ_ROOT_PATH = '/';
const BLUEZ_OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const BLUEZ_ADAPTER_IFACE = 'org.bluez.Adapter1';
const BLUEZ_DEVICE_IFACE = 'org.bluez.Device1';
const BLUEZ_BATTERY_IFACE = 'org.bluez.Battery1';
const BLUEZ_MEDIA_CONTROL_IFACE = 'org.bluez.MediaControl1';
const BLUEZ_GATT_CHAR_IFACE = 'org.bluez.GattCharacteristic1';
const GATT_BATTERY_LEVEL_UUID = '00002a19-0000-1000-8000-00805f9b34fb';

const UPOWER_BUS_NAME = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

const DBUS_PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';

const ACTION_TIMEOUT_MS = 25000;
const DISCONNECT_GUARD_MS = 3000;
const EXTERNAL_CONNECT_GRACE_MS = 3500;
const BATTERY_PROBE_TIMEOUT_MS = 6000;
const ERROR_DISPLAY_MS = 5000;
const EMIT_DEBOUNCE_MS = 80;
const USB_SCAN_DEBOUNCE_MS = 350;
const HEADSETCONTROL_POLL_SEC = 60;

const VALID_NOISE_MODES = new Set(['anc', 'ambient', 'off']);
const VALID_EQ_PRESETS = new Set(['normal', 'bass_boost', 'dynamic', 'clear', 'soft', 'treble_boost']);
const VALID_FIND_ACTIONS = new Set(['start', 'stop']);
const VALID_FIND_TARGETS = new Set(['left', 'right', 'both']);

function cloneBudsControls(controls) {
    if (!controls || typeof controls !== 'object')
        return null;
    return {
        noiseControl: controls.noiseControl ?? null,
        equalizer: controls.equalizer ?? null,
        touchpadLock: controls.touchpadLock ?? null,
        findMyEarbuds: controls.findMyEarbuds && typeof controls.findMyEarbuds === 'object'
            ? {...controls.findMyEarbuds}
            : {active: false, target: 'both'},
    };
}

/**
 * Unwraps a GLib.Variant recursively when present, or returns undefined.
 *
 * @param {Record<string, GLib.Variant>} dict
 * @param {string} key
 * @returns {*}
 */
function unpackProp(dict, key) {
    if (!dict || !(key in dict))
        return undefined;
    const val = dict[key];
    return val instanceof GLib.Variant ? val.recursiveUnpack() : val;
}

/**
 * Extracts the BlueZ Device1 object path from a nested GATT object path.
 *
 * @param {string} objPath
 * @returns {string|null}
 */
function parentBluezDevicePath(objPath) {
    const match = objPath.match(/^(\/org\/bluez\/[^/]+\/dev_[0-9A-Fa-f_]+)/);
    return match ? match[1] : null;
}

/**
 * Reads a small trimmed UTF-8 text file from sysfs, returning null on failure.
 *
 * @param {string} path
 * @returns {string|null}
 */
function readSysfsText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return null;
        return new TextDecoder().decode(bytes).trim();
    } catch (_e) {
        return null;
    }
}

/**
 * Finds the nearest ancestor sysfs directory containing USB idVendor and idProduct.
 *
 * @param {string} startPath
 * @returns {string|null}
 */
function findUsbDeviceSysfsDir(startPath) {
    let dir = startPath;
    for (let depth = 0; depth < 6 && dir && dir !== '/'; depth++) {
        if (GLib.file_test(`${dir}/idVendor`, GLib.FileTest.EXISTS) &&
            GLib.file_test(`${dir}/idProduct`, GLib.FileTest.EXISTS)) {
            return dir;
        }
        dir = GLib.path_get_dirname(dir);
    }
    return null;
}

/**
 * Checks whether a /sys/class/sound/cardN directory exposes a playback PCM device (pcmC<N>D*p).
 * Excludes capture-only USB webcams and standalone microphones.
 *
 * @param {string} cardDirPath
 * @returns {boolean}
 */
function hasPlaybackPcm(cardDirPath) {
    try {
        const dir = Gio.File.new_for_path(cardDirPath);
        const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            if (/^pcmC\d+D\d+p$/.test(info.get_name())) {
                enumerator.close(null);
                return true;
            }
        }
        enumerator.close(null);
    } catch (_e) {
        // Ignore unreadable sysfs entries
    }
    return false;
}

/**
 * Resolves a sysfs path that may contain symlinks (e.g. /sys/class/sound/card1 -> ../../devices/...).
 *
 * @param {string} path
 * @returns {string|null}
 */
function resolveSysfsPath(path) {
    try {
        let current = path;
        for (let hop = 0; hop < 8; hop++) {
            if (!GLib.file_test(current, GLib.FileTest.IS_SYMLINK))
                return current;
            const target = GLib.file_read_link(current);
            current = GLib.canonicalize_filename(target, GLib.path_get_dirname(current));
        }
        return current;
    } catch (_e) {
        return null;
    }
}

/**
 * Searches /sys/class/power_supply for a battery belonging to the given USB device sysfs path.
 *
 * @param {string} usbSysfsRealPath
 * @returns {{percentage: number, isCharging: boolean}|null}
 */
function readUsbSysfsBattery(usbSysfsRealPath) {
    try {
        const psRoot = Gio.File.new_for_path('/sys/class/power_supply');
        const enumerator = psRoot.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const name = info.get_name();
            const psReal = resolveSysfsPath(`/sys/class/power_supply/${name}`);
            if (!psReal)
                continue;

            const type = readSysfsText(`${psReal}/type`);
            if (type !== 'Battery')
                continue;

            const scope = readSysfsText(`${psReal}/scope`);
            if (scope && scope !== 'Device')
                continue;

            const devReal = resolveSysfsPath(`${psReal}/device`);
            if (devReal && devReal.startsWith(usbSysfsRealPath)) {
                const capStr = readSysfsText(`${psReal}/capacity`);
                const status = readSysfsText(`${psReal}/status`) || '';
                const cap = capStr !== null ? Number(capStr) : NaN;
                if (!Number.isNaN(cap) && cap >= 0 && cap <= 100) {
                    enumerator.close(null);
                    return {
                        percentage: Math.round(cap),
                        isCharging: /charging/i.test(status) && !/discharging/i.test(status),
                    };
                }
            }
        }
        enumerator.close(null);
    } catch (_e) {
        // Ignore
    }
    return null;
}

/**
 * Monitors Bluetooth (BlueZ), UPower, GATT Battery, Galaxy Buds RFCOMM,
 * HFP RFCOMM headsets (e.g. MR720), and USB wireless audio adapters.
 */
export class AudioDeviceMonitor {
    /**
     * @param {object} options
     * @param {string|null} [options.extensionPath=null]
     * @param {boolean} [options.includeSpeakers=true]
     * @param {(devices: object[], bluetoothPowered: boolean) => void} [options.onChange]
     */
    constructor({extensionPath = null, includeSpeakers = true, onChange = null} = {}) {
        this._extensionPath = extensionPath;
        this._includeSpeakers = includeSpeakers;
        this._onChange = onChange;

        this._bus = Gio.DBus.system;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;

        this._subscriptions = [];
        this._emitTimerId = 0;
        this._usbScanTimerId = 0;
        this._headsetControlTimerId = 0;

        this._sndMonitor = null;
        this._sndMonitorSignalId = 0;
        this._hasHeadsetControl = Boolean(GLib.find_program_in_path('headsetcontrol'));

        /** @type {Map<string, {powered: boolean, alias: string}>} */
        this._adapters = new Map();

        /** @type {Map<string, object>} */
        this._bluezDevices = new Map();

        /** @type {Map<string, object>} */
        this._upowerDevices = new Map();

        /** @type {Map<string, object>} key = usb device id (e.g. "usb:10d6:4801:card1") */
        this._usbAudioDevices = new Map();

        /** @type {Map<string, {percentage: number, isCharging: boolean}>} key = "vid:pid" */
        this._headsetControlBatteries = new Map();

        /** @type {Map<string, string>} GATT battery char path -> parent BlueZ device path */
        this._gattBatteryChars = new Map();

        /** @type {Map<string, {proc: Gio.Subprocess, cancellable: Gio.Cancellable, stdin: Gio.OutputStream, stdout: Gio.DataInputStream, writeQueue: Array<{bytes: Uint8Array, offset: number}>, writing: boolean}>} */
        this._budsHelpers = new Map();
        this._budsCmdSeq = 0;

        /** @type {Map<string, {proc: Gio.Subprocess, cancellable: Gio.Cancellable, stdin: Gio.OutputStream, stdout: Gio.DataInputStream}>} */
        this._hfpHelpers = new Map();
    }

    /**
     * Starts D-Bus signal listeners, USB audio monitor, and initial device scans.
     */
    start() {
        this._subscribeSignals();
        this._startUsbAudioMonitor();
        this.refresh();
    }

    /**
     * Updates the speaker inclusion preference and re-emits the device list.
     *
     * @param {boolean} includeSpeakers
     */
    setIncludeSpeakers(includeSpeakers) {
        if (this._includeSpeakers === includeSpeakers)
            return;
        this._includeSpeakers = includeSpeakers;
        this._scheduleEmit();
    }

    /**
     * Triggers a fresh async scan of BlueZ, UPower, USB audio adapters, and helpers.
     */
    refresh() {
        if (this._destroyed)
            return;
        this._loadBluezObjects();
        this._loadUPowerDevices();
        this._scanUsbAudioDevices();
    }

    /**
     * Returns whether at least one Bluetooth adapter is powered on.
     *
     * @returns {boolean}
     */
    isBluetoothPowered() {
        if (this._adapters.size === 0)
            return false;
        for (const adapter of this._adapters.values()) {
            if (adapter.powered)
                return true;
        }
        return false;
    }

    /**
     * Initiates an async BlueZ Connect() call and immediately marks the device as connecting.
     *
     * @param {string} bluezPath
     */
    connectDevice(bluezPath) {
        const dev = this._bluezDevices.get(bluezPath);
        if (!dev || this._destroyed)
            return;

        this._clearDeviceTimers(dev);
        dev.disconnectGuard = false;
        dev.lastError = null;
        dev.pendingState = ConnectionState.CONNECTING;
        dev.pendingTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTION_TIMEOUT_MS, () => {
            dev.pendingTimerId = 0;
            if (dev.pendingState === ConnectionState.CONNECTING) {
                dev.pendingState = null;
                this._setDeviceError(dev, 'Connection timed out');
                this._scheduleEmit();
            }
            return GLib.SOURCE_REMOVE;
        });

        this._scheduleEmit();

        this._bus.call(
            BLUEZ_BUS_NAME,
            bluezPath,
            BLUEZ_DEVICE_IFACE,
            'Connect',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            ACTION_TIMEOUT_MS,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    conn.call_finish(res);
                    this._clearPendingTimer(dev);
                    dev.pendingState = null;
                    dev.lastError = null;
                    this._syncDeviceHelpers(dev);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    this._clearPendingTimer(dev);
                    dev.pendingState = null;
                    const msg = this._friendlyDbusError(e, 'Could not connect');
                    if (msg)
                        this._setDeviceError(dev, msg);
                }
                this._scheduleEmit();
            }
        );
    }

    /**
     * Initiates an async BlueZ Disconnect() call and immediately marks the device as disconnecting.
     *
     * @param {string} bluezPath
     */
    disconnectDevice(bluezPath) {
        const dev = this._bluezDevices.get(bluezPath);
        if (!dev || this._destroyed)
            return;

        this._stopBudsHelper(bluezPath);
        this._stopHfpHelper(bluezPath);
        this._clearDeviceTimers(dev);
        dev.disconnectGuard = true;
        dev.lastError = null;
        dev.pendingState = ConnectionState.DISCONNECTING;
        dev.pendingTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTION_TIMEOUT_MS, () => {
            dev.pendingTimerId = 0;
            if (dev.pendingState === ConnectionState.DISCONNECTING) {
                dev.pendingState = null;
                this._clearDisconnectGuard(dev);
                this._scheduleEmit();
            }
            return GLib.SOURCE_REMOVE;
        });

        this._scheduleEmit();

        this._bus.call(
            BLUEZ_BUS_NAME,
            bluezPath,
            BLUEZ_DEVICE_IFACE,
            'Disconnect',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            ACTION_TIMEOUT_MS,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    conn.call_finish(res);
                    this._clearPendingTimer(dev);
                    this._stopBudsHelper(bluezPath);
                    this._stopHfpHelper(bluezPath);
                    dev.pendingState = null;
                    dev.connected = false;
                    dev.batteryPercentage = null;
                    dev.gattBatteryPercentage = null;
                    dev.budsBattery = null;
                    dev.budsControls = null;
                    dev.hfpBattery = null;
                    dev.mediaConnected = false;
                    this._finishBatteryProbe(dev);
                    this._finishExternalConnectGrace(dev);
                    dev.lastError = null;
                    // Keep disconnectGuard briefly so any in-flight GetManagedObjects
                    // snapshot cannot respawn an RFCOMM helper right after Disconnect().
                    this._armDisconnectGuardRelease(dev);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    this._clearPendingTimer(dev);
                    this._clearDisconnectGuard(dev);
                    dev.pendingState = null;
                    const msg = this._friendlyDbusError(e, 'Could not disconnect');
                    if (msg)
                        this._setDeviceError(dev, msg);
                }
                this._scheduleEmit();
            }
        );
    }

    /**
     * Sets Samsung Galaxy Buds Noise Control mode ('anc' | 'ambient' | 'off').
     *
     * @param {string} bluezPath
     * @param {'anc'|'ambient'|'off'} mode
     * @returns {boolean}
     */
    setBudsNoiseControl(bluezPath, mode) {
        if (!bluezPath || !VALID_NOISE_MODES.has(mode))
            return false;
        return this._sendBudsCommand(bluezPath, {
            id: String(++this._budsCmdSeq),
            cmd: 'set_noise_control',
            mode,
        });
    }

    /**
     * Sets Samsung Galaxy Buds Equalizer preset.
     *
     * @param {string} bluezPath
     * @param {'normal'|'bass_boost'|'dynamic'|'clear'|'soft'|'treble_boost'} preset
     * @returns {boolean}
     */
    setBudsEqualizer(bluezPath, preset) {
        if (!bluezPath || !VALID_EQ_PRESETS.has(preset))
            return false;
        return this._sendBudsCommand(bluezPath, {
            id: String(++this._budsCmdSeq),
            cmd: 'set_equalizer',
            preset,
        });
    }

    /**
     * Sets Samsung Galaxy Buds Touchpad Lock state.
     *
     * @param {string} bluezPath
     * @param {boolean} locked
     * @returns {boolean}
     */
    setBudsTouchpadLock(bluezPath, locked) {
        if (!bluezPath)
            return false;
        return this._sendBudsCommand(bluezPath, {
            id: String(++this._budsCmdSeq),
            cmd: 'set_touchpad_lock',
            locked: Boolean(locked),
        });
    }

    /**
     * Starts or stops Samsung Galaxy Buds "Find My Earbuds" beeping.
     *
     * @param {string} bluezPath
     * @param {'start'|'stop'} action
     * @param {'left'|'right'|'both'} [target='both']
     * @returns {boolean}
     */
    findBuds(bluezPath, action, target = 'both') {
        if (!bluezPath || !VALID_FIND_ACTIONS.has(action) || !VALID_FIND_TARGETS.has(target))
            return false;
        return this._sendBudsCommand(bluezPath, {
            id: String(++this._budsCmdSeq),
            cmd: 'find_earbuds',
            action,
            target,
        });
    }

    /**
     * Builds and returns the current deduplicated, sorted list of audio devices.
     *
     * @returns {object[]}
     */
    getDevices() {
        const devices = [];
        const matchedUPowerPaths = new Set();

        /** @type {Map<string, object>} */
        const upowerByMac = new Map();
        for (const udev of this._upowerDevices.values()) {
            if (udev.mac)
                upowerByMac.set(udev.mac, udev);
        }

        // 1. Process paired/connected BlueZ audio devices
        for (const bdev of this._bluezDevices.values()) {
            if (!bdev.paired && !bdev.connected && !bdev.pendingState)
                continue;

            const classification = classifyBluezDevice(
                {
                    icon: bdev.icon,
                    name: bdev.name,
                    btClass: bdev.btClass,
                    uuids: bdev.uuids,
                },
                this._includeSpeakers
            );

            if (!classification.isAudio)
                continue;

            const mac = normalizeMac(bdev.address) || normalizeMac(bdev.path);
            const udev = mac ? upowerByMac.get(mac) : null;
            if (udev)
                matchedUPowerPaths.add(udev.path);

            let state = ConnectionState.DISCONNECTED;
            if (bdev.pendingState)
                state = bdev.pendingState;
            else if (bdev.connected)
                state = bdev.externalConnecting ? ConnectionState.CONNECTING : ConnectionState.CONNECTED;

            const isBuds = isGalaxyBudsDevice({name: bdev.name, uuids: bdev.uuids});
            let percentage = null;
            let isCharging = false;
            let batteryDetails = null;
            let batteryLoading = false;

            if (state === ConnectionState.CONNECTED || state === ConnectionState.CONNECTING || state === ConnectionState.DISCONNECTING) {
                if (bdev.budsBattery) {
                    batteryDetails = {...bdev.budsBattery};
                    percentage = computeAggregatePercentage(batteryDetails);
                    isCharging = Boolean(
                        (batteryDetails.left === null || batteryDetails.leftCharging) &&
                        (batteryDetails.right === null || batteryDetails.rightCharging) &&
                        (batteryDetails.leftCharging || batteryDetails.rightCharging)
                    );
                } else if (typeof bdev.batteryPercentage === 'number' && !Number.isNaN(bdev.batteryPercentage)) {
                    percentage = Math.max(0, Math.min(100, Math.round(bdev.batteryPercentage)));
                } else if (typeof bdev.gattBatteryPercentage === 'number' && !Number.isNaN(bdev.gattBatteryPercentage)) {
                    percentage = Math.max(0, Math.min(100, Math.round(bdev.gattBatteryPercentage)));
                } else if (udev && udev.isPresent && typeof udev.percentage === 'number' && !Number.isNaN(udev.percentage)) {
                    percentage = Math.max(0, Math.min(100, Math.round(udev.percentage)));
                } else if (bdev.hfpBattery) {
                    percentage = bdev.hfpBattery.percentage;
                    isCharging = Boolean(bdev.hfpBattery.charging);
                } else if (bdev.batteryProbePending) {
                    batteryLoading = true;
                }

                if (udev && udev.state === UPowerDeviceState.CHARGING)
                    isCharging = true;
            }

            devices.push({
                id: mac || bdev.path,
                source: 'bluez',
                connectionType: 'bluetooth',
                bluezPath: bdev.path,
                upowerPath: udev ? udev.path : null,
                address: mac,
                name: bdev.name || mac || 'Bluetooth Audio',
                category: classification.category,
                state,
                percentage,
                batteryDetails,
                batteryLoading,
                batteryNote: null,
                isGalaxyBuds: isBuds,
                budsControls: cloneBudsControls(bdev.budsControls),
                isCharging,
                canControl: true,
                lastError: bdev.lastError || null,
            });
        }

        // 2. Process connected USB audio headsets / wireless USB adapters
        for (const usb of this._usbAudioDevices.values()) {
            const classification = classifyUsbAudioDevice(
                {
                    name: usb.product,
                    manufacturer: usb.manufacturer,
                    vendorId: usb.vendorId,
                    productId: usb.productId,
                },
                this._includeSpeakers
            );

            if (!classification.isAudio)
                continue;

            let percentage = null;
            let isCharging = false;

            // 2a. Match against UPower peripheral device by model name
            const matchedUPower = this._findMatchingUPowerForUsb(usb, matchedUPowerPaths);
            if (matchedUPower) {
                matchedUPowerPaths.add(matchedUPower.path);
                if (typeof matchedUPower.percentage === 'number' && !Number.isNaN(matchedUPower.percentage))
                    percentage = Math.max(0, Math.min(100, Math.round(matchedUPower.percentage)));
                if (matchedUPower.state === UPowerDeviceState.CHARGING)
                    isCharging = true;
            }

            // 2b. Check sysfs power_supply attached to this USB device
            if (percentage === null && usb.sysfsBattery) {
                percentage = usb.sysfsBattery.percentage;
                isCharging = usb.sysfsBattery.isCharging;
            }

            // 2c. Check headsetcontrol result if available
            const vidPidKey = `${usb.vendorId}:${usb.productId}`.toLowerCase();
            const hc = this._headsetControlBatteries.get(vidPidKey);
            if (percentage === null && hc) {
                percentage = hc.percentage;
                isCharging = hc.isCharging;
            }

            let batteryNote = null;
            if (percentage === null) {
                batteryNote = classification.noUsbBattery
                    ? 'USB adapter does not report battery — switch to Bluetooth for battery %'
                    : 'USB audio adapter · Battery not reported over USB';
            }

            devices.push({
                id: usb.id,
                source: 'usb',
                connectionType: 'usb',
                bluezPath: null,
                upowerPath: matchedUPower ? matchedUPower.path : null,
                address: null,
                name: usb.displayName,
                category: classification.category,
                state: ConnectionState.CONNECTED,
                percentage,
                batteryDetails: null,
                batteryLoading: false,
                batteryNote,
                isGalaxyBuds: false,
                budsControls: null,
                isCharging,
                canControl: false,
                lastError: null,
            });
        }

        // 3. Process remaining standalone UPower audio devices
        for (const udev of this._upowerDevices.values()) {
            if (matchedUPowerPaths.has(udev.path))
                continue;
            if (!udev.isPresent)
                continue;

            const classification = classifyUPowerDevice(
                {
                    type: udev.type,
                    powerSupply: udev.powerSupply,
                    model: udev.model,
                    nativePath: udev.nativePath,
                },
                this._includeSpeakers
            );

            if (!classification.isAudio)
                continue;

            const percentage = (typeof udev.percentage === 'number' && !Number.isNaN(udev.percentage))
                ? Math.max(0, Math.min(100, Math.round(udev.percentage)))
                : null;

            devices.push({
                id: udev.mac || udev.path,
                source: 'upower',
                connectionType: 'usb',
                bluezPath: null,
                upowerPath: udev.path,
                address: udev.mac,
                name: udev.model || 'Wireless Audio',
                category: classification.category,
                state: ConnectionState.CONNECTED,
                percentage,
                batteryDetails: null,
                batteryLoading: false,
                batteryNote: null,
                isGalaxyBuds: false,
                budsControls: null,
                isCharging: udev.state === UPowerDeviceState.CHARGING,
                canControl: false,
                lastError: null,
            });
        }

        devices.sort(compareDevices);
        return devices;
    }

    /**
     * Cleans up all D-Bus subscriptions, file monitors, helper processes, pending calls, and timers.
     */
    destroy() {
        this._destroyed = true;
        this._onChange = null;

        for (const path of [...this._budsHelpers.keys()])
            this._stopBudsHelper(path);

        for (const path of [...this._hfpHelpers.keys()])
            this._stopHfpHelper(path);

        if (this._sndMonitor) {
            if (this._sndMonitorSignalId)
                this._sndMonitor.disconnect(this._sndMonitorSignalId);
            this._sndMonitor.cancel();
            this._sndMonitor = null;
            this._sndMonitorSignalId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._emitTimerId) {
            GLib.source_remove(this._emitTimerId);
            this._emitTimerId = 0;
        }

        if (this._usbScanTimerId) {
            GLib.source_remove(this._usbScanTimerId);
            this._usbScanTimerId = 0;
        }

        if (this._headsetControlTimerId) {
            GLib.source_remove(this._headsetControlTimerId);
            this._headsetControlTimerId = 0;
        }

        for (const id of this._subscriptions)
            this._bus.signal_unsubscribe(id);
        this._subscriptions = [];

        for (const dev of this._bluezDevices.values())
            this._clearDeviceTimers(dev);

        this._adapters.clear();
        this._bluezDevices.clear();
        this._upowerDevices.clear();
        this._usbAudioDevices.clear();
        this._headsetControlBatteries.clear();
        this._gattBatteryChars.clear();
    }

    _subscribeSignals() {
        // BlueZ ObjectManager: InterfacesAdded
        this._subscriptions.push(
            this._bus.signal_subscribe(
                BLUEZ_BUS_NAME,
                BLUEZ_OBJECT_MANAGER_IFACE,
                'InterfacesAdded',
                BLUEZ_ROOT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [objPath, ifacesVariant] = params.deepUnpack();
                    this._handleBluezInterfacesAdded(objPath, ifacesVariant);
                }
            )
        );

        // BlueZ ObjectManager: InterfacesRemoved
        this._subscriptions.push(
            this._bus.signal_subscribe(
                BLUEZ_BUS_NAME,
                BLUEZ_OBJECT_MANAGER_IFACE,
                'InterfacesRemoved',
                BLUEZ_ROOT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [objPath, ifaceNames] = params.deepUnpack();
                    this._handleBluezInterfacesRemoved(objPath, ifaceNames);
                }
            )
        );

        // BlueZ PropertiesChanged (across all objects on org.bluez)
        this._subscriptions.push(
            this._bus.signal_subscribe(
                BLUEZ_BUS_NAME,
                DBUS_PROPERTIES_IFACE,
                'PropertiesChanged',
                null,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, objPath, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [ifaceName, changedProps, invalidatedProps] = params.deepUnpack();
                    this._handleBluezPropertiesChanged(objPath, ifaceName, changedProps, invalidatedProps);
                }
            )
        );

        // UPower DeviceAdded
        this._subscriptions.push(
            this._bus.signal_subscribe(
                UPOWER_BUS_NAME,
                UPOWER_IFACE,
                'DeviceAdded',
                UPOWER_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [devicePath] = params.deepUnpack();
                    this._loadSingleUPowerDevice(devicePath);
                }
            )
        );

        // UPower DeviceRemoved
        this._subscriptions.push(
            this._bus.signal_subscribe(
                UPOWER_BUS_NAME,
                UPOWER_IFACE,
                'DeviceRemoved',
                UPOWER_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [devicePath] = params.deepUnpack();
                    if (this._upowerDevices.delete(devicePath))
                        this._scheduleEmit();
                }
            )
        );

        // UPower PropertiesChanged (across all UPower device objects)
        this._subscriptions.push(
            this._bus.signal_subscribe(
                UPOWER_BUS_NAME,
                DBUS_PROPERTIES_IFACE,
                'PropertiesChanged',
                null,
                UPOWER_DEVICE_IFACE,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, objPath, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    const [_ifaceName, changedProps] = params.deepUnpack();
                    this._handleUPowerPropertiesChanged(objPath, changedProps);
                }
            )
        );
    }

    _startUsbAudioMonitor() {
        try {
            const sndDir = Gio.File.new_for_path('/dev/snd');
            this._sndMonitor = sndDir.monitor_directory(Gio.FileMonitorFlags.NONE, this._cancellable);
            this._sndMonitorSignalId = this._sndMonitor.connect('changed', () => {
                if (this._destroyed)
                    return;
                if (this._usbScanTimerId)
                    GLib.source_remove(this._usbScanTimerId);
                this._usbScanTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, USB_SCAN_DEBOUNCE_MS, () => {
                    this._usbScanTimerId = 0;
                    if (!this._destroyed)
                        this._scanUsbAudioDevices();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (_e) {
            // /dev/snd may not be monitorable in sandboxed test environments
        }
    }

    _scanUsbAudioDevices() {
        if (this._destroyed)
            return;

        const found = new Map();

        try {
            const soundRoot = Gio.File.new_for_path('/sys/class/sound');
            const enumerator = soundRoot.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const cardName = info.get_name();
                if (!/^card\d+$/.test(cardName))
                    continue;

                const cardReal = resolveSysfsPath(`/sys/class/sound/${cardName}`);
                if (!cardReal || !hasPlaybackPcm(cardReal))
                    continue;

                const deviceRealPath = resolveSysfsPath(`${cardReal}/device`);
                if (!deviceRealPath)
                    continue;

                const usbDir = findUsbDeviceSysfsDir(deviceRealPath);
                if (!usbDir)
                    continue;

                const vendorId = (readSysfsText(`${usbDir}/idVendor`) || '').toLowerCase();
                const productId = (readSysfsText(`${usbDir}/idProduct`) || '').toLowerCase();
                if (!vendorId || !productId)
                    continue;

                const product = readSysfsText(`${usbDir}/product`) || '';
                const manufacturer = readSysfsText(`${usbDir}/manufacturer`) || '';
                const cardId = readSysfsText(`${cardReal}/id`) || cardName;

                let displayName = product;
                if (!displayName || /^usb\s*audio/i.test(displayName))
                    displayName = manufacturer ? `${manufacturer} ${product || 'USB Headset'}`.trim() : cardId;

                const id = `usb:${vendorId}:${productId}:${cardName}`;
                found.set(id, {
                    id,
                    cardName,
                    vendorId,
                    productId,
                    manufacturer,
                    product,
                    displayName,
                    usbDir,
                    sysfsBattery: readUsbSysfsBattery(usbDir),
                });
            }
            enumerator.close(null);
        } catch (_e) {
            // Ignore sysfs read errors
        }

        this._usbAudioDevices = found;

        if (this._hasHeadsetControl) {
            if (found.size > 0) {
                this._queryHeadsetControl();
                this._ensureHeadsetControlPolling();
            } else {
                this._headsetControlBatteries.clear();
                this._stopHeadsetControlPolling();
            }
        }

        this._scheduleEmit();
    }

    _ensureHeadsetControlPolling() {
        if (this._headsetControlTimerId || !this._hasHeadsetControl)
            return;
        this._headsetControlTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            HEADSETCONTROL_POLL_SEC,
            () => {
                if (this._destroyed || this._usbAudioDevices.size === 0) {
                    this._headsetControlTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._queryHeadsetControl();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopHeadsetControlPolling() {
        if (this._headsetControlTimerId) {
            GLib.source_remove(this._headsetControlTimerId);
            this._headsetControlTimerId = 0;
        }
    }

    _queryHeadsetControl() {
        if (this._destroyed || !this._hasHeadsetControl)
            return;

        try {
            const proc = Gio.Subprocess.new(
                ['headsetcontrol', '-b', '-o', 'json'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (!stdout)
                        return;
                    const parsed = JSON.parse(stdout);
                    const list = Array.isArray(parsed.devices) ? parsed.devices : [];
                    const nextMap = new Map();
                    for (const entry of list) {
                        const vid = String(entry.id_vendor || '').replace(/^0x/i, '').toLowerCase().padStart(4, '0');
                        const pid = String(entry.id_product || '').replace(/^0x/i, '').toLowerCase().padStart(4, '0');
                        const batt = entry.battery;
                        if (batt && typeof batt.level === 'number' && batt.level >= 0 && batt.level <= 100) {
                            nextMap.set(`${vid}:${pid}`, {
                                percentage: Math.round(batt.level),
                                isCharging: String(batt.status || '').toUpperCase().includes('CHARGING'),
                            });
                        }
                    }
                    this._headsetControlBatteries = nextMap;
                    this._scheduleEmit();
                } catch (_e) {
                    // headsetcontrol unsupported or invalid output
                }
            });
        } catch (_e) {
            // headsetcontrol unavailable
        }
    }

    _findMatchingUPowerForUsb(usb, alreadyMatched) {
        const needle = (usb.product || usb.displayName || '').toLowerCase().trim();
        if (!needle)
            return null;

        for (const udev of this._upowerDevices.values()) {
            if (alreadyMatched.has(udev.path) || udev.powerSupply || !udev.isPresent)
                continue;
            const model = (udev.model || '').toLowerCase();
            if (model && (model.includes(needle) || needle.includes(model)))
                return udev;
        }
        return null;
    }

    _loadBluezObjects() {
        this._bus.call(
            BLUEZ_BUS_NAME,
            BLUEZ_ROOT_PATH,
            BLUEZ_OBJECT_MANAGER_IFACE,
            'GetManagedObjects',
            null,
            new GLib.VariantType('(a{oa{sa{sv}}})'),
            Gio.DBusCallFlags.NONE,
            5000,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [objects] = reply.deepUnpack();

                    // Preserve active pending state & helper telemetry across refresh
                    const prevState = new Map();
                    for (const [path, dev] of this._bluezDevices.entries()) {
                        prevState.set(path, {
                            pendingState: dev.pendingState,
                            pendingTimerId: dev.pendingTimerId,
                            disconnectGuard: dev.disconnectGuard,
                            disconnectGuardTimerId: dev.disconnectGuardTimerId,
                            budsBattery: dev.budsBattery,
                            budsControls: dev.budsControls,
                            hfpBattery: dev.hfpBattery,
                        });
                        if (!dev.pendingState && !dev.disconnectGuard)
                            this._clearDeviceTimers(dev);
                    }

                    this._adapters.clear();
                    this._bluezDevices.clear();
                    this._gattBatteryChars.clear();

                    // First pass: adapters and devices
                    for (const [objPath, ifaces] of Object.entries(objects)) {
                        if (BLUEZ_ADAPTER_IFACE in ifaces || BLUEZ_DEVICE_IFACE in ifaces) {
                            this._ingestBluezObject(objPath, ifaces, true);
                            const saved = prevState.get(objPath);
                            const dev = this._bluezDevices.get(objPath);
                            if (saved && dev) {
                                if (saved.pendingState) {
                                    dev.pendingState = saved.pendingState;
                                    dev.pendingTimerId = saved.pendingTimerId;
                                }
                                if (saved.disconnectGuard) {
                                    dev.disconnectGuard = true;
                                    dev.disconnectGuardTimerId = saved.disconnectGuardTimerId;
                                }
                                if (dev.connected && !dev.disconnectGuard && saved.budsBattery)
                                    dev.budsBattery = saved.budsBattery;
                                if (dev.connected && !dev.disconnectGuard && saved.budsControls)
                                    dev.budsControls = saved.budsControls;
                                if (dev.connected && !dev.disconnectGuard && saved.hfpBattery)
                                    dev.hfpBattery = saved.hfpBattery;
                            }
                        }
                    }

                    // Second pass: GATT battery characteristics
                    for (const [objPath, ifaces] of Object.entries(objects)) {
                        if (BLUEZ_GATT_CHAR_IFACE in ifaces)
                            this._ingestGattCharacteristic(objPath, ifaces[BLUEZ_GATT_CHAR_IFACE]);
                    }

                    // Sync Buds and HFP helpers
                    for (const path of [...this._budsHelpers.keys()]) {
                        if (!this._bluezDevices.has(path))
                            this._stopBudsHelper(path);
                    }
                    for (const path of [...this._hfpHelpers.keys()]) {
                        if (!this._bluezDevices.has(path))
                            this._stopHfpHelper(path);
                    }
                    for (const dev of this._bluezDevices.values())
                        this._syncDeviceHelpers(dev);

                    this._scheduleEmit();
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    this._adapters.clear();
                    this._bluezDevices.clear();
                    this._gattBatteryChars.clear();
                    for (const path of [...this._budsHelpers.keys()])
                        this._stopBudsHelper(path);
                    for (const path of [...this._hfpHelpers.keys()])
                        this._stopHfpHelper(path);
                    this._scheduleEmit();
                }
            }
        );
    }

    _ingestBluezObject(objPath, ifaces, isInitialLoad = false) {
        if (BLUEZ_ADAPTER_IFACE in ifaces) {
            const props = ifaces[BLUEZ_ADAPTER_IFACE];
            this._adapters.set(objPath, {
                powered: Boolean(unpackProp(props, 'Powered')),
                alias: unpackProp(props, 'Alias') || 'Bluetooth',
            });
        }

        if (BLUEZ_DEVICE_IFACE in ifaces) {
            const props = ifaces[BLUEZ_DEVICE_IFACE];
            const existing = this._bluezDevices.get(objPath);
            const dev = existing || {
                path: objPath,
                address: null,
                name: '',
                icon: '',
                btClass: 0,
                uuids: [],
                paired: false,
                connected: false,
                servicesResolved: false,
                mediaConnected: false,
                batteryPercentage: null,
                gattBatteryPercentage: null,
                budsBattery: null,
                budsControls: null,
                hfpBattery: null,
                batteryProbePending: false,
                batteryProbeTimerId: 0,
                pendingState: null,
                pendingTimerId: 0,
                disconnectGuard: false,
                disconnectGuardTimerId: 0,
                externalConnecting: false,
                graceTimerId: 0,
                lastError: null,
                errorTimerId: 0,
            };

            const address = unpackProp(props, 'Address');
            const alias = unpackProp(props, 'Alias');
            const name = unpackProp(props, 'Name');
            const icon = unpackProp(props, 'Icon');
            const btClass = unpackProp(props, 'Class');
            const uuids = unpackProp(props, 'UUIDs');
            const paired = unpackProp(props, 'Paired');
            const connected = unpackProp(props, 'Connected');
            const servicesResolved = unpackProp(props, 'ServicesResolved');

            if (address !== undefined)
                dev.address = address;
            if (alias !== undefined && alias)
                dev.name = alias;
            else if (name !== undefined && name && !dev.name)
                dev.name = name;
            if (icon !== undefined)
                dev.icon = icon;
            if (btClass !== undefined)
                dev.btClass = btClass;
            if (uuids !== undefined)
                dev.uuids = uuids;
            if (paired !== undefined)
                dev.paired = Boolean(paired);
            if (connected !== undefined)
                dev.connected = Boolean(connected);
            if (servicesResolved !== undefined)
                dev.servicesResolved = Boolean(servicesResolved);

            if (BLUEZ_BATTERY_IFACE in ifaces) {
                const pct = unpackProp(ifaces[BLUEZ_BATTERY_IFACE], 'Percentage');
                if (pct !== undefined)
                    dev.batteryPercentage = Number(pct);
            }

            if (BLUEZ_MEDIA_CONTROL_IFACE in ifaces) {
                const mc = unpackProp(ifaces[BLUEZ_MEDIA_CONTROL_IFACE], 'Connected');
                if (mc !== undefined)
                    dev.mediaConnected = Boolean(mc);
            }

            if (!isInitialLoad && dev.connected && !dev.servicesResolved && !dev.mediaConnected && dev.batteryPercentage === null && !dev.pendingState)
                this._startExternalConnectGrace(dev);

            this._bluezDevices.set(objPath, dev);
            if (!isInitialLoad)
                this._syncDeviceHelpers(dev);
        } else if (BLUEZ_BATTERY_IFACE in ifaces && this._bluezDevices.has(objPath)) {
            const dev = this._bluezDevices.get(objPath);
            const pct = unpackProp(ifaces[BLUEZ_BATTERY_IFACE], 'Percentage');
            if (pct !== undefined) {
                dev.batteryPercentage = Number(pct);
                this._finishExternalConnectGrace(dev);
                this._stopHfpHelper(objPath);
            }
        } else if (BLUEZ_MEDIA_CONTROL_IFACE in ifaces && this._bluezDevices.has(objPath)) {
            const dev = this._bluezDevices.get(objPath);
            const mc = unpackProp(ifaces[BLUEZ_MEDIA_CONTROL_IFACE], 'Connected');
            if (mc !== undefined) {
                dev.mediaConnected = Boolean(mc);
                if (dev.mediaConnected)
                    this._finishExternalConnectGrace(dev);
            }
        } else if (BLUEZ_GATT_CHAR_IFACE in ifaces) {
            this._ingestGattCharacteristic(objPath, ifaces[BLUEZ_GATT_CHAR_IFACE]);
        }
    }

    _ingestGattCharacteristic(charPath, props) {
        const uuid = String(unpackProp(props, 'UUID') || '').toLowerCase();
        if (uuid !== GATT_BATTERY_LEVEL_UUID)
            return;

        const devPath = parentBluezDevicePath(charPath);
        if (!devPath)
            return;

        this._gattBatteryChars.set(charPath, devPath);
        const dev = this._bluezDevices.get(devPath);
        if (!dev)
            return;

        const value = unpackProp(props, 'Value');
        if (Array.isArray(value) && value.length > 0 && value[0] <= 100) {
            dev.gattBatteryPercentage = Number(value[0]);
            this._finishExternalConnectGrace(dev);
            this._stopHfpHelper(devPath);
        } else if (dev.connected) {
            this._readGattBatteryValue(charPath, devPath);
        }
    }

    _readGattBatteryValue(charPath, devPath) {
        this._bus.call(
            BLUEZ_BUS_NAME,
            charPath,
            BLUEZ_GATT_CHAR_IFACE,
            'ReadValue',
            new GLib.Variant('(a{sv})', [{}]),
            new GLib.VariantType('(ay)'),
            Gio.DBusCallFlags.NONE,
            4000,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [bytes] = reply.deepUnpack();
                    const dev = this._bluezDevices.get(devPath);
                    if (dev && Array.isArray(bytes) && bytes.length > 0 && bytes[0] <= 100) {
                        dev.gattBatteryPercentage = Number(bytes[0]);
                        this._finishExternalConnectGrace(dev);
                        this._stopHfpHelper(devPath);
                        this._scheduleEmit();
                    }
                } catch (_e) {
                    // Characteristic may not be readable yet
                }
            }
        );
    }

    _handleBluezInterfacesAdded(objPath, ifaces) {
        this._ingestBluezObject(objPath, ifaces, false);
        this._scheduleEmit();
    }

    _handleBluezInterfacesRemoved(objPath, ifaceNames) {
        let changed = false;

        if (ifaceNames.includes(BLUEZ_ADAPTER_IFACE))
            changed = this._adapters.delete(objPath) || changed;

        if (ifaceNames.includes(BLUEZ_GATT_CHAR_IFACE))
            this._gattBatteryChars.delete(objPath);

        if (ifaceNames.includes(BLUEZ_DEVICE_IFACE)) {
            const dev = this._bluezDevices.get(objPath);
            if (dev) {
                this._stopBudsHelper(objPath);
                this._stopHfpHelper(objPath);
                this._clearDeviceTimers(dev);
                this._bluezDevices.delete(objPath);
                changed = true;
            }
        } else if (this._bluezDevices.has(objPath)) {
            const dev = this._bluezDevices.get(objPath);
            if (ifaceNames.includes(BLUEZ_BATTERY_IFACE)) {
                dev.batteryPercentage = null;
                this._syncDeviceHelpers(dev);
                changed = true;
            }
            if (ifaceNames.includes(BLUEZ_MEDIA_CONTROL_IFACE)) {
                dev.mediaConnected = false;
                changed = true;
            }
        }

        if (changed)
            this._scheduleEmit();
    }

    _handleBluezPropertiesChanged(objPath, ifaceName, changedProps, invalidatedProps) {
        if (ifaceName === BLUEZ_ADAPTER_IFACE) {
            const adapter = this._adapters.get(objPath) || {powered: false, alias: 'Bluetooth'};
            const powered = unpackProp(changedProps, 'Powered');
            const alias = unpackProp(changedProps, 'Alias');
            if (powered !== undefined)
                adapter.powered = Boolean(powered);
            if (alias !== undefined)
                adapter.alias = alias;
            this._adapters.set(objPath, adapter);
            this._scheduleEmit();
            return;
        }

        if (ifaceName === BLUEZ_GATT_CHAR_IFACE) {
            const devPath = this._gattBatteryChars.get(objPath);
            if (devPath) {
                const dev = this._bluezDevices.get(devPath);
                const value = unpackProp(changedProps, 'Value');
                if (dev && Array.isArray(value) && value.length > 0 && value[0] <= 100) {
                    dev.gattBatteryPercentage = Number(value[0]);
                    this._finishExternalConnectGrace(dev);
                    this._stopHfpHelper(devPath);
                    this._scheduleEmit();
                }
            }
            return;
        }

        const dev = this._bluezDevices.get(objPath);
        if (!dev)
            return;

        let changed = false;

        if (ifaceName === BLUEZ_DEVICE_IFACE) {
            const alias = unpackProp(changedProps, 'Alias');
            const name = unpackProp(changedProps, 'Name');
            const icon = unpackProp(changedProps, 'Icon');
            const btClass = unpackProp(changedProps, 'Class');
            const uuids = unpackProp(changedProps, 'UUIDs');
            const paired = unpackProp(changedProps, 'Paired');
            const connected = unpackProp(changedProps, 'Connected');
            const servicesResolved = unpackProp(changedProps, 'ServicesResolved');

            if (alias !== undefined && alias) {
                dev.name = alias;
                changed = true;
            } else if (name !== undefined && name && !dev.name) {
                dev.name = name;
                changed = true;
            }
            if (icon !== undefined) {
                dev.icon = icon;
                changed = true;
            }
            if (btClass !== undefined) {
                dev.btClass = btClass;
                changed = true;
            }
            if (uuids !== undefined) {
                dev.uuids = uuids;
                changed = true;
            }
            if (paired !== undefined) {
                dev.paired = Boolean(paired);
                changed = true;
            }
            if (servicesResolved !== undefined) {
                dev.servicesResolved = Boolean(servicesResolved);
                if (dev.servicesResolved)
                    this._finishExternalConnectGrace(dev);
                changed = true;
            }
            if (connected !== undefined) {
                const wasConnected = dev.connected;
                dev.connected = Boolean(connected);
                if (dev.connected && !wasConnected) {
                    if (!dev.pendingState && !dev.servicesResolved && !dev.mediaConnected && dev.batteryPercentage === null)
                        this._startExternalConnectGrace(dev);
                    if (dev.pendingState === ConnectionState.CONNECTING) {
                        this._clearPendingTimer(dev);
                        dev.pendingState = null;
                    }
                    this._syncDeviceHelpers(dev);
                } else if (!dev.connected) {
                    this._stopBudsHelper(dev.path);
                    this._stopHfpHelper(dev.path);
                    this._finishExternalConnectGrace(dev);
                    dev.batteryPercentage = null;
                    dev.gattBatteryPercentage = null;
                    dev.budsBattery = null;
                    dev.budsControls = null;
                    dev.hfpBattery = null;
                    this._finishBatteryProbe(dev);
                    dev.mediaConnected = false;
                    if (dev.pendingState === ConnectionState.DISCONNECTING) {
                        this._clearPendingTimer(dev);
                        dev.pendingState = null;
                    }
                    this._clearDisconnectGuard(dev);
                }
                changed = true;
            }
        } else if (ifaceName === BLUEZ_BATTERY_IFACE) {
            const pct = unpackProp(changedProps, 'Percentage');
            if (pct !== undefined) {
                dev.batteryPercentage = Number(pct);
                this._finishExternalConnectGrace(dev);
                this._stopHfpHelper(dev.path);
                changed = true;
            } else if (Array.isArray(invalidatedProps) && invalidatedProps.includes('Percentage')) {
                dev.batteryPercentage = null;
                this._syncDeviceHelpers(dev);
                changed = true;
            }
        } else if (ifaceName === BLUEZ_MEDIA_CONTROL_IFACE) {
            const mc = unpackProp(changedProps, 'Connected');
            if (mc !== undefined) {
                dev.mediaConnected = Boolean(mc);
                if (dev.mediaConnected)
                    this._finishExternalConnectGrace(dev);
                changed = true;
            }
        }

        if (changed)
            this._scheduleEmit();
    }

    _syncDeviceHelpers(dev) {
        this._syncBudsHelper(dev);
        this._syncHfpHelper(dev);
    }

    _syncBudsHelper(dev) {
        if (this._destroyed || !this._extensionPath)
            return;

        const shouldRun = dev.connected &&
            !dev.disconnectGuard &&
            dev.pendingState !== ConnectionState.DISCONNECTING &&
            isGalaxyBudsDevice({name: dev.name, uuids: dev.uuids});

        if (!shouldRun) {
            this._stopBudsHelper(dev.path);
            return;
        }

        if (this._budsHelpers.has(dev.path))
            return;

        const mac = normalizeMac(dev.address) || normalizeMac(dev.path);
        if (!mac)
            return;

        const helperScript = `${this._extensionPath}/lib/galaxyBudsHelper.py`;
        if (!GLib.file_test(helperScript, GLib.FileTest.EXISTS))
            return;

        try {
            const argv = ['python3', helperScript, mac, '--watch-stdin', '--bluez-path', dev.path];
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE
            );

            const cancellable = new Gio.Cancellable();
            const stdin = proc.get_stdin_pipe();
            const stdout = new Gio.DataInputStream({
                base_stream: proc.get_stdout_pipe(),
                close_base_stream: true,
            });

            const entry = {
                proc,
                cancellable,
                stdin,
                stdout,
                writeQueue: [],
                writing: false,
            };
            this._budsHelpers.set(dev.path, entry);
            if (!dev.budsBattery)
                this._startBatteryProbe(dev);

            this._readBudsLine(dev.path, entry);

            proc.wait_async(cancellable, (p, res) => {
                try {
                    p.wait_finish(res);
                } catch (_e) {
                    // Cancelled during shutdown
                }
                if (this._budsHelpers.get(dev.path) === entry) {
                    this._budsHelpers.delete(dev.path);
                    this._scheduleEmit();
                }
            });
        } catch (e) {
            console.error(`[headphones-battery] Failed to launch Galaxy Buds helper: ${e.message}`);
        }
    }

    _sendBudsCommand(bluezPath, payloadObj) {
        if (this._destroyed || !bluezPath)
            return false;

        const entry = this._budsHelpers.get(bluezPath);
        if (!entry || !entry.stdin)
            return false;

        if (!Array.isArray(entry.writeQueue))
            entry.writeQueue = [];

        const line = `${JSON.stringify(payloadObj)}\n`;
        const bytes = new TextEncoder().encode(line);
        entry.writeQueue.push({bytes, offset: 0});
        this._drainBudsWriteQueue(bluezPath, entry);
        return true;
    }

    _drainBudsWriteQueue(devPath, entry) {
        if (this._destroyed || this._budsHelpers.get(devPath) !== entry)
            return;
        if (entry.writing || !entry.writeQueue || entry.writeQueue.length === 0)
            return;

        entry.writing = true;
        const item = entry.writeQueue[0];
        const remainingSlice = item.offset > 0 ? item.bytes.subarray(item.offset) : item.bytes;
        const gbytes = new GLib.Bytes(remainingSlice);

        try {
            entry.stdin.write_bytes_async(
                gbytes,
                GLib.PRIORITY_DEFAULT,
                entry.cancellable || this._cancellable,
                (stream, res) => {
                    let bytesWritten = 0;
                    let writeErr = null;
                    try {
                        bytesWritten = stream.write_bytes_finish(res);
                    } catch (e) {
                        writeErr = e;
                    }

                    entry.writing = false;

                    if (this._destroyed || this._budsHelpers.get(devPath) !== entry)
                        return;

                    if (writeErr) {
                        if (writeErr.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            return;
                        entry.writeQueue.shift();
                        const dev = this._bluezDevices.get(devPath);
                        if (dev) {
                            this._setDeviceError(dev, 'Failed to send Galaxy Buds command');
                            this._scheduleEmit();
                        }
                        this._drainBudsWriteQueue(devPath, entry);
                        return;
                    }

                    if (bytesWritten <= 0) {
                        entry.writeQueue.shift();
                    } else {
                        item.offset += bytesWritten;
                        if (item.offset >= item.bytes.length)
                            entry.writeQueue.shift();
                    }

                    this._drainBudsWriteQueue(devPath, entry);
                }
            );
        } catch (_e) {
            entry.writing = false;
            entry.writeQueue.shift();
            const dev = this._bluezDevices.get(devPath);
            if (dev) {
                this._setDeviceError(dev, 'Failed to send Galaxy Buds command');
                this._scheduleEmit();
            }
            this._drainBudsWriteQueue(devPath, entry);
        }
    }

    _readBudsLine(devPath, entry) {
        if (this._destroyed || this._budsHelpers.get(devPath) !== entry)
            return;

        entry.stdout.read_line_async(GLib.PRIORITY_DEFAULT, entry.cancellable, (stream, res) => {
            if (this._destroyed || this._budsHelpers.get(devPath) !== entry)
                return;

            try {
                const [lineBytes] = stream.read_line_finish_utf8(res);
                if (lineBytes === null)
                    return;

                const trimmed = lineBytes.trim();
                if (trimmed) {
                    let data = null;
                    try {
                        data = JSON.parse(trimmed);
                    } catch (parseErr) {
                        console.warn(`[headphones-battery] Ignoring non-JSON Galaxy Buds helper output: ${parseErr.message}`);
                    }
                    const dev = data && typeof data === 'object' ? this._bluezDevices.get(devPath) : null;
                    if (dev) {
                        this._finishBatteryProbe(dev);
                        const hasBatteryFields = 'left' in data || 'right' in data || 'case' in data;
                        if (!data.probeDone && hasBatteryFields) {
                            dev.budsBattery = {
                                left: typeof data.left === 'number' ? data.left : null,
                                right: typeof data.right === 'number' ? data.right : null,
                                case: typeof data.case === 'number' ? data.case : null,
                                leftPlacement: data.leftPlacement || null,
                                rightPlacement: data.rightPlacement || null,
                                leftCharging: Boolean(data.leftCharging),
                                rightCharging: Boolean(data.rightCharging),
                            };
                            this._finishExternalConnectGrace(dev);
                        }
                        if (data.budsControls && typeof data.budsControls === 'object') {
                            const prev = dev.budsControls || {};
                            const nextFind = data.budsControls.findMyEarbuds && typeof data.budsControls.findMyEarbuds === 'object'
                                ? {...data.budsControls.findMyEarbuds}
                                : (prev.findMyEarbuds ? {...prev.findMyEarbuds} : {active: false, target: 'both'});
                            dev.budsControls = {
                                noiseControl: 'noiseControl' in data.budsControls
                                    ? data.budsControls.noiseControl
                                    : (prev.noiseControl ?? null),
                                equalizer: 'equalizer' in data.budsControls
                                    ? data.budsControls.equalizer
                                    : (prev.equalizer ?? null),
                                touchpadLock: 'touchpadLock' in data.budsControls
                                    ? data.budsControls.touchpadLock
                                    : (prev.touchpadLock ?? null),
                                findMyEarbuds: nextFind,
                            };
                            this._finishExternalConnectGrace(dev);
                        }
                        if (data.cmdAck === true && data.ok === false)
                            this._setDeviceError(dev, data.error || 'Galaxy Buds command failed');
                        this._scheduleEmit();
                    }
                }

                this._readBudsLine(devPath, entry);
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
            }
        });
    }

    _stopBudsHelper(devPath) {
        const entry = this._budsHelpers.get(devPath);
        if (!entry)
            return;

        this._budsHelpers.delete(devPath);
        this._terminateHelperEntry(entry);
    }

    _syncHfpHelper(dev) {
        if (this._destroyed || !this._extensionPath)
            return;

        const classification = classifyBluezDevice(
            {
                icon: dev.icon,
                name: dev.name,
                btClass: dev.btClass,
                uuids: dev.uuids,
            },
            this._includeSpeakers
        );

        const hasNativeBattery = (typeof dev.batteryPercentage === 'number' && !Number.isNaN(dev.batteryPercentage)) ||
            (typeof dev.gattBatteryPercentage === 'number' && !Number.isNaN(dev.gattBatteryPercentage));

        const shouldRun = dev.connected &&
            !dev.disconnectGuard &&
            dev.pendingState !== ConnectionState.DISCONNECTING &&
            classification.isAudio &&
            !isGalaxyBudsDevice({name: dev.name, uuids: dev.uuids}) &&
            hasHfpProfile(dev.uuids) &&
            !hasNativeBattery;

        if (!shouldRun) {
            this._stopHfpHelper(dev.path);
            return;
        }

        if (this._hfpHelpers.has(dev.path))
            return;

        const mac = normalizeMac(dev.address) || normalizeMac(dev.path);
        if (!mac)
            return;

        const helperScript = `${this._extensionPath}/lib/hfpBatteryHelper.py`;
        if (!GLib.file_test(helperScript, GLib.FileTest.EXISTS))
            return;

        try {
            const argv = ['python3', helperScript, mac, '--watch-stdin', '--bluez-path', dev.path, '--interval', '90'];
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE
            );

            const cancellable = new Gio.Cancellable();
            const stdin = proc.get_stdin_pipe();
            const stdout = new Gio.DataInputStream({
                base_stream: proc.get_stdout_pipe(),
                close_base_stream: true,
            });

            const entry = {proc, cancellable, stdin, stdout};
            this._hfpHelpers.set(dev.path, entry);
            if (!dev.hfpBattery)
                this._startBatteryProbe(dev);

            this._readHfpLine(dev.path, entry);

            proc.wait_async(cancellable, (p, res) => {
                try {
                    p.wait_finish(res);
                } catch (_e) {
                    // Cancelled during shutdown
                }
                if (this._hfpHelpers.get(dev.path) === entry) {
                    this._hfpHelpers.delete(dev.path);
                    this._scheduleEmit();
                }
            });
        } catch (e) {
            console.error(`[headphones-battery] Failed to launch HFP battery helper: ${e.message}`);
        }
    }

    _readHfpLine(devPath, entry) {
        if (this._destroyed || this._hfpHelpers.get(devPath) !== entry)
            return;

        entry.stdout.read_line_async(GLib.PRIORITY_DEFAULT, entry.cancellable, (stream, res) => {
            if (this._destroyed || this._hfpHelpers.get(devPath) !== entry)
                return;

            try {
                const [lineBytes] = stream.read_line_finish_utf8(res);
                if (lineBytes === null)
                    return;

                const trimmed = lineBytes.trim();
                if (trimmed) {
                    let data = null;
                    try {
                        data = JSON.parse(trimmed);
                    } catch (parseErr) {
                        console.warn(`[headphones-battery] Ignoring non-JSON HFP helper output: ${parseErr.message}`);
                    }
                    const dev = data && typeof data === 'object' ? this._bluezDevices.get(devPath) : null;
                    if (dev) {
                        this._finishBatteryProbe(dev);
                        if (typeof data.percentage === 'number' && !Number.isNaN(data.percentage)) {
                            dev.hfpBattery = {
                                percentage: Math.max(0, Math.min(100, Math.round(data.percentage))),
                                charging: Boolean(data.charging),
                            };
                            this._finishExternalConnectGrace(dev);
                        }
                        this._scheduleEmit();
                    }
                }

                this._readHfpLine(devPath, entry);
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
            }
        });
    }

    _stopHfpHelper(devPath) {
        const entry = this._hfpHelpers.get(devPath);
        if (!entry)
            return;

        this._hfpHelpers.delete(devPath);
        this._terminateHelperEntry(entry);
    }

    _terminateHelperEntry(entry) {
        if (Array.isArray(entry.writeQueue))
            entry.writeQueue.length = 0;
        entry.writing = false;

        try {
            entry.cancellable.cancel();
        } catch (_e) {}

        try {
            entry.stdin?.close(null);
        } catch (_e) {}

        try {
            entry.stdout?.close(null);
        } catch (_e) {}

        try {
            entry.proc.force_exit();
        } catch (_e) {}
    }

    _loadUPowerDevices() {
        this._bus.call(
            UPOWER_BUS_NAME,
            UPOWER_PATH,
            UPOWER_IFACE,
            'EnumerateDevices',
            null,
            new GLib.VariantType('(ao)'),
            Gio.DBusCallFlags.NONE,
            5000,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [paths] = reply.deepUnpack();
                    this._upowerDevices.clear();
                    for (const path of paths)
                        this._loadSingleUPowerDevice(path);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    this._upowerDevices.clear();
                }
            }
        );
    }

    _loadSingleUPowerDevice(devicePath) {
        this._bus.call(
            UPOWER_BUS_NAME,
            devicePath,
            DBUS_PROPERTIES_IFACE,
            'GetAll',
            new GLib.Variant('(s)', [UPOWER_DEVICE_IFACE]),
            new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            5000,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [props] = reply.deepUnpack();
                    const nativePath = unpackProp(props, 'NativePath') || '';
                    const serial = unpackProp(props, 'Serial') || '';
                    const mac = normalizeMac(serial) || normalizeMac(nativePath) || normalizeMac(devicePath);

                    this._upowerDevices.set(devicePath, {
                        path: devicePath,
                        mac,
                        nativePath,
                        model: unpackProp(props, 'Model') || '',
                        type: Number(unpackProp(props, 'Type') ?? 0),
                        percentage: Number(unpackProp(props, 'Percentage') ?? NaN),
                        state: Number(unpackProp(props, 'State') ?? 0),
                        isPresent: Boolean(unpackProp(props, 'IsPresent')),
                        powerSupply: Boolean(unpackProp(props, 'PowerSupply')),
                    });
                    this._scheduleEmit();
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                }
            }
        );
    }

    _handleUPowerPropertiesChanged(devicePath, changedProps) {
        const udev = this._upowerDevices.get(devicePath);
        if (!udev) {
            this._loadSingleUPowerDevice(devicePath);
            return;
        }

        let changed = false;
        const percentage = unpackProp(changedProps, 'Percentage');
        const state = unpackProp(changedProps, 'State');
        const isPresent = unpackProp(changedProps, 'IsPresent');
        const model = unpackProp(changedProps, 'Model');
        const type = unpackProp(changedProps, 'Type');

        if (percentage !== undefined) {
            udev.percentage = Number(percentage);
            changed = true;
        }
        if (state !== undefined) {
            udev.state = Number(state);
            changed = true;
        }
        if (isPresent !== undefined) {
            udev.isPresent = Boolean(isPresent);
            changed = true;
        }
        if (model !== undefined) {
            udev.model = model;
            changed = true;
        }
        if (type !== undefined) {
            udev.type = Number(type);
            changed = true;
        }

        if (changed)
            this._scheduleEmit();
    }

    _startExternalConnectGrace(dev) {
        this._finishExternalConnectGrace(dev);
        dev.externalConnecting = true;
        dev.graceTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EXTERNAL_CONNECT_GRACE_MS, () => {
            dev.graceTimerId = 0;
            if (dev.externalConnecting) {
                dev.externalConnecting = false;
                this._scheduleEmit();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _finishExternalConnectGrace(dev) {
        dev.externalConnecting = false;
        if (dev.graceTimerId) {
            GLib.source_remove(dev.graceTimerId);
            dev.graceTimerId = 0;
        }
    }

    _clearPendingTimer(dev) {
        if (dev.pendingTimerId) {
            GLib.source_remove(dev.pendingTimerId);
            dev.pendingTimerId = 0;
        }
    }

    _setDeviceError(dev, message) {
        if (dev.errorTimerId) {
            GLib.source_remove(dev.errorTimerId);
            dev.errorTimerId = 0;
        }
        dev.lastError = message;
        dev.errorTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ERROR_DISPLAY_MS, () => {
            dev.errorTimerId = 0;
            dev.lastError = null;
            this._scheduleEmit();
            return GLib.SOURCE_REMOVE;
        });
    }

    _startBatteryProbe(dev) {
        this._finishBatteryProbe(dev);
        dev.batteryProbePending = true;
        dev.batteryProbeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, BATTERY_PROBE_TIMEOUT_MS, () => {
            dev.batteryProbeTimerId = 0;
            if (dev.batteryProbePending) {
                dev.batteryProbePending = false;
                this._scheduleEmit();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _finishBatteryProbe(dev) {
        dev.batteryProbePending = false;
        if (dev.batteryProbeTimerId) {
            GLib.source_remove(dev.batteryProbeTimerId);
            dev.batteryProbeTimerId = 0;
        }
    }

    _armDisconnectGuardRelease(dev) {
        if (dev.disconnectGuardTimerId) {
            GLib.source_remove(dev.disconnectGuardTimerId);
            dev.disconnectGuardTimerId = 0;
        }
        dev.disconnectGuard = true;
        dev.disconnectGuardTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DISCONNECT_GUARD_MS, () => {
            dev.disconnectGuardTimerId = 0;
            dev.disconnectGuard = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearDisconnectGuard(dev) {
        dev.disconnectGuard = false;
        if (dev.disconnectGuardTimerId) {
            GLib.source_remove(dev.disconnectGuardTimerId);
            dev.disconnectGuardTimerId = 0;
        }
    }

    _clearDeviceTimers(dev) {
        this._clearPendingTimer(dev);
        this._finishExternalConnectGrace(dev);
        this._finishBatteryProbe(dev);
        this._clearDisconnectGuard(dev);
        if (dev.errorTimerId) {
            GLib.source_remove(dev.errorTimerId);
            dev.errorTimerId = 0;
        }
    }

    _friendlyDbusError(err, fallback) {
        const raw = err?.message || '';
        if (/page timeout|host is down|not available/i.test(raw))
            return 'Device unreachable';
        if (/br-connection-canceled|canceled/i.test(raw))
            return 'Connection canceled';
        if (/already connected/i.test(raw))
            return null;
        if (/not powered|bluetooth.*off/i.test(raw))
            return 'Bluetooth is turned off';
        return fallback;
    }

    _scheduleEmit() {
        if (this._destroyed || !this._onChange)
            return;
        if (this._emitTimerId)
            return;
        this._emitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EMIT_DEBOUNCE_MS, () => {
            this._emitTimerId = 0;
            if (!this._destroyed && this._onChange)
                this._onChange(this.getDevices(), this.isBluetoothPowered());
            return GLib.SOURCE_REMOVE;
        });
    }
}
