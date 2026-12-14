#!/usr/bin/env python3
"""
Lightweight, dependency-free RFCOMM battery & control daemon for Samsung Galaxy Buds.

Discovers the Galaxy Buds GEARMANAGER/SPP RFCOMM channel via L2CAP SDP,
connects over AF_BLUETOOTH RFCOMM, parses STATUS_UPDATED (0x60),
EXTENDED_STATUS_UPDATED (0x61), and control update frames, transmits
Noise Control / Equalizer / Touchpad Lock / Find My Earbuds commands,
and streams JSON lines to stdout.

Exits cleanly on SIGTERM/SIGINT or when stdin closes.
"""

import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import time

# Known Samsung Galaxy Buds RFCOMM service UUIDs (in priority order)
GALAXY_BUDS_UUIDS = [
    '2e73a4ad-332d-41fc-90e2-16bef06523f2',  # Buds Live, Pro, Buds2, Buds2 Pro, FE, Buds3, Buds3 Pro
    '00001102-0000-1000-8000-00805f9b34fd',  # Buds+ (newer firmware)
    '00001101-0000-1000-8000-00805f9b34fb',  # Buds (2019) / Buds+ fallback SPP
]

FALLBACK_CHANNELS = [27, 1, 2, 3, 5]

SOM_NEW = 0xFD
EOM_NEW = 0xDD
SOM_LEGACY = 0xFE
EOM_LEGACY = 0xFF

MSG_STATUS_UPDATED = 0x60
MSG_EXTENDED_STATUS_UPDATED = 0x61
MSG_NOISE_CONTROLS_UPDATE = 0x77
MSG_SET_NOISE_CONTROLS = 0x78
MSG_EQUALIZER = 0x86
MSG_LOCK_TOUCHPAD = 0x90
MSG_FIND_MY_EARBUDS_START = 0xA0
MSG_FIND_MY_EARBUDS_STOP = 0xA1
MSG_MUTE_EARBUD = 0xA2

ACK_MSG_IDS = frozenset({
    MSG_SET_NOISE_CONTROLS,
    MSG_EQUALIZER,
    MSG_LOCK_TOUCHPAD,
    MSG_FIND_MY_EARBUDS_START,
    MSG_FIND_MY_EARBUDS_STOP,
    MSG_MUTE_EARBUD,
})

NOISE_CONTROL_MODES = {
    'off': 0x00,
    'anc': 0x01,
    'ambient': 0x02,
}
NOISE_CONTROL_BY_BYTE = {v: k for k, v in NOISE_CONTROL_MODES.items()}

EQUALIZER_PRESETS = {
    'normal': 0x00,
    'bass_boost': 0x01,
    'soft': 0x02,
    'dynamic': 0x03,
    'clear': 0x04,
    'treble_boost': 0x05,
}
EQUALIZER_BY_BYTE = {v: k for k, v in EQUALIZER_PRESETS.items()}

FIND_EARBUDS_TARGETS = frozenset({'left', 'right', 'both'})

PLACEMENT_NAMES = {
    0: 'disconnected',
    1: 'wearing',
    2: 'idle',
    3: 'in-case',
    4: 'in-closed-case',
}

_running = True


def _handle_signal(_signum, _frame):
    global _running
    _running = False


def emit(payload):
    sys.stdout.write(json.dumps(payload) + '\n')
    sys.stdout.flush()


