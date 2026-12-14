import {normalizeMac} from './deviceUtils.js';

const A2DP_PROFILE_ORDER = [
    'a2dp-sink',
    'a2dp-sink-aac',
    'a2dp-sink-aptx_hd',
    'a2dp-sink-aptx',
    'a2dp-sink-ldac',
    'a2dp-sink-sbc_xq',
    'a2dp-sink-sbc',
];

const HFP_PROFILE_ORDER = [
    'headset-head-unit-msbc',
    'headset-head-unit',
    'headset-head-unit-cvsd',
    'handsfree_head_unit',
];

const EXCLUDED_SPEAKER_PATTERN = /(hdmi|displayport|\bdp\b|spdif|iec958|\bnull\b|dummy|loopback|echo-?cancel)/i;
const PREFERRED_SPEAKER_PATTERN = /(speaker|analog|headphone)/i;

/**
 * Normalizes a USB vendor or product hex ID to a lowercase 4-character hex string.
 * Strips any leading "0x" prefix and zero-pads shorter values (e.g. "0x10d6" -> "10d6").
 *
 * @param {string|number|null|undefined} value
 * @returns {string|null}
 */
export function normalizeUsbHexId(value) {
    if (value === null || value === undefined)
        return null;

    let raw;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0)
            return null;
        raw = Math.trunc(value).toString(16);
    } else if (typeof value === 'string') {
        raw = value.trim().replace(/^0x/i, '').toLowerCase();
    } else {
        return null;
    }

    if (!/^[0-9a-f]{1,4}$/.test(raw))
        return null;

    return raw.padStart(4, '0');
}

function clampPercent(value) {
    return Math.max(0, Math.min(100, Math.round(value)));
}

function parseAlsaCard(props) {
    if (!props || props['alsa.card'] === undefined || props['alsa.card'] === null || props['alsa.card'] === '')
        return null;
    return String(props['alsa.card']);
}

function parsePactlVolumePercent(volumeObj) {
    if (!volumeObj || typeof volumeObj !== 'object')
        return null;

    const values = [];
    for (const ch of Object.values(volumeObj)) {
        if (!ch || typeof ch !== 'object')
            continue;

        if (typeof ch.value_percent === 'string') {
            const match = ch.value_percent.match(/(-?\d+(?:\.\d+)?)\s*%/);
            if (match) {
                const parsed = Number(match[1]);
                if (Number.isFinite(parsed)) {
                    values.push(parsed);
                    continue;
                }
            }
        }

        if (typeof ch.value === 'number' && Number.isFinite(ch.value))
            values.push((ch.value / 65536) * 100);
    }

    if (values.length === 0)
        return null;

    const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
    return clampPercent(avg);
}

function parseCubicVolumePercent(props0) {
    if (!props0 || typeof props0 !== 'object')
        return null;

    if (Array.isArray(props0.channelVolumes) && props0.channelVolumes.length > 0) {
        const nums = props0.channelVolumes.filter(v => typeof v === 'number' && Number.isFinite(v));
        if (nums.length > 0) {
            const avg = nums.reduce((sum, v) => sum + v, 0) / nums.length;
            return clampPercent(Math.cbrt(Math.max(0, avg)) * 100);
        }
    }

    if (typeof props0.volume === 'number' && Number.isFinite(props0.volume))
        return clampPercent(Math.cbrt(Math.max(0, props0.volume)) * 100);

    return null;
}

function parsePwProfileClasses(classes) {
    let sinks = 0;
    let sources = 0;
    if (!Array.isArray(classes))
        return {sinks, sources};

    for (const item of classes) {
        if (!Array.isArray(item) || item.length < 2)
            continue;
        if (item[0] === 'Audio/Sink' && typeof item[1] === 'number')
            sinks = item[1];
        else if (item[0] === 'Audio/Source' && typeof item[1] === 'number')
            sources = item[1];
    }

    return {sinks, sources};
}

function isProfileAvailable(val) {
    return val !== false && val !== 'no';
}

/**
 * Parses `pactl -f json list cards` output into normalized AudioCard records.
 *
 * @param {string} jsonText
 * @returns {object[]}
 */
