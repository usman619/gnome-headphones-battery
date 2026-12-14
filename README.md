# Headphones & Buds Battery — GNOME Shell Extension

A lightweight, native-feeling GNOME Shell extension (GNOME 45–48) that displays real-time **battery percentage** and **connection status** (`Connected`, `Connecting…`, `Disconnecting…`, `Disconnected`) for Bluetooth and wireless **headphones, earbuds (Galaxy Buds, AirPods, etc.), headsets, and speakers** right in the top bar.

## Features

- **Top Bar Indicator**
  - Category-aware symbolic icons (custom earbuds icon, headphones, headset, speaker)
  - Live connection status dot (green = connected, pulsing amber = connecting/disconnecting, orange/red = low/critical battery, muted = disconnected)
  - Battery percentage readout (`85%`, `⚡85%` when charging, `Connecting…` while connecting)
  - Optional device name display and configurable panel position (`Left`, `Center`, `Right`)
  - Configurable disconnected mode (muted icon, icon + status text, or auto-hide)
- **Interactive Dropdown Menu**
  - Visual battery bar and numeric percentage for every connected device
  - One-click **Connect** / **Disconnect** for paired Bluetooth audio devices with instant `Connecting…` feedback
  - Bluetooth adapter on/off badge, quick refresh, preferences shortcut, and GNOME Bluetooth Settings link
- **Dual D-Bus + Galaxy Buds RFCOMM Backend (Zero Extra Dependencies)**
  - **Samsung Galaxy Buds (Buds / Buds+ / Live / Pro / Buds2 / Buds2 Pro / FE / Buds3)** native RFCOMM telemetry showing individual **Left bud, Right bud, and Charging Case** percentages and placement (`In ear`, `In case`, `Out of ear`) without needing BlueZ experimental mode
  - **BlueZ (`org.bluez`)** + **BLE GATT Battery (`0x2A19`)** over system D-Bus for Bluetooth headphones, earbuds, headsets, and speakers (auto-filters out phones, mice, keyboards)
  - **UPower (`org.freedesktop.UPower`)** over system D-Bus for 2.4 GHz USB wireless headsets and as a battery fallback for Bluetooth devices
- **Smart Alerts**
  - Optional low-battery desktop notification (fires once per discharge cycle, no spam)
  - Optional connect/disconnect notifications
  - Native GTK4 / Libadwaita preferences window

## Installation

```bash
chmod +x scripts/install.sh
./scripts/install.sh
```

Then enable the extension:

```bash
gnome-extensions enable headphones-battery@usman619.github.io
```

> **Note:** On Wayland, GNOME Shell discovers newly installed extensions after logging out and back in. On X11, press `Alt+F2`, type `r`, and press `Enter`.

To open preferences:

```bash
gnome-extensions prefs headphones-battery@usman619.github.io
```

To uninstall:

```bash
./scripts/install.sh --uninstall
```

## Troubleshooting: Bluetooth Battery Percentage Not Shown

Some Bluetooth headsets/earbuds report battery over BlueZ's experimental Battery Provider / HFP interface. If your device connects cleanly but displays *"Battery percentage not reported by device"*, make sure BlueZ experimental features are enabled:

1. Check `/etc/bluetooth/main.conf` for:
   ```ini
   [General]
   Experimental = true
   ```
2. Restart Bluetooth:
   ```bash
   sudo systemctl restart bluetooth
   ```
3. Reconnect your headphones or earbuds.
