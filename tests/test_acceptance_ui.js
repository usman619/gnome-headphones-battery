import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as deviceUtils from '../lib/deviceUtils.js';
import {AudioController} from '../lib/audioController.js';
import {AudioDeviceMonitor} from '../lib/deviceMonitor.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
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

function readRepoText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(relPath);
    if (!ok)
        throw new Error(`Failed to read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

/**
 * Lightweight GNOME Shell UI toolkit stubs so the actual extension.js and
 * lib/panelIndicator.js modules can be instantiated and exercised black-box in GJS.
 */
function createShellMocks() {
    class MockActor {
        constructor(props = {}) {
            this._children = [];
            this._signals = new Map();
            this.style_class = props.style_class || '';
            this.visible = props.visible !== undefined ? props.visible : true;
            this.reactive = props.reactive !== undefined ? props.reactive : true;
            this.can_focus = props.can_focus !== undefined ? props.can_focus : false;
            this.x_expand = Boolean(props.x_expand);
            this.y_expand = Boolean(props.y_expand);
            this.x_align = props.x_align ?? 0;
            this.y_align = props.y_align ?? 0;
            this.accessible_name = props.accessible_name || '';
            this.opacity = props.opacity ?? 255;
            this.style = props.style || '';
            if (props.child)
                this.add_child(props.child);
        }

        add_child(child) {
            if (child)
                this._children.push(child);
        }

        get_children() {
            return [...this._children];
        }

        destroy_all_children() {
            this._children = [];
        }

        add_style_class_name(cls) {
            if (!this.style_class)
                this.style_class = cls;
            else if (!this.style_class.split(/\s+/).includes(cls))
                this.style_class = `${this.style_class} ${cls}`;
        }

        hasStyleClass(cls) {
            return this.style_class.split(/\s+/).includes(cls);
        }

        connect(signal, cb) {
            let list = this._signals.get(signal);
            if (!list) {
                list = [];
                this._signals.set(signal, list);
            }
            list.push(cb);
            return list.length;
        }

        emit(signal, ...args) {
            const list = this._signals.get(signal) || [];
            let lastRet;
            for (const cb of list)
                lastRet = cb(this, ...args);
            return lastRet;
        }

        destroy() {
            this._children = [];
            this._signals.clear();
        }
    }

    class MockBoxLayout extends MockActor {
        constructor(props = {}) {
            super(props);
            this.vertical = Boolean(props.vertical);
        }
    }

    class MockLabel extends MockActor {
        constructor(props = {}) {
            super(props);
            this.text = props.text ?? '';
            this.clutter_text = {ellipsize: 0, line_wrap: false};
        }
    }

    class MockButton extends MockActor {
        constructor(props = {}) {
            super(props);
            this.label = props.label ?? null;
            this.child = props.child ?? null;
        }
    }

    class MockIcon extends MockActor {
        constructor(props = {}) {
            super(props);
            this.icon_name = props.icon_name ?? null;
            this.gicon = props.gicon ?? null;
            this.icon_size = props.icon_size ?? 16;
        }
    }

    class MockBin extends MockActor {
        constructor(props = {}) {
            super(props);
            this.child = props.child ?? null;
        }
    }

    class MockSlider extends MockActor {
        constructor(value = 0) {
            super({});
            this._value = value;
        }

        get value() {
            return this._value;
        }

        set value(v) {
            this._value = v;
            this.emit('notify::value');
        }
    }

    class MockMenuItem extends MockActor {
        constructor(props = {}) {
            super(props);
        }
    }

    class MockImageMenuItem extends MockMenuItem {
        constructor(text, iconName) {
            super({});
            this.text = text;
            this.iconName = iconName;
        }
    }

    class MockSeparatorMenuItem extends MockMenuItem {
        constructor() {
            super({style_class: 'popup-separator-menu-item'});
        }
    }

    class MockPopupMenu {
        constructor() {
            this._items = [];
            this.box = new MockBoxLayout();
            this.closedCount = 0;
        }

        removeAll() {
            this._items = [];
        }

        addMenuItem(item) {
            this._items.push(item);
        }

        close() {
            this.closedCount++;
        }
    }

    const PanelButton = GObject.registerClass(
        class MockPanelMenuButton extends GObject.Object {
            _init(_menuAlignment, _nameText, dontCreateMenu) {
                super._init();
                this._children = [];
                this.visible = true;
                this.menu = dontCreateMenu ? null : new MockPopupMenu();
            }

            add_child(child) {
                this._children.push(child);
            }

            destroy() {
                this._children = [];
                this.menu?.removeAll();
            }
        }
    );

    const Clutter = {
        ActorAlign: {CENTER: 1, START: 2},
        BinLayout: class BinLayout {},
        EVENT_PROPAGATE: false,
    };

    const Pango = {
        EllipsizeMode: {END: 3},
    };

    const St = {
        BoxLayout: MockBoxLayout,
        Icon: MockIcon,
        Widget: MockActor,
        Label: MockLabel,
        Button: MockButton,
        Bin: MockBin,
    };

    const PanelMenu = {Button: PanelButton};
    const PopupMenu = {
        PopupBaseMenuItem: MockMenuItem,
        PopupImageMenuItem: MockImageMenuItem,
        PopupSeparatorMenuItem: MockSeparatorMenuItem,
    };
    const Slider = {Slider: MockSlider};

    const statusAreas = [];
    const notifications = [];
    const Main = {
        panel: {
            addToStatusArea(uuid, indicator, index, position) {
                statusAreas.push({uuid, indicator, index, position});
            },
        },
        notify(title, body) {
            notifications.push({title, body});
        },
        _statusAreas: statusAreas,
        _notifications: notifications,
    };

    class MockExtension {
        constructor(metadata = {}) {
            this.uuid = metadata.uuid || 'headphones-battery@usman619.github.io';
            this.path = metadata.path || GLib.get_current_dir();
            this._mockSettings = metadata.settings || null;
            this.openPreferencesCount = 0;
        }

        getSettings() {
            return this._mockSettings;
        }

        openPreferences() {
            this.openPreferencesCount++;
        }
    }

    return {
        Clutter,
        Pango,
        St,
        PanelMenu,
        PopupMenu,
        Slider,
        Main,
        Extension: MockExtension,
        MockButton,
        MockLabel,
        MockSlider,
    };
}

function loadPanelIndicatorClass(mocks) {
    const src = readRepoText('lib/panelIndicator.js');
    Reflect.parse(src, {target: 'module'});

    const body = src
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
        .replace(
            'export const HeadphonesPanelIndicator =',
            'const HeadphonesPanelIndicator ='
        ) + '\nreturn {HeadphonesPanelIndicator};';

    const factory = new Function(
        'Clutter',
        'Gio',
        'GLib',
        'GObject',
        'Pango',
        'St',
        'PanelMenu',
        'PopupMenu',
        'Slider',
        'ConnectionState',
        'DeviceCategory',
        'formatCategoryLabel',
        'formatConnectionStatus',
        'formatPlacement',
        'getBatteryIconName',
        'getBatteryLevelClass',
        body
    );

    const mod = factory(
        mocks.Clutter,
        Gio,
        GLib,
        GObject,
        mocks.Pango,
        mocks.St,
        mocks.PanelMenu,
        mocks.PopupMenu,
        mocks.Slider,
        deviceUtils.ConnectionState,
        deviceUtils.DeviceCategory,
        deviceUtils.formatCategoryLabel,
        deviceUtils.formatConnectionStatus,
        deviceUtils.formatPlacement,
        deviceUtils.getBatteryIconName,
        deviceUtils.getBatteryLevelClass
    );
    return mod.HeadphonesPanelIndicator;
}

function loadExtensionClass(mocks, HeadphonesPanelIndicator) {
    const src = readRepoText('extension.js');
    Reflect.parse(src, {target: 'module'});

    const body = src
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
        .replace(
            'export default class HeadphonesBatteryExtension extends Extension',
            'class HeadphonesBatteryExtension extends Extension'
        ) + '\nreturn {HeadphonesBatteryExtension};';

    const factory = new Function(
        'Extension',
        'Main',
        'AudioController',
        'AudioDeviceMonitor',
        'ConnectionState',
        'HeadphonesPanelIndicator',
        body
    );

    const mod = factory(
        mocks.Extension,
        mocks.Main,
        AudioController,
        AudioDeviceMonitor,
        deviceUtils.ConnectionState,
        HeadphonesPanelIndicator
    );
    return mod.HeadphonesBatteryExtension;
}

function createMemorySettings() {
    const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
        './schemas',
        Gio.SettingsSchemaSource.get_default(),
        false
    );
    const schema = schemaSource.lookup('org.gnome.shell.extensions.headphones-battery', true);
    assert(Boolean(schema), 'compiled GSettings schema loaded from ./schemas');
    const backend = Gio.memory_settings_backend_new();
    return new Gio.Settings({settings_schema: schema, backend});
}

function collectWidgets(root, predicate, out = []) {
    if (!root)
        return out;
    if (predicate(root))
        out.push(root);
    if (Array.isArray(root._children)) {
        for (const child of root._children)
            collectWidgets(child, predicate, out);
    }
    if (root.child && (!Array.isArray(root._children) || !root._children.includes(root.child)))
        collectWidgets(root.child, predicate, out);
    return out;
}

function collectAllLabels(root) {
    return collectWidgets(root, w => typeof w.text === 'string' && !('label' in w)).map(w => w.text);
}

function collectAllButtons(root) {
    return collectWidgets(root, w => 'label' in w && 'accessible_name' in w);
}

function collectAllSliders(root) {
    return collectWidgets(root, w => typeof w._value === 'number' && 'x_expand' in w);
}

function createAudioFixtureRunner() {
    const cardsData = [
        {
            index: 10,
            name: 'alsa_card.pci-0000_00_1f.3-platform-skl_hda_dsp_generic',
            driver: 'alsa',
            properties: {
                'device.api': 'alsa',
                'device.bus': 'pci',
                'alsa.card': '0',
            },
            profiles: {
                HiFi: {description: 'HiFi', sinks: 2, sources: 1, priority: 8000, available: true},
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
            },
            profiles: {
                'a2dp-sink-aac': {description: 'A2DP AAC', sinks: 1, sources: 0, priority: 20, available: true},
                'headset-head-unit-msbc': {description: 'HFP mSBC', sinks: 1, sources: 1, priority: 10, available: true},
            },
            active_profile: 'a2dp-sink-aac',
        },
        {
            index: 21,
            name: 'bluez_card.50_C0_F0_02_74_CA',
            driver: 'module-bluez5-device.c',
            properties: {
                'api.bluez5.address': '50:C0:F0:02:74:CA',
                'device.api': 'bluez5',
                'device.bus': 'bluetooth',
            },
            profiles: {
                'a2dp-sink': {description: 'A2DP', sinks: 1, sources: 0, priority: 19, available: true},
                'headset-head-unit': {description: 'HFP', sinks: 1, sources: 1, priority: 10, available: false},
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
                'device.vendor.id': '0x10d6',
                'device.product.id': '0x4801',
                'alsa.card': '2',
            },
            profiles: {
                'output:analog-stereo': {description: 'Analog Stereo', sinks: 1, sources: 0, priority: 6000, available: true},
            },
            active_profile: 'output:analog-stereo',
        },
    ];

    const sinksData = [
        {
            index: 102,
            name: 'alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink',
            description: 'Built-in Audio',
            mute: false,
            volume: {'front-left': {value: 36044, value_percent: '55%'}},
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
            volume: {'front-left': {value: 45219, value_percent: '69%'}},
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
            mute: false,
            volume: {'front-left': {value: 29491, value_percent: '45%'}},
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
            volume: {'front-left': {value: 52428, value_percent: '80%'}},
            active_port: 'analog-output',
            properties: {
                'device.name': 'alsa_card.usb-Actions_MR720_0123456789AB-01',
                'device.bus': 'usb',
                'device.vendor.id': '0x10d6',
                'device.product.id': '0x4801',
                'alsa.card': '2',
            },
        },
    ];

    let defaultSink = 'bluez_output.C8_BD_4D_F1_6C_49.1';
    const executedCommands = [];

    const runner = {
        async runCommand(argv) {
            executedCommands.push(argv);
            const cmd = argv.join(' ');
            if (cmd === 'pactl -f json list cards')
                return {ok: true, stdout: JSON.stringify(cardsData), stderr: '', exitStatus: 0};
            if (cmd === 'pactl -f json list sinks')
                return {ok: true, stdout: JSON.stringify(sinksData), stderr: '', exitStatus: 0};
            if (cmd === 'pactl get-default-sink')
                return {ok: true, stdout: `${defaultSink}\n`, stderr: '', exitStatus: 0};
            if (cmd === 'pactl -f json list sink-inputs')
                return {ok: true, stdout: JSON.stringify([{index: 901}]), stderr: '', exitStatus: 0};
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
            if (argv[0] === 'pactl' && argv[1] === 'move-sink-input')
                return {ok: true, stdout: '', stderr: '', exitStatus: 0};
            return {ok: false, stdout: '', stderr: 'unknown command', exitStatus: 1};
        },
        spawnSubscribe() {
            return {cancel() {}};
        },
    };

    return {runner, executedCommands};
}

async function runPanelIndicatorAcceptanceTests(mocks, HeadphonesPanelIndicator) {
    const settings = createMemorySettings();
    // Explicitly disable include-speakers to verify Laptop Speakers card still renders
    settings.set_boolean('include-speakers', false);

    const {runner, executedCommands} = createAudioFixtureRunner();
    let indicator = null;
    const audioController = new AudioController({
        onChange: () => indicator?.updateAudio(),
        runner,
    });

    const budsCalls = [];
    const monitor = {
        refresh() {},
        connectDevice() {},
        disconnectDevice() {},
        setBudsNoiseControl(path, mode) {
            budsCalls.push({fn: 'setBudsNoiseControl', path, mode});
            return true;
        },
        setBudsEqualizer(path, preset) {
            budsCalls.push({fn: 'setBudsEqualizer', path, preset});
            return true;
        },
        setBudsTouchpadLock(path, locked) {
            budsCalls.push({fn: 'setBudsTouchpadLock', path, locked});
            return true;
        },
        findBuds(path, action, target) {
            budsCalls.push({fn: 'findBuds', path, action, target});
            return true;
        },
    };

    indicator = new HeadphonesPanelIndicator({
        extensionPath: GLib.get_current_dir(),
        settings,
        monitor,
        audioController,
        onOpenPrefs: () => {},
    });

    await audioController.refresh();

    const budsPath = '/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49';
    const mr720Path = '/org/bluez/hci0/dev_50_C0_F0_02_74_CA';

    const devices = [
        {
            id: 'C8:BD:4D:F1:6C:49',
            source: 'bluez',
            connectionType: 'bluetooth',
            bluezPath: budsPath,
            address: 'C8:BD:4D:F1:6C:49',
            name: 'Galaxy Buds2 (6C49)',
            category: deviceUtils.DeviceCategory.EARBUDS,
            state: deviceUtils.ConnectionState.CONNECTED,
            percentage: 80,
            batteryDetails: {
                left: 80,
                right: 85,
                case: 60,
                leftPlacement: 'wearing',
                rightPlacement: 'wearing',
                leftCharging: false,
                rightCharging: false,
            },
            isGalaxyBuds: true,
            budsControls: {
                noiseControl: 'anc',
                equalizer: 'dynamic',
                touchpadLock: false,
                findMyEarbuds: {active: false, target: 'both'},
            },
            isCharging: false,
            canControl: true,
        },
        {
            id: '50:C0:F0:02:74:CA',
            source: 'bluez',
            connectionType: 'bluetooth',
            bluezPath: mr720Path,
            address: '50:C0:F0:02:74:CA',
            name: 'MR720',
            category: deviceUtils.DeviceCategory.HEADSET,
            state: deviceUtils.ConnectionState.CONNECTED,
            percentage: 70,
            isGalaxyBuds: false,
            budsControls: null,
            isCharging: false,
            canControl: true,
        },
        {
            id: 'usb:10d6:4801:card2',
            source: 'usb',
            connectionType: 'usb',
            bluezPath: null,
            address: null,
            name: 'MR720 Wireless Adapter',
            category: deviceUtils.DeviceCategory.HEADSET,
            state: deviceUtils.ConnectionState.CONNECTED,
            percentage: null,
            batteryNote: 'USB adapter does not report battery',
            isGalaxyBuds: false,
            budsControls: null,
            isCharging: false,
            canControl: false,
        },
    ];

    indicator.updateDevices(devices, true);

    const getCards = () => indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'));
    const cardItems = getCards();
    assertEqual(cardItems.length, 4, '3 connected headset cards + 1 Laptop Speakers card rendered');

    const findBtn = (cardBtns, label) => cardBtns.find(b => b.label === label);
    const findExpander = card => collectAllButtons(card).find(b => b.hasStyleClass('hb-expander-button'));

    // 0. Controls are collapsed by default to keep the dropdown menu compact
    for (let idx = 0; idx < 4; idx++) {
        const exp = findExpander(cardItems[idx]);
        assert(Boolean(exp), `card #${idx} renders a collapsible Controls toggle button`);
        assert(!exp.hasStyleClass('hb-expander-open'), `card #${idx} starts collapsed by default`);
        assertEqual(collectAllSliders(cardItems[idx]).length, 0, `card #${idx} hides volume slider while collapsed`);
    }
    assert(!findBtn(collectAllButtons(cardItems[0]), 'ANC'), 'Galaxy Buds2 controls hidden while collapsed');
    assert(collectAllLabels(cardItems[0]).includes('ANC · A2DP · 69%'), 'Galaxy Buds2 collapsed toggle shows compact status summary');

    // Expand Galaxy Buds2 controls dropdown
    findExpander(getCards()[0]).emit('clicked');
    const budsCard = getCards()[0];
    assert(findExpander(budsCard).hasStyleClass('hb-expander-open'), 'Galaxy Buds2 card expands after clicking Controls');

    // 1. Galaxy Buds2 Live Controls UI verification
    const budsButtons = collectAllButtons(budsCard);

    for (const [label, mode] of [['ANC', 'anc'], ['Ambient', 'ambient'], ['Off', 'off']]) {
        const btn = findBtn(budsButtons, label);
        assert(Boolean(btn), `Galaxy Buds2 card exposes Noise Control button "${label}"`);
        assertEqual(btn.hasStyleClass('hb-pill-active'), mode === 'anc', `ANC active class matches state for ${label}`);
        btn.emit('clicked');
    }
    assertEqual(budsCalls.filter(c => c.fn === 'setBudsNoiseControl').length, 3, 'all 3 Noise Control clicks wired');
    assertEqual(budsCalls[0].mode, 'anc', 'ANC click wired');
    assertEqual(budsCalls[1].mode, 'ambient', 'Ambient click wired');
    assertEqual(budsCalls[2].mode, 'off', 'Off click wired');

    const expectedEq = [
        ['Normal', 'normal'],
        ['Bass Boost', 'bass_boost'],
        ['Dynamic', 'dynamic'],
        ['Clear', 'clear'],
        ['Soft', 'soft'],
        ['Treble Boost', 'treble_boost'],
    ];
    for (const [label, preset] of expectedEq) {
        const btn = findBtn(budsButtons, label);
        assert(Boolean(btn), `Galaxy Buds2 card exposes Equalizer preset button "${label}"`);
        assertEqual(btn.hasStyleClass('hb-pill-active'), preset === 'dynamic', `EQ active class matches state for ${label}`);
        btn.emit('clicked');
    }
    const eqCalls = budsCalls.filter(c => c.fn === 'setBudsEqualizer');
    assertEqual(eqCalls.length, 6, 'all 6 Equalizer presets wired');
    assertEqual(eqCalls.map(c => c.preset).join(','), 'normal,bass_boost,dynamic,clear,soft,treble_boost', 'EQ preset IDs match');

    assert(collectAllLabels(budsCard).includes('Touchpad Lock'), 'Touchpad Lock heading rendered');
    const lockBtn = findBtn(budsButtons, 'Unlocked');
    assert(Boolean(lockBtn), 'Touchpad Lock toggle button rendered');
    lockBtn.emit('clicked');
    assertEqual(budsCalls.find(c => c.fn === 'setBudsTouchpadLock').locked, true, 'Touchpad Lock click toggles locked=true');

    const beepLeftBtn = findBtn(budsButtons, 'Beep Left');
    const beepRightBtn = findBtn(budsButtons, 'Beep Right');
    const stopBtn = findBtn(budsButtons, 'Stop');
    assert(Boolean(beepLeftBtn && beepRightBtn && stopBtn), 'Find My Earbuds Beep Left/Beep Right/Stop buttons rendered');
    beepLeftBtn.emit('clicked');
    beepRightBtn.emit('clicked');
    stopBtn.emit('clicked');
    const findCalls = budsCalls.filter(c => c.fn === 'findBuds');
    assertEqual(findCalls.length, 3, 'all 3 Find My Earbuds buttons wired');
    assertEqual(findCalls[0].action + ':' + findCalls[0].target, 'start:left', 'Beep Left wired');
    assertEqual(findCalls[1].action + ':' + findCalls[1].target, 'start:right', 'Beep Right wired');
    assertEqual(findCalls[2].action + ':' + findCalls[2].target, 'stop:both', 'Stop wired');

    // 2. Galaxy Buds2 Audio Profile (A2DP <-> HFP Mic), Active Output, and Volume Slider
    const a2dpBtn = findBtn(budsButtons, 'Music (A2DP)');
    const hfpBtn = findBtn(budsButtons, 'Call (HFP Mic)');
    assert(Boolean(a2dpBtn && hfpBtn), 'Galaxy Buds2 exposes A2DP and HFP Mic buttons');
    assert(a2dpBtn.hasStyleClass('hb-pill-active'), 'A2DP initially active');
    assert(!hfpBtn.hasStyleClass('hb-pill-active'), 'HFP initially inactive');

    // Clicking already-active A2DP is a no-op
    const cmdsBeforeNoop = executedCommands.length;
    a2dpBtn.emit('clicked');
    assertEqual(executedCommands.length, cmdsBeforeNoop, 'clicking active A2DP button is a no-op');

    // Clicking Call (HFP Mic) switches profile via pactl set-card-profile and re-renders active state
    hfpBtn.emit('clicked');
    await sleepMs(30);
    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-card-profile bluez_card.C8_BD_4D_F1_6C_49 headset-head-unit-msbc'),
        'Call (HFP Mic) button invokes pactl set-card-profile'
    );

    const updatedBudsButtons = collectAllButtons(indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'))[0]);
    assert(findBtn(updatedBudsButtons, 'Call (HFP Mic)').hasStyleClass('hb-pill-active'), 'HFP Mic becomes active in UI after profile switch');
    assert(Boolean(findBtn(updatedBudsButtons, '✓ Active Output')), 'Galaxy Buds2 shows ✓ Active Output when default');

    // Switch back to A2DP from UI button
    findBtn(updatedBudsButtons, 'Music (A2DP)').emit('clicked');
    await sleepMs(30);
    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-card-profile bluez_card.C8_BD_4D_F1_6C_49 a2dp-sink-aac'),
        'Music (A2DP) button switches back to A2DP'
    );

    // 3. MR720 BT (HFP unavailable) and USB Adapter (10d6:4801)
    findExpander(getCards()[1]).emit('clicked');
    const mr720Buttons = collectAllButtons(getCards()[1]);
    const mr720HfpBtn = findBtn(mr720Buttons, 'Call (HFP Mic)');
    assert(Boolean(mr720HfpBtn), 'MR720 shows Call (HFP Mic) button');
    assertEqual(mr720HfpBtn.reactive, false, 'unavailable HFP disables Call (HFP Mic) button');
    assert(mr720HfpBtn.hasStyleClass('hb-action-disabled'), 'unavailable HFP adds hb-action-disabled class');
    assert(Boolean(findBtn(mr720Buttons, 'Set as Active Output')), 'MR720 shows Set as Active Output');
    assertEqual(collectAllSliders(getCards()[1]).length, 1, 'MR720 has inline volume slider');

    findExpander(getCards()[2]).emit('clicked');
    const usbCardCurrent = getCards()[2];
    const usbButtons = collectAllButtons(usbCardCurrent);
    assert(!findBtn(usbButtons, 'Music (A2DP)'), 'USB adapter does not render Bluetooth A2DP/HFP toggle');
    assert(Boolean(findBtn(usbButtons, 'Set as Active Output')), 'USB adapter exposes Set as Active Output');
    assertEqual(collectAllSliders(usbCardCurrent).length, 1, 'USB adapter exposes inline volume slider');

    // 4. Laptop Speakers card: expand -> Set as Active Output + inline volume slider + mute
    findExpander(getCards()[3]).emit('clicked');
    let speakersCardCurrent = getCards()[3];
    assert(collectAllLabels(speakersCardCurrent).includes('Laptop Speakers'), 'Laptop Speakers card rendered even when include-speakers=false');
    const speakersActiveBtn = findBtn(collectAllButtons(speakersCardCurrent), 'Set as Active Output');
    assert(Boolean(speakersActiveBtn), 'Laptop Speakers exposes Set as Active Output');
    speakersActiveBtn.emit('clicked');
    await sleepMs(30);

    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-default-sink alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink'),
        'Laptop Speakers Set as Active Output sets default sink'
    );
    speakersCardCurrent = indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'))[3];
    assert(Boolean(findBtn(collectAllButtons(speakersCardCurrent), '✓ Active Output')), 'Laptop Speakers shows ✓ Active Output after switch');

    const spkSliders = collectAllSliders(speakersCardCurrent);
    assertEqual(spkSliders.length, 1, 'Laptop Speakers exposes 1 inline volume slider');
    const spkSlider = spkSliders[0];
    assertEqual(Math.round(spkSlider.value * 100), 55, 'Laptop Speakers slider initialized to 55%');

    // 5. Drag safety invariant + volume slider update
    spkSlider.emit('drag-begin');
    spkSlider.value = 0.82;
    assert(collectAllLabels(speakersCardCurrent).includes('82%'), 'slider drag updates percentage label immediately');

    const itemsBeforeDeferredAudio = [...indicator.menu._items];
    audioController._notifyChange();
    assertEqual(indicator._pendingMenuRender, true, 'updateAudio during drag sets _pendingMenuRender without rebuilding menu');
    assertEqual(indicator.menu._items[3], itemsBeforeDeferredAudio[3], 'slider menu item preserved mid-drag');

    spkSlider.emit('drag-end');
    await sleepMs(420); // Wait past 60ms volume debounce + 300ms slider cooldown
    assertEqual(indicator._pendingMenuRender, false, 'deferred menu render flushed after drag-end cooldown');
    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-sink-volume alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink 82%'),
        'slider change invoked pactl set-sink-volume 82%'
    );

    // Mute button toggle
    const spkButtons = collectAllButtons(indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'))[3]);
    const muteBtn = spkButtons.find(b => b.accessible_name === 'Mute output');
    assert(Boolean(muteBtn), 'Mute output button exposed');
    muteBtn.emit('clicked');
    await sleepMs(30);
    assert(
        executedCommands.some(a => a.join(' ') === 'pactl set-sink-mute alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink 1'),
        'Mute button invoked pactl set-sink-mute 1'
    );

    // Collapsing Galaxy Buds2 card hides its controls again
    findExpander(getCards()[0]).emit('clicked');
    assert(!findExpander(getCards()[0]).hasStyleClass('hb-expander-open'), 'Galaxy Buds2 collapses on second click');
    assert(!findBtn(collectAllButtons(getCards()[0]), 'ANC'), 'Galaxy Buds2 controls hidden again after collapse');

    indicator.destroy();
    audioController.destroy();
    print('[PASS] PanelIndicator acceptance UI & AudioController wiring tests passed!');
}

