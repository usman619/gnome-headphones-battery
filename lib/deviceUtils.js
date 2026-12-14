export const ConnectionState = Object.freeze({
    CONNECTED: 'connected',
    CONNECTING: 'connecting',
    DISCONNECTING: 'disconnecting',
    DISCONNECTED: 'disconnected',
});

export const DeviceCategory = Object.freeze({
    EARBUDS: 'earbuds',
    HEADPHONES: 'headphones',
    HEADSET: 'headset',
    SPEAKER: 'speaker',
    OTHER: 'other',
});

// Matches UPowerGlib.DeviceKind / org.freedesktop.UPower.Device.Type
export const UPowerDeviceType = Object.freeze({
    HEADSET: 17,
    SPEAKERS: 18,
    HEADPHONES: 19,
    BLUETOOTH_GENERIC: 28,
});

// Matches UPowerGlib.DeviceState / org.freedesktop.UPower.Device.State
export const UPowerDeviceState = Object.freeze({
    UNKNOWN: 0,
    CHARGING: 1,
    DISCHARGING: 2,
    EMPTY: 3,
    FULLY_CHARGED: 4,
    PENDING_CHARGE: 5,
    PENDING_DISCHARGE: 6,
});

const EXCLUDED_BLUEZ_ICONS = new Set([
    'phone',
    'computer',
    'input-keyboard',
    'input-mouse',
    'input-gaming',
    'input-tablet',
    'printer',
    'camera-photo',
    'modem',
    'network-wireless',
    'video-display',
    'multimedia-player',
    'pda',
    'scanner',
    'watch',
]);

// Standard Bluetooth Audio profile UUID prefixes (16-bit assigned numbers)
const AUDIO_UUID_PREFIXES = [
    '0000110b-', // A2DP Audio Sink
    '0000110d-', // A2DP Advanced Audio Distribution
    '0000111e-', // Hands-Free Profile (HFP)
    '00001108-', // Headset Profile (HSP)
    '0000184e-', // LE Audio Stream Control
    '00001850-', // LE Audio Published Audio Capabilities
    '00001853-', // LE Common Audio
];

const EARBUDS_PATTERN = /\b(buds?\d*|earbuds?|earphones?|airpods?|pods|freebuds|linkbuds|powerbeats|soundcore\s*(life\s*[ap]|space\s*a|liberty)|nothing\s*ear|pixel\s*buds|oneplus\s*buds|oppo\s*enco|redmi\s*buds|mi\s*true\s*wireless|galaxy\s*buds|jabra\s*elite|wf-[0-9a-z]+|tws|in-?ear)\b/i;

const HEADPHONES_PATTERN = /\b(headphones?|over-?ear|on-?ear|wh-[0-9a-z]+|quietcomfort|qc\s?\d+|airpods\s*max|momentum\s*[34]|major\s*(iv|v|iii|\d)|monitor\s*ii|studio\s*pro|solo\s*\d|space\s*q\d+|life\s*q\d+|crusher|hd\s*\d{3}|ath-m\d+|bose\s*700|nc\s*700|xm[3456])\b/i;

const HEADSET_PATTERN = /\b(headsets?|mr\s?7[12]0|mr\s?590|hs6\s*pro|arctis|cloud\s*(ii|iii|alpha|flight|stinger)|blackshark|barracuda|kraken|virtuoso|hs\d{2}|g\s?(435|535|733|935|pro\s*x)|zone\s*vibe|evolve\s*\d+|voyager|stealth\s*\d+)\b/i;

const SPEAKER_PATTERN = /\b(speakers?|soundbar|soundlink|flip\s*\d|charge\s*\d|boombox|jbl\s*(go|clip|pulse|xtreme|partybox)|megaboom|wonderboom|marshall\s*(emberton|stockwell|acton|stanmore|woburn|kilburn)|homepod|echo\s*dot|nest\s*audio|roam|move)\b/i;

const GALAXY_BUDS_UUIDS = new Set([
    '2e73a4ad-332d-41fc-90e2-16bef06523f2',
    '00001102-0000-1000-8000-00805f9b34fd',
]);

const GALAXY_BUDS_NAME_PATTERN = /\bgalaxy\s*buds/i;

/**
 * Checks whether a BlueZ device is a Samsung Galaxy Buds model supporting RFCOMM battery telemetry.
 *
 * @param {object} props
 * @param {string} [props.name]
 * @param {string[]} [props.uuids]
 * @returns {boolean}
 */
export function isGalaxyBudsDevice(props) {
    const uuids = Array.isArray(props.uuids) ? props.uuids : [];
    for (const uuid of uuids) {
        if (GALAXY_BUDS_UUIDS.has(String(uuid).toLowerCase()))
            return true;
    }
    return GALAXY_BUDS_NAME_PATTERN.test(props.name || '');
}

