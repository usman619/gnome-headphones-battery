import GLib from 'gi://GLib';

import {
    classifyCardProfile,
    chooseTargetProfile,
    matchDeviceAudioState,
    normalizeUsbHexId,
    parsePactlCardsJson,
    parsePactlSinksJson,
    parsePwDumpJson,
    selectSystemSpeakerSink,
} from '../lib/audioUtils.js';
import {AudioController} from '../lib/audioController.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected)
        throw new Error(`Assertion failed: ${message} (expected=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)})`);
}

function sleepMs(loop, ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function makePactlCardsFixture({mr720HfpAvailable = true, budsActiveProfile = 'a2dp-sink-aac'} = {}) {
    return [
        {
            index: 10,
            name: 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
            driver: 'alsa',
            properties: {
                'device.api': 'alsa',
                'device.bus': 'pci',
                'device.description': 'Tiger Lake-LP Smart Sound Technology Audio Controller',
                'device.vendor.id': '0x8086',
                'device.product.id': '0xa0c8',
                'alsa.card': '0',
            },
            profiles: {
                off: {description: 'Off', sinks: 0, sources: 0, priority: 0, available: true},
                HiFi: {description: 'Play HiFi quality Music', sinks: 4, sources: 2, priority: 8000, available: true},
            },
            active_profile: 'HiFi',
        },
        {
            index: 20,
            name: 'bluez_card.C8_BD_4D_F1_6C_49',
            driver: 'module-bluez5-device.c',
            properties: {
                'api.bluez5.address': 'C8:BD:4D:F1:6C:49',
                'device.api': 'bluez5',
                'device.bus': 'bluetooth',
                'device.description': 'Galaxy Buds2 (6C49)',
            },
            profiles: {
                off: {description: 'Off', sinks: 0, sources: 0, priority: 0, available: true},
                'a2dp-sink-aac': {description: 'High Fidelity Playback (A2DP Sink, codec AAC)', sinks: 1, sources: 0, priority: 20, available: true},
                'a2dp-sink-sbc': {description: 'High Fidelity Playback (A2DP Sink, codec SBC)', sinks: 1, sources: 0, priority: 18, available: true},
                'headset-head-unit-msbc': {description: 'Handsfree Head Unit (HFP, codec mSBC)', sinks: 1, sources: 1, priority: 10, available: true},
                'headset-head-unit': {description: 'Handsfree Head Unit (HFP)', sinks: 1, sources: 1, priority: 5, available: true},
            },
            active_profile: budsActiveProfile,
        },
        {
            index: 21,
            name: 'bluez_card.50_C0_F0_02_74_CA',
            driver: 'module-bluez5-device.c',
            properties: {
                'api.bluez5.address': '50:C0:F0:02:74:CA',
                'device.api': 'bluez5',
                'device.bus': 'bluetooth',
                'device.description': 'MR720',
            },
            profiles: {
                off: {description: 'Off', sinks: 0, sources: 0, priority: 0, available: true},
                'a2dp-sink': {description: 'High Fidelity Playback (A2DP Sink)', sinks: 1, sources: 0, priority: 19, available: true},
                'headset-head-unit': {description: 'Handsfree Head Unit (HFP)', sinks: 1, sources: 1, priority: 10, available: mr720HfpAvailable},
            },
            active_profile: 'a2dp-sink',
        },
        {
            index: 30,
            name: 'alsa_card.usb-Actions_MR720_0123456789AB-01',
            driver: 'alsa',
            properties: {
                'device.api': 'alsa',
                'device.bus': 'usb',
                'device.description': 'MR720 Wireless Adapter',
                'device.vendor.id': '0x10d6',
                'device.product.id': '0x4801',
                'alsa.card': '2',
            },
            profiles: {
                off: {description: 'Off', sinks: 0, sources: 0, priority: 0, available: true},
                'output:analog-stereo+input:mono-fallback': {description: 'Analog Stereo Output + Mono Input', sinks: 1, sources: 1, priority: 6000, available: true},
            },
            active_profile: 'output:analog-stereo+input:mono-fallback',
        },
    ];
}

function makePactlSinksFixture({budsVolPct = 69, speakerVolPct = 55} = {}) {
    const budsRaw = Math.round((budsVolPct / 100) * 65536);
    const spkRaw = Math.round((speakerVolPct / 100) * 65536);
    return [
        {
            index: 101,
            name: 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp_5__sink',
            description: 'Tiger Lake-LP Smart Sound Technology Audio Controller HDMI / DisplayPort 3 Output',
            mute: false,
            volume: {
                'front-left': {value: 65536, value_percent: '100%'},
                'front-right': {value: 65536, value_percent: '100%'},
            },
            active_port: '[Out] HDMI3',
            properties: {
                'device.name': 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
                'device.bus': 'pci',
                'alsa.card': '0',
                'node.nick': 'HDMI / DisplayPort 3 Output',
            },
        },
        {
            index: 102,
            name: 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink',
            description: 'Tiger Lake-LP Smart Sound Technology Audio Controller',
            mute: false,
            volume: {
                'front-left': {value: spkRaw, value_percent: `${speakerVolPct}%`},
                'front-right': {value: spkRaw, value_percent: `${speakerVolPct}%`},
            },
            active_port: '[Out] Speaker',
            properties: {
                'device.name': 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
                'device.bus': 'pci',
                'alsa.card': '0',
                'node.nick': 'Speaker + Headphones',
            },
        },
        {
            index: 103,
            name: 'bluez_output.C8_BD_4D_F1_6C_49.1',
            description: 'Galaxy Buds2 (6C49)',
            mute: false,
            volume: {
                'front-left': {value: budsRaw, value_percent: `${budsVolPct}%`},
                'front-right': {value: budsRaw, value_percent: `${budsVolPct}%`},
            },
            active_port: 'headset-output',
            properties: {
                'api.bluez5.address': 'C8:BD:4D:F1:6C:49',
                'device.name': 'bluez_card.C8_BD_4D_F1_6C_49',
                'device.bus': 'bluetooth',
            },
        },
        {
            index: 104,
            name: 'bluez_output.50_C0_F0_02_74_CA.1',
            description: 'MR720',
            mute: true,
            volume: {
                'front-left': {value: 26214},
                'front-right': {value: 26214},
            },
            active_port: 'headset-output',
            properties: {
                'api.bluez5.address': '50:C0:F0:02:74:CA',
                'device.name': 'bluez_card.50_C0_F0_02_74_CA',
                'device.bus': 'bluetooth',
            },
        },
        {
            index: 105,
            name: 'alsa_output.usb-Actions_MR720_0123456789AB-01.analog-stereo',
            description: 'MR720 Wireless Adapter',
            mute: false,
            volume: {
                'front-left': {value: 52428, value_percent: '80%'},
                'front-right': {value: 52428, value_percent: '80%'},
            },
            active_port: 'analog-output',
            properties: {
                'device.name': 'alsa_card.usb-Actions_MR720_0123456789AB-01',
                'device.bus': 'usb',
                'device.vendor.id': '0x10d6',
                'device.product.id': '0x4801',
                'alsa.card': '2',
                'node.nick': 'MR720',
            },
        },
        {
            index: 106,
            name: 'alsa_output.pci-0000_00_1f.3.iec958-stereo',
            description: 'Built-in Audio Digital Stereo (IEC958)',
            mute: false,
            volume: {'front-left': {value: 65536, value_percent: '100%'}},
            active_port: 'iec958-stereo-output',
            properties: {'device.bus': 'pci', 'alsa.card': '0'},
        },
    ];
}

function makePwDumpFixture() {
    return [
        {
            id: 35,
            type: 'PipeWire:Interface:Metadata',
            props: {'metadata.name': 'default'},
            metadata: [
                {
                    subject: 0,
                    key: 'default.configured.audio.sink',
                    value: {name: 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink'},
                },
                {
                    subject: 0,
                    key: 'default.audio.sink',
                    value: {name: 'bluez_output.C8_BD_4D_F1_6C_49.1'},
                },
            ],
        },
        {
            id: 75,
            type: 'PipeWire:Interface:Device',
            info: {
                props: {
                    'media.class': 'Audio/Device',
                    'device.name': 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
                    'device.api': 'alsa',
                    'device.bus': 'pci',
                    'device.description': 'Tiger Lake-LP Smart Sound Technology Audio Controller',
                    'device.vendor.id': '0x8086',
                    'device.product.id': '0xa0c8',
                    'alsa.card': 0,
                },
                params: {
                    EnumProfile: [
                        {index: 0, name: 'off', description: 'Off', priority: 0, available: 'yes'},
                        {index: 1, name: 'HiFi', description: 'Play HiFi quality Music', priority: 8000, available: 'yes'},
                    ],
                    Profile: [{index: 1, name: 'HiFi'}],
                    EnumRoute: [
                        {index: 0, direction: 'Output', name: '[Out] HDMI3', priority: 700, available: 'no', devices: [0]},
                        {index: 3, direction: 'Output', name: '[Out] Speaker', priority: 100, available: 'unknown', devices: [3]},
                    ],
                    Route: [{index: 3, device: 3, direction: 'Output', name: '[Out] Speaker', props: {mute: true}}],
                },
            },
        },
        {
            id: 80,
            type: 'PipeWire:Interface:Device',
            info: {
                props: {
                    'media.class': 'Audio/Device',
                    'device.name': 'bluez_card.C8_BD_4D_F1_6C_49',
                    'device.api': 'bluez5',
                    'device.bus': 'bluetooth',
                    'api.bluez5.address': 'C8:BD:4D:F1:6C:49',
                    'device.description': 'Galaxy Buds2 (6C49)',
                },
                params: {
                    EnumProfile: [
                        {index: 0, name: 'off', description: 'Off', priority: 0, available: 'yes'},
                        {index: 1, name: 'a2dp-sink-aac', description: 'A2DP AAC', priority: 20, available: 'yes'},
                        {index: 2, name: 'headset-head-unit-msbc', description: 'HFP mSBC', priority: 10, available: 'unknown'},
                        {index: 3, name: 'a2dp-sink-ldac', description: 'LDAC', priority: 25, available: 'no'},
                    ],
                    Profile: [{index: 1, name: 'a2dp-sink-aac'}],
                },
            },
        },
        {
            id: 85,
            type: 'PipeWire:Interface:Device',
            info: {
                props: {
                    'media.class': 'Audio/Device',
                    'device.name': 'alsa_card.usb-Actions_MR720_0123456789AB-01',
                    'device.api': 'alsa',
                    'device.bus': 'usb',
                    'device.vendor.id': '0x10d6',
                    'device.product.id': '0x4801',
                    'alsa.card': 2,
                    'device.description': 'MR720 Wireless Adapter',
                },
                params: {
                    EnumProfile: [
                        {index: 1, name: 'output:analog-stereo', description: 'Analog Stereo', priority: 6000, available: 'yes'},
                    ],
                    Profile: [{index: 1, name: 'output:analog-stereo'}],
                },
            },
        },
        {
            id: 59,
            type: 'PipeWire:Interface:Node',
            info: {
                props: {
                    'media.class': 'Audio/Sink',
                    'node.name': 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink',
                    'node.nick': 'Speaker + Headphones',
                    'device.id': 75,
                    'card.profile.device': 3,
                    'alsa.card': 0,
                },
                params: {
                    Props: [{mute: false, channelVolumes: [0.125, 0.125]}], // cbrt(0.125) = 0.5 -> 50%
                },
            },
        },
        {
            id: 71,
            type: 'PipeWire:Interface:Node',
            info: {
                props: {
                    'media.class': 'Audio/Sink',
                    'node.name': 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp_5__sink',
                    'node.nick': 'HDMI / DisplayPort 3 Output',
                    'device.id': 75,
                    'card.profile.device': 0,
                    'alsa.card': 0,
                },
                params: {
                    Props: [{mute: false, channelVolumes: [1.0, 1.0]}],
                },
            },
        },
        {
            id: 90,
            type: 'PipeWire:Interface:Node',
            info: {
                props: {
                    'media.class': 'Audio/Sink',
                    'node.name': 'bluez_output.C8_BD_4D_F1_6C_49.1',
                    'node.description': 'Galaxy Buds2 (6C49)',
                    'device.id': 80, // Notice Node omits api.bluez5.address and device.bus; must join via device.id=80
                },
                params: {
                    Props: [{mute: false, channelVolumes: [0.328509, 0.328509]}], // cbrt(0.328509) ~= 0.69 -> 69%
                },
            },
        },
        {
            id: 95,
            type: 'PipeWire:Interface:Node',
            info: {
                props: {
                    'media.class': 'Audio/Sink',
                    'node.name': 'alsa_output.usb-Actions_MR720_0123456789AB-01.analog-stereo',
                    'node.nick': 'MR720',
                    'device.id': 85, // Notice Node omits device.vendor.id/product.id/alsa.card/bus; must join via device.id=85
                },
                params: {
                    Props: [{mute: true, volume: 0.512}], // cbrt(0.512) = 0.8 -> 80%
                },
            },
        },
    ];
}

function runPureUnitTests() {
    // 1. normalizeUsbHexId
    assertEqual(normalizeUsbHexId('0x10d6'), '10d6', '0x10d6 -> 10d6');
    assertEqual(normalizeUsbHexId('0X8086'), '8086', '0X8086 -> 8086');
    assertEqual(normalizeUsbHexId('46d'), '046d', '46d -> 046d');
    assertEqual(normalizeUsbHexId(0x4801), '4801', 'number 0x4801 -> 4801');
    assertEqual(normalizeUsbHexId('not-hex'), null, 'non-hex -> null');
    assertEqual(normalizeUsbHexId(null), null, 'null -> null');

    // 2. pactl JSON parsing
    const cards = parsePactlCardsJson(JSON.stringify(makePactlCardsFixture()));
    assertEqual(cards.length, 4, 'parsed 4 pactl cards');
    const budsCard = cards.find(c => c.mac === 'C8:BD:4D:F1:6C:49');
    assert(Boolean(budsCard), 'Buds2 card matched by MAC');
    assertEqual(budsCard.activeProfile, 'a2dp-sink-aac', 'Buds2 activeProfile');
    const usbCard = cards.find(c => c.vendorId === '10d6' && c.productId === '4801');
    assert(Boolean(usbCard), 'USB card normalized vendorId/productId');
    assertEqual(usbCard.alsaCard, '2', 'USB card alsaCard string');

    const sinks = parsePactlSinksJson(
        JSON.stringify(makePactlSinksFixture()),
        'bluez_output.C8_BD_4D_F1_6C_49.1'
    );
    assertEqual(sinks.length, 6, 'parsed 6 pactl sinks');
    const budsSink = sinks.find(s => s.name === 'bluez_output.C8_BD_4D_F1_6C_49.1');
    assertEqual(budsSink.volumePercent, 69, 'Buds2 volume parsed from value_percent');
    assertEqual(budsSink.isDefault, true, 'Buds2 is default sink');
    const mr720Sink = sinks.find(s => s.mac === '50:C0:F0:02:74:CA');
    assertEqual(mr720Sink.volumePercent, 40, 'MR720 volume parsed from raw 26214/65536 -> 40%');
    assertEqual(mr720Sink.muted, true, 'MR720 muted parsed');

    assertEqual(parsePactlCardsJson('not-json').length, 0, 'invalid cards JSON safe');
    assertEqual(parsePactlSinksJson('{}').length, 0, 'non-array sinks JSON safe');

    // 3. classifyCardProfile & chooseTargetProfile
    assertEqual(classifyCardProfile('off'), 'off', 'off classified');
    assertEqual(classifyCardProfile('a2dp-sink-aac'), 'a2dp', 'a2dp-sink-aac classified');
    assertEqual(classifyCardProfile('headset-head-unit-msbc'), 'hfp', 'headset-head-unit-msbc classified');
    assertEqual(classifyCardProfile('handsfree_head_unit'), 'hfp', 'handsfree_head_unit classified');
    assertEqual(classifyCardProfile('HiFi'), 'other', 'HiFi classified as other');

    assertEqual(chooseTargetProfile(budsCard, 'a2dp'), 'a2dp-sink-aac', 'Buds2 best A2DP');
    assertEqual(chooseTargetProfile(budsCard, 'hfp'), 'headset-head-unit-msbc', 'Buds2 best HFP (mSBC preferred)');

    const noHfpCards = parsePactlCardsJson(JSON.stringify(makePactlCardsFixture({mr720HfpAvailable: false})));
    const mr720CardNoHfp = noHfpCards.find(c => c.mac === '50:C0:F0:02:74:CA');
    assertEqual(chooseTargetProfile(mr720CardNoHfp, 'hfp'), null, 'Unavailable HFP profile is never returned');

    // 4. matchDeviceAudioState (Buds2, MR720 BT, MR720 USB, legacy bluez_sink.)
    const budsDevice = {
        id: 'C8:BD:4D:F1:6C:49',
        source: 'bluez',
        connectionType: 'bluetooth',
        address: 'C8:BD:4D:F1:6C:49',
        bluezPath: '/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49',
    };
    const budsState = matchDeviceAudioState(budsDevice, cards, sinks);
    assert(Boolean(budsState), 'Buds2 audio state matched');
    assertEqual(budsState.cardName, 'bluez_card.C8_BD_4D_F1_6C_49', 'Buds2 cardName');
    assertEqual(budsState.sinkName, 'bluez_output.C8_BD_4D_F1_6C_49.1', 'Buds2 sinkName');
    assertEqual(budsState.profileMode, 'a2dp', 'Buds2 profileMode');
    assertEqual(budsState.a2dpAvailable, true, 'Buds2 a2dpAvailable');
    assertEqual(budsState.hfpAvailable, true, 'Buds2 hfpAvailable');
    assertEqual(budsState.canToggleProfile, true, 'Buds2 canToggleProfile');
    assertEqual(budsState.volumePercent, 69, 'Buds2 volumePercent');
    assertEqual(budsState.isActiveOutput, true, 'Buds2 isActiveOutput');

    const mr720BtDevice = {
        id: '50:C0:F0:02:74:CA',
        source: 'bluez',
        connectionType: 'bluetooth',
        address: '50:C0:F0:02:74:CA',
        bluezPath: '/org/bluez/hci0/dev_50_C0_F0_02_74_CA',
    };
    const mr720NoHfpState = matchDeviceAudioState(mr720BtDevice, noHfpCards, sinks);
    assertEqual(mr720NoHfpState.a2dpAvailable, true, 'MR720 a2dpAvailable');
    assertEqual(mr720NoHfpState.hfpAvailable, false, 'MR720 hfpAvailable false when unavailable');
    assertEqual(mr720NoHfpState.canToggleProfile, false, 'MR720 canToggleProfile false');

    // Legacy bluez_sink.<MAC> matching without card or sink properties
    const legacySinkState = matchDeviceAudioState(
        budsDevice,
        [],
        [{name: 'bluez_sink.C8_BD_4D_F1_6C_49.a2dp_sink', mac: null, cardName: null, volumePercent: 42, muted: false, isDefault: false}]
    );
    assertEqual(legacySinkState.sinkName, 'bluez_sink.C8_BD_4D_F1_6C_49.a2dp_sink', 'legacy bluez_sink. matched');
    assertEqual(legacySinkState.profileMode, null, 'profileMode is null when no card');

    // USB adapter 10d6:4801 matching via :card2 and via vid:pid
    const usbByCard = matchDeviceAudioState(
        {id: 'usb:10d6:4801:card2', source: 'usb', connectionType: 'usb'},
        cards,
        sinks
    );
    assert(Boolean(usbByCard), 'USB 10d6:4801 matched via :card2');
    assertEqual(usbByCard.sinkName, 'alsa_output.usb-Actions_MR720_0123456789AB-01.analog-stereo', 'USB sinkName');
    assertEqual(usbByCard.volumePercent, 80, 'USB volumePercent');
    assertEqual(usbByCard.profileMode, null, 'USB profileMode is null');
    assertEqual(usbByCard.canToggleProfile, false, 'USB canToggleProfile false');

    const usbByVidPid = matchDeviceAudioState(
        {id: 'usb-custom', source: 'usb', connectionType: 'usb', vendorId: '0x10d6', productId: '0x4801'},
        cards,
        sinks
    );
    assertEqual(usbByVidPid.sinkName, 'alsa_output.usb-Actions_MR720_0123456789AB-01.analog-stereo', 'USB matched via normalized vid:pid');

    // 5. selectSystemSpeakerSink
    const speakers = selectSystemSpeakerSink(sinks, cards);
    assert(Boolean(speakers), 'Laptop Speakers selected');
    assertEqual(speakers.id, 'system-speakers', 'speakers id');
    assertEqual(speakers.name, 'Laptop Speakers', 'speakers name');
    assertEqual(speakers.sinkName, 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink', 'speakers excluded HDMI/IEC958/USB/BlueZ');
    assertEqual(speakers.volumePercent, 55, 'speakers volumePercent');

    // Fallback to generic PCI ALSA sink when no speaker/analog/headphone keyword exists
    const fallbackSpeakers = selectSystemSpeakerSink([
        {name: 'alsa_output.pci-0000_00_1f.3.hdmi-stereo', bus: 'pci', activePort: 'hdmi-output', volumePercent: 100, muted: false, isDefault: true},
        {name: 'alsa_output.pci-0000_00_1f.3.generic-output', bus: 'pci', activePort: 'lineout', nick: 'Built-in Audio', volumePercent: 60, muted: false, isDefault: false},
    ], []);
    assertEqual(fallbackSpeakers.sinkName, 'alsa_output.pci-0000_00_1f.3.generic-output', 'speakers fallback to non-HDMI PCI ALSA sink');

    // 6. pw-dump fallback parser
    const pwParsed = parsePwDumpJson(JSON.stringify(makePwDumpFixture()), null);
    assertEqual(pwParsed.cards.length, 3, 'pw-dump parsed 3 Audio/Device cards');
    assertEqual(pwParsed.sinks.length, 4, 'pw-dump parsed 4 Audio/Sink nodes');

    const pwBudsCard = pwParsed.cards.find(c => c.mac === 'C8:BD:4D:F1:6C:49');
    assertEqual(pwBudsCard.activeProfile, 'a2dp-sink-aac', 'pw-dump activeProfile');
    assertEqual(chooseTargetProfile(pwBudsCard, 'hfp'), 'headset-head-unit-msbc', 'pw-dump EnumProfile available:"unknown" treated as available');
    assertEqual(pwBudsCard.profiles.find(p => p.name === 'a2dp-sink-ldac').available, false, 'pw-dump EnumProfile available:"no" treated as false');

    const pwBudsSink = pwParsed.sinks.find(s => s.name === 'bluez_output.C8_BD_4D_F1_6C_49.1');
    assertEqual(pwBudsSink.mac, 'C8:BD:4D:F1:6C:49', 'pw-dump Node inherited mac from parent device.id');
    assertEqual(pwBudsSink.bus, 'bluetooth', 'pw-dump Node inherited bus from parent device.id');
    assertEqual(pwBudsSink.volumePercent, 69, 'pw-dump cubic channelVolumes -> 69%');
    assertEqual(pwBudsSink.isDefault, true, 'pw-dump Metadata default.audio.sink resolved');

    const pwUsbState = matchDeviceAudioState(
        {id: 'usb:10d6:4801:card2', source: 'usb', connectionType: 'usb'},
        pwParsed.cards,
        pwParsed.sinks
    );
    assert(Boolean(pwUsbState), 'pw-dump USB matched after numeric alsa.card coercion + device.id join');
    assertEqual(pwUsbState.volumePercent, 80, 'pw-dump Props.volume cubic fallback -> 80%');
    assertEqual(pwUsbState.muted, true, 'pw-dump mute parsed');

    const pwSpeakers = selectSystemSpeakerSink(pwParsed.sinks, pwParsed.cards);
    assertEqual(pwSpeakers.volumePercent, 50, 'pw-dump speakers cubic volume 0.125 -> 50%');
    assertEqual(pwSpeakers.activePort, '[Out] Speaker', 'pw-dump speakers Route activePort joined');
    assertEqual(pwSpeakers.muted, true, 'pw-dump speakers inherits hardware Route.props.mute');

    const pwHdmiSink = pwParsed.sinks.find(s => s.name.includes('_5__sink'));
    assertEqual(pwHdmiSink.activePort, '[Out] HDMI3', 'pw-dump HDMI sink resolves EnumRoute by card.profile.device');
    assertEqual(pwHdmiSink.muted, false, 'pw-dump HDMI sink does not inherit Speaker Route mute');

    print('[PASS] AudioUtils unit tests passed!');
}

async function runControllerTests(loop) {
    let cardsData = makePactlCardsFixture();
    let sinksData = makePactlSinksFixture();
    let defaultSink = 'bluez_output.C8_BD_4D_F1_6C_49.1';
    let sinkInputsData = [{index: 701, sink: 102}, {index: 702, sink: 101}];
    let usePwDumpFallback = false;

    const executedCommands = [];
    let subscribeCallback = null;
    let subscribeCancelled = false;
    let onChangeCount = 0;

    // Optional hook to hold `list sinks` for epoch guard test
    let slowRefreshGate = null;

    const runner = {
        async runCommand(argv) {
            executedCommands.push(argv);
            const cmd = argv.join(' ');

            if (cmd === 'pactl -f json list cards') {
                if (usePwDumpFallback)
                    return {ok: false, stdout: '', stderr: 'json not supported', exitStatus: 1};
                return {ok: true, stdout: JSON.stringify(cardsData), stderr: '', exitStatus: 0};
            }
            if (cmd === 'pactl -f json list sinks') {
                if (usePwDumpFallback)
                    return {ok: false, stdout: '', stderr: 'json not supported', exitStatus: 1};
                if (slowRefreshGate)
                    await slowRefreshGate();
                return {ok: true, stdout: JSON.stringify(sinksData), stderr: '', exitStatus: 0};
            }
            if (cmd === 'pactl get-default-sink') {
                return {ok: true, stdout: `${defaultSink}\n`, stderr: '', exitStatus: 0};
            }
            if (cmd === 'pw-dump') {
                return {ok: true, stdout: JSON.stringify(makePwDumpFixture()), stderr: '', exitStatus: 0};
            }
            if (argv[0] === 'pactl' && argv[1] === 'set-card-profile') {
                const card = cardsData.find(c => c.name === argv[2]);
                if (card)
                    card.active_profile = argv[3];
                return {ok: Boolean(card), stdout: '', stderr: '', exitStatus: card ? 0 : 1};
            }
            if (argv[0] === 'pactl' && argv[1] === 'set-sink-volume') {
                const pct = parseInt(argv[3], 10);
                const sink = sinksData.find(s => s.name === argv[2]);
                if (sink) {
                    const raw = Math.round((pct / 100) * 65536);
                    sink.volume = {'front-left': {value: raw, value_percent: `${pct}%`}};
                }
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            }
            if (argv[0] === 'pactl' && argv[1] === 'set-sink-mute') {
                const sink = sinksData.find(s => s.name === argv[2]);
                if (sink)
                    sink.mute = argv[3] === '1';
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            }
            if (argv[0] === 'pactl' && argv[1] === 'set-default-sink') {
                defaultSink = argv[2];
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            }
            if (cmd === 'pactl -f json list sink-inputs') {
                return {ok: true, stdout: JSON.stringify(sinkInputsData), stderr: '', exitStatus: 0};
            }
            if (argv[0] === 'pactl' && argv[1] === 'move-sink-input') {
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            }
            return {ok: false, stdout: '', stderr: 'unknown command', exitStatus: 1};
        },
        spawnSubscribe(argv, onLine) {
            executedCommands.push(argv);
            subscribeCallback = onLine;
            return {
                cancel() {
                    subscribeCancelled = true;
                },
            };
        },
    };

    const controller = new AudioController({
        onChange: () => {
            onChangeCount++;
        },
        runner,
    });

    // 1. start() triggers initial refresh & pactl subscribe
    controller.start();
    await sleepMs(loop, 30);
    assert(onChangeCount >= 1, 'start() emitted initial refresh');
    assert(typeof subscribeCallback === 'function', 'start() spawned pactl subscribe');

    const budsDev = {
        id: 'C8:BD:4D:F1:6C:49',
        source: 'bluez',
        connectionType: 'bluetooth',
        address: 'C8:BD:4D:F1:6C:49',
    };
    const mr720Dev = {
        id: '50:C0:F0:02:74:CA',
        source: 'bluez',
        connectionType: 'bluetooth',
        address: '50:C0:F0:02:74:CA',
    };

    // 2. toggleBluetoothProfile A2DP -> HFP -> A2DP
    assertEqual(controller.getAudioStateForDevice(budsDev).profileMode, 'a2dp', 'initial Buds2 mode is a2dp');
    const toggledToHfp = await controller.toggleBluetoothProfile(budsDev);
    assertEqual(toggledToHfp, true, 'toggleBluetoothProfile to HFP succeeded');
    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-card-profile bluez_card.C8_BD_4D_F1_6C_49 headset-head-unit-msbc'),
        'issued set-card-profile headset-head-unit-msbc'
    );
    assertEqual(controller.getAudioStateForDevice(budsDev).profileMode, 'hfp', 'Buds2 mode updated to hfp');

    const toggledBack = await controller.toggleBluetoothProfile(budsDev);
    assertEqual(toggledBack, true, 'toggleBluetoothProfile back to A2DP succeeded');
    assertEqual(controller.getAudioStateForDevice(budsDev).profileMode, 'a2dp', 'Buds2 mode updated back to a2dp');

    // Unavailable HFP cannot toggle
    cardsData = makePactlCardsFixture({mr720HfpAvailable: false});
    await controller.refresh();
    const mr720Blocked = await controller.toggleBluetoothProfile(mr720Dev);
    assertEqual(mr720Blocked, false, 'toggleBluetoothProfile returns false when HFP unavailable');

    // 3. setSinkVolume clamping + 60ms debounce
    const volCallsBefore = executedCommands.filter(a => a[1] === 'set-sink-volume').length;
    const p1 = controller.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', -15);
    const p2 = controller.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', 55);
    const p3 = controller.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', 142);

    // Immediate optimistic cache update (clamped 142 -> 100)
    assertEqual(controller.getAudioStateForDevice(budsDev).volumePercent, 100, 'optimistic volume clamped to 100 immediately');

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert(r1 && r2 && r3, 'coalesced setSinkVolume promises all resolved true');
    const volCmds = executedCommands.slice(volCallsBefore).filter(a => a[1] === 'set-sink-volume');
    assertEqual(volCmds.length, 1, 'rapid volume updates coalesced into 1 pactl set-sink-volume call');
    assertEqual(volCmds[0].join(' '), 'pactl set-sink-volume bluez_output.C8_BD_4D_F1_6C_49.1 100%', 'debounced volume sent clamped 100%');

    // Lower bound clamp check
    await controller.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', -20, {immediate: true});
    assertEqual(
        executedCommands[executedCommands.length - 1].join(' '),
        'pactl set-sink-volume bluez_output.C8_BD_4D_F1_6C_49.1 0%',
        'negative volume clamped to 0%'
    );

    // 4. Optimistic volume epoch guard against stale in-flight refresh()
    sinksData = makePactlSinksFixture({budsVolPct: 35});
    let releaseSlowRefresh;
    slowRefreshGate = () => new Promise(resolve => {
        releaseSlowRefresh = resolve;
    });
    const staleRefreshPromise = controller.refresh();
    await sleepMs(loop, 10);

    // User drags slider to 88% while stale refresh (35%) is still in-flight
    const dragPromise = controller.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', 88);
    slowRefreshGate = null;
    releaseSlowRefresh();
    await staleRefreshPromise;

    assertEqual(
        controller.getAudioStateForDevice(budsDev).volumePercent,
        88,
        'stale refresh did not overwrite newer optimistic volume 88%'
    );
    await dragPromise;

    // 5. setSinkMute
    const mutedOk = await controller.setSinkMute('bluez_output.C8_BD_4D_F1_6C_49.1', true);
    assertEqual(mutedOk, true, 'setSinkMute succeeded');
    assertEqual(controller.getAudioStateForDevice(budsDev).muted, true, 'Buds2 muted updated after refresh');

    // 6. setActiveOutput moves sink-inputs and updates default
    const speakerSink = 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink';
    const activeOk = await controller.setActiveOutput(speakerSink);
    assertEqual(activeOk, true, 'setActiveOutput succeeded');
    assert(
        executedCommands.some(a => a.join(' ') === `pactl set-default-sink ${speakerSink}`),
        'set-default-sink called'
    );
    assert(
        executedCommands.some(a => a.join(' ') === `pactl move-sink-input 701 ${speakerSink}`),
        'move-sink-input 701 called'
    );
    assert(
        executedCommands.some(a => a.join(' ') === `pactl move-sink-input 702 ${speakerSink}`),
        'move-sink-input 702 called'
    );
    assertEqual(controller.getSystemSpeakers().isActiveOutput, true, 'Laptop Speakers now active output');
    assertEqual(controller.getAudioStateForDevice(budsDev).isActiveOutput, false, 'Buds2 no longer active output');

    // 7. pactl subscribe event filtering & 120ms debounce
    const changesBeforeSub = onChangeCount;
    subscribeCallback("Event 'new' on client #19"); // should be ignored
    await sleepMs(loop, 160);
    assertEqual(onChangeCount, changesBeforeSub, 'client event ignored by subscribe filter');

    subscribeCallback("Event 'change' on sink #103");
    subscribeCallback("Event 'change' on card #20");
    await sleepMs(loop, 170);
    assertEqual(onChangeCount, changesBeforeSub + 1, 'card/sink subscribe events debounced into single refresh');

    // 8. pw-dump fallback inside refresh()
    usePwDumpFallback = true;
    const fallbackOk = await controller.refresh();
    assertEqual(fallbackOk, true, 'AudioController fell back to pw-dump cleanly');
    assertEqual(controller.getSystemSpeakers().volumePercent, 50, 'pw-dump fallback updated speaker volume');

    // 9. destroy() cancels subscribe handle, pending volume timers, and settles waiters with false
    const pendingBeforeDestroy = controller.setSinkVolume(speakerSink, 77);
    const cmdsBeforeDestroy = executedCommands.length;
    controller.destroy();
    const destroyVolRes = await pendingBeforeDestroy;
    assertEqual(destroyVolRes, false, 'pending volume promise resolved false on destroy()');
    assertEqual(subscribeCancelled, true, 'subscribe handle cancelled on destroy()');
    await sleepMs(loop, 150);
    assertEqual(executedCommands.length, cmdsBeforeDestroy, 'no commands executed after destroy()');

    print('[PASS] AudioController async protocol tests passed!');
}

runPureUnitTests();

const loop = new GLib.MainLoop(null, false);
let testError = null;

runControllerTests(loop)
    .catch(err => {
        testError = err;
    })
    .finally(() => {
        loop.quit();
    });

loop.run();

if (testError) {
    printerr(testError.stack || testError.message || String(testError));
    throw testError;
}