async function runPanelToMonitorStdinWiringTest(mocks, HeadphonesPanelIndicator) {
    const settings = createMemorySettings();
    const realMonitor = new AudioDeviceMonitor({
        extensionPath: GLib.get_current_dir(),
        includeSpeakers: true,
    });

    const budsPath = '/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49';
    realMonitor._ingestBluezObject(
        budsPath,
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

    const writtenChunks = [];
    const mockStdin = {
        write_bytes_async(gbytes, _priority, _cancellable, callback) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2, () => {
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
    realMonitor._budsHelpers.set(budsPath, {
        proc: {force_exit() {}},
        cancellable: new Gio.Cancellable(),
        stdin: mockStdin,
        stdout: null,
        writeQueue: [],
        writing: false,
    });

    const indicator = new HeadphonesPanelIndicator({
        extensionPath: GLib.get_current_dir(),
        settings,
        monitor: realMonitor,
        audioController: null,
        onOpenPrefs: () => {},
    });

    indicator.updateDevices(realMonitor.getDevices(), true);
    let budsCard = indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'))[0];
    const expander = collectAllButtons(budsCard).find(b => b.hasStyleClass('hb-expander-button'));
    assert(Boolean(expander), 'Galaxy Buds card exposes Controls dropdown toggle');
    expander.emit('clicked');
    budsCard = indicator.menu._items.filter(item => item.hasStyleClass('hb-card-menu-item'))[0];
    const buttons = collectAllButtons(budsCard);
    const byLabel = label => buttons.find(b => b.label === label);

    byLabel('Ambient').emit('clicked');
    byLabel('Treble Boost').emit('clicked');
    byLabel('Unlocked').emit('clicked');
    byLabel('Beep Left').emit('clicked');
    byLabel('Beep Right').emit('clicked');
    byLabel('Stop').emit('clicked');

    await sleepMs(60);

    const parsedCmds = writtenChunks.join('').trim().split('\n').map(l => JSON.parse(l));
    assertEqual(parsedCmds.length, 6, '6 UI clicks serialized to 6 stdin JSON commands via real AudioDeviceMonitor');
    assertEqual(parsedCmds[0].cmd + ':' + parsedCmds[0].mode, 'set_noise_control:ambient', 'UI Ambient -> stdin JSON');
    assertEqual(parsedCmds[1].cmd + ':' + parsedCmds[1].preset, 'set_equalizer:treble_boost', 'UI Treble Boost -> stdin JSON');
    assertEqual(parsedCmds[2].cmd + ':' + parsedCmds[2].locked, 'set_touchpad_lock:true', 'UI Touchpad Lock -> stdin JSON');
    assertEqual(parsedCmds[3].cmd + ':' + parsedCmds[3].action + ':' + parsedCmds[3].target, 'find_earbuds:start:left', 'UI Beep Left -> stdin JSON');
    assertEqual(parsedCmds[4].cmd + ':' + parsedCmds[4].action + ':' + parsedCmds[4].target, 'find_earbuds:start:right', 'UI Beep Right -> stdin JSON');
    assertEqual(parsedCmds[5].cmd + ':' + parsedCmds[5].action + ':' + parsedCmds[5].target, 'find_earbuds:stop:both', 'UI Stop -> stdin JSON');

    indicator.destroy();
    realMonitor.destroy();
    print('[PASS] PanelIndicator -> AudioDeviceMonitor stdin JSON command wiring test passed!');
}

async function runExtensionLifecycleTests(mocks, HeadphonesBatteryExtension) {
    const settings = createMemorySettings();
    const ext = new HeadphonesBatteryExtension({
        uuid: 'headphones-battery@usman619.github.io',
        path: GLib.get_current_dir(),
        settings,
    });

    ext.enable();
    assert(Boolean(ext._audioController), 'enable() instantiated AudioController');
    assert(Boolean(ext._monitor), 'enable() instantiated AudioDeviceMonitor');
    assert(Boolean(ext._indicator), 'enable() instantiated HeadphonesPanelIndicator');
    assertEqual(mocks.Main._statusAreas.length, 1, 'indicator added to Main.panel status area');

    let refreshCount = 0;
    ext._audioController.refresh = async () => {
        refreshCount++;
        return true;
    };

    const buds1 = {
        id: 'C8:BD:4D:F1:6C:49',
        name: 'Galaxy Buds2 (6C49)',
        category: deviceUtils.DeviceCategory.EARBUDS,
        state: deviceUtils.ConnectionState.DISCONNECTED,
        percentage: null,
        isCharging: false,
    };
    // Initial snapshot should not trigger extra audio refresh
    ext._handleDevicesChanged([buds1], true);
    assertEqual(refreshCount, 0, 'initial snapshot does not trigger extra AudioController.refresh()');

    // Connection transition DISCONNECTED -> CONNECTED triggers AudioController.refresh()
    ext._handleDevicesChanged([{...buds1, state: deviceUtils.ConnectionState.CONNECTED, percentage: 80}], true);
    assertEqual(refreshCount, 1, 'connection state transition triggers AudioController.refresh()');

    // Battery percentage tick with same CONNECTED state does NOT trigger extra refresh
    ext._handleDevicesChanged([{...buds1, state: deviceUtils.ConnectionState.CONNECTED, percentage: 75}], true);
    assertEqual(refreshCount, 1, 'battery percentage tick does not trigger extra AudioController.refresh()');

    // Changing panel-position recreates indicator and preserves audioController
    settings.set_string('panel-position', 'left');
    assertEqual(mocks.Main._statusAreas.length, 2, 'panel-position change recreated indicator');
    assertEqual(ext._indicator._audioController, ext._audioController, 'recreated indicator preserves audioController');

    ext.disable();
    assertEqual(ext._indicator, null, 'disable() cleared indicator');
    assertEqual(ext._audioController, null, 'disable() cleared audioController');
    assertEqual(ext._monitor, null, 'disable() cleared monitor');

    print('[PASS] HeadphonesBatteryExtension lifecycle & state-transition wiring tests passed!');
}

const mocks = createShellMocks();
const HeadphonesPanelIndicator = loadPanelIndicatorClass(mocks);
const HeadphonesBatteryExtension = loadExtensionClass(mocks, HeadphonesPanelIndicator);

const loop = new GLib.MainLoop(null, false);
let testError = null;

(async () => {
    await runPanelIndicatorAcceptanceTests(mocks, HeadphonesPanelIndicator);
    await runPanelToMonitorStdinWiringTest(mocks, HeadphonesPanelIndicator);
    await runExtensionLifecycleTests(mocks, HeadphonesBatteryExtension);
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
