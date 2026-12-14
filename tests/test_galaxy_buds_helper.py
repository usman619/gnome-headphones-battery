#!/usr/bin/env python3
"""Unit and mocked-RFCOMM protocol tests for lib/galaxyBudsHelper.py."""

import io
import json
import os
import socket
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

LIB_DIR = Path(__file__).resolve().parent.parent / 'lib'
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

import galaxyBudsHelper as gbh  # noqa: E402


def make_61_payload(
    revision=5,
    left=80,
    right=85,
    placement=0x11,
    case=60,
    eq=None,
    touchpad_lock=None,
    noise_control=None,
    length=None,
):
    min_len = 7
    if noise_control is not None:
        min_len = max(min_len, 26)
    elif touchpad_lock is not None:
        min_len = max(min_len, 13)
    elif eq is not None:
        min_len = max(min_len, 12)
    elif case is not None:
        min_len = max(min_len, 8)
    size = length if length is not None else min_len
    buf = bytearray(size)
    if size > 0:
        buf[0] = revision
    if size > 2:
        buf[2] = left
    if size > 3:
        buf[3] = right
    if size > 6:
        buf[6] = placement
    if size > 7 and case is not None:
        buf[7] = case
    if size > 11 and eq is not None:
        buf[11] = eq
    if size > 12 and touchpad_lock is not None:
        buf[12] = touchpad_lock
    if size > 25 and noise_control is not None:
        buf[25] = noise_control
    return bytes(buf)


class FakeRfcommSocket:
    """In-memory RFCOMM socket mock supporting non-blocking recv/send via socketpair or queues."""

    def __init__(self, rx_frames=None, send_chunk_size=None, raise_blocking_once=False):
        self.rx_chunks = list(rx_frames or [])
        self.tx_data = bytearray()
        self.send_chunk_size = send_chunk_size
        self.raise_blocking_once = raise_blocking_once
        self._did_block = False
        self.closed = False
        self.blocking = True
        self.timeout = None
        self.connected_addr = None

    def fileno(self):
        return 999

    def settimeout(self, t):
        self.timeout = t

    def setblocking(self, flag):
        self.blocking = flag

    def connect(self, addr):
        self.connected_addr = addr

    def send(self, data):
        if self.raise_blocking_once and not self._did_block:
            self._did_block = True
            raise BlockingIOError('Simulated EAGAIN')
        view = bytes(data)
        if self.send_chunk_size is not None and len(view) > self.send_chunk_size:
            view = view[:self.send_chunk_size]
        self.tx_data.extend(view)
        return len(view)

    def recv(self, bufsize):
        if not self.rx_chunks:
            raise BlockingIOError('No data available')
        chunk = self.rx_chunks.pop(0)
        if len(chunk) > bufsize:
            self.rx_chunks.insert(0, chunk[bufsize:])
            return chunk[:bufsize]
        return chunk

    def close(self):
        self.closed = True


