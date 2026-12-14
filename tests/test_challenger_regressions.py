#!/usr/bin/env python3
"""Challenger regression tests for lib/galaxyBudsHelper.py."""

import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

LIB_DIR = Path(__file__).resolve().parent.parent / 'lib'
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

import galaxyBudsHelper as gbh  # noqa: E402


class _DummySock:
    def send(self, data):
        return len(data)


class TestChallengerBudsRegressions(unittest.TestCase):
    def test_find_earbuds_stop_nack_rolls_back_to_pre_command_ringing_state(self):
        """Regression: 0xA1 NACK after 0xA2 ACK must restore pre-command active=True, target='left'."""
        tracker = gbh.BudsStateTracker()
        tracker.controls['findMyEarbuds'] = {'active': True, 'target': 'left'}
        tracker.has_controls = True

        stdout_buf = io.StringIO()
        with (
            mock.patch.object(gbh.select, 'select', return_value=([], [1], [])),
            mock.patch.object(sys, 'stdout', stdout_buf),
        ):
            ok = gbh._dispatch_stdin_line(
                json.dumps({'id': 'stop-1', 'cmd': 'find_earbuds', 'action': 'stop'}),
                _DummySock(),
                tracker,
            )
        self.assertTrue(ok)

        # 0xA2 mute reset ACKs OK, then 0xA1 stop is rejected (code 1)
        tracker.apply_incoming_frame(gbh.MSG_MUTE_EARBUD, b'\x00', is_response=True)
        emitted, _ = tracker.apply_incoming_frame(gbh.MSG_FIND_MY_EARBUDS_STOP, b'\x01', is_response=True)

        self.assertEqual(
            tracker.controls['findMyEarbuds'],
            {'active': True, 'target': 'left'},
            '0xA1 NACK must roll back findMyEarbuds to pre-command ringing state',
        )
        self.assertTrue(
            any(
                item.get('cmdAck') is True and item.get('id') == 'stop-1' and item.get('ok') is False
                for item in emitted
            ),
            '0xA1 NACK must emit cmdAck ok=False',
        )

    def test_bad_crc_outer_frame_resyncs_to_nested_valid_frame(self):
        inner = gbh.build_frame(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x02')
        # Outer false SOM 0xFD with size=12 (total_len=16), EOM=0xDD, bad CRC, containing `inner` at offset 3
        buf = bytearray(b'\xFD\x0C\x00' + inner + b'\xAA\xBB\xCC\xDD\xDD')
        extracted = gbh.extract_frames_ex(buf, verify_crc=True)
        self.assertEqual(extracted, [(gbh.MSG_NOISE_CONTROLS_UPDATE, b'\x02', False, False)])
        self.assertEqual(len(buf), 5)


if __name__ == '__main__':
    unittest.main()
