import GLib from 'gi://GLib';

import {
    parsePactlCardsJson,
    parsePactlSinksJson,
    parsePwDumpJson,
    selectSystemSpeakerSink,
} from '../lib/audioUtils.js';
import {AudioController} from '../lib/audioController.js';

function assertEqual(actual, expected, message) {
    if (actual !== expected)
        throw new Error(`Assertion failed: ${message} (expected=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)})`);
}

function sleepMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function runPwDumpRouteParityTests() {
    // Real PipeWire 0.3.79 pw-dump shape: hardware mute lives on Device.info.params.Route[].props.mute
    // while Node.info.params.Props[0].mute stays false, and HDMI sinks have card.profile.device 0..2
    // while Device.info.params.Route only contains the active [Out] Speaker route (device: 3).
    const pwDump = [
        {
            id: 75,
            type: 'PipeWire:Interface:Device',
            info: {
                props: {
                    'media.class': 'Audio/Device',
                    'device.name': 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
                    'device.api': 'alsa',
                    'device.bus': 'pci',
                    'alsa.card': 0,
                },
                params: {
                    EnumProfile: [{index: 1, name: 'HiFi', description: 'HiFi', priority: 8000, available: 'yes'}],
                    Profile: [{index: 1, name: 'HiFi'}],
                    Route: [
                        {
                            index: 3,
                            direction: 'Output',
                            name: '[Out] Speaker',
                            device: 3,
                            props: {mute: true, channelVolumes: [0.326099, 0.326099]},
                        },
                    ],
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
                params: {Props: [{mute: false, channelVolumes: [1.0, 1.0]}]},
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
                params: {Props: [{mute: false, channelVolumes: [0.326099, 0.326099]}]},
            },
        },
    ];

    const parsed = parsePwDumpJson(JSON.stringify(pwDump), null);
    const speakers = selectSystemSpeakerSink(parsed.sinks, parsed.cards);
    assertEqual(speakers.muted, true, 'pw-dump speaker sink inherits hardware route mute=true');

    const hdmiSink = parsed.sinks.find(s => s.name.includes('_5__sink'));
    assertEqual(
        hdmiSink.activePort === '[Out] Speaker',
        false,
        'pw-dump HDMI sink (card.profile.device=0) must not inherit [Out] Speaker (device=3)'
    );
}

async function runConcurrentVolumeFlushTest() {
    let serverVol = 30;
    let releaseFirst = null;
    let releaseSecond = null;
    let calls = 0;

    const runner = {
        async runCommand(argv) {
            const cmd = argv.join(' ');
            if (cmd === 'pactl -f json list cards') {
                return {
                    ok: true,
                    stdout: JSON.stringify([{
                        index: 20,
                        name: 'bluez_card.C8_BD_4D_F1_6C_49',
                        driver: 'module-bluez5-device.c',
                        properties: {'api.bluez5.address': 'C8:BD:4D:F1:6C_49'},
                        profiles: {'a2dp-sink': {sinks: 1, sources: 0, priority: 20, available: true}},
                        active_profile: 'a2dp-sink',
                    }]),
                    stderr: '',
                    exitStatus: 0,
                };
            }
            if (cmd === 'pactl -f json list sinks') {
                return {
                    ok: true,
                    stdout: JSON.stringify([{
                        index: 103,
                        name: 'bluez_output.C8_BD_4D_F1_6C_49.1',
                        description: 'Buds2',
                        mute: false,
                        volume: {'front-left': {value: Math.round((serverVol / 100) * 65536), value_percent: `${serverVol}%`}},
                        active_port: 'headset-output',
                        properties: {
                            'api.bluez5.address': 'C8:BD:4D:F1:6C:49',
                            'device.name': 'bluez_card.C8_BD_4D_F1_6C_49',
                            'device.bus': 'bluetooth',
                        },
                    }]),
                    stderr: '',
                    exitStatus: 0,
                };
            }
            if (cmd === 'pactl get-default-sink')
                return {ok: true, stdout: 'bluez_output.C8_BD_4D_F1_6C_49.1\n', stderr: '', exitStatus: 0};
            if (argv[0] === 'pactl' && argv[1] === 'set-sink-volume') {
                calls++;
                const pct = parseInt(argv[3], 10);
                if (calls === 1) {
                    await new Promise(r => { releaseFirst = r; });
                    serverVol = pct;
                } else {
                    await new Promise(r => { releaseSecond = r; });
                    serverVol = pct;
                }
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            }
            return {ok: false, stdout: '', stderr: 'err', exitStatus: 1};
        },
        spawnSubscribe() {
            return {cancel() {}};
        },
    };

    const ctrl = new AudioController({runner});
    await ctrl.refresh();
    const budsDev = {
        id: 'C8:BD:4D:F1:6C:49',
        source: 'bluez',
        connectionType: 'bluetooth',
        address: 'C8:BD:4D:F1:6C:49',
    };

    const p1 = ctrl.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', 50, {immediate: true});
    const p2 = ctrl.setSinkVolume('bluez_output.C8_BD_4D_F1_6C_49.1', 90, {immediate: true});
    await sleepMs(10);

    releaseFirst();
    await p1;

    // 2nd setSinkVolume (90%) is still in-flight; refresh() must preserve 90%
    await ctrl.refresh();
    assertEqual(
        ctrl.getAudioStateForDevice(budsDev).volumePercent,
        90,
        'in-flight 2nd setSinkVolume(90%) must remain protected after 1st flush finishes'
    );

    releaseSecond();
    await p2;
    ctrl.destroy();
}

runPwDumpRouteParityTests();

const loop = new GLib.MainLoop(null, false);
let testError = null;

runConcurrentVolumeFlushTest()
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
print('[PASS] Challenger regression tests passed!');