export function parsePactlCardsJson(jsonText) {
    if (!jsonText || typeof jsonText !== 'string')
        return [];

    let raw;
    try {
        raw = JSON.parse(jsonText);
    } catch (_e) {
        return [];
    }

    if (!Array.isArray(raw))
        return [];

    const cards = [];
    for (const card of raw) {
        if (!card || typeof card !== 'object')
            continue;

        const props = card.properties && typeof card.properties === 'object' ? card.properties : {};
        const name = card.name || props['device.name'] || '';
        const profiles = [];

        if (card.profiles && typeof card.profiles === 'object' && !Array.isArray(card.profiles)) {
            for (const [profileName, p] of Object.entries(card.profiles)) {
                if (!p || typeof p !== 'object')
                    continue;
                profiles.push({
                    name: profileName,
                    description: p.description || profileName,
                    sinks: Number.isFinite(p.sinks) ? p.sinks : 0,
                    sources: Number.isFinite(p.sources) ? p.sources : 0,
                    priority: Number.isFinite(p.priority) ? p.priority : 0,
                    available: isProfileAvailable(p.available),
                });
            }
        } else if (Array.isArray(card.profiles)) {
            for (const p of card.profiles) {
                if (!p || typeof p !== 'object' || !p.name)
                    continue;
                profiles.push({
                    name: p.name,
                    description: p.description || p.name,
                    sinks: Number.isFinite(p.sinks) ? p.sinks : 0,
                    sources: Number.isFinite(p.sources) ? p.sources : 0,
                    priority: Number.isFinite(p.priority) ? p.priority : 0,
                    available: isProfileAvailable(p.available),
                });
            }
        }

        cards.push({
            index: Number.isFinite(card.index) ? card.index : null,
            name,
            driver: card.driver || props['device.api'] || '',
            activeProfile: card.active_profile || null,
            mac: normalizeMac(props['api.bluez5.address'] || props['device.string'] || name),
            vendorId: normalizeUsbHexId(props['device.vendor.id']),
            productId: normalizeUsbHexId(props['device.product.id']),
            alsaCard: parseAlsaCard(props),
            description: props['device.description'] || props['device.alias'] || name,
            profiles,
        });
    }

    return cards;
}

/**
 * Parses `pactl -f json list sinks` output into normalized AudioSink records.
 *
 * @param {string} jsonText
 * @param {string|null} [defaultSinkName=null]
 * @returns {object[]}
 */
export function parsePactlSinksJson(jsonText, defaultSinkName = null) {
    if (!jsonText || typeof jsonText !== 'string')
        return [];

    let raw;
    try {
        raw = JSON.parse(jsonText);
    } catch (_e) {
        return [];
    }

    if (!Array.isArray(raw))
        return [];

    const sinks = [];
    for (const sink of raw) {
        if (!sink || typeof sink !== 'object')
            continue;

        const props = sink.properties && typeof sink.properties === 'object' ? sink.properties : {};
        const name = sink.name || props['node.name'] || '';

        sinks.push({
            index: Number.isFinite(sink.index) ? sink.index : null,
            name,
            description: sink.description || props['device.description'] || props['node.description'] || name,
            cardName: props['device.name'] || null,
            mac: normalizeMac(props['api.bluez5.address'] || props['device.string'] || name),
            bus: props['device.bus'] ? String(props['device.bus']).toLowerCase() : null,
            vendorId: normalizeUsbHexId(props['device.vendor.id']),
            productId: normalizeUsbHexId(props['device.product.id']),
            alsaCard: parseAlsaCard(props),
            activePort: sink.active_port || null,
            nick: props['node.nick'] || props['device.nick'] || null,
            muted: Boolean(sink.mute),
            volumePercent: parsePactlVolumePercent(sink.volume),
            isDefault: Boolean(defaultSinkName && name === defaultSinkName),
        });
    }

    return sinks;
}

