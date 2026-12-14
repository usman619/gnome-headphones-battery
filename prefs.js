import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const PANEL_POSITIONS = ['left', 'center', 'right'];
const PANEL_POSITION_LABELS = ['Left', 'Center', 'Right'];

const DISCONNECTED_MODES = ['icon-only', 'icon-and-status', 'hide'];
const DISCONNECTED_MODE_LABELS = [
    'Show muted icon',
    'Show icon and status text',
    'Hide indicator completely',
];

export default class HeadphonesBatteryPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'audio-headphones-symbolic',
        });
        window.add(page);

        // --- Top Bar Appearance ---
        const panelGroup = new Adw.PreferencesGroup({
            title: 'Top Bar Appearance',
            description: 'Customize how connected headphones and earbuds appear in the GNOME panel.',
        });
        page.add(panelGroup);

        const positionRow = new Adw.ComboRow({
            title: 'Panel Position',
            subtitle: 'Where to place the indicator in the top bar',
            model: Gtk.StringList.new(PANEL_POSITION_LABELS),
        });
        const currentPosIdx = Math.max(0, PANEL_POSITIONS.indexOf(settings.get_string('panel-position')));
        positionRow.set_selected(currentPosIdx);
        positionRow.connect('notify::selected', row => {
            const val = PANEL_POSITIONS[row.get_selected()];
            if (val)
                settings.set_string('panel-position', val);
        });
        panelGroup.add(positionRow);

        const disconnectedRow = new Adw.ComboRow({
            title: 'When Disconnected',
            subtitle: 'Behavior when no audio devices are currently connected',
            model: Gtk.StringList.new(DISCONNECTED_MODE_LABELS),
        });
        const currentDiscIdx = Math.max(0, DISCONNECTED_MODES.indexOf(settings.get_string('disconnected-mode')));
        disconnectedRow.set_selected(currentDiscIdx);
        disconnectedRow.connect('notify::selected', row => {
            const val = DISCONNECTED_MODES[row.get_selected()];
            if (val)
                settings.set_string('disconnected-mode', val);
        });
        panelGroup.add(disconnectedRow);

        const showPctRow = new Adw.SwitchRow({
            title: 'Show Battery Percentage',
            subtitle: 'Display battery percentage next to the device icon',
        });
        settings.bind('show-percentage-in-panel', showPctRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showPctRow);

        const showBreakdownRow = new Adw.SwitchRow({
            title: 'Show L / R / Case in Top Bar',
            subtitle: 'Show Left bud, Right bud, and Case percentages in the panel for Galaxy Buds',
        });
        settings.bind('show-buds-breakdown-in-panel', showBreakdownRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showBreakdownRow);

        const showNameRow = new Adw.SwitchRow({
            title: 'Show Device Name',
            subtitle: 'Display the connected headphone or earbud name in the top bar',
        });
        settings.bind('show-device-name-in-panel', showNameRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showNameRow);

        const showDotRow = new Adw.SwitchRow({
            title: 'Show Connection Status Dot',
            subtitle: 'Display a colored dot for connected, connecting, or disconnected state',
        });
        settings.bind('show-status-dot-in-panel', showDotRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showDotRow);

        // --- Devices ---
        const devicesGroup = new Adw.PreferencesGroup({
            title: 'Tracked Devices',
            description: 'Automatically monitors Bluetooth (BlueZ) and wireless USB (UPower) audio peripherals.',
        });
        page.add(devicesGroup);

        const speakersRow = new Adw.SwitchRow({
            title: 'Include Bluetooth Speakers',
            subtitle: 'Track battery and connection status for Bluetooth and wireless speakers',
        });
        settings.bind('include-speakers', speakersRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        devicesGroup.add(speakersRow);

        // --- Alerts & Notifications ---
        const alertsGroup = new Adw.PreferencesGroup({
            title: 'Battery Alerts & Notifications',
        });
        page.add(alertsGroup);

        const thresholdRow = new Adw.SpinRow({
            title: 'Low Battery Threshold (%)',
            subtitle: 'Highlight battery and trigger low-battery alerts at or below this level',
            adjustment: new Gtk.Adjustment({
                lower: 5,
                upper: 50,
                step_increment: 5,
                page_increment: 10,
                value: settings.get_int('low-battery-threshold'),
            }),
        });
        settings.bind('low-battery-threshold', thresholdRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        alertsGroup.add(thresholdRow);

        const notifyLowRow = new Adw.SwitchRow({
            title: 'Low Battery Notification',
            subtitle: 'Send a notification once when a connected device drops below the threshold',
        });
        settings.bind('notify-low-battery', notifyLowRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        alertsGroup.add(notifyLowRow);

        const notifyConnRow = new Adw.SwitchRow({
            title: 'Connection Change Notifications',
            subtitle: 'Notify when headphones or earbuds connect or disconnect',
        });
        settings.bind('notify-connection-changes', notifyConnRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        alertsGroup.add(notifyConnRow);
    }
}
