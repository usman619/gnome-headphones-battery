#!/usr/bin/env python3
"""
Lightweight, dependency-free HFP/HSP RFCOMM battery monitor for Bluetooth headsets
and headphones (e.g. MR720, Sony, JBL, Bose, Soundcore, Jabra, etc.) when BlueZ
Battery1 is unavailable.

Connects briefly to the headset's HFP/HSP RFCOMM channel, performs a standard AT
battery handshake (AT+BIEV, AT+IPHONEACCEV, AT+XEVENT), closes the socket
immediately so HFP microphone calls are never blocked, and streams JSON lines:

  {"percentage": 100, "charging": false}

Exits cleanly on SIGTERM/SIGINT or when stdin closes.
"""

import json
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import time

HFP_UUID16 = '111e'
HSP_UUID16 = '1108'
DEFAULT_POLL_INTERVAL = 90.0

_running = True


def _handle_signal(_signum, _frame):
    global _running
    _running = False


def emit(payload):
    sys.stdout.write(json.dumps(payload) + '\n')
    sys.stdout.flush()


def discover_rfcomm_channel(mac, uuid16_hex, timeout=3.0):
    """Queries SDP over L2CAP PSM 1 for a 16-bit service UUID's RFCOMM channel."""
    uuid_bytes = bytes.fromhex(uuid16_hex)
    if len(uuid_bytes) != 2:
        return None

    # Data Element Sequence (0x35) of 3 bytes containing UUID16 (0x19 + 2 bytes)
    search_pattern = b'\x35\x03\x19' + uuid_bytes
    # Attribute ID list: ProtocolDescriptorList (0x0004)
    attr_list = b'\x35\x03\x09\x00\x04'
    params = search_pattern + struct.pack('>H', 0x0400) + attr_list + b'\x00'
    pdu = struct.pack('>BHH', 0x06, 1, len(params)) + params

    sock = None
    try:
        sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_SEQPACKET, socket.BTPROTO_L2CAP)
        sock.settimeout(timeout)
        sock.connect((mac, 1))
        sock.send(pdu)
        resp = sock.recv(2048)
    except OSError:
        return None
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    if not resp or len(resp) < 9 or resp[0] != 0x07:
        return None

    marker = b'\x19\x00\x03\x08'
    idx = resp.find(marker)
    if idx != -1 and idx + 4 < len(resp):
        ch = resp[idx + 4]
        if 1 <= ch <= 30:
            return ch
    return None


def parse_at_battery_line(line):
    """
    Parses a single AT command line for battery level and charging state.
    Returns (percentage_or_None, charging_or_None).
    """
    text = line.strip()
    if not text:
        return None, None

    # 1. Standard HFP 1.7 HF Indicator: AT+BIEV=2,<0..100>
    m = re.search(r'AT\+BIEV\s*=\s*2\s*,\s*(\d+)', text, re.IGNORECASE)
    if m:
        pct = int(m.group(1))
        if 0 <= pct <= 100:
            return pct, None

    # 2. Apple Accessory Event: AT+IPHONEACCEV=<count>,<key1>,<val1>[,<key2>,<val2>...]
    #    key 1 = battery level (0..9 -> (val+1)*10%), key 2 = docked/charging (0/1)
    m = re.search(r'AT\+IPHONEACCEV\s*=\s*([0-9,\s]+)', text, re.IGNORECASE)
    if m:
        parts = [p.strip() for p in m.group(1).split(',') if p.strip().isdigit()]
        nums = [int(p) for p in parts]
        if len(nums) >= 3:
            count = nums[0]
            pct = None
            charging = None
            for i in range(count):
                idx = 1 + i * 2
                if idx + 1 >= len(nums):
                    break
                key, val = nums[idx], nums[idx + 1]
                if key == 1 and 0 <= val <= 9:
                    pct = (val + 1) * 10
                elif key == 2 and val in (0, 1):
                    charging = (val == 1)
            if pct is not None or charging is not None:
                return pct, charging

    # 3. Plantronics / Poly: AT+XEVENT=BATTERY,<level>,<num_levels>,<charging?>,...
    m = re.search(r'AT\+XEVENT\s*=\s*BATTERY\s*,\s*(\d+)\s*,\s*(\d+)', text, re.IGNORECASE)
    if m:
        level = int(m.group(1))
        num_levels = int(m.group(2))
        if num_levels > 1 and 0 <= level <= num_levels:
            pct = round((level / (num_levels - 1)) * 100) if level < num_levels else 100
            return max(0, min(100, pct)), None
        if 0 <= level <= 9:
            return (level + 1) * 10, None

    return None, None