function extractPwDefaultSinkName(objects) {
    let fallbackConfigured = null;

    for (const obj of objects) {
        if (!obj || obj.type !== 'PipeWire:Interface:Metadata')
            continue;
        const metaProps = obj.props || obj.info?.props || {};
        if (metaProps['metadata.name'] !== 'default')
            continue;
        if (!Array.isArray(obj.metadata))
            continue;

        for (const entry of obj.metadata) {
            if (!entry || typeof entry !== 'object')
                continue;
            if (entry.key !== 'default.audio.sink' && entry.key !== 'default.configured.audio.sink')
                continue;

            let sinkName = null;
            if (entry.value && typeof entry.value === 'object' && typeof entry.value.name === 'string') {
                sinkName = entry.value.name;
            } else if (typeof entry.value === 'string') {
                try {
                    const parsed = JSON.parse(entry.value);
                    if (parsed && typeof parsed.name === 'string')
                        sinkName = parsed.name;
                } catch (_e) {
                    // Ignore unparseable metadata value
                }
            }

            if (!sinkName)
                continue;

            if (entry.key === 'default.audio.sink')
                return sinkName;
            if (entry.key === 'default.configured.audio.sink' && !fallbackConfigured)
                fallbackConfigured = sinkName;
        }
    }

    return fallbackConfigured;
}

/**
 * Fallback parser for `pw-dump` JSON output, extracting AudioCard and AudioSink records.
 *
 * @param {string} jsonText
 * @param {string|null} [defaultSinkName=null]
 * @returns {{cards: object[], sinks: object[]}}
 */
