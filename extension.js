import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {AudioController} from './lib/audioController.js';
import {AudioDeviceMonitor} from './lib/deviceMonitor.js';
import {ConnectionState} from './lib/deviceUtils.js';
import {HeadphonesPanelIndicator} from './lib/panelIndicator.js';

export default class HeadphonesBatteryExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._settingsSignalIds = [];
        this._previousStates = new Map();
        this._notifiedLowBattery = new Set();
        this._hasInitialUpdate = false;

        this._audioController = new AudioController({
            onChange: () => {
                this._indicator?.updateAudio();
            },
        });

        this._monitor = new AudioDeviceMonitor({
            extensionPath: this.path,
            includeSpeakers: this._settings.get_boolean('include-speakers'),
            onChange: (devices, bluetoothPowered) => {
                this._handleDevicesChanged(devices, bluetoothPowered);
            },
        });

        this._createIndicator();
        this._connectSettings();
        this._audioController.start();
        this._monitor.start();
    }

    disable() {
        if (this._settings && this._settingsSignalIds) {
            for (const id of this._settingsSignalIds)
                this._settings.disconnect(id);
        }
        this._settingsSignalIds = [];

        if (this._monitor) {
            this._monitor.destroy();
            this._monitor = null;
        }

        if (this._audioController) {
            this._audioController.destroy();
            this._audioController = null;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._previousStates?.clear();
        this._previousStates = null;

        this._notifiedLowBattery?.clear();
        this._notifiedLowBattery = null;

        this._settings = null;
        this._hasInitialUpdate = false;
    }

    _createIndicator() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        const position = this._settings.get_string('panel-position');
        const index = position === 'right' ? 0 : 1;

        this._indicator = new HeadphonesPanelIndicator({
            extensionPath: this.path,
            settings: this._settings,
            monitor: this._monitor,
            audioController: this._audioController,
            onOpenPrefs: () => this.openPreferences(),
        });

        Main.panel.addToStatusArea(this.uuid, this._indicator, index, position);

        if (this._monitor) {
            this._indicator.updateDevices(
                this._monitor.getDevices(),
                this._monitor.isBluetoothPowered()
            );
        }
    }

    _connectSettings() {
        const positionId = this._settings.connect('changed::panel-position', () => {
            this._createIndicator();
        });
        this._settingsSignalIds.push(positionId);

        const speakersId = this._settings.connect('changed::include-speakers', () => {
            this._monitor?.setIncludeSpeakers(this._settings.get_boolean('include-speakers'));
        });
        this._settingsSignalIds.push(speakersId);

        const styleKeys = [
            'disconnected-mode',
            'show-percentage-in-panel',
            'show-buds-breakdown-in-panel',
            'show-device-name-in-panel',
            'show-status-dot-in-panel',
            'low-battery-threshold',
        ];
        for (const key of styleKeys) {
            const id = this._settings.connect(`changed::${key}`, () => {
                this._indicator?.refreshStyle();
            });
            this._settingsSignalIds.push(id);
        }
    }

    _hasConnectionTransition(devices) {
        if (!this._hasInitialUpdate)
            return false;

        const seenIds = new Set();
        for (const device of devices) {
            seenIds.add(device.id);
            const prevState = this._previousStates.get(device.id);
            if (prevState !== device.state)
                return true;
        }

        for (const prevId of this._previousStates.keys()) {
            if (!seenIds.has(prevId))
                return true;
        }

        return false;
    }

    _handleDevicesChanged(devices, bluetoothPowered) {
        const shouldRefreshAudio = this._hasConnectionTransition(devices);
        this._indicator?.updateDevices(devices, bluetoothPowered);
        this._processNotifications(devices);
        this._hasInitialUpdate = true;
        if (shouldRefreshAudio)
            this._audioController?.refresh().catch(() => {});
    }

    _processNotifications(devices) {
        if (!this._settings)
            return;

        const notifyConnection = this._settings.get_boolean('notify-connection-changes');
        const notifyLow = this._settings.get_boolean('notify-low-battery');
        const lowThreshold = this._settings.get_int('low-battery-threshold');

        const seenIds = new Set();

        for (const device of devices) {
            seenIds.add(device.id);
            const prevState = this._previousStates.get(device.id);

            // Connection / disconnection notifications (skip initial startup snapshot)
            if (this._hasInitialUpdate && notifyConnection && prevState && prevState !== device.state) {
                if (device.state === ConnectionState.CONNECTED && prevState !== ConnectionState.CONNECTED) {
                    const pctText = device.percentage !== null ? ` — Battery ${device.percentage}%` : '';
                    Main.notify(device.name, `Connected${pctText}`);
                } else if (device.state === ConnectionState.DISCONNECTED && prevState === ConnectionState.CONNECTED) {
                    Main.notify(device.name, 'Disconnected');
                }
            }

            // Low battery notification (once per discharge cycle)
            if (device.state === ConnectionState.CONNECTED && device.percentage !== null && !device.isCharging) {
                if (device.percentage <= lowThreshold) {
                    if (notifyLow && !this._notifiedLowBattery.has(device.id)) {
                        this._notifiedLowBattery.add(device.id);
                        Main.notify(
                            `${device.name} Battery Low`,
                            `Battery is at ${device.percentage}%. Please charge soon.`
                        );
                    }
                } else if (device.percentage >= lowThreshold + 5) {
                    this._notifiedLowBattery.delete(device.id);
                }
            } else {
                this._notifiedLowBattery.delete(device.id);
            }

            this._previousStates.set(device.id, device.state);
        }

        // Prune removed devices
        for (const id of [...this._previousStates.keys()]) {
            if (!seenIds.has(id)) {
                this._previousStates.delete(id);
                this._notifiedLowBattery.delete(id);
            }
        }
    }
}