/**
 * Computes an aggregate percentage from a multi-battery breakdown (e.g. L/R/Case).
 * Uses the lowest active earbud percentage so low-battery warnings trigger on time.
 *
 * @param {{left?: number|null, right?: number|null, case?: number|null}|null} details
 * @returns {number|null}
 */
export function computeAggregatePercentage(details) {
    if (!details)
        return null;

    const budLevels = [];
    if (typeof details.left === 'number' && !Number.isNaN(details.left))
        budLevels.push(Math.max(0, Math.min(100, Math.round(details.left))));
    if (typeof details.right === 'number' && !Number.isNaN(details.right))
        budLevels.push(Math.max(0, Math.min(100, Math.round(details.right))));

    if (budLevels.length > 0)
        return Math.min(...budLevels);

    if (typeof details.case === 'number' && !Number.isNaN(details.case))
        return Math.max(0, Math.min(100, Math.round(details.case)));

    return null;
}

/**
 * Formats an earbud placement token into a short human-readable string.
 *
 * @param {string|null|undefined} placement
 * @returns {string}
 */
export function formatPlacement(placement) {
    switch (placement) {
    case 'wearing':
        return 'In ear';
    case 'in-case':
    case 'in-closed-case':
        return 'In case';
    case 'idle':
        return 'Out of ear';
    case 'disconnected':
        return 'Disconnected';
    default:
        return '';
    }
}

/**
 * Extracts and normalizes a Bluetooth MAC address to uppercase colon-separated form.
 * Handles both "c8:bd:4d:f1:6c:49" and "/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49".
 *
 * @param {string|null|undefined} value
 * @returns {string|null}
 */
export function normalizeMac(value) {
    if (!value || typeof value !== 'string')
        return null;

    const match = value.match(/([0-9a-fA-F]{2}[:_-]){5}[0-9a-fA-F]{2}/);
    if (!match)
        return null;

    return match[0].replace(/[_-]/g, ':').toUpperCase();
}

/**
 * Classifies a BlueZ Device1 property bag as an audio peripheral or not.
 *
 * @param {object} props
 * @param {string} [props.icon]
 * @param {string} [props.name]
 * @param {number} [props.btClass]
 * @param {string[]} [props.uuids]
 * @param {boolean} [includeSpeakers=true]
 * @returns {{isAudio: boolean, category: string}}
 */
export function classifyBluezDevice(props, includeSpeakers = true) {
    const icon = (props.icon || '').toLowerCase();
    const name = props.name || '';
    const btClass = Number.isFinite(props.btClass) ? props.btClass : 0;
    const uuids = Array.isArray(props.uuids) ? props.uuids : [];

    if (icon && EXCLUDED_BLUEZ_ICONS.has(icon))
        return {isAudio: false, category: DeviceCategory.OTHER};

    const isEarbudsName = EARBUDS_PATTERN.test(name);
    const isHeadsetName = HEADSET_PATTERN.test(name);
    const isHeadphonesName = HEADPHONES_PATTERN.test(name);
    const isSpeakerName = SPEAKER_PATTERN.test(name);

    // 1. Explicit BlueZ icon classification
    if (icon === 'audio-headset') {
        return {
            isAudio: true,
            category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADSET,
        };
    }

    if (icon === 'audio-headphones') {
        return {
            isAudio: true,
            category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADPHONES,
        };
    }

    if (icon === 'audio-speakers') {
        return includeSpeakers
            ? {isAudio: true, category: DeviceCategory.SPEAKER}
            : {isAudio: false, category: DeviceCategory.OTHER};
    }

    if (icon === 'audio-card') {
        if (isEarbudsName)
            return {isAudio: true, category: DeviceCategory.EARBUDS};
        if (isHeadsetName)
            return {isAudio: true, category: DeviceCategory.HEADSET};
        if (isSpeakerName) {
            return includeSpeakers
                ? {isAudio: true, category: DeviceCategory.SPEAKER}
                : {isAudio: false, category: DeviceCategory.OTHER};
        }
        return {isAudio: true, category: DeviceCategory.HEADPHONES};
    }

    // 2. Bluetooth Class of Device (Major class 4 = Audio/Video)
    if (btClass > 0) {
        const majorClass = (btClass >> 8) & 0x1f;
        const minorClass = (btClass >> 2) & 0x3f;
        if (majorClass === 4) {
            if (minorClass === 1 || minorClass === 2) {
                return {
                    isAudio: true,
                    category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADSET,
                };
            }
            if (minorClass === 6) {
                return {
                    isAudio: true,
                    category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADPHONES,
                };
            }
            if (minorClass === 5 || minorClass === 7 || minorClass === 8) {
                return includeSpeakers
                    ? {isAudio: true, category: DeviceCategory.SPEAKER}
                    : {isAudio: false, category: DeviceCategory.OTHER};
            }
        }
    }

    // 3. Name-based fallback (for BLE earbuds/headphones with generic icon)
    if (isEarbudsName)
        return {isAudio: true, category: DeviceCategory.EARBUDS};
    if (isHeadsetName)
        return {isAudio: true, category: DeviceCategory.HEADSET};
    if (isHeadphonesName)
        return {isAudio: true, category: DeviceCategory.HEADPHONES};
    if (isSpeakerName) {
        return includeSpeakers
            ? {isAudio: true, category: DeviceCategory.SPEAKER}
            : {isAudio: false, category: DeviceCategory.OTHER};
    }

    // 4. Audio UUID fallback when no conflicting icon is set
    const hasAudioUuid = uuids.some(uuid => {
        const lower = String(uuid).toLowerCase();
        return AUDIO_UUID_PREFIXES.some(prefix => lower.startsWith(prefix));
    });

    if (hasAudioUuid && (!icon || icon === 'bluetooth' || icon === 'bluetooth-active'))
        return {isAudio: true, category: DeviceCategory.HEADPHONES};

    return {isAudio: false, category: DeviceCategory.OTHER};
}

