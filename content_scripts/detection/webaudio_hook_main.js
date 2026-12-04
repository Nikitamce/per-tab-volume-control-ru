/**
 * MAIN-world Web Audio API & Audio constructor hook.
 *
 * 1. Intercepts AudioNode.prototype.connect when connecting to an AudioDestinationNode
 *    so sites playing audio purely via Web Audio API can have their volume controlled.
 * 2. Intercepts AudioContext.prototype.createMediaElementSource to mark media elements
 *    already owned by the page / userscripts (like VOT on YouTube) so VC ignores them
 *    and never conflicts with their audio graph or overwrites their .volume.
 * 3. Wraps window.Audio to set crossOrigin="anonymous" before loading (paired with the
 *    background media CORS header helper, with automatic error fallback) and announce
 *    off-DOM <audio> playback (such as VK voice messages) so VC can amplify them >100%.
 */
(function () {
    'use strict';

    const WEBAUDIO_ACTIVE_EVENT = '__vc_webaudio_active';
    const WEBAUDIO_SET_GAIN_EVENT = '__vc_webaudio_set_gain';
    const PAGE_MEDIA_SOURCE_EVENT = '__vc_page_media_source';
    const PAGE_AUDIO_ATTR = 'data-vc-page-audio';
    const HOOK_MARK = Symbol.for('perTabVolumeControl.webAudioHook');
    const MES_HOOK_MARK = Symbol.for('perTabVolumeControl.mesHook');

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
        createElementAudioCalls: 0,
        corsSetCount: 0,
        corsFallbackCount: 0,
        pageMediaSources: 0,
        connectCalls: 0,
        connectTargets: {}
    };

    const preparedAudioElements = new WeakSet();

    function prepareAudioElement(el) {
        if (!el || preparedAudioElements.has(el)) {
            return;
        }
        preparedAudioElements.add(el);

        // Enable CORS before src loads so cross-origin CDN audio (like VK voice messages)
        // can be amplified above 100% via Web Audio API instead of falling back to limited mode.
        try {
            if (!el.crossOrigin) {
                el.crossOrigin = 'anonymous';
                debugStats.corsSetCount += 1;
                flushDebugStats();
            }
        } catch {}

        let corsRetried = false;
        try {
            el.addEventListener('error', () => {
                if (
                    !corsRetried &&
                    el.crossOrigin === 'anonymous' &&
                    el.getAttribute(PAGE_AUDIO_ATTR) !== '1'
                ) {
                    const failedSrc = el.currentSrc || el.src || '';
                    if (failedSrc.startsWith('http://') || failedSrc.startsWith('https://')) {
                        corsRetried = true;
                        debugStats.corsFallbackCount += 1;
                        flushDebugStats();
                        const wasPlaying = !el.paused;
                        try {
                            el.removeAttribute('crossorigin');
                            el.crossOrigin = null;
                            el.src = failedSrc;
                            el.load();
                            if (wasPlaying) {
                                el.play().catch(() => {});
                            }
                        } catch {}
                    }
                }
            }, { passive: true });

            el.addEventListener('playing', () => {
                if (el.getAttribute(PAGE_AUDIO_ATTR) === '1') {
                    return;
                }
                try {
                    apply(dispatchEvent, document, [new EventCtor('__vc_play', { detail: el })]);
                } catch {}
            }, { passive: true });
        } catch {}
    }

    function flushDebugStats() {
        try {
            if (document.documentElement) {
                document.documentElement.dataset.vcDebug = JSON.stringify(debugStats);
            }
        } catch {
            // Ignore
        }
    }

    function hookCreateMediaElementSource(Ctor) {
        const proto = Ctor && Ctor.prototype;
        if (!proto || typeof proto.createMediaElementSource !== 'function' || proto.createMediaElementSource[MES_HOOK_MARK] === true) {
            return;
        }
        const origCreateMES = proto.createMediaElementSource;
        const wrappedCreateMES = function createMediaElementSource(mediaElement) {
            if (mediaElement) {
                debugStats.pageMediaSources += 1;
                flushDebugStats();
                try {
                    mediaElement.setAttribute(PAGE_AUDIO_ATTR, '1');
                } catch {}
                try {
                    apply(dispatchEvent, document, [new EventCtor(PAGE_MEDIA_SOURCE_EVENT, { detail: mediaElement })]);
                } catch {}
            }
            return apply(origCreateMES, this, [mediaElement]);
        };
        Object.defineProperty(wrappedCreateMES, MES_HOOK_MARK, { value: true });
        try {
            proto.createMediaElementSource = wrappedCreateMES;
        } catch {}
    }

    try {
        for (const key of ['AudioContext', 'webkitAudioContext']) {
            const Orig = window[key];
            if (typeof Orig === 'function') {
                hookCreateMediaElementSource(Orig);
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

                    const hasSrcArg = args.length > 0 && typeof args[0] === 'string' && args[0].length > 0;
                    const el = hasSrcArg
                        ? Reflect.construct(target, [], newTarget)
                        : Reflect.construct(target, args, newTarget);

                    prepareAudioElement(el);

                    if (hasSrcArg) {
                        try {
                            el.src = args[0];
                        } catch {}
                    }

                    return el;
                }
            });
        }
        const docProto = window.Document && window.Document.prototype;
        if (docProto && typeof docProto.createElement === 'function') {
            const origCreateElement = docProto.createElement;
            docProto.createElement = function createElement(tagName, options) {
                const el = apply(origCreateElement, this, arguments);
                try {
                    if (typeof tagName === 'string' && tagName.toLowerCase() === 'audio') {
                        debugStats.createElementAudioCalls += 1;
                        flushDebugStats();
                        prepareAudioElement(el);
                    }
                } catch {}
                return el;
            };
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
        currentGain = Math.max(0, Math.min(20, nextGain));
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