def crc16_ccitt(data: bytes) -> int:
    """Computes CRC-16/CCITT-XMODEM (poly=0x1021, init=0x0000, MSB-first)."""
    crc = 0x0000
    for byte in data:
        crc ^= (byte << 8)
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def build_frame(
    msg_id: int,
    payload: bytes = b'',
    is_legacy: bool = False,
    is_response: bool = False,
) -> bytes:
    """Encodes a Galaxy Buds RFCOMM frame with header, CRC16-CCITT, and SOM/EOM."""
    if not isinstance(msg_id, int) or not (0 <= msg_id <= 0xFF):
        raise ValueError(f'msg_id must be an integer 0..255, got {msg_id!r}')
    payload_bytes = bytes(payload)
    body_len = 1 + len(payload_bytes) + 2  # msg_id + payload + 2-byte CRC16
    if body_len < 3 or body_len > 1023:
        raise ValueError(f'Frame body_len {body_len} out of valid range 3..1023')

    som = SOM_LEGACY if is_legacy else SOM_NEW
    eom = EOM_LEGACY if is_legacy else EOM_NEW
    header = (body_len & 0x03FF) | (0x1000 if is_response else 0)
    body_no_crc = bytes([msg_id]) + payload_bytes
    crc = crc16_ccitt(body_no_crc)
    return (
        bytes([som])
        + struct.pack('<H', header)
        + body_no_crc
        + struct.pack('<H', crc)
        + bytes([eom])
    )


def build_noise_control_frame(mode: str, is_legacy: bool = False) -> bytes:
    if not isinstance(mode, str) or mode not in NOISE_CONTROL_MODES:
        raise ValueError(f'Invalid noise control mode: {mode!r}')
    return build_frame(MSG_SET_NOISE_CONTROLS, bytes([NOISE_CONTROL_MODES[mode]]), is_legacy=is_legacy)


def build_equalizer_frame(preset: str, is_legacy: bool = False) -> bytes:
    if not isinstance(preset, str) or preset not in EQUALIZER_PRESETS:
        raise ValueError(f'Invalid equalizer preset: {preset!r}')
    return build_frame(MSG_EQUALIZER, bytes([EQUALIZER_PRESETS[preset]]), is_legacy=is_legacy)


def build_touchpad_lock_frame(locked: bool, is_legacy: bool = False) -> bytes:
    if not isinstance(locked, bool):
        raise ValueError(f'Invalid touchpad lock value (expected bool): {locked!r}')
    return build_frame(MSG_LOCK_TOUCHPAD, bytes([0x01 if locked else 0x00]), is_legacy=is_legacy)


def build_find_earbuds_frames(
    action: str,
    target: str = 'both',
    already_ringing: bool = False,
    is_legacy: bool = False,
) -> list[bytes]:
    if action not in ('start', 'stop'):
        raise ValueError(f'Invalid find_earbuds action: {action!r}')
    if target not in FIND_EARBUDS_TARGETS:
        raise ValueError(f'Invalid find_earbuds target: {target!r}')

    if action == 'start':
        frames = []
        if not already_ringing:
            frames.append(build_frame(MSG_FIND_MY_EARBUDS_START, b'', is_legacy=is_legacy))
        if target == 'left':
            mute_bytes = bytes([0x00, 0x01])  # mute right, beep left
        elif target == 'right':
            mute_bytes = bytes([0x01, 0x00])  # mute left, beep right
        else:
            mute_bytes = bytes([0x00, 0x00])  # beep both
        frames.append(build_frame(MSG_MUTE_EARBUD, mute_bytes, is_legacy=is_legacy))
        return frames

    return [
        build_frame(MSG_MUTE_EARBUD, b'\x00\x00', is_legacy=is_legacy),
        build_frame(MSG_FIND_MY_EARBUDS_STOP, b'', is_legacy=is_legacy),
    ]


def discover_rfcomm_channel(mac, uuid_str, timeout=3.0):
    """Queries SDP over L2CAP PSM 1 for a 128-bit UUID's RFCOMM channel."""
    uuid_hex = uuid_str.replace('-', '')
    if len(uuid_hex) != 32:
        return None
    uuid_bytes = bytes.fromhex(uuid_hex)

    # Data Element Sequence (0x35) of 17 bytes containing UUID128 (0x1c + 16 bytes)
    search_pattern = b'\x35\x11\x1c' + uuid_bytes
    # Attribute ID list: ProtocolDescriptorList (0x0004)
    attr_list = b'\x35\x03\x09\x00\x04'
    params = search_pattern + struct.pack('>H', 0x0400) + attr_list + b'\x00'
    # PDU ID 0x06 = SDP_ServiceSearchAttributeRequest, transaction ID = 1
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

    # Look for RFCOMM UUID16 (0x19 0x00 0x03) followed by uint8 channel (0x08 <ch>)
    marker = b'\x19\x00\x03\x08'
    idx = resp.find(marker)
    if idx != -1 and idx + 4 < len(resp):
        ch = resp[idx + 4]
        if 1 <= ch <= 30:
            return ch
    return None