/**
 * Classifies a UPower device as a peripheral audio device or not.
 *
 * @param {object} props
 * @param {number} props.type
 * @param {boolean} [props.powerSupply]
 * @param {string} [props.model]
 * @param {string} [props.nativePath]
 * @param {boolean} [includeSpeakers=true]
 * @returns {{isAudio: boolean, category: string}}
 */
export function classifyUPowerDevice(props, includeSpeakers = true) {
    if (props.powerSupply)
        return {isAudio: false, category: DeviceCategory.OTHER};

    const name = props.model || '';
    const isEarbudsName = EARBUDS_PATTERN.test(name);

    switch (props.type) {
    case UPowerDeviceType.HEADSET:
        return {
            isAudio: true,
            category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADSET,
        };
    case UPowerDeviceType.HEADPHONES:
        return {
            isAudio: true,
            category: isEarbudsName ? DeviceCategory.EARBUDS : DeviceCategory.HEADPHONES,
        };
    case UPowerDeviceType.SPEAKERS:
        return includeSpeakers
            ? {isAudio: true, category: DeviceCategory.SPEAKER}
            : {isAudio: false, category: DeviceCategory.OTHER};
    case UPowerDeviceType.BLUETOOTH_GENERIC:
        if (isEarbudsName)
            return {isAudio: true, category: DeviceCategory.EARBUDS};
        if (HEADSET_PATTERN.test(name))
            return {isAudio: true, category: DeviceCategory.HEADSET};
        if (HEADPHONES_PATTERN.test(name))
            return {isAudio: true, category: DeviceCategory.HEADPHONES};
        if (includeSpeakers && SPEAKER_PATTERN.test(name))
            return {isAudio: true, category: DeviceCategory.SPEAKER};
        return {isAudio: false, category: DeviceCategory.OTHER};
    default:
        return {isAudio: false, category: DeviceCategory.OTHER};
    }
}

// USB audio devices known not to expose battery telemetry over their 2.4 GHz USB dongle
const NO_USB_BATTERY_IDS = new Set([
    '10d6:4801', // Actions Semiconductor / Bloody MR720 / MR710 2.4 GHz USB dongle
]);

/**
 * Classifies a USB audio playback device (sound card backed by a USB adapter/headset).
 *
 * @param {object} props
 * @param {string} [props.name]
 * @param {string} [props.manufacturer]
 * @param {string} [props.vendorId]
 * @param {string} [props.productId]
 * @param {boolean} [includeSpeakers=true]
 * @returns {{isAudio: boolean, category: string, noUsbBattery: boolean}}
 */
export function classifyUsbAudioDevice(props, includeSpeakers = true) {
    const combined = `${props.manufacturer || ''} ${props.name || ''}`.trim();
    const vidPid = `${(props.vendorId || '').toLowerCase()}:${(props.productId || '').toLowerCase()}`;
    const noUsbBattery = NO_USB_BATTERY_IDS.has(vidPid);

    if (/(webcam|camera|capture|hdmi|displayport|\bdock\b)/i.test(combined))
        return {isAudio: false, category: DeviceCategory.OTHER, noUsbBattery};

    if (EARBUDS_PATTERN.test(combined))
        return {isAudio: true, category: DeviceCategory.EARBUDS, noUsbBattery};

    if (HEADSET_PATTERN.test(combined) || noUsbBattery)
        return {isAudio: true, category: DeviceCategory.HEADSET, noUsbBattery};

    if (HEADPHONES_PATTERN.test(combined))
        return {isAudio: true, category: DeviceCategory.HEADPHONES, noUsbBattery};

    if (SPEAKER_PATTERN.test(combined)) {
        return includeSpeakers
            ? {isAudio: true, category: DeviceCategory.SPEAKER, noUsbBattery}
            : {isAudio: false, category: DeviceCategory.OTHER, noUsbBattery};
    }

    // Generic USB audio dongle/headset with playback PCM
    return {isAudio: true, category: DeviceCategory.HEADSET, noUsbBattery};
}