def is_bluez_device_connected(mac, bluez_path=None):
    """
    Read-only BlueZ D-Bus check via busctl so we NEVER open an L2CAP/RFCOMM
    socket to a disconnected headset (which would force a Bluetooth reconnect).
    """
    obj_path = bluez_path or f"/org/bluez/hci0/dev_{mac.upper().replace(':', '_')}"
    try:
        res = subprocess.run(
            ['busctl', 'get-property', 'org.bluez', obj_path, 'org.bluez.Device1', 'Connected'],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
    except FileNotFoundError:
        return None
    except (OSError, subprocess.SubprocessError):
        return False

    if res.returncode != 0:
        return False
    out = (res.stdout or '').strip().lower()
    if out == 'b true':
        return True
    if out == 'b false':
        return False
    return False


def query_hfp_once(mac, channel=None, timeout=4.5, bluez_path=None):
    """
    Opens a short-lived RFCOMM connection to HFP/HSP, completes the AT handshake
    until a battery command arrives (or timeout), and immediately closes the socket.
    """
    if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
        return None, None

    if channel is None:
        channel = discover_rfcomm_channel(mac, HFP_UUID16) or discover_rfcomm_channel(mac, HSP_UUID16)
    if channel is None:
        return None, None

    if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
        return None, None

    sock = None
    pct = None
    charging = False

    try:
        sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
        sock.settimeout(timeout)
        sock.connect((mac, channel))
        sock.settimeout(2.5)

        buf = ''
        deadline = time.monotonic() + timeout
        got_battery = False

        while _running and time.monotonic() < deadline:
            try:
                chunk = sock.recv(1024)
            except socket.timeout:
                break
            if not chunk:
                break

            buf += chunk.decode('ascii', errors='ignore')
            lines = re.split(r'[\r\n]+', buf)
            buf = lines[-1]

            for line in lines[:-1]:
                cmd = line.strip()
                if not cmd:
                    continue

                upper = cmd.upper()
                parsed_pct, parsed_chg = parse_at_battery_line(cmd)
                if parsed_pct is not None:
                    pct = parsed_pct
                    got_battery = True
                if parsed_chg is not None:
                    charging = parsed_chg

                if 'AT+BRSF' in upper:
                    sock.sendall(b'\r\n+BRSF: 1024\r\n\r\nOK\r\n')
                elif 'AT+CIND=?' in upper:
                    sock.sendall(
                        b'\r\n+CIND: ("service",(0,1)),("call",(0,1)),("callsetup",(0-3)),'
                        b'("battchg",(0-5))\r\n\r\nOK\r\n'
                    )
                elif 'AT+CIND?' in upper:
                    sock.sendall(b'\r\n+CIND: 0,0,0,5\r\n\r\nOK\r\n')
                elif 'AT+BIND=?' in upper:
                    # 1 = Enhanced Safety, 2 = Battery Level
                    sock.sendall(b'\r\n+BIND: (1,2)\r\n\r\nOK\r\n')
                elif 'AT+BIND?' in upper:
                    sock.sendall(b'\r\n+BIND: 2,1\r\n\r\nOK\r\n')
                elif 'AT+XAPL=' in upper:
                    sock.sendall(b'\r\n+XAPL=iPhone,7\r\n\r\nOK\r\n')
                elif upper.startswith('AT'):
                    sock.sendall(b'\r\nOK\r\n')

            if got_battery:
                # Wait briefly in case AT+BIEV (1% precision) arrives right after IPHONEACCEV
                if pct % 10 == 0:
                    deadline = min(deadline, time.monotonic() + 0.35)
                else:
                    break
    except OSError:
        return None, channel
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    if pct is None:
        return None, channel

    return {'percentage': pct, 'charging': charging}, channel


def sleep_interruptible(seconds, watch_stdin=False):
    deadline = time.monotonic() + seconds
    while _running and time.monotonic() < deadline:
        if watch_stdin:
            r_in, _, _ = select.select([sys.stdin], [], [], 0)
            if r_in and not sys.stdin.read(1):
                return False
        time.sleep(min(0.4, max(0.05, deadline - time.monotonic())))
    return _running


def main():
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    if len(sys.argv) < 2:
        sys.stderr.write('Usage: hfpBatteryHelper.py <MAC> [--once] [--watch-stdin] [--bluez-path PATH] [--interval SEC]\n')
        return 2

    mac = sys.argv[1].upper()
    args = sys.argv[2:]
    one_shot = '--once' in args
    watch_stdin = '--watch-stdin' in args
    interval = DEFAULT_POLL_INTERVAL
    bluez_path = None

    if '--bluez-path' in args:
        idx = args.index('--bluez-path')
        if idx + 1 < len(args):
            bluez_path = args[idx + 1]
    else:
        for a in args:
            if a.startswith('--bluez-path='):
                bluez_path = a[len('--bluez-path='):]

    if '--interval' in args:
        idx = args.index('--interval')
        if idx + 1 < len(args):
            try:
                interval = max(15.0, float(args[idx + 1]))
            except ValueError:
                pass

    channel = None
    last_emitted = None
    fail_count = 0
    probe_done_sent = False

    while _running:
        if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
            return 0 if not one_shot else 1

        result, channel = query_hfp_once(mac, channel=channel, bluez_path=bluez_path)
        if result is not None:
            fail_count = 0
            probe_done_sent = True
            if result != last_emitted:
                last_emitted = result
                emit(result)
            if one_shot:
                return 0
            wait_sec = interval
        else:
            if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
                return 0 if not one_shot else 1
            fail_count += 1
            if fail_count >= 3:
                channel = None  # Re-discover SDP channel after repeated failures
            if one_shot:
                return 1
            if not probe_done_sent and fail_count >= 2:
                probe_done_sent = True
                emit({'probeDone': True})
            # Fast retry on first miss (WirePlumber may still be releasing HFP right after connect)
            wait_sec = 1.5 if fail_count == 1 else min(20.0 * fail_count, interval)

        if not sleep_interruptible(wait_sec, watch_stdin=watch_stdin):
            break

    return 0


if __name__ == '__main__':
    sys.exit(main())