class TestFramingAndCrc(unittest.TestCase):
    def test_crc16_ccitt_known_vectors(self):
        self.assertEqual(gbh.crc16_ccitt(b''), 0x0000)
        self.assertEqual(gbh.crc16_ccitt(b'123456789'), 0x31C3)
        self.assertEqual(gbh.crc16_ccitt(b'\x78\x01'), 0x91D1)
        # Single-byte determinism check against manual polynomial step
        self.assertEqual(gbh.crc16_ccitt(b'\x01'), 0x1021)

    def test_build_and_extract_roundtrip_new_and_legacy(self):
        frame_new = gbh.build_frame(gbh.MSG_SET_NOISE_CONTROLS, b'\x01')
        self.assertEqual(frame_new[0], gbh.SOM_NEW)
        self.assertEqual(frame_new[-1], gbh.EOM_NEW)

        frame_leg = gbh.build_frame(gbh.MSG_EQUALIZER, b'\x03', is_legacy=True, is_response=True)
        self.assertEqual(frame_leg[0], gbh.SOM_LEGACY)
        self.assertEqual(frame_leg[-1], gbh.EOM_LEGACY)

        buf = bytearray(frame_new + frame_leg)
        frames_3 = gbh.extract_frames(bytearray(buf), verify_crc=True)
        self.assertEqual(
            frames_3,
            [
                (gbh.MSG_SET_NOISE_CONTROLS, b'\x01', False),
                (gbh.MSG_EQUALIZER, b'\x03', True),
            ],
        )

        frames_4 = gbh.extract_frames_ex(buf, verify_crc=True)
        self.assertEqual(
            frames_4,
            [
                (gbh.MSG_SET_NOISE_CONTROLS, b'\x01', False, False),
                (gbh.MSG_EQUALIZER, b'\x03', True, True),
            ],
        )
        self.assertEqual(len(buf), 0)

    def test_build_frame_bounds(self):
        # Empty payload -> body_len == 3
        min_frame = gbh.build_frame(gbh.MSG_FIND_MY_EARBUDS_START, b'')
        self.assertEqual(len(min_frame), 7)
        # Max payload == 1020 -> body_len == 1023
        max_payload = b'\xAA' * 1020
        max_frame = gbh.build_frame(0x61, max_payload)
        extracted = gbh.extract_frames_ex(bytearray(max_frame), verify_crc=True)
        self.assertEqual(extracted, [(0x61, max_payload, False, False)])

        with self.assertRaises(ValueError):
            gbh.build_frame(0x61, b'\xAA' * 1021)
        with self.assertRaises(ValueError):
            gbh.build_frame(-1, b'')
        with self.assertRaises(ValueError):
            gbh.build_frame(256, b'')

    def test_corrupted_crc_rejection_and_resync(self):
        bad = bytearray(gbh.build_frame(gbh.MSG_SET_NOISE_CONTROLS, b'\x01'))
        bad[-2] ^= 0xFF  # Corrupt CRC high byte
        good = gbh.build_frame(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x02')

        # verify_crc=False still extracts both
        buf_noverify = bytearray(b'\x11\x22' + bad + good)
        self.assertEqual(len(gbh.extract_frames(buf_noverify, verify_crc=False)), 2)

        # verify_crc=True rejects corrupted frame and resyncs to valid frame
        buf_verify = bytearray(b'\x11\x22' + bad + good)
        extracted = gbh.extract_frames_ex(buf_verify, verify_crc=True)
        self.assertEqual(extracted, [(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x02', False, False)])
        self.assertEqual(len(buf_verify), 0)

    def test_partial_chunk_buffering(self):
        frame = gbh.build_frame(gbh.MSG_LOCK_TOUCHPAD, b'\x01')
        buf = bytearray(frame[:3])
        self.assertEqual(gbh.extract_frames_ex(buf, verify_crc=True), [])
        buf.extend(frame[3:])
        self.assertEqual(
            gbh.extract_frames_ex(buf, verify_crc=True),
            [(gbh.MSG_LOCK_TOUCHPAD, b'\x01', False, False)],
        )


class TestControlFrameEncoders(unittest.TestCase):
    def test_noise_control_frames(self):
        for mode, expected_byte in [('off', 0x00), ('anc', 0x01), ('ambient', 0x02)]:
            frame = gbh.build_noise_control_frame(mode)
            frames = gbh.extract_frames_ex(bytearray(frame), verify_crc=True)
            self.assertEqual(frames, [(gbh.MSG_SET_NOISE_CONTROLS, bytes([expected_byte]), False, False)])

        with self.assertRaises(ValueError):
            gbh.build_noise_control_frame('invalid')

    def test_equalizer_frames(self):
        expected = [
            ('normal', 0x00),
            ('bass_boost', 0x01),
            ('soft', 0x02),
            ('dynamic', 0x03),
            ('clear', 0x04),
            ('treble_boost', 0x05),
        ]
        for preset, expected_byte in expected:
            frame = gbh.build_equalizer_frame(preset)
            frames = gbh.extract_frames_ex(bytearray(frame), verify_crc=True)
            self.assertEqual(frames, [(gbh.MSG_EQUALIZER, bytes([expected_byte]), False, False)])

        with self.assertRaises(ValueError):
            gbh.build_equalizer_frame('jazz')

    def test_touchpad_lock_frames(self):
        for locked, expected_byte in [(True, 0x01), (False, 0x00)]:
            frame = gbh.build_touchpad_lock_frame(locked)
            frames = gbh.extract_frames_ex(bytearray(frame), verify_crc=True)
            self.assertEqual(frames, [(gbh.MSG_LOCK_TOUCHPAD, bytes([expected_byte]), False, False)])

        with self.assertRaises(ValueError):
            gbh.build_touchpad_lock_frame(1)
        with self.assertRaises(ValueError):
            gbh.build_touchpad_lock_frame('true')

    def test_find_my_earbuds_frames(self):
        cases = [
            ('left', False, [(gbh.MSG_FIND_MY_EARBUDS_START, b''), (gbh.MSG_MUTE_EARBUD, b'\x00\x01')]),
            ('right', False, [(gbh.MSG_FIND_MY_EARBUDS_START, b''), (gbh.MSG_MUTE_EARBUD, b'\x01\x00')]),
            ('both', False, [(gbh.MSG_FIND_MY_EARBUDS_START, b''), (gbh.MSG_MUTE_EARBUD, b'\x00\x00')]),
            ('right', True, [(gbh.MSG_MUTE_EARBUD, b'\x01\x00')]),
        ]
        for target, already_ringing, expected in cases:
            frames = gbh.build_find_earbuds_frames('start', target, already_ringing=already_ringing)
            buf = bytearray(b''.join(frames))
            decoded = [(m, p) for (m, p, _, _) in gbh.extract_frames_ex(buf, verify_crc=True)]
            self.assertEqual(decoded, expected)

        stop_frames = gbh.build_find_earbuds_frames('stop', 'both')
        decoded_stop = [
            (m, p)
            for (m, p, _, _) in gbh.extract_frames_ex(bytearray(b''.join(stop_frames)), verify_crc=True)
        ]
        self.assertEqual(
            decoded_stop,
            [(gbh.MSG_MUTE_EARBUD, b'\x00\x00'), (gbh.MSG_FIND_MY_EARBUDS_STOP, b'')],
        )


class TestStatusAndControlParsing(unittest.TestCase):
    def test_parse_status_payload_0x60_and_0x61(self):
        # 0x60 with one bud in open case (placement 0x31 -> left in-case, right wearing)
        p60 = bytes([0, 75, 90, 0, 0, 0x31, 45])
        res60 = gbh.parse_status_payload(gbh.MSG_STATUS_UPDATED, p60)
        self.assertEqual(
            res60,
            {
                'left': 75,
                'right': 90,
                'case': 45,
                'leftPlacement': 'in-case',
                'rightPlacement': 'wearing',
                'leftCharging': True,
                'rightCharging': False,
            },
        )

        # 0x61 with both buds wearing -> case should be None even if raw byte present
        p61 = make_61_payload(revision=5, left=80, right=85, placement=0x11, case=60)
        res61 = gbh.parse_status_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p61)
        self.assertEqual(res61['left'], 80)
        self.assertEqual(res61['right'], 85)
        self.assertIsNone(res61['case'])

        # Short or all-disconnected payload -> None
        self.assertIsNone(gbh.parse_status_payload(gbh.MSG_STATUS_UPDATED, b'\x00\x01'))
        self.assertIsNone(gbh.parse_status_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, b'\x01\x02'))
        self.assertIsNone(
            gbh.parse_status_payload(gbh.MSG_STATUS_UPDATED, bytes([0, 0, 0, 0, 0, 0x00]))
        )

    def test_parse_control_payload_0x61_revisions_and_guards(self):
        # rev 0 -> omitted
        p_rev0 = make_61_payload(revision=0, eq=3, touchpad_lock=1, noise_control=1)
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p_rev0))

        # rev 1 -> eq + touchpadLock, no noiseControl even if byte 25 is present
        p_rev1 = make_61_payload(revision=1, eq=3, touchpad_lock=1, noise_control=1)
        self.assertEqual(
            gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p_rev1),
            {'equalizer': 'dynamic', 'touchpadLock': True},
        )

        # rev 5 -> eq + touchpadLock + noiseControl
        p_rev5 = make_61_payload(revision=5, eq=5, touchpad_lock=0, noise_control=2)
        self.assertEqual(
            gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p_rev5),
            {'equalizer': 'treble_boost', 'touchpadLock': False, 'noiseControl': 'ambient'},
        )

        # Invalid enum bytes rejected cleanly
        p_bad_enum = make_61_payload(revision=5, eq=99, touchpad_lock=2, noise_control=7)
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p_bad_enum))

        # Legacy 0x61 ignored for extended controls
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, p_rev5, is_legacy=True))

        # Short 0x61 never raises IndexError
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, b''))
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_EXTENDED_STATUS_UPDATED, b'\x05\x00\x50'))

    def test_parse_control_payload_0x77_0xA1_and_acks(self):
        self.assertEqual(
            gbh.parse_control_payload(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x01'),
            {'noiseControl': 'anc'},
        )
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x09'))
        self.assertIsNone(gbh.parse_control_payload(gbh.MSG_NOISE_CONTROLS_UPDATE, b''))

        # Unsolicited 0xA1 stops ringing
        self.assertEqual(
            gbh.parse_control_payload(gbh.MSG_FIND_MY_EARBUDS_STOP, b'', is_response=False),
            {'findMyEarbuds': {'active': False, 'target': 'both'}},
        )

        # Response ACKs never overwrite mode/preset/lock with 0x00 meanings
        for msg_id in (
            gbh.MSG_SET_NOISE_CONTROLS,
            gbh.MSG_EQUALIZER,
            gbh.MSG_LOCK_TOUCHPAD,
            gbh.MSG_FIND_MY_EARBUDS_START,
            gbh.MSG_FIND_MY_EARBUDS_STOP,
            gbh.MSG_MUTE_EARBUD,
        ):
            ack_ok = gbh.parse_control_payload(msg_id, b'\x00', is_response=True)
            self.assertEqual(ack_ok, {'_ack': {'msgId': msg_id, 'ok': True, 'code': 0}})
            self.assertNotIn('noiseControl', ack_ok)
            self.assertNotIn('equalizer', ack_ok)
            self.assertNotIn('touchpadLock', ack_ok)

            ack_fail = gbh.parse_control_payload(msg_id, b'\x02', is_response=True)
            self.assertEqual(ack_fail, {'_ack': {'msgId': msg_id, 'ok': False, 'code': 2}})


class TestNonBlockingSendAndMockedRfcomm(unittest.TestCase):
    def test_send_all_nonblocking_partial_and_eagain(self):
        sock = FakeRfcommSocket(send_chunk_size=3, raise_blocking_once=True)
        payload = b'0123456789abcdef'

        with mock.patch.object(gbh.select, 'select', return_value=([], [sock], [])):
            gbh.send_all_nonblocking(sock, payload, timeout=1.0)

        self.assertEqual(bytes(sock.tx_data), payload)

    def test_send_all_nonblocking_timeout(self):
        sock = FakeRfcommSocket()
        with mock.patch.object(gbh.select, 'select', return_value=([], [], [])):
            with self.assertRaises(TimeoutError):
                gbh.send_all_nonblocking(sock, b'abc', timeout=0.05)

    def test_watch_stdin_bidirectional_session_and_ack_rollback(self):
        # Initial 0x61 frame from Buds: 80% L, 85% R, eq=normal, lock=False, anc=off
        p61 = make_61_payload(revision=5, left=80, right=85, placement=0x11, eq=0, touchpad_lock=0, noise_control=0)
        initial_frame = gbh.build_frame(gbh.MSG_EXTENDED_STATUS_UPDATED, p61)

        # Follow-up ACK frames:
        # 1) 0x78 OK (0x00) -> must NOT revert 'anc' back to 'off'!
        ack_78_ok = gbh.build_frame(gbh.MSG_SET_NOISE_CONTROLS, b'\x00', is_response=True)
        # 2) 0x86 OK (0x00)
        ack_86_ok = gbh.build_frame(gbh.MSG_EQUALIZER, b'\x00', is_response=True)
        # 3) 0x90 FAIL (0x01) -> must roll back touchpadLock to False and emit error cmdAck
        ack_90_fail = gbh.build_frame(gbh.MSG_LOCK_TOUCHPAD, b'\x01', is_response=True)
        # 4) Unsolicited 0xA1 -> stops findMyEarbuds
        unsolicited_stop = gbh.build_frame(gbh.MSG_FIND_MY_EARBUDS_STOP, b'', is_response=False)

        rfcomm_sock = FakeRfcommSocket(
            rx_frames=[initial_frame, ack_78_ok, ack_86_ok, ack_90_fail, unsolicited_stop]
        )

        # Use a real OS pipe for stdin so os.read(sys.stdin.fileno(), 4096) & select() run genuinely
        r_fd, w_fd = os.pipe()
        stdin_reader = os.fdopen(r_fd, 'r', encoding='utf-8', closefd=True)
        stdout_buf = io.StringIO()

        commands = [
            {'id': '1', 'cmd': 'set_noise_control', 'mode': 'anc'},
            {'id': '2', 'cmd': 'set_equalizer', 'preset': 'dynamic'},
            {'id': '3', 'cmd': 'set_touchpad_lock', 'locked': True},
            {'id': '4', 'cmd': 'find_earbuds', 'action': 'start', 'target': 'left'},
            {'id': '5', 'cmd': 'bad_cmd'},
        ]
        all_cmd_bytes = (''.join(json.dumps(c) + '\n' for c in commands)).encode('utf-8')
        state = {'stage': 0, 'w_fd': w_fd}

        # Stage 0: deliver initial 0x61 frame (rfcomm_sock has 5 rx_frames; after 1st is consumed, len==4).
        # Stage 1: write partial first half + second half of commands to stdin pipe.
        # Stage 2: deliver remaining 4 rx frames (ACKs + NACK + unsolicited 0xA1).
        # Stage 3: close w_fd so daemon sees EOF and exits cleanly.
        real_select = gbh.select.select

        def fake_select(rlist, wlist, xlist, timeout=None):
            if wlist and rfcomm_sock in wlist:
                return ([], [rfcomm_sock], [])

            if rfcomm_sock in rlist:
                if state['stage'] == 0 and len(rfcomm_sock.rx_chunks) == 4:
                    # Initial 0x61 has been consumed; send first part (split mid-line) to stdin
                    split_at = 17
                    os.write(state['w_fd'], all_cmd_bytes[:split_at])
                    os.write(state['w_fd'], all_cmd_bytes[split_at:])
                    state['stage'] = 1

            r_out = []
            if rfcomm_sock in rlist:
                if state['stage'] == 0 and len(rfcomm_sock.rx_chunks) == 5:
                    r_out.append(rfcomm_sock)
                elif state['stage'] >= 1 and rfcomm_sock.rx_chunks and len(rfcomm_sock.tx_data) > 0:
                    r_out.append(rfcomm_sock)

            real_r = [obj for obj in rlist if obj is not rfcomm_sock]
            if real_r:
                if state['stage'] == 1 and not rfcomm_sock.rx_chunks and state['w_fd'] is not None:
                    os.close(state['w_fd'])
                    state['w_fd'] = None
                    state['stage'] = 2
                rr, _, _ = real_select(real_r, [], [], 0.01 if r_out else min(timeout or 0.05, 0.05))
                r_out.extend(rr)
            return (r_out, [], [])

        def fake_socket_ctor(*_args, **_kwargs):
            return rfcomm_sock

        try:
            with (
                mock.patch.object(gbh, 'is_bluez_device_connected', return_value=True),
                mock.patch.object(gbh, 'find_buds_channel', return_value=27),
                mock.patch.object(gbh.socket, 'socket', side_effect=fake_socket_ctor),
                mock.patch.object(gbh.select, 'select', side_effect=fake_select),
                mock.patch.object(sys, 'stdin', stdin_reader),
                mock.patch.object(sys, 'stdout', stdout_buf),
            ):
                gbh._running = True
                rc = gbh.run_monitor('C8:BD:4D:F1:6C:49', watch_stdin=True)
        finally:
            if state['w_fd'] is not None:
                os.close(state['w_fd'])
            stdin_reader.close()

        self.assertEqual(rc, 0)
        self.assertTrue(rfcomm_sock.closed)

        # Verify transmitted RFCOMM frames
        tx_frames = gbh.extract_frames_ex(bytearray(rfcomm_sock.tx_data), verify_crc=True)
        self.assertEqual(
            [(m, p) for (m, p, _, _) in tx_frames],
            [
                (gbh.MSG_SET_NOISE_CONTROLS, b'\x01'),
                (gbh.MSG_EQUALIZER, b'\x03'),
                (gbh.MSG_LOCK_TOUCHPAD, b'\x01'),
                (gbh.MSG_FIND_MY_EARBUDS_START, b''),
                (gbh.MSG_MUTE_EARBUD, b'\x00\x01'),
            ],
        )

        # Verify stdout JSON lines
        emitted = [json.loads(line) for line in stdout_buf.getvalue().strip().splitlines()]
        acks = {item['id']: item for item in emitted if item.get('cmdAck') and item.get('ok')}
        self.assertIn('1', acks)
        self.assertIn('2', acks)
        self.assertIn('3', acks)
        self.assertIn('4', acks)

        # Command 5 failed validation
        bad_acks = [item for item in emitted if item.get('cmdAck') and item.get('id') == '5']
        self.assertEqual(len(bad_acks), 1)
        self.assertFalse(bad_acks[0]['ok'])

        # Command 3 rolled back by 0x90 NACK (code 1)
        rollback_acks = [
            item for item in emitted
            if item.get('cmdAck') and item.get('id') == '3' and item.get('ok') is False
        ]
        self.assertEqual(len(rollback_acks), 1)

        # Final budsControls reflects: noiseControl='anc' (0x78 0x00 ACK did NOT overwrite!),
        # equalizer='dynamic', touchpadLock=False (rolled back!), findMyEarbuds active=False (unsolicited 0xA1!)
        control_events = [item['budsControls'] for item in emitted if 'budsControls' in item]
        final_controls = control_events[-1]
        self.assertEqual(final_controls['noiseControl'], 'anc')
        self.assertEqual(final_controls['equalizer'], 'dynamic')
        self.assertFalse(final_controls['touchpadLock'])
        self.assertFalse(final_controls['findMyEarbuds']['active'])

    def test_cli_cmd_flag_does_not_misparse_json_hyphens_as_uuid(self):
        ack_frame = gbh.build_frame(gbh.MSG_SET_NOISE_CONTROLS, b'\x00', is_response=True)
        rfcomm_sock = FakeRfcommSocket(rx_frames=[ack_frame])
        stdout_buf = io.StringIO()

        def fake_select(rlist, wlist, xlist, timeout=None):
            if wlist and rfcomm_sock in wlist:
                return ([], [rfcomm_sock], [])
            if rlist and rfcomm_sock in rlist and rfcomm_sock.rx_chunks:
                return ([rfcomm_sock], [], [])
            return ([], [], [])

        captured_uuids = []

        def fake_find_channel(mac, preferred_uuids=None):
            captured_uuids.append((mac, preferred_uuids))
            return 27

        with (
            mock.patch.object(gbh, 'is_bluez_device_connected', return_value=True),
            mock.patch.object(gbh, 'find_buds_channel', side_effect=fake_find_channel),
            mock.patch.object(gbh.socket, 'socket', return_value=rfcomm_sock),
            mock.patch.object(gbh.select, 'select', side_effect=fake_select),
            mock.patch.object(sys, 'stdout', stdout_buf),
        ):
            rc = gbh.main([
                'c8:bd:4d:f1:6c:49',
                '--cmd',
                '{"id": "req-1", "cmd": "set_noise_control", "mode": "anc"}',
            ])

        self.assertEqual(rc, 0)
        self.assertEqual(captured_uuids, [('C8:BD:4D:F1:6C:49', None)])
        tx_frames = gbh.extract_frames_ex(bytearray(rfcomm_sock.tx_data), verify_crc=True)
        self.assertEqual(tx_frames, [(gbh.MSG_SET_NOISE_CONTROLS, b'\x01', False, False)])
        lines = [json.loads(l) for l in stdout_buf.getvalue().strip().splitlines()]
        self.assertTrue(any(l.get('cmdAck') is True and l.get('id') == 'req-1' and l.get('ok') is True for l in lines))

    def test_cli_cmd_failure_on_nack_or_connect_error(self):
        nack_frame = gbh.build_frame(gbh.MSG_EQUALIZER, b'\x03', is_response=True)
        rfcomm_sock = FakeRfcommSocket(rx_frames=[nack_frame])
        stdout_buf = io.StringIO()

        def fake_select(rlist, wlist, xlist, timeout=None):
            if wlist and rfcomm_sock in wlist:
                return ([], [rfcomm_sock], [])
            if rlist and rfcomm_sock in rlist and rfcomm_sock.rx_chunks:
                return ([rfcomm_sock], [], [])
            return ([], [], [])

        with (
            mock.patch.object(gbh, 'is_bluez_device_connected', return_value=True),
            mock.patch.object(gbh, 'find_buds_channel', return_value=27),
            mock.patch.object(gbh.socket, 'socket', return_value=rfcomm_sock),
            mock.patch.object(gbh.select, 'select', side_effect=fake_select),
            mock.patch.object(sys, 'stdout', stdout_buf),
        ):
            rc = gbh.main([
                'C8:BD:4D:F1:6C:49',
                '--cmd',
                '{"id": "eq-1", "cmd": "set_equalizer", "preset": "clear"}',
            ])

        self.assertEqual(rc, 1)
        lines = [json.loads(l) for l in stdout_buf.getvalue().strip().splitlines()]
        self.assertTrue(any(l.get('cmdAck') is True and l.get('id') == 'eq-1' and l.get('ok') is False for l in lines))

        # Connection failure returns exit 1 with cmdAck ok=False
        stdout_buf2 = io.StringIO()
        with (
            mock.patch.object(gbh, '_connect_rfcomm', return_value=(None, None)),
            mock.patch.object(sys, 'stdout', stdout_buf2),
        ):
            rc2 = gbh.main([
                'C8:BD:4D:F1:6C:49',
                '--cmd',
                '{"id": "eq-2", "cmd": "set_equalizer", "preset": "clear"}',
            ])
        self.assertEqual(rc2, 1)
        ack2 = json.loads(stdout_buf2.getvalue().strip())
        self.assertEqual(ack2['id'], 'eq-2')
        self.assertFalse(ack2['ok'])

    def test_cli_cmd_with_explicit_uuid_argument(self):
        ack_frame = gbh.build_frame(gbh.MSG_LOCK_TOUCHPAD, b'\x00', is_response=True)
        rfcomm_sock = FakeRfcommSocket(rx_frames=[ack_frame])
        stdout_buf = io.StringIO()

        def fake_select(rlist, wlist, xlist, timeout=None):
            if wlist and rfcomm_sock in wlist:
                return ([], [rfcomm_sock], [])
            if rlist and rfcomm_sock in rlist and rfcomm_sock.rx_chunks:
                return ([rfcomm_sock], [], [])
            return ([], [], [])

        captured_uuids = []

        def fake_find_channel(mac, preferred_uuids=None):
            captured_uuids.append((mac, preferred_uuids))
            return 27

        with (
            mock.patch.object(gbh, 'is_bluez_device_connected', return_value=True),
            mock.patch.object(gbh, 'find_buds_channel', side_effect=fake_find_channel),
            mock.patch.object(gbh.socket, 'socket', return_value=rfcomm_sock),
            mock.patch.object(gbh.select, 'select', side_effect=fake_select),
            mock.patch.object(sys, 'stdout', stdout_buf),
        ):
            rc = gbh.main([
                'c8:bd:4d:f1:6c:49',
                '--cmd',
                '{"id": "lock-1", "cmd": "set_touchpad_lock", "locked": true}',
                '2e73a4ad-332d-41fc-90e2-16bef06523f2',
            ])

        self.assertEqual(rc, 0)
        self.assertEqual(
            captured_uuids,
            [('C8:BD:4D:F1:6C:49', ['2e73a4ad-332d-41fc-90e2-16bef06523f2'])],
        )

    def test_watch_stdin_while_disconnected_emits_error_and_exits_on_eof(self):
        r_fd, w_fd = os.pipe()
        stdin_reader = os.fdopen(r_fd, 'r', encoding='utf-8', closefd=True)
        stdout_buf = io.StringIO()

        os.write(w_fd, b'{"id": "off-1", "cmd": "set_noise_control", "mode": "anc"}\n')
        os.close(w_fd)

        try:
            with (
                mock.patch.object(gbh, '_connect_rfcomm', return_value=(None, None)),
                mock.patch.object(sys, 'stdin', stdin_reader),
                mock.patch.object(sys, 'stdout', stdout_buf),
            ):
                gbh._running = True
                rc = gbh.run_monitor('C8:BD:4D:F1:6C:49', watch_stdin=True)
        finally:
            stdin_reader.close()

        self.assertEqual(rc, 0)
        lines = [json.loads(l) for l in stdout_buf.getvalue().strip().splitlines()]
        self.assertTrue(any(l.get('cmdAck') is True and l.get('id') == 'off-1' and l.get('ok') is False for l in lines))

    def test_rfcomm_drop_exits_without_reconnecting(self):
        """When the peer disconnects (EOF on RFCOMM), helper must exit instead of paging/reconnecting."""
        client_sock, peer_sock = socket.socketpair()
        client_sock.setblocking(False)
        peer_sock.setblocking(False)
        r_fd, w_fd = os.pipe()
        stdin_reader = os.fdopen(r_fd, 'r', encoding='utf-8', closefd=True)
        stdout_buf = io.StringIO()

        # Simulate peer dropping the Bluetooth link cleanly right away
        peer_sock.close()

        connect_calls = []

        def fake_connect(mac, ch, explicit_uuids=None, bluez_path=None):
            connect_calls.append((mac, ch, bluez_path))
            return client_sock, 27

        try:
            with (
                mock.patch.object(gbh, '_connect_rfcomm', side_effect=fake_connect),
                mock.patch.object(sys, 'stdin', stdin_reader),
                mock.patch.object(sys, 'stdout', stdout_buf),
            ):
                gbh._running = True
                rc = gbh.run_monitor(
                    'C8:BD:4D:F1:6C:49',
                    watch_stdin=True,
                    bluez_path='/org/bluez/hci0/dev_C8_BD_4D_F1_6C_49',
                )
        finally:
            os.close(w_fd)
            stdin_reader.close()
            try:
                client_sock.close()
            except OSError:
                pass

        self.assertEqual(rc, 0)
        # Must NEVER attempt a second RFCOMM connect after the link drops
        self.assertEqual(len(connect_calls), 1)

    def test_connect_rfcomm_skips_when_bluez_disconnected(self):
        """Must never open L2CAP/RFCOMM sockets if BlueZ says Connected=false."""
        with (
            mock.patch.object(gbh, 'is_bluez_device_connected', return_value=False),
            mock.patch.object(gbh, 'find_buds_channel') as mock_sdp,
            mock.patch.object(socket, 'socket') as mock_sock,
        ):
            sock, ch = gbh._connect_rfcomm('C8:BD:4D:F1:6C:49', None)

        self.assertIsNone(sock)
        self.assertIsNone(ch)
        mock_sdp.assert_not_called()
        mock_sock.assert_not_called()


if __name__ == '__main__':
    unittest.main()
