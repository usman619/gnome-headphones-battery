import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ConnectionState,
    DeviceCategory,
    UPowerDeviceType,
    classifyBluezDevice,
    classifyUPowerDevice,
    classifyUsbAudioDevice,
    compareDevices,
    computeAggregatePercentage,
    formatConnectionStatus,
    formatPlacement,
    getBatteryIconName,
    getBatteryLevelClass,
    hasHfpProfile,
    isGalaxyBudsDevice,
    normalizeMac,
} from '../lib/deviceUtils.js';
import {AudioDeviceMonitor} from '../lib/deviceMonitor.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
}

function runUnitTests() {
    // 1. MAC normalization
    assert(normalizeMac('c8:bd:4d:f1:6c:49') === 'C8:BD:4D:F1:6C:49', 'colon MAC');
    assert(normalizeMac('/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49') === 'C8:BD:4D:F1:6C:49', 'BlueZ path MAC');
    assert(normalizeMac('aa-bb-cc-dd-ee-ff') === 'AA:BB:CC:DD:EE:FF', 'hyphen MAC');
    assert(normalizeMac('BAT0') === null, 'non-MAC returns null');

    // 2. BlueZ classification
    const buds = classifyBluezDevice({icon: 'audio-headset', name: 'Galaxy Buds2 (6C49)'});
    assert(buds.isAudio && buds.category === DeviceCategory.EARBUDS, 'Galaxy Buds2 classified as earbuds');

    const airpods = classifyBluezDevice({icon: 'audio-headphones', name: 'AirPods Pro'});
    assert(airpods.isAudio && airpods.category === DeviceCategory.EARBUDS, 'AirPods Pro classified as earbuds');

    const sony = classifyBluezDevice({icon: 'audio-headphones', name: 'WH-1000XM5'});
    assert(sony.isAudio && sony.category === DeviceCategory.HEADPHONES, 'Sony XM5 classified as headphones');

    const headset = classifyBluezDevice({icon: 'audio-headset', name: 'Jabra Evolve2 65'});
    assert(headset.isAudio && headset.category === DeviceCategory.HEADSET, 'Jabra classified as headset');

    const phone = classifyBluezDevice({
        icon: 'phone',
        name: 'vivo Y36',
        uuids: ['0000110b-0000-1000-8000-00805f9b34fb'],
    });
    assert(!phone.isAudio, 'Phone with A2DP UUID is excluded');

    const mouse = classifyBluezDevice({icon: 'input-mouse', name: 'MX Master 3S'});
    assert(!mouse.isAudio, 'Mouse is excluded');

    const speakerIncluded = classifyBluezDevice({icon: 'audio-speakers', name: 'JBL Flip 6'}, true);
    assert(speakerIncluded.isAudio && speakerIncluded.category === DeviceCategory.SPEAKER, 'Speaker included when enabled');

    const speakerExcluded = classifyBluezDevice({icon: 'audio-speakers', name: 'JBL Flip 6'}, false);
    assert(!speakerExcluded.isAudio, 'Speaker excluded when disabled');

    // 3. UPower classification
    const laptopBat = classifyUPowerDevice({type: 2, powerSupply: true, model: 'DELL 07GDV'});
    assert(!laptopBat.isAudio, 'Laptop battery excluded');

    const usbHeadset = classifyUPowerDevice({type: UPowerDeviceType.HEADSET, powerSupply: false, model: 'SteelSeries Arctis 7'});
    assert(usbHeadset.isAudio && usbHeadset.category === DeviceCategory.HEADSET, 'USB wireless headset detected');

    // 4. Battery level helpers
    assert(getBatteryLevelClass(85, 20) === 'high', '85% is high');
    assert(getBatteryLevelClass(40, 20) === 'medium', '40% is medium');
    assert(getBatteryLevelClass(18, 20) === 'low', '18% is low');
    assert(getBatteryLevelClass(8, 20) === 'critical', '8% is critical');
    assert(getBatteryLevelClass(null, 20) === 'unknown', 'null is unknown');

    assert(getBatteryIconName(95, false) === 'battery-full-symbolic', '95% icon');
    assert(getBatteryIconName(70, true) === 'battery-good-charging-symbolic', '70% charging icon');
    assert(getBatteryIconName(null, false) === 'battery-missing-symbolic', 'null icon');

    assert(formatConnectionStatus(ConnectionState.CONNECTING) === 'Connecting…', 'connecting label');
    assert(formatConnectionStatus(ConnectionState.CONNECTED, true) === 'Charging', 'charging label');

    // 5. Device sorting
    const sorted = [
        {name: 'Zeta Buds', state: ConnectionState.DISCONNECTED, percentage: null},
        {name: 'Beta Headphones', state: ConnectionState.CONNECTED, percentage: 75},
        {name: 'Alpha Buds', state: ConnectionState.CONNECTING, percentage: null},
    ].sort(compareDevices);
    assert(sorted[0].name === 'Alpha Buds', 'connecting sorts first');
    assert(sorted[1].name === 'Beta Headphones', 'connected sorts second');
    assert(sorted[2].name === 'Zeta Buds', 'disconnected sorts last');

    // 6. Galaxy Buds detection & multi-battery aggregate
    assert(isGalaxyBudsDevice({name: 'Galaxy Buds2 (6C49)', uuids: []}), 'Galaxy Buds detected by name');
    assert(isGalaxyBudsDevice({name: 'Custom Name', uuids: ['2e73a4ad-332d-41fc-90e2-16bef06523f2']}), 'Galaxy Buds detected by UUID');
    assert(!isGalaxyBudsDevice({name: 'WH-1000XM5', uuids: ['0000110b-0000-1000-8000-00805f9b34fb']}), 'Sony not detected as Galaxy Buds');
    assert(computeAggregatePercentage({left: 76, right: 92, case: 28}) === 76, 'Aggregate uses lower bud level');
    assert(computeAggregatePercentage({left: null, right: 85, case: 40}) === 85, 'Aggregate uses active bud when one is off');
    assert(formatPlacement('wearing') === 'In ear', 'wearing placement label');
    assert(formatPlacement('in-case') === 'In case', 'in-case placement label');

    // 7. USB audio classification & HFP profile check
    const mr720Usb = classifyUsbAudioDevice({
        name: 'MR720',
        manufacturer: 'Actions',
        vendorId: '10d6',
        productId: '4801',
    });
    assert(mr720Usb.isAudio && mr720Usb.category === DeviceCategory.HEADSET && mr720Usb.noUsbBattery, 'Actions MR720 USB adapter classified');

    const webcamUsb = classifyUsbAudioDevice({name: 'Integrated_Webcam_HD', manufacturer: 'Sunplus', vendorId: '1bcf', productId: '2b98'});
    assert(!webcamUsb.isAudio, 'Webcam excluded from USB audio devices');

    assert(hasHfpProfile(['0000110b-0000-1000-8000-00805f9b34fb', '0000111e-0000-1000-8000-00805f9b34fb']), 'HFP UUID detected');
    assert(!hasHfpProfile(['0000110b-0000-1000-8000-00805f9b34fb']), 'A2DP-only has no HFP');

    print('[PASS] All unit tests passed!');
}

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

