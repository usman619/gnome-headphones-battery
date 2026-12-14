import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import {
    ConnectionState,
    DeviceCategory,
    formatCategoryLabel,
    formatConnectionStatus,
    formatPlacement,
    getBatteryIconName,
    getBatteryLevelClass,
} from './deviceUtils.js';

const MAX_PANEL_DEVICES = 2;
const PULSE_INTERVAL_MS = 650;
const SLIDER_COOLDOWN_MS = 300;

const NOISE_CONTROL_OPTIONS = [
    {id: 'anc', label: 'ANC'},
    {id: 'ambient', label: 'Ambient'},
    {id: 'off', label: 'Off'},
];

const EQ_ROW_1 = [
    {id: 'normal', label: 'Normal'},
    {id: 'bass_boost', label: 'Bass Boost'},
    {id: 'dynamic', label: 'Dynamic'},
];

const EQ_ROW_2 = [
    {id: 'clear', label: 'Clear'},
    {id: 'soft', label: 'Soft'},
    {id: 'treble_boost', label: 'Treble Boost'},
];

export const HeadphonesPanelIndicator = GObject.registerClass(
class HeadphonesPanelIndicator extends PanelMenu.Button {
    _init({extensionPath, settings, monitor, audioController = null, onOpenPrefs}) {
        super._init(0.0, 'Headphones & Buds Battery', false);

        this._extensionPath = extensionPath;
        this._settings = settings;
        this._monitor = monitor;
        this._audioController = audioController || null;
        this._onOpenPrefs = onOpenPrefs;

        this._devices = [];
        this._bluetoothPowered = false;

        this._pulseTimerId = 0;
        this._pulseDim = false;
        this._panelPulsingDots = [];
        this._menuPulsingDots = [];

        this._activeSliderDrag = false;
        this._sliderCooldownTimerId = 0;
        this._pendingMenuRender = false;
        this._expandedCards = new Set();
        this._menuOpenStateSignalId = 0;

        this._earbudsGIcon = Gio.icon_new_for_string(
            `${this._extensionPath}/icons/earbuds-symbolic.svg`
        );

        this._panelBox = new St.BoxLayout({
            style_class: 'hb-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._panelBox);

        this.menu.box.add_style_class_name('hb-menu');

        if (typeof this.menu?.connect === 'function') {
            this._menuOpenStateSignalId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
                if (!isOpen && this._expandedCards.size > 0) {
                    this._expandedCards.clear();
                    this._stopPulse();
                    this._renderMenu();
                    this._syncPulseTimer();
                }
            });
        }

        this._render();
    }

    /**
     * Updates the indicator and dropdown menu with the latest devices list.
     *
     * @param {object[]} devices
     * @param {boolean} bluetoothPowered
     */
    updateDevices(devices, bluetoothPowered) {
        this._devices = devices || [];
        this._bluetoothPowered = Boolean(bluetoothPowered);
        this._render();
    }

    /**
     * Re-renders the dropdown menu when PipeWire/WirePlumber audio state changes,
     * deferring if the user is actively dragging or scrolling a volume slider.
     */
    updateAudio() {
        if (this._isSliderInteracting()) {
            this._pendingMenuRender = true;
            return;
        }
        this._stopPulse();
        this._renderMenu();
        this._syncPulseTimer();
    }

    /**
     * Re-renders UI when preferences change.
     */
    refreshStyle() {
        this._render();
    }

    _createCategoryIcon(category, iconSize = 16, extraClass = '') {
        const styleClass = extraClass
            ? `hb-device-icon ${extraClass}`
            : 'hb-device-icon';

        if (category === DeviceCategory.EARBUDS) {
            return new St.Icon({
                gicon: this._earbudsGIcon,
                icon_size: iconSize,
                style_class: styleClass,
                y_align: Clutter.ActorAlign.CENTER,
            });
        }

        let iconName = 'audio-headphones-symbolic';
        if (category === DeviceCategory.HEADSET)
            iconName = 'audio-headset-symbolic';
        else if (category === DeviceCategory.SPEAKER)
            iconName = 'audio-speakers-symbolic';

        return new St.Icon({
            icon_name: iconName,
            icon_size: iconSize,
            style_class: styleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _isSliderInteracting() {
        return this._activeSliderDrag || this._sliderCooldownTimerId !== 0;
    }

    _resetSliderCooldown() {
        if (this._sliderCooldownTimerId) {
            GLib.source_remove(this._sliderCooldownTimerId);
            this._sliderCooldownTimerId = 0;
        }
        this._sliderCooldownTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SLIDER_COOLDOWN_MS, () => {
            this._sliderCooldownTimerId = 0;
            this._flushPendingMenuRender();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushPendingMenuRender() {
        if (!this._pendingMenuRender || this._isSliderInteracting())
            return;
        this._pendingMenuRender = false;
        this._stopPulse();
        this._renderMenu();
        this._syncPulseTimer();
    }

    _render() {
        this._stopPulse();
        this._renderPanel();
        if (this._isSliderInteracting())
            this._pendingMenuRender = true;
        else
            this._renderMenu();

        this._syncPulseTimer();
    }

    _renderPanel() {
        this._panelBox.destroy_all_children();
        this._panelPulsingDots = [];

        const showPercentage = this._settings.get_boolean('show-percentage-in-panel');
        const showBudsBreakdown = this._settings.get_boolean('show-buds-breakdown-in-panel');
        const showDeviceName = this._settings.get_boolean('show-device-name-in-panel');
        const showStatusDot = this._settings.get_boolean('show-status-dot-in-panel');
        const disconnectedMode = this._settings.get_string('disconnected-mode');
        const lowThreshold = this._settings.get_int('low-battery-threshold');

        const activeDevices = this._devices.filter(
            d => d.state === ConnectionState.CONNECTED ||
                 d.state === ConnectionState.CONNECTING ||
                 d.state === ConnectionState.DISCONNECTING
        );

        if (activeDevices.length === 0) {
            if (disconnectedMode === 'hide') {
                this.visible = false;
                return;
            }

            this.visible = true;

            // Pick the primary paired device's category icon if available
            const primaryCategory = this._devices.length > 0
                ? this._devices[0].category
                : DeviceCategory.HEADPHONES;

            this._panelBox.add_child(
                this._createCategoryIcon(primaryCategory, 16, 'system-status-icon hb-icon-muted')
            );

            if (showStatusDot) {
                this._panelBox.add_child(new St.Widget({
                    style_class: 'hb-status-dot hb-dot-disconnected',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            if (disconnectedMode === 'icon-and-status') {
                const labelText = this._bluetoothPowered ? 'Disconnected' : 'BT Off';
                this._panelBox.add_child(new St.Label({
                    text: labelText,
                    style_class: 'hb-panel-label hb-label-muted',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            return;
        }

        this.visible = true;

        const visibleDevices = activeDevices.slice(0, MAX_PANEL_DEVICES);
        visibleDevices.forEach((device, idx) => {
            if (idx > 0) {
                this._panelBox.add_child(new St.Label({
                    text: '·',
                    style_class: 'hb-panel-separator',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const itemBox = new St.BoxLayout({
                style_class: 'hb-panel-device-item',
                y_align: Clutter.ActorAlign.CENTER,
            });

            const levelClass = getBatteryLevelClass(device.percentage, lowThreshold);
            const iconClasses = ['system-status-icon'];
            if (device.state === ConnectionState.CONNECTED && (levelClass === 'low' || levelClass === 'critical'))
                iconClasses.push(`hb-level-${levelClass}`);

            itemBox.add_child(
                this._createCategoryIcon(device.category, 16, iconClasses.join(' '))
            );

            if (showStatusDot) {
                const dotClass = this._statusDotClass(device.state, levelClass);
                const dot = new St.Widget({
                    style_class: `hb-status-dot ${dotClass}`,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                itemBox.add_child(dot);
                if (device.state === ConnectionState.CONNECTING || device.state === ConnectionState.DISCONNECTING)
                    this._panelPulsingDots.push(dot);
            }

            const parts = [];
            if (showDeviceName) {
                const shortName = device.name.length > 16
                    ? `${device.name.slice(0, 15)}…`
                    : device.name;
                parts.push(shortName);
            }

            if (device.state === ConnectionState.CONNECTING) {
                parts.push('Connecting…');
            } else if (device.state === ConnectionState.DISCONNECTING) {
                parts.push('Disconnecting…');
            } else if (showPercentage) {
                if (device.batteryDetails && showBudsBreakdown) {
                    const b = device.batteryDetails;
                    const segs = [];
                    if (b.left !== null)
                        segs.push(`L ${b.leftCharging ? '⚡' : ''}${b.left}%`);
                    if (b.right !== null)
                        segs.push(`R ${b.rightCharging ? '⚡' : ''}${b.right}%`);
                    if (b.case !== null)
                        segs.push(`C ${b.case}%`);
                    parts.push(segs.length > 0 ? segs.join(' · ') : 'Connected');
                } else if (device.percentage !== null) {
                    parts.push(device.isCharging ? `⚡${device.percentage}%` : `${device.percentage}%`);
                } else if (device.connectionType === 'usb') {
                    parts.push('USB');
                } else {
                    parts.push('Connected');
                }
            }

            if (parts.length > 0) {
                const labelClasses = ['hb-panel-label'];
                if (device.state === ConnectionState.CONNECTING || device.state === ConnectionState.DISCONNECTING)
                    labelClasses.push('hb-label-connecting');
                else if (levelClass === 'low' || levelClass === 'critical')
                    labelClasses.push(`hb-level-${levelClass}`);

                itemBox.add_child(new St.Label({
                    text: parts.join(' '),
                    style_class: labelClasses.join(' '),
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            this._panelBox.add_child(itemBox);
        });

        const remaining = activeDevices.length - visibleDevices.length;
        if (remaining > 0) {
            this._panelBox.add_child(new St.Label({
                text: `+${remaining}`,
                style_class: 'hb-panel-extra',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
    }

    _renderMenu() {
        this.menu.removeAll();
        this._menuPulsingDots = [];

        const lowThreshold = this._settings.get_int('low-battery-threshold');

        // 1. Header row
        this.menu.addMenuItem(this._buildHeaderItem());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const activeDevices = this._devices.filter(
            d => d.state === ConnectionState.CONNECTED ||
                 d.state === ConnectionState.CONNECTING ||
                 d.state === ConnectionState.DISCONNECTING
        );
        const disconnectedDevices = this._devices.filter(
            d => d.state === ConnectionState.DISCONNECTED
        );

        // 2. Empty state & tracked devices
        if (this._devices.length === 0) {
            this.menu.addMenuItem(this._buildEmptyStateItem());
        } else {
            if (activeDevices.length > 0) {
                for (const device of activeDevices)
                    this.menu.addMenuItem(this._buildActiveDeviceCard(device, lowThreshold));
            } else {
                this.menu.addMenuItem(this._buildNoConnectedBanner());
            }

            if (disconnectedDevices.length > 0) {
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

                const sectionHeader = new PopupMenu.PopupBaseMenuItem({
                    reactive: false,
                    can_focus: false,
                    style_class: 'hb-section-header-item',
                });
                sectionHeader.add_child(new St.Label({
                    text: 'Paired Audio Devices',
                    style_class: 'hb-section-title',
                }));
                this.menu.addMenuItem(sectionHeader);

                for (const device of disconnectedDevices)
                    this.menu.addMenuItem(this._buildDisconnectedDeviceRow(device));
            }
        }

        // 3. System / Laptop Speakers card (always shown when available, independent of include-speakers)
        const systemSpeakers = this._audioController ? this._audioController.getSystemSpeakers() : null;
        if (systemSpeakers) {
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(this._buildSystemSpeakersCard(systemSpeakers));
        }

        // 4. Footer shortcut to Bluetooth settings
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const btSettingsItem = new PopupMenu.PopupImageMenuItem(
            'Bluetooth Settings…',
            'bluetooth-active-symbolic'
        );
        btSettingsItem.connect('activate', () => {
            this._openBluetoothSettings();
        });
        this.menu.addMenuItem(btSettingsItem);
    }

    _buildHeaderItem() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-header-item',
        });

        const box = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-header-box',
        });

        const titleCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        titleCol.add_child(new St.Label({
            text: 'Headphones & Buds',
            style_class: 'hb-header-title',
        }));

        const subtitleBox = new St.BoxLayout({
            style_class: 'hb-header-subtitle-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        subtitleBox.add_child(new St.Widget({
            style_class: `hb-status-dot ${this._bluetoothPowered ? 'hb-dot-connected' : 'hb-dot-disconnected'}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        subtitleBox.add_child(new St.Label({
            text: this._bluetoothPowered ? 'Bluetooth On' : 'Bluetooth Off',
            style_class: 'hb-header-subtitle',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        titleCol.add_child(subtitleBox);

        box.add_child(titleCol);

        const refreshBtn = new St.Button({
            style_class: 'hb-icon-button',
            can_focus: true,
            accessible_name: 'Refresh devices',
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                icon_size: 16,
            }),
        });
        refreshBtn.connect('clicked', () => {
            this._monitor.refresh();
        });
        box.add_child(refreshBtn);

        const prefsBtn = new St.Button({
            style_class: 'hb-icon-button',
            can_focus: true,
            accessible_name: 'Extension preferences',
            child: new St.Icon({
                icon_name: 'emblem-system-symbolic',
                icon_size: 16,
            }),
        });
        prefsBtn.connect('clicked', () => {
            this.menu.close();
            if (this._onOpenPrefs)
                this._onOpenPrefs();
        });
        box.add_child(prefsBtn);

        item.add_child(box);
        return item;
    }

    _buildActiveDeviceCard(device, lowThreshold) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-card-menu-item',
        });

        const card = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-device-card',
        });

        // Top row: icon badge + name/status + disconnect button
        const topRow = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-card-top-row',
        });

        const iconBadge = new St.Bin({
            style_class: 'hb-icon-badge hb-icon-badge-active',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._createCategoryIcon(device.category, 20),
        });
        topRow.add_child(iconBadge);

        const infoCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-card-info',
        });

        const nameLabel = new St.Label({
            text: device.name,
            style_class: 'hb-device-name',
            x_expand: true,
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        infoCol.add_child(nameLabel);

        const statusRow = new St.BoxLayout({
            style_class: 'hb-status-row',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const levelClass = getBatteryLevelClass(device.percentage, lowThreshold);
        const statusDot = new St.Widget({
            style_class: `hb-status-dot ${this._statusDotClass(device.state, levelClass)}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        statusRow.add_child(statusDot);
        if (device.state === ConnectionState.CONNECTING || device.state === ConnectionState.DISCONNECTING)
            this._menuPulsingDots.push(statusDot);

        const transportSuffix = device.connectionType === 'usb'
            ? 'USB Adapter'
            : formatCategoryLabel(device.category);
        const statusText = `${formatConnectionStatus(device.state, device.isCharging)} · ${transportSuffix}`;
        statusRow.add_child(new St.Label({
            text: statusText,
            style_class: `hb-status-text hb-status-${device.state}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        infoCol.add_child(statusRow);

        topRow.add_child(infoCol);

        if (device.canControl && device.bluezPath) {
            const isBusy = device.state === ConnectionState.CONNECTING ||
                           device.state === ConnectionState.DISCONNECTING;
            const actionBtn = new St.Button({
                label: isBusy ? 'Wait…' : 'Disconnect',
                style_class: 'hb-action-button hb-action-disconnect',
                reactive: !isBusy,
                can_focus: !isBusy,
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (!isBusy) {
                actionBtn.connect('clicked', () => {
                    this._monitor.disconnectDevice(device.bluezPath);
                });
            }
            topRow.add_child(actionBtn);
        }

        card.add_child(topRow);

        // Battery meter section
        if (device.state === ConnectionState.CONNECTING) {
            const connectingRow = new St.BoxLayout({
                style_class: 'hb-battery-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            connectingRow.add_child(new St.Label({
                text: 'Establishing audio connection…',
                style_class: 'hb-muted-note',
                x_expand: true,
            }));
            card.add_child(connectingRow);
        } else if (device.batteryDetails) {
            card.add_child(this._buildBudsBreakdownBox(device.batteryDetails, lowThreshold));
        } else if (device.percentage !== null) {
            const batteryRow = new St.BoxLayout({
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'hb-battery-row',
            });

            batteryRow.add_child(new St.Icon({
                icon_name: getBatteryIconName(device.percentage, device.isCharging),
                icon_size: 16,
                style_class: `hb-battery-icon hb-level-${levelClass}`,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            const barTrack = new St.Widget({
                style_class: 'hb-battery-track',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                layout_manager: new Clutter.BinLayout(),
            });

            const clampedPct = Math.max(4, Math.min(100, device.percentage));
            const barFill = new St.Widget({
                style_class: `hb-battery-fill hb-fill-${levelClass}`,
                x_align: Clutter.ActorAlign.START,
                y_expand: true,
                style: `width: ${Math.round(clampedPct * 1.6)}px;`,
            });
            barTrack.add_child(barFill);
            batteryRow.add_child(barTrack);

            batteryRow.add_child(new St.Label({
                text: `${device.percentage}%`,
                style_class: `hb-battery-percent hb-level-${levelClass}`,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            card.add_child(batteryRow);
        } else if (device.batteryLoading) {
            const loadingRow = new St.BoxLayout({
                style_class: 'hb-battery-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            loadingRow.add_child(new St.Label({
                text: device.isGalaxyBuds ? 'Reading earbuds battery…' : 'Reading headset battery…',
                style_class: 'hb-muted-note',
                x_expand: true,
            }));
            card.add_child(loadingRow);
        } else {
            const unknownRow = new St.BoxLayout({
                style_class: 'hb-battery-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            unknownRow.add_child(new St.Icon({
                icon_name: 'battery-missing-symbolic',
                icon_size: 15,
                style_class: 'hb-icon-muted',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const noteLabel = new St.Label({
                text: device.batteryNote || 'Battery percentage not reported by device',
                style_class: 'hb-muted-note',
                x_expand: true,
            });
            noteLabel.clutter_text.line_wrap = true;
            unknownRow.add_child(noteLabel);
            card.add_child(unknownRow);
        }

        if (device.state === ConnectionState.CONNECTED) {
            const audioState = this._audioController
                ? this._audioController.getAudioStateForDevice(device)
                : null;
            const hasAudioControls = Boolean(audioState && (audioState.sinkName || audioState.cardName));
            const hasBudsControls = Boolean(device.isGalaxyBuds);

            if (hasAudioControls || hasBudsControls) {
                const cardKey = device.id || device.bluezPath || device.name;
                const isExpanded = this._expandedCards.has(cardKey);
                const summary = this._buildControlsSummary(device, audioState);

                card.add_child(this._buildControlsExpanderButton({
                    cardKey,
                    label: 'Controls',
                    summary,
                    isExpanded,
                    accessibleName: `Toggle controls for ${device.name}`,
                }));

                if (isExpanded) {
                    if (hasAudioControls)
                        card.add_child(this._buildAudioControlsBlock(device, audioState));
                    if (hasBudsControls)
                        card.add_child(this._buildGalaxyBudsControlsBlock(device));
                }
            }
        }

        if (device.lastError) {
            card.add_child(new St.Label({
                text: device.lastError,
                style_class: 'hb-error-label',
            }));
        }

        item.add_child(card);
        return item;
    }

    _buildControlsSummary(device, audioState) {
        const parts = [];

        if (device.isGalaxyBuds && device.budsControls) {
            const nc = NOISE_CONTROL_OPTIONS.find(o => o.id === device.budsControls.noiseControl);
            if (nc)
                parts.push(nc.label);
        }

        if (device.connectionType === 'bluetooth' && audioState?.profileMode) {
            if (audioState.profileMode === 'a2dp')
                parts.push('A2DP');
            else if (audioState.profileMode === 'hfp')
                parts.push('Mic');
        }

        if (audioState?.sinkName) {
            if (audioState.muted)
                parts.push('Muted');
            else if (typeof audioState.volumePercent === 'number')
                parts.push(`${Math.round(audioState.volumePercent)}%`);
        }

        return parts.join(' · ');
    }

    _buildControlsExpanderButton({cardKey, label, summary, isExpanded, accessibleName}) {
        const content = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-expander-row',
        });

        content.add_child(new St.Label({
            text: label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-expander-label',
        }));

        if (summary && !isExpanded) {
            content.add_child(new St.Label({
                text: summary,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'hb-expander-summary',
            }));
        }

        content.add_child(new St.Icon({
            icon_name: isExpanded ? 'pan-up-symbolic' : 'pan-down-symbolic',
            icon_size: 14,
            style_class: 'hb-expander-chevron',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const btn = new St.Button({
            x_expand: true,
            can_focus: true,
            reactive: true,
            accessible_name: accessibleName,
            style_class: `hb-expander-button${isExpanded ? ' hb-expander-open' : ''}`,
            child: content,
        });

        btn.connect('clicked', () => {
            if (this._expandedCards.has(cardKey))
                this._expandedCards.delete(cardKey);
            else
                this._expandedCards.add(cardKey);

            this._stopPulse();
            this._renderMenu();
            this._syncPulseTimer();
        });

        return btn;
    }

    _buildAudioControlsBlock(device, audioState) {
        const block = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-controls-block',
        });

        // 1. A2DP <-> HFP (Mic) segmented profile toggle for Bluetooth devices
        if (device.connectionType === 'bluetooth' && audioState.cardName) {
            const profileRow = new St.BoxLayout({
                x_expand: true,
                style_class: 'hb-segmented-row',
            });

            const a2dpActive = audioState.profileMode === 'a2dp';
            const a2dpEnabled = Boolean(audioState.a2dpAvailable && audioState.a2dpProfile);
            const a2dpBtn = new St.Button({
                label: 'Music (A2DP)',
                x_expand: true,
                style_class: `hb-pill-button${a2dpActive ? ' hb-pill-active' : ''}${!a2dpEnabled ? ' hb-action-disabled' : ''}`,
                reactive: a2dpEnabled,
                can_focus: a2dpEnabled,
            });
            if (a2dpEnabled) {
                a2dpBtn.connect('clicked', () => {
                    if (audioState.profileMode === 'a2dp')
                        return;
                    this._audioController?.setCardProfile(audioState.cardName, audioState.a2dpProfile);
                });
            }
            profileRow.add_child(a2dpBtn);

            const hfpActive = audioState.profileMode === 'hfp';
            const hfpEnabled = Boolean(audioState.hfpAvailable && audioState.hfpProfile);
            const hfpBtn = new St.Button({
                label: 'Call (HFP Mic)',
                x_expand: true,
                style_class: `hb-pill-button${hfpActive ? ' hb-pill-active' : ''}${!hfpEnabled ? ' hb-action-disabled' : ''}`,
                reactive: hfpEnabled,
                can_focus: hfpEnabled,
            });
            if (hfpEnabled) {
                hfpBtn.connect('clicked', () => {
                    if (audioState.profileMode === 'hfp')
                        return;
                    this._audioController?.setCardProfile(audioState.cardName, audioState.hfpProfile);
                });
            }
            profileRow.add_child(hfpBtn);

            block.add_child(profileRow);
        }

        // 2. Active Output button & Inline Volume Slider
        if (audioState.sinkName) {
            block.add_child(this._buildActiveOutputControl(audioState.sinkName, audioState.isActiveOutput));
            block.add_child(this._buildVolumeSliderRow(audioState.sinkName, audioState.volumePercent, audioState.muted));
        }

        return block;
    }

    _buildActiveOutputControl(sinkName, isActiveOutput) {
        if (isActiveOutput) {
            return new St.Button({
                label: '✓ Active Output',
                x_expand: true,
                style_class: 'hb-output-button hb-output-active',
                reactive: false,
                can_focus: false,
            });
        }

        const btn = new St.Button({
            label: 'Set as Active Output',
            x_expand: true,
            style_class: 'hb-output-button',
            reactive: true,
            can_focus: true,
        });
        btn.connect('clicked', () => {
            this._audioController?.setActiveOutput(sinkName);
        });
        return btn;
    }

    _buildVolumeSliderRow(sinkName, volumePercent, muted) {
        const row = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-volume-row',
        });

        const pctVal = typeof volumePercent === 'number'
            ? Math.max(0, Math.min(100, Math.round(volumePercent)))
            : 100;

        let iconName = 'audio-volume-high-symbolic';
        if (muted || pctVal === 0)
            iconName = 'audio-volume-muted-symbolic';
        else if (pctVal < 34)
            iconName = 'audio-volume-low-symbolic';
        else if (pctVal < 67)
            iconName = 'audio-volume-medium-symbolic';

        const muteBtn = new St.Button({
            style_class: `hb-mute-button${muted ? ' hb-mute-active' : ''}`,
            can_focus: true,
            accessible_name: muted ? 'Unmute output' : 'Mute output',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: iconName,
                icon_size: 16,
            }),
        });
        muteBtn.connect('clicked', () => {
            this._audioController?.setSinkMute(sinkName, !muted);
        });
        row.add_child(muteBtn);

        const slider = new Slider.Slider(pctVal / 100);
        slider.x_expand = true;
        slider.y_align = Clutter.ActorAlign.CENTER;
        slider.add_style_class_name('hb-volume-slider');

        const pctLabel = new St.Label({
            text: `${pctVal}%`,
            style_class: 'hb-volume-percent',
            y_align: Clutter.ActorAlign.CENTER,
        });

        slider.connect('drag-begin', () => {
            this._activeSliderDrag = true;
        });
        slider.connect('drag-end', () => {
            this._activeSliderDrag = false;
            this._resetSliderCooldown();
        });
        slider.connect('scroll-event', () => {
            this._resetSliderCooldown();
            return Clutter.EVENT_PROPAGATE;
        });
        slider.connect('notify::value', () => {
            const nextPct = Math.max(0, Math.min(100, Math.round(slider.value * 100)));
            pctLabel.text = `${nextPct}%`;
            this._audioController?.setSinkVolume(sinkName, nextPct);
        });

        row.add_child(slider);
        row.add_child(pctLabel);

        return row;
    }

    _buildGalaxyBudsControlsBlock(device) {
        const controls = device.budsControls || {};
        const canSend = Boolean(device.bluezPath);

        const block = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-controls-block',
        });

        // 1. Noise Control: [ANC] [Ambient] [Off]
        block.add_child(new St.Label({
            text: 'Noise Control',
            style_class: 'hb-control-heading',
        }));

        const noiseRow = new St.BoxLayout({
            x_expand: true,
            style_class: 'hb-segmented-row',
        });
        for (const opt of NOISE_CONTROL_OPTIONS) {
            const active = controls.noiseControl === opt.id;
            const btn = new St.Button({
                label: opt.label,
                x_expand: true,
                style_class: `hb-pill-button${active ? ' hb-pill-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
                reactive: canSend,
                can_focus: canSend,
            });
            if (canSend) {
                btn.connect('clicked', () => {
                    this._monitor?.setBudsNoiseControl(device.bluezPath, opt.id);
                });
            }
            noiseRow.add_child(btn);
        }
        block.add_child(noiseRow);

        // 2. Equalizer: two 3-button horizontal rows (St.BoxLayout does not wrap)
        block.add_child(new St.Label({
            text: 'Equalizer',
            style_class: 'hb-control-heading',
        }));

        for (const eqGroup of [EQ_ROW_1, EQ_ROW_2]) {
            const eqRow = new St.BoxLayout({
                x_expand: true,
                style_class: 'hb-segmented-row',
            });
            for (const preset of eqGroup) {
                const active = controls.equalizer === preset.id;
                const btn = new St.Button({
                    label: preset.label,
                    x_expand: true,
                    style_class: `hb-pill-button hb-pill-compact${active ? ' hb-pill-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
                    reactive: canSend,
                    can_focus: canSend,
                });
                if (canSend) {
                    btn.connect('clicked', () => {
                        this._monitor?.setBudsEqualizer(device.bluezPath, preset.id);
                    });
                }
                eqRow.add_child(btn);
            }
            block.add_child(eqRow);
        }

        // 3. Touchpad Lock toggle
        const locked = Boolean(controls.touchpadLock);
        const lockRow = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-toggle-row',
        });
        lockRow.add_child(new St.Label({
            text: 'Touchpad Lock',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-control-heading-inline',
        }));
        const lockBtn = new St.Button({
            label: locked ? 'Locked' : 'Unlocked',
            style_class: `hb-pill-button hb-touchpad-button${locked ? ' hb-pill-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
            reactive: canSend,
            can_focus: canSend,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (canSend) {
            lockBtn.connect('clicked', () => {
                this._monitor?.setBudsTouchpadLock(device.bluezPath, !locked);
            });
        }
        lockRow.add_child(lockBtn);
        block.add_child(lockRow);

        // 4. Find My Earbuds: Beep Left, Beep Right, Stop
        block.add_child(new St.Label({
            text: 'Find My Earbuds',
            style_class: 'hb-control-heading',
        }));

        const findState = controls.findMyEarbuds || {active: false, target: 'both'};
        const findRow = new St.BoxLayout({
            x_expand: true,
            style_class: 'hb-segmented-row',
        });

        const leftBeeping = Boolean(findState.active && (findState.target === 'left' || findState.target === 'both'));
        const rightBeeping = Boolean(findState.active && (findState.target === 'right' || findState.target === 'both'));

        const beepLeftBtn = new St.Button({
            label: 'Beep Left',
            x_expand: true,
            style_class: `hb-pill-button hb-pill-compact${leftBeeping ? ' hb-pill-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
            reactive: canSend,
            can_focus: canSend,
        });
        if (canSend) {
            beepLeftBtn.connect('clicked', () => {
                this._monitor?.findBuds(device.bluezPath, 'start', 'left');
            });
        }
        findRow.add_child(beepLeftBtn);

        const beepRightBtn = new St.Button({
            label: 'Beep Right',
            x_expand: true,
            style_class: `hb-pill-button hb-pill-compact${rightBeeping ? ' hb-pill-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
            reactive: canSend,
            can_focus: canSend,
        });
        if (canSend) {
            beepRightBtn.connect('clicked', () => {
                this._monitor?.findBuds(device.bluezPath, 'start', 'right');
            });
        }
        findRow.add_child(beepRightBtn);

        const stopBtn = new St.Button({
            label: 'Stop',
            x_expand: true,
            style_class: `hb-pill-button hb-pill-compact${findState.active ? ' hb-pill-stop-active' : ''}${!canSend ? ' hb-action-disabled' : ''}`,
            reactive: canSend,
            can_focus: canSend,
        });
        if (canSend) {
            stopBtn.connect('clicked', () => {
                this._monitor?.findBuds(device.bluezPath, 'stop', 'both');
            });
        }
        findRow.add_child(stopBtn);

        block.add_child(findRow);

        return block;
    }

    _buildSystemSpeakersCard(speakers) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-card-menu-item',
        });

        const card = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-device-card hb-speakers-card',
        });

        const topRow = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-card-top-row',
        });

        const iconBadge = new St.Bin({
            style_class: `hb-icon-badge ${speakers.isActiveOutput ? 'hb-icon-badge-active' : 'hb-icon-badge-muted'}`,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'audio-speakers-symbolic',
                icon_size: 18,
                style_class: 'hb-device-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        topRow.add_child(iconBadge);

        const infoCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-card-info',
        });

        infoCol.add_child(new St.Label({
            text: speakers.name || 'Laptop Speakers',
            style_class: 'hb-device-name',
            x_expand: true,
        }));

        infoCol.add_child(new St.Label({
            text: speakers.isActiveOutput ? 'Active Output' : 'Built-in Audio',
            style_class: 'hb-status-text',
        }));

        topRow.add_child(infoCol);
        card.add_child(topRow);

        if (speakers.sinkName) {
            const cardKey = 'system-speakers';
            const isExpanded = this._expandedCards.has(cardKey);
            const summary = speakers.muted
                ? 'Muted'
                : (typeof speakers.volumePercent === 'number' ? `${Math.round(speakers.volumePercent)}%` : '');

            card.add_child(this._buildControlsExpanderButton({
                cardKey,
                label: 'Controls',
                summary,
                isExpanded,
                accessibleName: `Toggle controls for ${speakers.name || 'Laptop Speakers'}`,
            }));

            if (isExpanded) {
                const controlsBlock = new St.BoxLayout({
                    vertical: true,
                    x_expand: true,
                    style_class: 'hb-controls-block',
                });
                controlsBlock.add_child(this._buildActiveOutputControl(speakers.sinkName, speakers.isActiveOutput));
                controlsBlock.add_child(this._buildVolumeSliderRow(speakers.sinkName, speakers.volumePercent, speakers.muted));
                card.add_child(controlsBlock);
            }
        }

        item.add_child(card);
        return item;
    }

    _buildBudsBreakdownBox(details, lowThreshold) {
        const container = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-buds-breakdown',
        });

        const leftHint = formatPlacement(details.leftPlacement);
        const rightHint = formatPlacement(details.rightPlacement);

        container.add_child(this._buildBreakdownRow({
            tag: 'L',
            title: 'Left',
            hint: leftHint,
            percentage: details.left,
            isCharging: details.leftCharging,
            lowThreshold,
        }));

        container.add_child(this._buildBreakdownRow({
            tag: 'R',
            title: 'Right',
            hint: rightHint,
            percentage: details.right,
            isCharging: details.rightCharging,
            lowThreshold,
        }));

        // Show Case battery only while the case is open and reporting
        if (details.case !== null) {
            container.add_child(this._buildBreakdownRow({
                tag: 'C',
                title: 'Case',
                hint: 'Open',
                percentage: details.case,
                isCharging: false,
                lowThreshold,
            }));
        }

        return container;
    }

    _buildBreakdownRow({tag, title, hint, percentage, isCharging, lowThreshold, muted = false}) {
        const row = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-breakdown-row',
        });

        row.add_child(new St.Label({
            text: tag,
            style_class: 'hb-breakdown-tag',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const labelCol = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-breakdown-label-col',
        });
        labelCol.add_child(new St.Label({
            text: title,
            style_class: 'hb-breakdown-title',
        }));
        if (hint) {
            labelCol.add_child(new St.Label({
                text: hint,
                style_class: 'hb-breakdown-hint',
            }));
        }
        row.add_child(labelCol);

        const levelClass = getBatteryLevelClass(percentage, lowThreshold);

        const barTrack = new St.Widget({
            style_class: 'hb-breakdown-track',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });

        if (percentage !== null) {
            const clampedPct = Math.max(4, Math.min(100, percentage));
            const barFill = new St.Widget({
                style_class: `hb-battery-fill hb-fill-${levelClass}${muted ? ' hb-fill-stale' : ''}`,
                x_align: Clutter.ActorAlign.START,
                y_expand: true,
                style: `width: ${Math.round(clampedPct * 1.1)}px;`,
            });
            barTrack.add_child(barFill);
        }
        row.add_child(barTrack);

        const pctText = percentage !== null
            ? (isCharging ? `⚡${percentage}%` : `${percentage}%`)
            : '—';
        const pctClasses = ['hb-breakdown-percent'];
        if (percentage !== null)
            pctClasses.push(`hb-level-${levelClass}`);
        else
            pctClasses.push('hb-label-muted');
        if (muted)
            pctClasses.push('hb-label-muted');

        row.add_child(new St.Label({
            text: pctText,
            style_class: pctClasses.join(' '),
            y_align: Clutter.ActorAlign.CENTER,
        }));

        return row;
    }

    _buildDisconnectedDeviceRow(device) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-disconnected-item',
        });

        const row = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-disconnected-row',
        });

        const iconBadge = new St.Bin({
            style_class: 'hb-icon-badge hb-icon-badge-muted',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._createCategoryIcon(device.category, 16, 'hb-icon-muted'),
        });
        row.add_child(iconBadge);

        const infoCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-card-info',
        });

        const nameLabel = new St.Label({
            text: device.name,
            style_class: 'hb-device-name hb-device-name-muted',
            x_expand: true,
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        infoCol.add_child(nameLabel);

        const subtitle = device.lastError
            ? device.lastError
            : `Disconnected · ${formatCategoryLabel(device.category)}`;
        infoCol.add_child(new St.Label({
            text: subtitle,
            style_class: device.lastError ? 'hb-error-label' : 'hb-status-text hb-status-disconnected',
        }));
        row.add_child(infoCol);

        if (device.canControl && device.bluezPath) {
            const connectBtn = new St.Button({
                label: 'Connect',
                style_class: 'hb-action-button hb-action-connect',
                reactive: this._bluetoothPowered,
                can_focus: this._bluetoothPowered,
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (this._bluetoothPowered) {
                connectBtn.connect('clicked', () => {
                    this._monitor.connectDevice(device.bluezPath);
                });
            } else {
                connectBtn.add_style_class_name('hb-action-disabled');
            }
            row.add_child(connectBtn);
        }

        item.add_child(row);
        return item;
    }

    _buildNoConnectedBanner() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-empty-item',
        });

        const box = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'hb-no-connected-banner',
        });

        box.add_child(new St.Icon({
            icon_name: 'audio-headphones-symbolic',
            icon_size: 18,
            style_class: 'hb-icon-muted',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        box.add_child(new St.Label({
            text: this._bluetoothPowered
                ? 'No headphones or buds connected'
                : 'Bluetooth is turned off',
            style_class: 'hb-muted-note',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        item.add_child(box);
        return item;
    }

    _buildEmptyStateItem() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'hb-empty-item',
        });

        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'hb-empty-box',
        });

        box.add_child(new St.Icon({
            icon_name: 'audio-headphones-symbolic',
            icon_size: 32,
            style_class: 'hb-empty-icon',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        box.add_child(new St.Label({
            text: 'No Audio Devices Found',
            style_class: 'hb-empty-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        const descLabel = new St.Label({
            text: 'Pair Bluetooth headphones, earbuds, or connect a wireless headset to monitor battery and status.',
            style_class: 'hb-empty-desc',
            x_align: Clutter.ActorAlign.CENTER,
        });
        descLabel.clutter_text.line_wrap = true;
        box.add_child(descLabel);

        item.add_child(box);
        return item;
    }

    _statusDotClass(state, levelClass) {
        if (state === ConnectionState.CONNECTING || state === ConnectionState.DISCONNECTING)
            return 'hb-dot-connecting';
        if (state === ConnectionState.CONNECTED) {
            if (levelClass === 'critical')
                return 'hb-dot-critical';
            if (levelClass === 'low')
                return 'hb-dot-low';
            return 'hb-dot-connected';
        }
        return 'hb-dot-disconnected';
    }

    _syncPulseTimer() {
        if (this._panelPulsingDots.length + this._menuPulsingDots.length > 0)
            this._startPulse();
    }

    _startPulse() {
        this._pulseDim = false;
        this._pulseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PULSE_INTERVAL_MS, () => {
            this._pulseDim = !this._pulseDim;
            const opacity = this._pulseDim ? 90 : 255;
            for (const dot of [...this._panelPulsingDots, ...this._menuPulsingDots]) {
                try {
                    dot.opacity = opacity;
                } catch (_e) {
                    // Actor was disposed before next pulse tick
                }
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPulse() {
        if (this._pulseTimerId) {
            GLib.source_remove(this._pulseTimerId);
            this._pulseTimerId = 0;
        }
    }

    _openBluetoothSettings() {
        try {
            Gio.Subprocess.new(
                ['gnome-control-center', 'bluetooth'],
                Gio.SubprocessFlags.NONE
            );
        } catch (e) {
            console.error(`[headphones-battery] Failed to open Bluetooth settings: ${e.message}`);
        }
    }

    destroy() {
        this._stopPulse();
        if (this._menuOpenStateSignalId && typeof this.menu?.disconnect === 'function') {
            this.menu.disconnect(this._menuOpenStateSignalId);
            this._menuOpenStateSignalId = 0;
        }
        if (this._sliderCooldownTimerId) {
            GLib.source_remove(this._sliderCooldownTimerId);
            this._sliderCooldownTimerId = 0;
        }
        this._expandedCards?.clear();
        this._activeSliderDrag = false;
        this._pendingMenuRender = false;
        this._panelPulsingDots = [];
        this._menuPulsingDots = [];
        this._devices = [];
        this._monitor = null;
        this._audioController = null;
        this._settings = null;
        this._onOpenPrefs = null;
        super.destroy();
    }
});