def find_buds_channel(mac, preferred_uuids=None):
    uuids = preferred_uuids if preferred_uuids else GALAXY_BUDS_UUIDS
    for uuid_str in uuids:
        ch = discover_rfcomm_channel(mac, uuid_str)
        if ch is not None:
            return ch
    return None


def parse_status_payload(msg_id, payload, is_legacy=False):
    """Decodes battery and placement fields from 0x60 / 0x61 payloads."""
    if msg_id == MSG_EXTENDED_STATUS_UPDATED:
        if len(payload) < 7:
            return None
        revision = payload[0]
        raw_left = payload[2]
        raw_right = payload[3]
        placement = payload[6]
        raw_case = payload[7] if (not is_legacy and revision >= 1 and len(payload) > 7) else None
    elif msg_id == MSG_STATUS_UPDATED:
        if len(payload) < 6:
            return None
        raw_left = payload[1]
        raw_right = payload[2]
        placement = payload[5]
        raw_case = payload[6] if (not is_legacy and len(payload) > 6) else None
    else:
        return None

    left_place_code = (placement >> 4) & 0x0F
    right_place_code = placement & 0x0F

    left_placement = PLACEMENT_NAMES.get(left_place_code, 'unknown')
    right_placement = PLACEMENT_NAMES.get(right_place_code, 'unknown')

    left = raw_left if (0 <= raw_left <= 100 and not (raw_left == 0 and left_place_code == 0)) else None
    right = raw_right if (0 <= raw_right <= 100 and not (raw_right == 0 and right_place_code == 0)) else None

    # Galaxy Buds cases have no Bluetooth radio of their own; the earbuds only
    # receive live case-open and battery telemetry over the pogo pins while at
    # least one bud is inside the open case (placement == 3). When buds are out
    # of the case (placement 1/2), Buds firmware still echoes its last cached
    # raw_case value for a while even after the empty case lid is closed.
    bud_in_open_case = left_place_code == 3 or right_place_code == 3

    case = None
    if bud_in_open_case and raw_case is not None and 0 <= raw_case <= 100:
        case = raw_case

    if left is None and right is None and case is None:
        return None

    return {
        'left': left,
        'right': right,
        'case': case,
        'leftPlacement': left_placement,
        'rightPlacement': right_placement,
        'leftCharging': left_place_code in (3, 4),
        'rightCharging': right_place_code in (3, 4),
    }


def parse_control_payload(
    msg_id: int,
    payload: bytes,
    is_legacy: bool = False,
    is_response: bool = False,
):
    """Decodes Galaxy Buds control readbacks and command ACK result frames safely."""
    if is_response:
        if msg_id in ACK_MSG_IDS:
            code = payload[0] if len(payload) >= 1 else 0
            return {
                '_ack': {
                    'msgId': msg_id,
                    'ok': (len(payload) == 0 or payload[0] == 0x00),
                    'code': code,
                }
            }
        return None

    if msg_id == MSG_NOISE_CONTROLS_UPDATE:
        if len(payload) >= 1 and payload[0] in NOISE_CONTROL_BY_BYTE:
            return {'noiseControl': NOISE_CONTROL_BY_BYTE[payload[0]]}
        return None

    if msg_id == MSG_FIND_MY_EARBUDS_STOP:
        return {'findMyEarbuds': {'active': False, 'target': 'both'}}

    if msg_id == MSG_EXTENDED_STATUS_UPDATED and not is_legacy:
        if len(payload) < 1:
            return None
        revision = payload[0]
        controls = {}
        if revision >= 1 and len(payload) > 11 and payload[11] in EQUALIZER_BY_BYTE:
            controls['equalizer'] = EQUALIZER_BY_BYTE[payload[11]]
        if revision >= 1 and len(payload) > 12 and payload[12] in (0, 1):
            controls['touchpadLock'] = bool(payload[12])
        if revision >= 5 and len(payload) > 25 and payload[25] in NOISE_CONTROL_BY_BYTE:
            controls['noiseControl'] = NOISE_CONTROL_BY_BYTE[payload[25]]
        return controls if controls else None

    return None