async function runBudsControlMonitorTests() {
    const devPath = '/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49';
    const monitor = new AudioDeviceMonitor({
        extensionPath: null,
        includeSpeakers: true,
    });

    monitor._ingestBluezObject(
        devPath,
        {
            'org.bluez.Device1': {
                Address: 'C8:BD:4D:F1:6C:49',
                Name: 'Galaxy Buds2 (6C49)',
                Icon: 'audio-headset',
                Paired: true,
                Connected: true,
                ServicesResolved: true,
                UUIDs: ['2e73a4ad-332d-41fc-90e2-16bef06523f2'],
            },
        },
        true
    );

    const streamLines = [
        JSON.stringify({
            left: 80,
            right: 85,
            case: 60,
            leftPlacement: 'wearing',
            rightPlacement: 'wearing',
            leftCharging: false,
            rightCharging: false,
        }),
        JSON.stringify({
            budsControls: {
                noiseControl: 'anc',
                equalizer: 'dynamic',
                touchpadLock: false,
                findMyEarbuds: {active: false, target: 'both'},
            },
        }),
        JSON.stringify({
            cmdAck: true,
            id: '1',
            cmd: 'set_noise_control',
            ok: false,
            error: 'Device rejected command (code 1)',
        }),
    ].join('\n') + '\n';

    const memInput = Gio.MemoryInputStream.new_from_bytes(
        new GLib.Bytes(new TextEncoder().encode(streamLines))
    );
    const stdout = new Gio.DataInputStream({
        base_stream: memInput,
        close_base_stream: true,
    });

    const writtenChunks = [];
    let writeInFlight = false;
    const mockStdin = {
        write_bytes_async(gbytes, _priority, _cancellable, callback) {
            if (writeInFlight) {
                throw new GLib.Error(
                    Gio.IOErrorEnum,
                    Gio.IOErrorEnum.PENDING,
                    'Stream has outstanding operation'
                );
            }
            writeInFlight = true;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
                writeInFlight = false;
                writtenChunks.push(new TextDecoder().decode(gbytes.get_data()));
                callback(mockStdin, {size: gbytes.get_size()});
                return GLib.SOURCE_REMOVE;
            });
        },
        write_bytes_finish(res) {
            return res.size;
        },
        close() {},
    };

    const cancellable = new Gio.Cancellable();
    const entry = {
        proc: {force_exit() {}},
        cancellable,
        stdin: mockStdin,
        stdout,
        writeQueue: [],
        writing: false,
    };
    monitor._budsHelpers.set(devPath, entry);
    monitor._readBudsLine(devPath, entry);

    // Wait for async stdout lines to be consumed
    await sleepMs(40);

    let devices = monitor.getDevices();
    assertEqual(devices.length, 1, '1 Galaxy Buds device emitted');
    const budsDev = devices[0];
    assert(Boolean(budsDev.batteryDetails), 'budsBattery preserved after budsControls and cmdAck lines');
    assertEqual(budsDev.batteryDetails.left, 80, 'budsBattery left preserved');
    assertEqual(budsDev.batteryDetails.right, 85, 'budsBattery right preserved');
    assertEqual(budsDev.batteryDetails.case, 60, 'budsBattery case preserved');
    assert(Boolean(budsDev.budsControls), 'budsControls attached to getDevices() output');
    assertEqual(budsDev.budsControls.noiseControl, 'anc', 'budsControls.noiseControl parsed');
    assertEqual(budsDev.budsControls.equalizer, 'dynamic', 'budsControls.equalizer parsed');
    assertEqual(budsDev.budsControls.touchpadLock, false, 'budsControls.touchpadLock parsed');
    assertEqual(budsDev.budsControls.findMyEarbuds.active, false, 'budsControls.findMyEarbuds.active parsed');
    assertEqual(budsDev.lastError, 'Device rejected command (code 1)', 'cmdAck failure surfaced via lastError');

    // Validation checks
    assertEqual(monitor.setBudsNoiseControl(devPath, 'invalid'), false, 'invalid noise mode rejected');
    assertEqual(monitor.setBudsEqualizer(devPath, 'unknown'), false, 'invalid EQ preset rejected');
    assertEqual(monitor.findBuds(devPath, 'bounce', 'left'), false, 'invalid find action rejected');
    assertEqual(monitor.findBuds(devPath, 'start', 'center'), false, 'invalid find target rejected');

    // Concurrent command dispatch burst must serialize without Gio.IOErrorEnum.PENDING
    const q1 = monitor.setBudsNoiseControl(devPath, 'ambient');
    const q2 = monitor.setBudsEqualizer(devPath, 'treble_boost');
    const q3 = monitor.setBudsTouchpadLock(devPath, true);
    const q4 = monitor.findBuds(devPath, 'start', 'left');
    assert(q1 && q2 && q3 && q4, 'all 4 concurrent Buds commands accepted into queue');

    await sleepMs(60);

    const combinedLines = writtenChunks.join('').trim().split('\n').map(line => JSON.parse(line));
    assertEqual(combinedLines.length, 4, 'all 4 serialized commands written sequentially to stdin');
    assertEqual(combinedLines[0].cmd, 'set_noise_control', 'cmd 1 is set_noise_control');
    assertEqual(combinedLines[0].mode, 'ambient', 'cmd 1 mode is ambient');
    assertEqual(combinedLines[1].cmd, 'set_equalizer', 'cmd 2 is set_equalizer');
    assertEqual(combinedLines[1].preset, 'treble_boost', 'cmd 2 preset is treble_boost');
    assertEqual(combinedLines[2].cmd, 'set_touchpad_lock', 'cmd 3 is set_touchpad_lock');
    assertEqual(combinedLines[2].locked, true, 'cmd 3 locked is true');
    assertEqual(combinedLines[3].cmd, 'find_earbuds', 'cmd 4 is find_earbuds');
    assertEqual(combinedLines[3].action, 'start', 'cmd 4 action is start');
    assertEqual(combinedLines[3].target, 'left', 'cmd 4 target is left');

    // Disconnect clears budsControls & budsBattery
    monitor._handleBluezPropertiesChanged(devPath, 'org.bluez.Device1', {Connected: false}, []);
    devices = monitor.getDevices();
    assertEqual(devices[0].budsControls, null, 'budsControls cleared on disconnect');
    assertEqual(devices[0].batteryDetails, null, 'budsBattery cleared on disconnect');

    monitor.destroy();
    print('[PASS] AudioDeviceMonitor Buds control & serialized stdin tests passed!');
}