export function parsePwDumpJson(jsonText, defaultSinkName = null) {
    if (!jsonText || typeof jsonText !== 'string')
        return {cards: [], sinks: []};

    let raw;
    try {
        raw = JSON.parse(jsonText);
    } catch (_e) {
        return {cards: [], sinks: []};
    }

    if (!Array.isArray(raw))
        return {cards: [], sinks: []};

    const resolvedDefaultSink = defaultSinkName || extractPwDefaultSinkName(raw);
    const cards = [];
    const devicesById = new Map();

    // 1. Index Audio/Device objects
    for (const obj of raw) {
        if (!obj || obj.type !== 'PipeWire:Interface:Device')
            continue;

        const info = obj.info && typeof obj.info === 'object' ? obj.info : {};
        const props = info.props && typeof info.props === 'object'
            ? info.props
            : (obj.props && typeof obj.props === 'object' ? obj.props : {});

        if (props['media.class'] !== 'Audio/Device')
            continue;

        const params = info.params && typeof info.params === 'object' ? info.params : {};
        const enumProfiles = Array.isArray(params.EnumProfile) ? params.EnumProfile : [];
        const profiles = [];

        for (const ep of enumProfiles) {
            if (!ep || typeof ep !== 'object' || !ep.name)
                continue;
            const {sinks, sources} = parsePwProfileClasses(ep.classes);
            profiles.push({
                name: ep.name,
                description: ep.description || ep.name,
                sinks,
                sources,
                priority: Number.isFinite(ep.priority) ? ep.priority : 0,
                available: isProfileAvailable(ep.available),
            });
        }

        const activeProfile = Array.isArray(params.Profile) && params.Profile[0]?.name
            ? params.Profile[0].name
            : null;

        const name = props['device.name'] || '';
        const card = {
            index: Number.isFinite(props['object.serial']) ? props['object.serial'] : (Number.isFinite(obj.id) ? obj.id : null),
            name,
            driver: props['device.api'] || '',
            activeProfile,
            mac: normalizeMac(props['api.bluez5.address'] || props['device.string'] || name),
            vendorId: normalizeUsbHexId(props['device.vendor.id']),
            productId: normalizeUsbHexId(props['device.product.id']),
            alsaCard: parseAlsaCard(props),
            description: props['device.description'] || props['device.alias'] || name,
            profiles,
        };

        const outputRoutes = Array.isArray(params.Route)
            ? params.Route.filter(r => r && r.direction === 'Output')
            : [];
        const outputEnumRoutes = Array.isArray(params.EnumRoute)
            ? params.EnumRoute.filter(r => r && r.direction === 'Output')
            : [];

        cards.push(card);
        if (obj.id !== undefined && obj.id !== null)
            devicesById.set(obj.id, {card, props, outputRoutes, outputEnumRoutes});
    }

    // 2. Parse Audio/Sink nodes joined with parent Audio/Device
    const sinks = [];
    for (const obj of raw) {
        if (!obj || obj.type !== 'PipeWire:Interface:Node')
            continue;

        const info = obj.info && typeof obj.info === 'object' ? obj.info : {};
        const props = info.props && typeof info.props === 'object'
            ? info.props
            : (obj.props && typeof obj.props === 'object' ? obj.props : {});

        if (props['media.class'] !== 'Audio/Sink')
            continue;

        const deviceId = props['device.id'];
        const parent = devicesById.get(deviceId) ??
            (deviceId !== undefined && deviceId !== null ? devicesById.get(Number(deviceId)) : undefined);
        const parentProps = parent ? parent.props : {};

        const name = props['node.name'] || '';
        const cardName = props['device.name'] || parentProps['device.name'] || parent?.card?.name || null;
        const busRaw = props['device.bus'] || parentProps['device.bus'] || null;
        let bus = busRaw ? String(busRaw).toLowerCase() : null;
        if (!bus) {
            if (props['device.api'] === 'bluez5' || parentProps['device.api'] === 'bluez5' || name.startsWith('bluez_'))
                bus = 'bluetooth';
            else if (name.includes('.usb-'))
                bus = 'usb';
            else if (name.includes('.pci-'))
                bus = 'pci';
        }

        const alsaCardVal = props['alsa.card'] !== undefined && props['alsa.card'] !== null
            ? props['alsa.card']
            : parentProps['alsa.card'];
        const alsaCard = alsaCardVal !== undefined && alsaCardVal !== null && alsaCardVal !== ''
            ? String(alsaCardVal)
            : null;

        const params = info.params && typeof info.params === 'object' ? info.params : {};
        const props0 = Array.isArray(params.Props) && params.Props[0] && typeof params.Props[0] === 'object'
            ? params.Props[0]
            : {};

        const cardProfileDev = props['card.profile.device'];
        const hasCardProfileDev = cardProfileDev !== undefined && cardProfileDev !== null;
        let matchedRoute = null;
        if (parent && parent.outputRoutes.length > 0) {
            if (hasCardProfileDev) {
                const targetDev = Number(cardProfileDev);
                matchedRoute = parent.outputRoutes.find(r => r.device === targetDev) || null;
            } else if (parent.outputRoutes.length === 1) {
                matchedRoute = parent.outputRoutes[0];
            }
        }

        let activePort = null;
        if (Array.isArray(params.Route) && params.Route[0]?.name) {
            activePort = params.Route[0].name;
        } else if (matchedRoute?.name) {
            activePort = matchedRoute.name;
        } else if (parent && hasCardProfileDev && parent.outputEnumRoutes.length > 0) {
            const targetDev = Number(cardProfileDev);
            const matchingEnum = parent.outputEnumRoutes
                .filter(r => Array.isArray(r.devices) && r.devices.includes(targetDev))
                .sort((a, b) => {
                    const aAvail = isProfileAvailable(a.available) ? 1 : 0;
                    const bAvail = isProfileAvailable(b.available) ? 1 : 0;
                    if (aAvail !== bAvail)
                        return bAvail - aAvail;
                    return (b.priority || 0) - (a.priority || 0);
                });
            activePort = matchingEnum[0]?.name || null;
        }

        sinks.push({
            index: Number.isFinite(props['object.serial']) ? props['object.serial'] : (Number.isFinite(obj.id) ? obj.id : null),
            name,
            description: props['node.description'] || props['device.description'] || parentProps['device.description'] || name,
            cardName,
            mac: normalizeMac(
                props['api.bluez5.address'] ||
                parentProps['api.bluez5.address'] ||
                props['device.string'] ||
                parentProps['device.string'] ||
                name ||
                cardName
            ),
            bus,
            vendorId: normalizeUsbHexId(props['device.vendor.id'] ?? parentProps['device.vendor.id']),
            productId: normalizeUsbHexId(props['device.product.id'] ?? parentProps['device.product.id']),
            alsaCard,
            activePort,
            nick: props['node.nick'] || props['device.nick'] || parentProps['device.nick'] || null,
            muted: Boolean(props0.mute) || Boolean(matchedRoute?.props?.mute),
            volumePercent: parseCubicVolumePercent(props0),
            isDefault: Boolean(resolvedDefaultSink && name === resolvedDefaultSink),
        });
    }

    return {cards, sinks};
}

/**
 * Classifies a PipeWire/PulseAudio card profile name into a high-level mode.
 *
 * @param {string|null|undefined} profileName
 * @returns {'a2dp'|'hfp'|'off'|'other'}
 */
export function classifyCardProfile(profileName) {
    if (!profileName || typeof profileName !== 'string')
        return 'other';

    const trimmed = profileName.trim();
    if (trimmed.toLowerCase() === 'off')
        return 'off';
    if (/^a2dp/i.test(trimmed))
        return 'a2dp';
    if (/^(headset-head-unit|handsfree|hfp|hsp)/i.test(trimmed))
        return 'hfp';

    return 'other';
}

