import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    chooseTargetProfile,
    matchDeviceAudioState,
    parsePactlCardsJson,
    parsePactlSinksJson,
    parsePwDumpJson,
    selectSystemSpeakerSink,
} from './audioUtils.js';

const SUBSCRIBE_DEBOUNCE_MS = 120;
const VOLUME_DEBOUNCE_MS = 60;
const SUBSCRIBE_EVENT_RE = /\bon (card|sink|server)(?=\s|$|#)/i;

function isValidJsonArrayText(text) {
    if (!text || typeof text !== 'string')
        return false;
    try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed);
    } catch (_e) {
        return false;
    }
}

function defaultRunCommand(argv, cancellable) {
    return new Promise(resolve => {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (e) {
            resolve({
                ok: false,
                stdout: '',
                stderr: e.message || String(e),
                exitStatus: -1,
            });
            return;
        }

        proc.communicate_utf8_async(null, cancellable, (p, res) => {
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                resolve({
                    ok: p.get_successful(),
                    stdout: stdout || '',
                    stderr: stderr || '',
                    exitStatus: p.get_exit_status(),
                });
            } catch (e) {
                resolve({
                    ok: false,
                    stdout: '',
                    stderr: e.message || String(e),
                    exitStatus: -1,
                });
            }
        });
    });
}

function defaultSpawnSubscribe(argv, onLine, parentCancellable) {
    let proc;
    try {
        proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
        );
    } catch (_e) {
        return {cancel() {}};
    }

    const subCancellable = new Gio.Cancellable();
    let parentCancelId = 0;
    if (parentCancellable) {
        parentCancelId = parentCancellable.connect(() => {
            try {
                subCancellable.cancel();
            } catch (_e) {}
            try {
                proc.force_exit();
            } catch (_e) {}
        });
    }

    const stdout = new Gio.DataInputStream({
        base_stream: proc.get_stdout_pipe(),
        close_base_stream: true,
    });

    let stopped = false;

    const readNextLine = () => {
        if (stopped || subCancellable.is_cancelled())
            return;

        stdout.read_line_async(GLib.PRIORITY_DEFAULT, subCancellable, (stream, res) => {
            if (stopped || subCancellable.is_cancelled())
                return;

            try {
                const [line] = stream.read_line_finish_utf8(res);
                if (line === null)
                    return;
                onLine(line);
                readNextLine();
            } catch (_e) {
                // Cancelled or stream closed
            }
        });
    };

    readNextLine();

    return {
        cancel() {
            if (stopped)
                return;
            stopped = true;
            if (parentCancellable && parentCancelId) {
                try {
                    parentCancellable.disconnect(parentCancelId);
                } catch (_e) {}
                parentCancelId = 0;
            }
            try {
                subCancellable.cancel();
            } catch (_e) {}
            try {
                stdout.close(null);
            } catch (_e) {}
            try {
                proc.force_exit();
            } catch (_e) {}
        },
    };
}

/**
 * Live PipeWire / PulseAudio controller wrapping `pactl` (with `pw-dump` fallback)
 * for card profile switching, sink volume/mute control, and active output routing.
 */
export class AudioController {
    /**
     * @param {object} [options]
     * @param {(() => void)|null} [options.onChange=null]
     * @param {{runCommand?: Function, spawnSubscribe?: Function}|null} [options.runner=null]
     */
    constructor({onChange = null, runner = null} = {}) {
        this._onChange = onChange;
        this._runCommand = runner?.runCommand ?? defaultRunCommand;
        this._spawnSubscribe = runner?.spawnSubscribe ?? defaultSpawnSubscribe;

        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        this._started = false;

        this._cards = [];
        this._sinks = [];
        this._defaultSinkName = null;

        this._subscribeHandle = null;
        this._subscribeDebounceTimerId = 0;

        this._refreshSeq = 0;
        this._latestAppliedRefreshEpoch = 0;

        /** @type {Map<string, number>} */
        this._sinkVolumeEpochs = new Map();
        /** @type {Map<string, number>} */
        this._optimisticVolumes = new Map();
        /** @type {Map<string, number>} */
        this._pendingVolumeTimers = new Map();
        /** @type {Map<string, Array<(ok: boolean) => void>>} */
        this._pendingVolumeWaiters = new Map();
        /** @type {Map<string, number>} */
        this._inFlightVolumeSinks = new Map();
    }