def extract_frames_ex(buf: bytearray, verify_crc: bool = False) -> list[tuple[int, bytes, bool, bool]]:
    """Extracts complete Galaxy Buds frames returning 4-tuples (msg_id, payload, is_legacy, is_response)."""
    frames = []

    while len(buf) >= 6:
        som_idx = -1
        for i, b in enumerate(buf):
            if b in (SOM_NEW, SOM_LEGACY):
                som_idx = i
                break
        if som_idx == -1:
            buf.clear()
            break
        if som_idx > 0:
            del buf[:som_idx]

        if len(buf) < 6:
            break

        som = buf[0]
        is_legacy = (som == SOM_LEGACY)
        eom = EOM_LEGACY if is_legacy else EOM_NEW

        header = buf[1] | (buf[2] << 8)
        size = header & 0x03FF  # Includes msgId + payload + 2-byte CRC
        is_response = bool(header & 0x1000)

        if size < 3 or size > 1023:
            del buf[0]
            continue

        total_len = 3 + size + 1  # SOM(1) + header(2) + body(size) + EOM(1)
        if len(buf) < total_len:
            break

        if buf[total_len - 1] != eom:
            del buf[0]
            continue

        msg_id = buf[3]
        payload = bytes(buf[4:3 + size - 2])  # Exclude 2-byte CRC16 at end of body

        if verify_crc:
            expected_crc = crc16_ccitt(bytes([msg_id]) + payload)
            actual_crc = struct.unpack_from('<H', buf, 3 + size - 2)[0]
            if actual_crc != expected_crc:
                del buf[0]
                continue

        del buf[:total_len]
        frames.append((msg_id, payload, is_legacy, is_response))

    return frames


def extract_frames(buf: bytearray, verify_crc: bool = False) -> list[tuple[int, bytes, bool]]:
    """Extracts complete Galaxy Buds frames returning 3-tuples (msg_id, payload, is_legacy)."""
    return [(msg_id, payload, is_legacy) for (msg_id, payload, is_legacy, _) in extract_frames_ex(buf, verify_crc=verify_crc)]


def send_all_nonblocking(sock, data: bytes, timeout: float = 2.0) -> None:
    """Transmits all bytes over a non-blocking socket using select.select()."""
    if not data:
        return
    view = memoryview(data)
    total = len(view)
    sent = 0
    deadline = time.monotonic() + timeout
    while sent < total:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('Timed out writing to RFCOMM socket')
        _, writable, _ = select.select([], [sock], [], remaining)
        if not writable:
            raise TimeoutError('Timed out waiting for RFCOMM socket writability')
        try:
            n = sock.send(view[sent:])
        except BlockingIOError:
            continue
        if n == 0:
            raise ConnectionResetError('RFCOMM socket closed during write')
        sent += n


