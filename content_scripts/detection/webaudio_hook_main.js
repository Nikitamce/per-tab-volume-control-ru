/**
 * MAIN-world Web Audio API hook.
 *
 * Intercepts AudioNode.prototype.connect when connecting to an AudioDestinationNode
 * so that sites playing audio purely via Web Audio API (e.g. VK voice messages)
 * can have their volume and mute controlled by the extension.
 */
(function () {
    'use strict';

    const WEBAUDIO_ACTIVE_EVENT = '__vc_webaudio_active';
    const WEBAUDIO_SET_GAIN_EVENT = '__vc_webaudio_set_gain';
    const HOOK_MARK = Symbol.for('perTabVolumeControl.webAudioHook');

    const AudioNodeProto = window.AudioNode && window.AudioNode.prototype;
    const AudioDestinationCtor = window.AudioDestinationNode;
    if (!AudioNodeProto || typeof AudioNodeProto.connect !== 'function' || !AudioDestinationCtor) {
        return;
    }
    if (AudioNodeProto.connect[HOOK_MARK] === true) {
        return;
    }

    const originalConnect = AudioNodeProto.connect;
    const apply = Reflect.apply;
    const EventCtor = window.CustomEvent;
    const dispatchEvent = document.dispatchEvent;

    const contextGainMap = new WeakMap();
    const activeGains = new Set();
    let currentGain = 1.0;
    let announcedActive = false;

    const debugStats = {
        audioCtxCreated: 0,
        audioCtorCalls: 0,
        connectCalls: 0,
        connectTargets: {}
    };

    function flushDebugStats() {
        try {
            if (document.documentElement) {
                document.documentElement.dataset.vcDebug = JSON.stringify(debugStats);
            }
        } catch {
            // Ignore
        }
    }

    try {
        for (const key of ['AudioContext', 'webkitAudioContext']) {
            const Orig = window[key];
            if (typeof Orig === 'function') {
                window[key] = new Proxy(Orig, {
                    construct(target, args, newTarget) {
                        debugStats.audioCtxCreated += 1;
                        flushDebugStats();
                        return Reflect.construct(target, args, newTarget);
                    }
                });
            }
        }
        if (typeof window.Audio === 'function') {
            window.Audio = new Proxy(window.Audio, {
                construct(target, args, newTarget) {
                    debugStats.audioCtorCalls += 1;
                    flushDebugStats();
                    const el = Reflect.construct(target, args, newTarget);
                    try {
                        el.addEventListener('playing', () => {
                            try {
                                apply(dispatchEvent, document, [new EventCtor('__vc_play', { detail: el })]);
                            } catch {}
                        }, { passive: true });
                    } catch {}
                    return el;
                }
            });
        }
    } catch {
        // Ignore proxy errors
    }

    function getOrCreateMasterGain(ctx, destination) {
        let masterGain = contextGainMap.get(ctx);
        if (masterGain) {
            return masterGain;
        }
        masterGain = ctx.createGain();
        try {
            masterGain.gain.setValueAtTime(currentGain, ctx.currentTime);
        } catch {
            masterGain.gain.value = currentGain;
        }
        apply(originalConnect, masterGain, [destination]);
        contextGainMap.set(ctx, masterGain);
        activeGains.add(masterGain);

        if (!announcedActive) {
            announcedActive = true;
            try {
                apply(dispatchEvent, document, [new EventCtor(WEBAUDIO_ACTIVE_EVENT, { detail: { active: true } })]);
            } catch {
                // Best effort
            }
        }
        return masterGain;
    }

    const hookedConnect = function connect(destination, ...rest) {
        debugStats.connectCalls += 1;
        const targetName = destination?.constructor?.name || typeof destination;
        debugStats.connectTargets[targetName] = (debugStats.connectTargets[targetName] || 0) + 1;
        flushDebugStats();

        const ctx = this.context;
        if (destination && ctx && (destination === ctx.destination || destination instanceof AudioDestinationCtor)) {
            if (typeof ctx.createGain === 'function') {
                const existing = contextGainMap.get(ctx);
                if (this !== existing) {
                    const masterGain = getOrCreateMasterGain(ctx, destination);
                    return apply(originalConnect, this, [masterGain, ...rest]);
                }
            }
        }
        return apply(originalConnect, this, [destination, ...rest]);
    };

    Object.defineProperty(hookedConnect, HOOK_MARK, { value: true });

    try {
        AudioNodeProto.connect = hookedConnect;
    } catch {
        // Frozen prototype cannot be hooked
        return;
    }

    document.addEventListener('__vc_webaudio_ping', () => {
        if (activeGains.size > 0) {
            try {
                apply(dispatchEvent, document, [new EventCtor(WEBAUDIO_ACTIVE_EVENT, { detail: { active: true } })]);
            } catch {
                // Best effort
            }
        }
    }, { passive: true });

    document.addEventListener(WEBAUDIO_SET_GAIN_EVENT, (event) => {
        const nextGain = Number(event && event.detail);
        if (!Number.isFinite(nextGain)) {
            return;
        }
        currentGain = Math.max(0, Math.min(5, nextGain));
        activeGains.forEach((gainNode) => {
            try {
                const ctx = gainNode.context;
                if (ctx && ctx.state !== 'closed') {
                    gainNode.gain.setValueAtTime(currentGain, ctx.currentTime);
                } else {
                    activeGains.delete(gainNode);
                }
            } catch {
                try {
                    gainNode.gain.value = currentGain;
                } catch {
                    activeGains.delete(gainNode);
                }
            }
        });
    }, { passive: true });
})();