    /**
     * Performs initial snapshot refresh and starts the `pactl subscribe` event listener.
     */
    start() {
        if (this._destroyed || this._started)
            return;
        this._started = true;
        this._startSubscribe();
        this.refresh().catch(() => {});
    }

    /**
     * Fetches current cards, sinks, and default sink from `pactl` (falling back to `pw-dump`).
     * Preserves optimistic volume state for sinks with pending or newer volume updates.
     *
     * @returns {Promise<boolean>}
     */
    async refresh() {
        if (this._destroyed)
            return false;

        const refreshStartEpoch = ++this._refreshSeq;
        const startSinkEpochs = new Map(this._sinkVolumeEpochs);
        const hadPendingAtStart = new Set(this._pendingVolumeTimers.keys());
        const hadInFlightAtStart = new Set();
        for (const [name, count] of this._inFlightVolumeSinks.entries()) {
            if (count > 0)
                hadInFlightAtStart.add(name);
        }

        const [cardsRes, sinksRes, defaultSinkRes] = await Promise.all([
            this._exec(['pactl', '-f', 'json', 'list', 'cards']),
            this._exec(['pactl', '-f', 'json', 'list', 'sinks']),
            this._exec(['pactl', 'get-default-sink']),
        ]);

        if (this._destroyed)
            return false;

        let defaultSinkName = defaultSinkRes?.ok && defaultSinkRes.stdout
            ? defaultSinkRes.stdout.trim() || null
            : null;

        let nextCards = null;
        let nextSinks = null;

        const pactlJsonOk = Boolean(
            cardsRes?.ok &&
            sinksRes?.ok &&
            isValidJsonArrayText(cardsRes.stdout) &&
            isValidJsonArrayText(sinksRes.stdout)
        );

        if (pactlJsonOk) {
            nextCards = parsePactlCardsJson(cardsRes.stdout);
            nextSinks = parsePactlSinksJson(sinksRes.stdout, defaultSinkName);
        } else {
            const pwDumpRes = await this._exec(['pw-dump']);
            if (this._destroyed)
                return false;

            if (!pwDumpRes?.ok || !isValidJsonArrayText(pwDumpRes.stdout))
                return false;

            const parsed = parsePwDumpJson(pwDumpRes.stdout, defaultSinkName);
            nextCards = parsed.cards;
            nextSinks = parsed.sinks;
            if (!defaultSinkName) {
                const def = nextSinks.find(s => s.isDefault);
                defaultSinkName = def ? def.name : null;
            }
        }

        if (refreshStartEpoch < this._latestAppliedRefreshEpoch)
            return false;
        this._latestAppliedRefreshEpoch = refreshStartEpoch;

        // Guard optimistic sink volumes against stale snapshots
        for (const sink of nextSinks) {
            const name = sink.name;
            if (!name)
                continue;

            const currentEpoch = this._sinkVolumeEpochs.get(name) || 0;
            const startEpoch = startSinkEpochs.get(name) || 0;
            const isProtected = this._pendingVolumeTimers.has(name) ||
                hadPendingAtStart.has(name) ||
                (this._inFlightVolumeSinks.get(name) || 0) > 0 ||
                hadInFlightAtStart.has(name) ||
                currentEpoch > startEpoch;

            if (isProtected && this._optimisticVolumes.has(name))
                sink.volumePercent = this._optimisticVolumes.get(name);
            else if (!isProtected)
                this._optimisticVolumes.delete(name);
        }

        this._cards = nextCards;
        this._sinks = nextSinks;
        this._defaultSinkName = defaultSinkName;
        this._notifyChange();
        return true;
    }

    /**
     * Resolves audio card/sink/profile/volume state for a monitored device.
     *
     * @param {object} device
     * @returns {object|null}
     */
    getAudioStateForDevice(device) {
        return matchDeviceAudioState(device, this._cards, this._sinks);
    }

    /**
     * Returns the built-in laptop/system speaker sink state, or null if none is present.
     *
     * @returns {object|null}
     */
    getSystemSpeakers() {
        return selectSystemSpeakerSink(this._sinks, this._cards);
    }