class BudsStateTracker:
    """Tracks battery & control readbacks plus optimistic pending command ACKs."""

    def __init__(self):
        self.last_battery = None
        self.controls = {
            'noiseControl': None,
            'equalizer': None,
            'touchpadLock': None,
            'findMyEarbuds': {'active': False, 'target': 'both'},
        }
        self.has_controls = False
        self.pending_acks = {}

    def controls_snapshot(self):
        return {
            'noiseControl': self.controls['noiseControl'],
            'equalizer': self.controls['equalizer'],
            'touchpadLock': self.controls['touchpadLock'],
            'findMyEarbuds': dict(self.controls['findMyEarbuds']),
        }

    def record_optimistic_updates(self, updates, cmd_id, cmd_name):
        pre_command_controls = {}
        for _, field, _ in updates:
            if field not in pre_command_controls:
                prev_val = self.controls.get(field)
                pre_command_controls[field] = dict(prev_val) if isinstance(prev_val, dict) else prev_val

        for msg_id, field, optimistic in updates:
            prev_val = pre_command_controls[field]
            self.pending_acks[msg_id] = {
                'field': field,
                'previous': dict(prev_val) if isinstance(prev_val, dict) else prev_val,
                'optimistic': dict(optimistic) if isinstance(optimistic, dict) else optimistic,
                'cmd_id': cmd_id,
                'cmd': cmd_name,
            }
            self.controls[field] = dict(optimistic) if isinstance(optimistic, dict) else optimistic
            self.has_controls = True

    def apply_incoming_frame(self, msg_id, payload, is_legacy=False, is_response=False):
        emitted = []
        ctrl = parse_control_payload(msg_id, payload, is_legacy=is_legacy, is_response=is_response)

        if ctrl is not None and '_ack' in ctrl:
            ack = ctrl['_ack']
            pending = self.pending_acks.pop(ack['msgId'], None)
            if not ack['ok'] and pending is not None:
                field = pending['field']
                if self.controls.get(field) == pending['optimistic']:
                    self.controls[field] = pending['previous']
                    emitted.append({'budsControls': self.controls_snapshot()})
                emitted.append({
                    'cmdAck': True,
                    'id': pending.get('cmd_id'),
                    'cmd': pending.get('cmd'),
                    'ok': False,
                    'error': f"Device rejected command (code {ack['code']})",
                })
            return emitted, False

        status = None if is_response else parse_status_payload(msg_id, payload, is_legacy=is_legacy)

        controls_changed = False
        if ctrl:
            for key, val in ctrl.items():
                val_copy = dict(val) if isinstance(val, dict) else val
                if self.controls.get(key) != val_copy:
                    self.controls[key] = val_copy
                    controls_changed = True
                self.has_controls = True

        battery_changed = False
        if status is not None and status != self.last_battery:
            self.last_battery = status
            battery_changed = True

        if battery_changed or controls_changed:
            if self.last_battery is not None:
                out = dict(self.last_battery)
                if self.has_controls:
                    out['budsControls'] = self.controls_snapshot()
                emitted.append(out)
            elif controls_changed:
                emitted.append({'budsControls': self.controls_snapshot()})

        return emitted, (status is not None)


def prepare_command(cmd_obj, already_ringing: bool = False):
    """Validates a JSON command dict and returns (frames, pending_updates)."""
    if not isinstance(cmd_obj, dict):
        raise ValueError('Command must be a JSON object')

    cmd = cmd_obj.get('cmd')
    if not isinstance(cmd, str) or not cmd:
        raise ValueError('Missing or invalid "cmd" field')

    if cmd == 'set_noise_control':
        mode = cmd_obj.get('mode')
        frames = [build_noise_control_frame(mode)]
        return frames, [(MSG_SET_NOISE_CONTROLS, 'noiseControl', mode)]

    if cmd == 'set_equalizer':
        preset = cmd_obj.get('preset')
        frames = [build_equalizer_frame(preset)]
        return frames, [(MSG_EQUALIZER, 'equalizer', preset)]

    if cmd == 'set_touchpad_lock':
        locked = cmd_obj.get('locked')
        frames = [build_touchpad_lock_frame(locked)]
        return frames, [(MSG_LOCK_TOUCHPAD, 'touchpadLock', locked)]

    if cmd == 'find_earbuds':
        action = cmd_obj.get('action')
        target = cmd_obj.get('target', 'both')
        frames = build_find_earbuds_frames(action, target, already_ringing=already_ringing)
        opt = {
            'active': (action == 'start'),
            'target': target if action == 'start' else 'both',
        }
        if action == 'start':
            updates = []
            if not already_ringing:
                updates.append((MSG_FIND_MY_EARBUDS_START, 'findMyEarbuds', opt))
            updates.append((MSG_MUTE_EARBUD, 'findMyEarbuds', opt))
            return frames, updates
        return frames, [
            (MSG_MUTE_EARBUD, 'findMyEarbuds', opt),
            (MSG_FIND_MY_EARBUDS_STOP, 'findMyEarbuds', opt),
        ]

    raise ValueError(f'Unsupported command: {cmd}')