/**
 * Chooses the best available card profile matching the target mode ('a2dp' or 'hfp').
 * Never returns unavailable profiles.
 *
 * @param {object|null|undefined} card
 * @param {'a2dp'|'hfp'} targetMode
 * @returns {string|null}
 */
export function chooseTargetProfile(card, targetMode) {
    if (!card || !Array.isArray(card.profiles))
        return null;
    if (targetMode !== 'a2dp' && targetMode !== 'hfp')
        return null;

    const candidates = card.profiles.filter(
        p => p && p.available !== false && classifyCardProfile(p.name) === targetMode
    );
    if (candidates.length === 0)
        return null;

    const order = targetMode === 'a2dp' ? A2DP_PROFILE_ORDER : HFP_PROFILE_ORDER;

    candidates.sort((a, b) => {
        const aName = a.name.toLowerCase();
        const bName = b.name.toLowerCase();
        const aIdx = order.indexOf(aName);
        const bIdx = order.indexOf(bName);

        if (aIdx !== -1 && bIdx !== -1)
            return aIdx - bIdx;
        if (aIdx !== -1)
            return -1;
        if (bIdx !== -1)
            return 1;

        return (b.priority || 0) - (a.priority || 0);
    });

    return candidates[0].name;
}

function pickPreferredSink(matchingSinks) {
    if (matchingSinks.length === 0)
        return null;

    const defaultSink = matchingSinks.find(s => s.isDefault);
    if (defaultSink)
        return defaultSink;

    const nonSpdif = matchingSinks.find(s => !EXCLUDED_SPEAKER_PATTERN.test(s.name || ''));
    return nonSpdif || matchingSinks[0];
}

/**
 * Matches a monitored Bluetooth or USB audio device to its PipeWire/PulseAudio card and sink.
 *
 * @param {object|null|undefined} device
 * @param {object[]} [cards=[]]
 * @param {object[]} [sinks=[]]
 * @returns {object|null}
 */
export function matchDeviceAudioState(device, cards = [], sinks = []) {
    if (!device || typeof device !== 'object')
        return null;

    const cardList = Array.isArray(cards) ? cards : [];
    const sinkList = Array.isArray(sinks) ? sinks : [];

    const isBluetooth = device.source === 'bluez' ||
        device.connectionType === 'bluetooth' ||
        Boolean(device.address) ||
        Boolean(device.bluezPath);

    let card = null;
    let sink = null;

    if (isBluetooth) {
        const mac = normalizeMac(device.address || device.bluezPath || device.id);
        if (!mac)
            return null;

        const macUnderscore = mac.replace(/:/g, '_');
        card = cardList.find(c => c && c.mac === mac) || null;

        const matchingSinks = sinkList.filter(s => {
            if (!s)
                return false;
            if (s.mac === mac)
                return true;
            if (card && s.cardName === card.name)
                return true;
            return s.name.startsWith(`bluez_output.${macUnderscore}`) ||
                s.name.startsWith(`bluez_sink.${macUnderscore}`);
        });
        sink = pickPreferredSink(matchingSinks);
    } else if (device.source === 'usb' || device.connectionType === 'usb') {
        const idStr = typeof device.id === 'string' ? device.id : '';
        const cardMatch = idStr.match(/:card(\d+)$/);
        const alsaCardTarget = cardMatch ? cardMatch[1] : null;

        const vidPidMatch = idStr.match(/^usb:([0-9a-fA-F]+):([0-9a-fA-F]+)/);
        const vendorId = normalizeUsbHexId(device.vendorId ?? (vidPidMatch ? vidPidMatch[1] : null));
        const productId = normalizeUsbHexId(device.productId ?? (vidPidMatch ? vidPidMatch[2] : null));

        const matchesUsbItem = item => {
            if (!item)
                return false;
            if (alsaCardTarget !== null && item.alsaCard === alsaCardTarget)
                return true;
            if (vendorId && productId && item.vendorId === vendorId && item.productId === productId) {
                if ('bus' in item && item.bus)
                    return item.bus === 'usb';
                return true;
            }
            return false;
        };

        card = cardList.find(c => {
            if (!c)
                return false;
            if (alsaCardTarget !== null && c.alsaCard === alsaCardTarget)
                return true;
            if (vendorId && productId && c.vendorId === vendorId && c.productId === productId)
                return c.name.includes('usb-') || c.driver === 'alsa' || !c.mac;
            return false;
        }) || null;

        const matchingSinks = sinkList.filter(s =>
            matchesUsbItem(s) || (card && s.cardName === card.name)
        );
        sink = pickPreferredSink(matchingSinks);

        if (!card && sink?.cardName)
            card = cardList.find(c => c && c.name === sink.cardName) || null;
    }

    if (!card && !sink)
        return null;

    const a2dpProfile = isBluetooth && card ? chooseTargetProfile(card, 'a2dp') : null;
    const hfpProfile = isBluetooth && card ? chooseTargetProfile(card, 'hfp') : null;

    let profileMode = null;
    if (isBluetooth && card) {
        const cls = classifyCardProfile(card.activeProfile);
        if (cls === 'a2dp' || cls === 'hfp')
            profileMode = cls;
        else if (card.activeProfile)
            profileMode = 'other';
    }

    return {
        cardName: card?.name ?? sink?.cardName ?? null,
        sinkName: sink?.name ?? null,
        activeProfile: card?.activeProfile ?? null,
        profileMode,
        a2dpProfile,
        hfpProfile,
        a2dpAvailable: Boolean(a2dpProfile),
        hfpAvailable: Boolean(hfpProfile),
        canToggleProfile: Boolean(isBluetooth && card && a2dpProfile && hfpProfile),
        volumePercent: sink ? sink.volumePercent : null,
        muted: sink ? Boolean(sink.muted) : false,
        isActiveOutput: sink ? Boolean(sink.isDefault) : false,
    };
}