    /**
     * Switches a PipeWire/PulseAudio card to the specified profile and refreshes state.
     *
     * @param {string} cardName
     * @param {string} profileName
     * @returns {Promise<boolean>}
     */
    async setCardProfile(cardName, profileName) {
        if (this._destroyed || !cardName || !profileName)
            return false;

        const res = await this._exec(['pactl', 'set-card-profile', String(cardName), String(profileName)]);
        if (this._destroyed || !res?.ok)
            return false;

        await this.refresh();
        return true;
    }

    /**
     * Toggles a Bluetooth headset/earbuds card between A2DP and HFP (Mic) profiles.
     *
     * @param {object} device
     * @returns {Promise<boolean>}
     */
    async toggleBluetoothProfile(device) {
        if (this._destroyed || !device)
            return false;

        const audioState = this.getAudioStateForDevice(device);
        if (!audioState || !audioState.cardName || !audioState.canToggleProfile)
            return false;

        const targetMode = audioState.profileMode === 'hfp' ? 'a2dp' : 'hfp';
        const card = this._cards.find(c => c.name === audioState.cardName);
        const targetProfile = chooseTargetProfile(card, targetMode);
        if (!targetProfile)
            return false;

        return this.setCardProfile(audioState.cardName, targetProfile);
    }

    /**
     * Sets a sink's volume percentage (clamped 0..100), coalescing rapid slider updates
     * with a ~60ms per-sink debounce and updating cached state optimistically.
     *
     * @param {string} sinkName
     * @param {number} percent
     * @param {object} [options]
     * @param {boolean} [options.immediate=false]
     * @returns {Promise<boolean>}
     */
    setSinkVolume(sinkName, percent, {immediate = false} = {}) {
        if (this._destroyed || !sinkName || !Number.isFinite(Number(percent)))
            return Promise.resolve(false);

        const key = String(sinkName);
        const clamped = Math.max(0, Math.min(100, Math.round(Number(percent))));

        this._sinkVolumeEpochs.set(key, (this._sinkVolumeEpochs.get(key) || 0) + 1);
        this._optimisticVolumes.set(key, clamped);

        for (const sink of this._sinks) {
            if (sink.name === key)
                sink.volumePercent = clamped;
        }

        const existingTimer = this._pendingVolumeTimers.get(key);
        if (existingTimer) {
            GLib.source_remove(existingTimer);
            this._pendingVolumeTimers.delete(key);
        }

        return new Promise(resolve => {
            let waiters = this._pendingVolumeWaiters.get(key);
            if (!waiters) {
                waiters = [];
                this._pendingVolumeWaiters.set(key, waiters);
            }
            waiters.push(resolve);

            const flush = async () => {
                this._pendingVolumeTimers.delete(key);
                const flushWaiters = this._pendingVolumeWaiters.get(key) || [];
                this._pendingVolumeWaiters.delete(key);

                if (this._destroyed) {
                    for (const w of flushWaiters)
                        w(false);
                    return;
                }

                const targetPct = this._optimisticVolumes.get(key) ?? clamped;
                this._inFlightVolumeSinks.set(key, (this._inFlightVolumeSinks.get(key) || 0) + 1);
                let ok = false;
                try {
                    const res = await this._exec(['pactl', 'set-sink-volume', key, `${targetPct}%`]);
                    ok = Boolean(!this._destroyed && res?.ok);
                } finally {
                    const nextCount = (this._inFlightVolumeSinks.get(key) || 1) - 1;
                    if (nextCount > 0)
                        this._inFlightVolumeSinks.set(key, nextCount);
                    else
                        this._inFlightVolumeSinks.delete(key);
                }

                for (const w of flushWaiters)
                    w(ok);
            };

            if (immediate) {
                flush().catch(() => {});
                return;
            }

            const timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, VOLUME_DEBOUNCE_MS, () => {
                if (this._pendingVolumeTimers.get(key) === timerId)
                    flush().catch(() => {});
                return GLib.SOURCE_REMOVE;
            });
            this._pendingVolumeTimers.set(key, timerId);
        });
    }

    /**
     * Mutes or unmutes a sink and refreshes cached audio state.
     *
     * @param {string} sinkName
     * @param {boolean} muted
     * @returns {Promise<boolean>}
     */
    async setSinkMute(sinkName, muted) {
        if (this._destroyed || !sinkName)
            return false;

        const key = String(sinkName);
        const res = await this._exec(['pactl', 'set-sink-mute', key, muted ? '1' : '0']);
        if (this._destroyed || !res?.ok)
            return false;

        for (const sink of this._sinks) {
            if (sink.name === key)
                sink.muted = Boolean(muted);
        }

        await this.refresh();
        return true;
    }

    /**
     * Sets the default audio output sink and moves active sink-inputs to it best-effort.
     *
     * @param {string} sinkName
     * @returns {Promise<boolean>}
     */
    async setActiveOutput(sinkName) {
        if (this._destroyed || !sinkName)
            return false;

        const key = String(sinkName);
        const setRes = await this._exec(['pactl', 'set-default-sink', key]);
        if (this._destroyed || !setRes?.ok)
            return false;

        const inputsRes = await this._exec(['pactl', '-f', 'json', 'list', 'sink-inputs']);
        if (this._destroyed)
            return false;

        if (inputsRes?.ok && isValidJsonArrayText(inputsRes.stdout)) {
            let inputs = [];
            try {
                inputs = JSON.parse(inputsRes.stdout);
            } catch (_e) {
                inputs = [];
            }

            for (const input of inputs) {
                if (this._destroyed)
                    return false;
                if (input && Number.isFinite(input.index)) {
                    await this._exec(['pactl', 'move-sink-input', String(input.index), key]);
                }
            }
        }

        if (this._destroyed)
            return false;

        await this.refresh();
        return true;
    }

    /**
     * Cancels all pending subprocesses, timers, and listeners.
     */
    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;
        this._onChange = null;

        if (this._subscribeDebounceTimerId) {
            GLib.source_remove(this._subscribeDebounceTimerId);
            this._subscribeDebounceTimerId = 0;
        }

        for (const timerId of this._pendingVolumeTimers.values())
            GLib.source_remove(timerId);
        this._pendingVolumeTimers.clear();

        for (const waiters of this._pendingVolumeWaiters.values()) {
            for (const resolve of waiters)
                resolve(false);
        }
        this._pendingVolumeWaiters.clear();

        if (this._subscribeHandle) {
            try {
                this._subscribeHandle.cancel();
            } catch (_e) {}
            this._subscribeHandle = null;
        }

        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (_e) {}
            this._cancellable = null;
        }

        this._cards = [];
        this._sinks = [];
        this._defaultSinkName = null;
        this._optimisticVolumes.clear();
        this._sinkVolumeEpochs.clear();
        this._inFlightVolumeSinks.clear();
    }

    async _exec(argv) {
        if (this._destroyed)
            return {ok: false, stdout: '', stderr: 'Destroyed', exitStatus: -1};
        try {
            return await this._runCommand(argv, this._cancellable);
        } catch (e) {
            return {ok: false, stdout: '', stderr: e.message || String(e), exitStatus: -1};
        }
    }

    _startSubscribe() {
        if (this._destroyed || this._subscribeHandle)
            return;

        this._subscribeHandle = this._spawnSubscribe(
            ['pactl', 'subscribe'],
            line => {
                if (this._destroyed || typeof line !== 'string')
                    return;
                if (SUBSCRIBE_EVENT_RE.test(line))
                    this._scheduleSubscribeRefresh();
            },
            this._cancellable
        );
    }

    _scheduleSubscribeRefresh() {
        if (this._destroyed)
            return;

        if (this._subscribeDebounceTimerId)
            GLib.source_remove(this._subscribeDebounceTimerId);

        this._subscribeDebounceTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SUBSCRIBE_DEBOUNCE_MS, () => {
            this._subscribeDebounceTimerId = 0;
            if (!this._destroyed)
                this.refresh().catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    _notifyChange() {
        if (this._destroyed || !this._onChange)
            return;
        try {
            this._onChange();
        } catch (e) {
            console.error(`[headphones-battery] AudioController onChange error: ${e.message}`);
        }
    }
}