function runLiveDbusTest() {
    return new Promise((resolve, reject) => {
        let receivedUpdate = false;
        let receivedBudsBreakdown = false;

        const monitor = new AudioDeviceMonitor({
            extensionPath: '/home/usman619/side_projects/headphones_battery',
            includeSpeakers: true,
            onChange: (devices, btPowered) => {
                receivedUpdate = true;
                print(`[LIVE] Bluetooth powered: ${btPowered}, audio devices found: ${devices.length}`);
                for (const d of devices) {
                    let extra = '';
                    if (d.batteryDetails) {
                        receivedBudsBreakdown = true;
                        const b = d.batteryDetails;
                        const caseStr = b.case !== null ? ` Case=${b.case}%` : '';
                        extra = ` | L=${b.left ?? '—'}%(${b.leftPlacement}) R=${b.right ?? '—'}%(${b.rightPlacement})${caseStr}`;
                    }
                    print(`  - ${d.name} | category=${d.category} | state=${d.state} | battery=${d.percentage ?? 'N/A'}%${extra}`);
                }
            },
        });

        monitor.start();

        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            try {
                const devices = monitor.getDevices();
                // Verify vivo Y36 (phone) is NOT in the list
                const phoneFound = devices.some(d => /vivo/i.test(d.name));
                assert(!phoneFound, 'Phone should not appear in live audio devices');

                const connectedBuds = devices.find(d => d.isGalaxyBuds && d.state === ConnectionState.CONNECTED);
                if (connectedBuds)
                    assert(receivedBudsBreakdown, 'Expected live L/R/Case telemetry for connected Galaxy Buds');

                monitor.destroy();
                assert(receivedUpdate, 'Monitor emitted at least one update from live D-Bus');
                print('[PASS] Live BlueZ + UPower + Galaxy Buds RFCOMM integration test passed!');
                resolve();
            } catch (err) {
                monitor.destroy();
                reject(err);
            }
            return GLib.SOURCE_REMOVE;
        });
    });
}

runUnitTests();

const loop = new GLib.MainLoop(null, false);
let testError = null;

(async () => {
    await runBudsControlMonitorTests();
    await runLiveDbusTest();
})()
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