def _read_stdin_lines(stdin_buf: bytearray):
    """Reads available raw bytes from sys.stdin fd without TextIOWrapper buffering."""
    chunk = os.read(sys.stdin.fileno(), 4096)
    if chunk == b'':
        lines = []
        if stdin_buf:
            tail = bytes(stdin_buf).decode('utf-8', errors='replace').strip()
            stdin_buf.clear()
            if tail:
                lines.append(tail)
        return lines, True

    stdin_buf.extend(chunk)
    lines = []
    while True:
        nl_idx = stdin_buf.find(b'\n')
        if nl_idx == -1:
            break
        raw_line = bytes(stdin_buf[:nl_idx])
        del stdin_buf[:nl_idx + 1]
        lines.append(raw_line.decode('utf-8', errors='replace').strip())
    return lines, False


def _dispatch_stdin_line(line: str, connected_sock, tracker: BudsStateTracker):
    """Parses and executes one stdin JSON command line. Returns (ok_socket: bool)."""
    if not line:
        return True

    try:
        cmd_obj = json.loads(line)
    except json.JSONDecodeError as exc:
        emit({'cmdAck': True, 'id': None, 'cmd': None, 'ok': False, 'error': f'Invalid JSON: {exc}'})
        return True

    cmd_id = cmd_obj.get('id') if isinstance(cmd_obj, dict) else None
    cmd_name = cmd_obj.get('cmd') if isinstance(cmd_obj, dict) else None

    try:
        already_ringing = bool(tracker.controls['findMyEarbuds'].get('active'))
        frames, updates = prepare_command(cmd_obj, already_ringing=already_ringing)
    except ValueError as exc:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': str(exc)})
        return True

    if connected_sock is None:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': 'Not connected to Galaxy Buds'})
        return True

    try:
        for frame in frames:
            send_all_nonblocking(connected_sock, frame)
    except OSError as exc:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': f'RFCOMM send failed: {exc}'})
        return False

    tracker.record_optimistic_updates(updates, cmd_id, cmd_name)

    emit({'budsControls': tracker.controls_snapshot()})
    emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': True, 'error': None})
    return True