/**
 * Checks whether a BlueZ device supports classic HFP/HSP audio profiles.
 *
 * @param {string[]} [uuids]
 * @returns {boolean}
 */
export function hasHfpProfile(uuids) {
    if (!Array.isArray(uuids))
        return false;
    return uuids.some(u => {
        const lower = String(u).toLowerCase();
        return lower.startsWith('0000111e-') || lower.startsWith('00001108-');
    });
}

/**
 * Returns a semantic battery level bucket for styling.
 *
 * @param {number|null} percentage
 * @param {number} [lowThreshold=20]
 * @returns {'critical'|'low'|'medium'|'high'|'unknown'}
 */
export function getBatteryLevelClass(percentage, lowThreshold = 20) {
    if (percentage === null || percentage === undefined || Number.isNaN(percentage))
        return 'unknown';

    const pct = Math.max(0, Math.min(100, Math.round(percentage)));
    const criticalThreshold = Math.min(10, lowThreshold);

    if (pct <= criticalThreshold)
        return 'critical';
    if (pct <= lowThreshold)
        return 'low';
    if (pct <= 50)
        return 'medium';
    return 'high';
}

/**
 * Maps a battery percentage and charging state to a standard Adwaita symbolic icon name.
 *
 * @param {number|null} percentage
 * @param {boolean} [isCharging=false]
 * @returns {string}
 */
export function getBatteryIconName(percentage, isCharging = false) {
    if (percentage === null || percentage === undefined || Number.isNaN(percentage))
        return 'battery-missing-symbolic';

    const pct = Math.max(0, Math.min(100, Math.round(percentage)));
    const suffix = isCharging ? '-charging-symbolic' : '-symbolic';

    if (pct >= 90)
        return isCharging ? 'battery-full-charging-symbolic' : 'battery-full-symbolic';
    if (pct >= 55)
        return `battery-good${suffix}`;
    if (pct >= 20)
        return `battery-low${suffix}`;
    if (pct > 5)
        return `battery-caution${suffix}`;
    return isCharging ? 'battery-caution-charging-symbolic' : 'battery-empty-symbolic';
}

/**
 * Returns a human-readable connection status label.
 *
 * @param {string} state
 * @param {boolean} [isCharging=false]
 * @returns {string}
 */
export function formatConnectionStatus(state, isCharging = false) {
    switch (state) {
    case ConnectionState.CONNECTING:
        return 'Connecting…';
    case ConnectionState.DISCONNECTING:
        return 'Disconnecting…';
    case ConnectionState.CONNECTED:
        return isCharging ? 'Charging' : 'Connected';
    case ConnectionState.DISCONNECTED:
    default:
        return 'Disconnected';
    }
}

/**
 * Returns a human-readable label for the device category.
 *
 * @param {string} category
 * @returns {string}
 */
export function formatCategoryLabel(category) {
    switch (category) {
    case DeviceCategory.EARBUDS:
        return 'Earbuds';
    case DeviceCategory.HEADSET:
        return 'Headset';
    case DeviceCategory.SPEAKER:
        return 'Speaker';
    case DeviceCategory.HEADPHONES:
    default:
        return 'Headphones';
    }
}

/**
 * Compares two unified device entries for consistent UI ordering:
 * 1. Active states first (connecting/disconnecting/connected)
 * 2. Connected devices with known battery before unknown
 * 3. Alphabetical by display name
 *
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareDevices(a, b) {
    const rank = state => {
        switch (state) {
        case ConnectionState.CONNECTING:
            return 0;
        case ConnectionState.CONNECTED:
            return 1;
        case ConnectionState.DISCONNECTING:
            return 2;
        case ConnectionState.DISCONNECTED:
        default:
            return 3;
        }
    };

    const rankDiff = rank(a.state) - rank(b.state);
    if (rankDiff !== 0)
        return rankDiff;

    const aHasPct = a.percentage !== null && a.percentage !== undefined;
    const bHasPct = b.percentage !== null && b.percentage !== undefined;
    if (aHasPct !== bHasPct)
        return aHasPct ? -1 : 1;

    return a.name.localeCompare(b.name, undefined, {sensitivity: 'base'});
}
