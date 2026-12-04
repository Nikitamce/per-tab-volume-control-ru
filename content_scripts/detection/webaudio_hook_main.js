/**
 * MAIN-world media CORS & ownership hook.
 *
 * 1. Intercepts AudioContext.prototype.createMediaElementSource to mark media elements
 *    already owned by the page or userscripts (such as VOT on YouTube) with
 *    `data-vc-page-audio="1"` so VC ignores them and never conflicts with their audio
 *    graph or overwrites their `.volume`.
 * 2. Wraps `window.Audio` and `Document.prototype.createElement('audio' | 'video')` to:
 *    - Set `crossOrigin = "anonymous"` before `src` loads (paired with the background
 *      media CORS header helper) so cross-origin CDN audio/video (e.g. VK voice messages,
 *      direct CDN clips) can be amplified >100% via Web Audio API instead of falling back
 *      to limited native-only mode.
 *    - Automatically fall back to non-CORS loading on `error` (stopping transient error
 *      propagation to page UI) if a server rejects anonymous CORS requests.
 *    - Announce off-DOM `<audio>` playback via `__vc_play` on `playing`.
 * 3. Collects lightweight MAIN-world audio API statistics for the diagnostics button.
 */
(function () {
    'use strict';

    const PLAY_HOOK_EVENT = '__vc_play';
    const PAGE_MEDIA_SOURCE_EVENT = '__vc_page_media_source';
    const PAGE_AUDIO_ATTR = 'data-vc-page-audio';
    const HOOK_MARK = Symbol.for('perTabVolumeControl.mediaCorsHook');
    const MES_HOOK_MARK = Symbol.for('perTabVolumeControl.mesHook');

    if (window[HOOK_MARK] === true) {
        return;
    }
    try {
        Object.defineProperty(window, HOOK_MARK, { value: true });
    } catch {
        // Non-extensible window; continue best-effort.
    }

    const apply = Reflect.apply;
    const EventCtor = window.CustomEvent;
    const dispatchEvent = document.dispatchEvent;

    const debugStats = {
        audioCtxCreated: 0,
        audioCtorCalls: 0,
        createElementAudioCalls: 0,
        createElementVideoCalls: 0,
        corsSetCount: 0,
        corsFallbackCount: 0,
        corsFallbackHosts: [],
        pageMediaSources: 0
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

    function recordFallbackHost(url) {
        try {
            const host = new URL(url, window.location.href).host;
            if (host && !debugStats.corsFallbackHosts.includes(host)) {
                debugStats.corsFallbackHosts.push(host);
                if (debugStats.corsFallbackHosts.length > 5) {
                    debugStats.corsFallbackHosts.shift();
                }
            }
        } catch {
            // Ignore
        }
    }

    const preparedMediaElements = new WeakSet();

    function prepareMediaElement(el, isAudio) {
        if (!el || preparedMediaElements.has(el)) {
            return;
        }
        preparedMediaElements.add(el);

        // Enable CORS before src loads so cross-origin CDN media can be amplified >100%
        // via Web Audio API instead of falling back to limited native-only mode.
        try {
            if (!el.crossOrigin) {
                el.crossOrigin = 'anonymous';
                debugStats.corsSetCount += 1;
                flushDebugStats();
            }
        } catch {}

        let corsRetried = false;
        try {
            el.addEventListener('error', (event) => {
                if (
                    !corsRetried &&
                    el.crossOrigin === 'anonymous' &&
                    el.getAttribute(PAGE_AUDIO_ATTR) !== '1'
                ) {
                    const failedSrc = el.currentSrc || el.src || '';
                    if (failedSrc.startsWith('http://') || failedSrc.startsWith('https://')) {
                        corsRetried = true;
                        debugStats.corsFallbackCount += 1;
                        recordFallbackHost(failedSrc);
                        flushDebugStats();

                        // Suppress the transient CORS error so the page does not show a failure UI.
                        try {
                            event.stopImmediatePropagation();
                        } catch {}

                        const wasPlaying = !el.paused;
                        const hadExplicitSrc = Boolean(el.getAttribute('src'));
                        try {
                            el.removeAttribute('crossorigin');
                            el.crossOrigin = null;
                            if (hadExplicitSrc) {
                                el.src = failedSrc;
                            }
                            el.load();
                            if (wasPlaying) {
                                el.play().catch(() => {});
                            }
                        } catch {}
                    }
                }
            }, { capture: false });

            if (isAudio) {
                el.addEventListener('playing', () => {
                    if (el.getAttribute(PAGE_AUDIO_ATTR) === '1') {
                        return;
                    }
                    try {
                        apply(dispatchEvent, document, [new EventCtor(PLAY_HOOK_EVENT, { detail: el })]);
                    } catch {}
                }, { passive: true });
            }
        } catch {}
    }

    function hookCreateMediaElementSource(Ctor) {
        const proto = Ctor && Ctor.prototype;
        if (
            !proto ||
            typeof proto.createMediaElementSource !== 'function' ||
            proto.createMediaElementSource[MES_HOOK_MARK] === true
        ) {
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

                    prepareMediaElement(el, true);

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
            docProto.createElement = function createElement(tagName) {
                const el = apply(origCreateElement, this, arguments);
                try {
                    if (typeof tagName === 'string') {
                        const lower = tagName.toLowerCase();
                        if (lower === 'audio') {
                            debugStats.createElementAudioCalls += 1;
                            flushDebugStats();
                            prepareMediaElement(el, true);
                        } else if (lower === 'video') {
                            debugStats.createElementVideoCalls += 1;
                            flushDebugStats();
                            prepareMediaElement(el, false);
                        }
                    }
                } catch {}
                return el;
            };
        }
    } catch {
        // Ignore proxy/prototype errors
    }

    flushDebugStats();
})();