def is_bluez_device_connected(mac: str, bluez_path: str | None = None) -> bool | None:
    """
    Read-only BlueZ D-Bus check via busctl so we NEVER open an L2CAP/RFCOMM
    socket to a disconnected device (which would force the kernel to page and
    reconnect the earbuds).

    Returns True if Connected=true, False if Connected=false or unknown device,
    or None if busctl is unavailable.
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


def _connect_rfcomm(mac, channel, explicit_uuids=None, bluez_path=None):
    # Never initiate L2CAP SDP or RFCOMM connect() unless BlueZ confirms the
    # earbuds are currently connected — otherwise Linux Bluetooth pages the
    # buds over the air and forcibly reconnects them (even stealing them from
    # another device).
    if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
        return None, None

    if channel is None:
        channel = find_buds_channel(mac, explicit_uuids)

    if channel is None:
        # Re-check Connected before attempting a single default channel fallback
        if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
            return None, None
        channels_to_try = [FALLBACK_CHANNELS[0]]
    else:
        channels_to_try = [channel]

    for ch in channels_to_try:
        if not _running:
            break
        if is_bluez_device_connected(mac, bluez_path=bluez_path) is False:
            return None, None
        sock = None
        try:
            sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
            sock.settimeout(5.0)
            sock.connect((mac, ch))
            sock.setblocking(False)
            return sock, ch
        except OSError:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    return None, None


def _wait_with_stdin(duration: float, watch_stdin: bool, stdin_buf: bytearray, tracker: BudsStateTracker) -> bool:
    """Waits up to duration seconds, servicing stdin commands/EOF if watch_stdin is enabled. Returns False on EOF."""
    deadline = time.monotonic() + duration
    while _running:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return True
        if not watch_stdin:
            time.sleep(min(0.25, remaining))
            continue
        r_in, _, _ = select.select([sys.stdin], [], [], min(0.25, remaining))
        if r_in:
            lines, eof = _read_stdin_lines(stdin_buf)
            for line in lines:
                _dispatch_stdin_line(line, None, tracker)
            if eof:
                return False
    return True


def run_cmd(mac: str, cmd_json: str, explicit_uuids=None, ack_timeout: float = 2.0, bluez_path=None) -> int:
    """One-shot CLI command mode (--cmd): connects RFCOMM, sends frame, awaits brief ack/status."""
    try:
        cmd_obj = json.loads(cmd_json)
    except json.JSONDecodeError as exc:
        emit({'cmdAck': True, 'id': None, 'cmd': None, 'ok': False, 'error': f'Invalid JSON: {exc}'})
        return 1

    cmd_id = cmd_obj.get('id') if isinstance(cmd_obj, dict) else None
    cmd_name = cmd_obj.get('cmd') if isinstance(cmd_obj, dict) else None

    try:
        frames, updates = prepare_command(cmd_obj, already_ringing=False)
    except ValueError as exc:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': str(exc)})
        return 1

    connected_sock, _ = _connect_rfcomm(mac, None, explicit_uuids, bluez_path=bluez_path)
    if connected_sock is None:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': 'Failed to connect RFCOMM'})
        return 1

    expected_ack_ids = {msg_id for (msg_id, _, _) in updates}
    tracker = BudsStateTracker()
    buf = bytearray()

    try:
        for frame in frames:
            send_all_nonblocking(connected_sock, frame)

        tracker.record_optimistic_updates(updates, cmd_id, cmd_name)

        deadline = time.monotonic() + ack_timeout
        acked_ids = set()
        while _running:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            readable, _, _ = select.select([connected_sock], [], [], remaining)
            if not readable:
                break
            try:
                chunk = connected_sock.recv(1024)
            except BlockingIOError:
                continue
            if not chunk:
                break
            buf.extend(chunk)
            for msg_id, payload, is_legacy, is_response in extract_frames_ex(buf):
                if is_response and msg_id in expected_ack_ids:
                    acked_ids.add(msg_id)
                emitted_list, _ = tracker.apply_incoming_frame(
                    msg_id, payload, is_legacy=is_legacy, is_response=is_response
                )
                for item in emitted_list:
                    if item.get('cmdAck') and not item.get('ok'):
                        emit(item)
                        return 1
            if expected_ack_ids and expected_ack_ids.issubset(acked_ids):
                break

        emit({'budsControls': tracker.controls_snapshot()})
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': True, 'error': None})
        return 0
    except OSError as exc:
        emit({'cmdAck': True, 'id': cmd_id, 'cmd': cmd_name, 'ok': False, 'error': f'RFCOMM error: {exc}'})
        return 1
    finally:
        try:
            connected_sock.close()
        except OSError:
            pass


def run_monitor(mac, one_shot=False, explicit_uuids=None, watch_stdin=False, bluez_path=None):
    tracker = BudsStateTracker()
    stdin_buf = bytearray()

    if not _running:
        return 0

    if watch_stdin:
        r_in, _, _ = select.select([sys.stdin], [], [], 0)
        if r_in:
            lines, eof = _read_stdin_lines(stdin_buf)
            for line in lines:
                _dispatch_stdin_line(line, None, tracker)
            if eof:
                return 0

    connected_sock, _ = _connect_rfcomm(mac, None, explicit_uuids, bluez_path=bluez_path)
    if connected_sock is None:
        if one_shot:
            return 1
        emit({'probeDone': True})
        # Do NOT retry RFCOMM connect in a loop — that would actively page
        # and auto-reconnect disconnected earbuds. Exit cleanly; AudioDeviceMonitor
        # will launch a new helper only when BlueZ reports a new connection.
        return 0

    buf = bytearray()
    got_first = False
    first_deadline = time.monotonic() + 6.0

    try:
        watch_list = [connected_sock, sys.stdin] if watch_stdin else [connected_sock]
        while _running:
            readable, _, _ = select.select(watch_list, [], [], 1.0)
            if watch_stdin and sys.stdin in readable:
                lines, eof = _read_stdin_lines(stdin_buf)
                for line in lines:
                    if not _dispatch_stdin_line(line, connected_sock, tracker):
                        raise ConnectionResetError('RFCOMM write failed')
                if eof:
                    return 0
            if connected_sock not in readable:
                if one_shot and time.monotonic() > first_deadline:
                    return 0 if got_first else 1
                continue

            try:
                chunk = connected_sock.recv(1024)
            except BlockingIOError:
                continue
            if not chunk:
                # RFCOMM peer disconnected (manual disconnect, case closed, or
                # switched to another device). Never reconnect on our own.
                break

            buf.extend(chunk)
            for msg_id, payload, is_legacy, is_response in extract_frames_ex(buf):
                emitted_list, got_battery = tracker.apply_incoming_frame(
                    msg_id, payload, is_legacy=is_legacy, is_response=is_response
                )
                if got_battery:
                    got_first = True
                for item in emitted_list:
                    emit(item)
                if got_battery and one_shot:
                    return 0
    except OSError:
        pass
    finally:
        tracker.pending_acks.clear()
        try:
            connected_sock.close()
        except OSError:
            pass

    if one_shot:
        return 0 if got_first else 1
    return 0


def main(argv=None):
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 1:
        sys.stderr.write(
            'Usage: galaxyBudsHelper.py <MAC> [--once] [--watch-stdin] [--bluez-path <path>] [--cmd <json>] [uuid1,uuid2,...]\n'
        )
        return 2

    mac = args[0].upper()
    one_shot = False
    watch_stdin = False
    cmd_json = None
    bluez_path = None
    remaining = []

    i = 1
    while i < len(args):
        arg = args[i]
        if arg == '--once':
            one_shot = True
        elif arg == '--watch-stdin':
            watch_stdin = True
        elif arg == '--bluez-path':
            if i + 1 >= len(args):
                sys.stderr.write('--bluez-path requires a D-Bus object path\n')
                return 2
            bluez_path = args[i + 1]
            i += 1
        elif arg.startswith('--bluez-path='):
            bluez_path = arg[len('--bluez-path='):]
        elif arg == '--cmd':
            if i + 1 >= len(args):
                sys.stderr.write('--cmd requires a JSON argument\n')
                return 2
            cmd_json = args[i + 1]
            i += 1
        elif arg.startswith('--cmd='):
            cmd_json = arg[len('--cmd='):]
        else:
            remaining.append(arg)
        i += 1

    explicit_uuids = None
    for arg in remaining:
        if not arg.startswith('--') and '-' in arg:
            explicit_uuids = [u.strip().lower() for u in arg.split(',') if u.strip()]

    if cmd_json is not None:
        return run_cmd(mac, cmd_json, explicit_uuids=explicit_uuids, bluez_path=bluez_path)

    return run_monitor(
        mac,
        one_shot=one_shot,
        explicit_uuids=explicit_uuids,
        watch_stdin=watch_stdin,
        bluez_path=bluez_path,
    )


if __name__ == '__main__':
    sys.exit(main())