/**
 * Selects the built-in laptop/system speaker sink independently of Bluetooth/USB headsets.
 *
 * @param {object[]} [sinks=[]]
 * @param {object[]} [cards=[]]
 * @returns {object|null}
 */
export function selectSystemSpeakerSink(sinks = [], cards = []) {
    const sinkList = Array.isArray(sinks) ? sinks : [];
    const cardList = Array.isArray(cards) ? cards : [];
    const cardsByName = new Map();
    for (const c of cardList) {
        if (c && c.name)
            cardsByName.set(c.name, c);
    }

    const candidates = sinkList.filter(sink => {
        if (!sink || !sink.name)
            return false;

        // Exclude Bluetooth sinks
        if (sink.name.startsWith('bluez_') || sink.bus === 'bluetooth' || sink.mac)
            return false;

        // Exclude USB audio sinks
        if (sink.bus === 'usb' || sink.name.startsWith('alsa_output.usb-') || sink.name.includes('.usb-'))
            return false;

        // Exclude HDMI / DisplayPort / SPDIF / virtual sinks
        const textToCheck = `${sink.name} ${sink.activePort || ''} ${sink.nick || ''} ${sink.description || ''}`;
        if (EXCLUDED_SPEAKER_PATTERN.test(textToCheck))
            return false;

        const parentCard = sink.cardName ? cardsByName.get(sink.cardName) : null;
        const isPciAlsa = sink.bus === 'pci' ||
            sink.name.startsWith('alsa_output.pci-') ||
            sink.name.startsWith('alsa_output.platform-') ||
            Boolean(parentCard?.name?.startsWith('alsa_card.pci-'));

        return isPciAlsa;
    });

    if (candidates.length === 0)
        return null;

    const scored = candidates.map(sink => {
        const portAndNick = `${sink.activePort || ''} ${sink.nick || ''} ${sink.description || ''}`;
        let score = 0;
        if (/speaker/i.test(portAndNick))
            score += 4;
        else if (PREFERRED_SPEAKER_PATTERN.test(portAndNick))
            score += 2;
        if (sink.isDefault)
            score += 1;
        return {sink, score};
    });

    scored.sort((a, b) => b.score - a.score);
    const selected = scored[0].sink;

    return {
        id: 'system-speakers',
        name: 'Laptop Speakers',
        cardName: selected.cardName ?? null,
        sinkName: selected.name,
        volumePercent: selected.volumePercent ?? null,
        muted: Boolean(selected.muted),
        isActiveOutput: Boolean(selected.isDefault),
        activePort: selected.activePort ?? null,
    };
}
