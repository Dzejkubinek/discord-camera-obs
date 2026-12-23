/*
 * OBSCameraPublisher - High-Performance Equicord Plugin
 * Publishes each Discord voice call user's camera (or avatar when off)
 * at http://127.0.0.1:<port>/<Discord ID> using zero-copy WebRTC forwarding
 * with a demand-driven rVFC canvas fallback.
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { copyToClipboard } from "@utils/clipboard";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { filters, findStoreLazy, mapMangledModuleLazy } from "@webpack";
import {
    ChannelStore,
    RelationshipStore,
    UserUtils,
    GuildMemberStore,
    Menu,
    React,
    SelectedChannelStore,
    showToast,
    UserStore,
} from "@webpack/common";
import type { Candidate, PublishedUser, RenderOptions, SignalingCommand } from "./native";

const PLUGIN_NAME = "OBSCameraPublisher";
const logger = new Logger(PLUGIN_NAME);

const Native = (VencordNative.pluginHelpers as Record<string, unknown>)[
    PLUGIN_NAME
] as PluginNative<typeof import("./native")> | undefined;

interface VoiceState {
    userId: string;
    channelId?: string | null;
    selfVideo?: boolean;
}

interface VoiceStateStoreType {
    getVoiceStatesForChannel(channelId: string): Record<string, VoiceState> | undefined;
}

const VoiceStateStore: VoiceStateStoreType = findStoreLazy("VoiceStateStore");
const MediaEngineStore: any = findStoreLazy("MediaEngineStore");
const PopoutWindowStore: any = findStoreLazy("PopoutWindowStore");
const RTCConnectionStore: any = findStoreLazy("RTCConnectionStore");

/** Internal Discord module: a camera stream that does not depend on the tile being on screen. */
const DirectVideo: { acquire?: (streamId: string) => { stream: MediaStream; release(): void; }; } = mapMangledModuleLazy(
    "Direct video streams are unavailable",
    { acquire: filters.byCode("addDirectVideoOutputSink") }
);

const ID_RE = /^\d{15,21}$/;

// Elements from a Pop Out window live in another realm, so instanceof fails.
const isVideoEl = (el: any): el is HTMLVideoElement => el?.tagName === "VIDEO";
const isCanvasEl = (el: any): el is HTMLCanvasElement => el?.tagName === "CANVAS";
const isStream = (s: any): s is MediaStream => !!s && typeof s.getVideoTracks === "function";

/** The main window plus every Pop Out window (e.g. the popped out call). */
function allDocs(): Document[] {
    const docs: Document[] = [document];
    try {
        const keys: string[] = PopoutWindowStore?.getWindowKeys?.() ?? [];
        for (const key of keys) {
            const w: Window | undefined = PopoutWindowStore.getWindow(key);
            if (w && !w.closed && w.document) docs.push(w.document);
        }
    } catch { }
    return docs;
}

function queryAll<T extends Element>(selector: string): T[] {
    const out: T[] = [];
    for (const d of allDocs()) out.push(...Array.from(d.querySelectorAll<T>(selector)));
    return out;
}

const settings = definePluginSettings({
    port: {
        type: OptionType.NUMBER,
        description: "Local HTTP port (http://127.0.0.1:<port>/<Discord ID>)",
        default: 7878,
        onChange: () => restartServer(),
    },
    captureMode: {
        type: OptionType.SELECT,
        description: "Capture method (Auto uses zero-copy direct tracks first, falling back to Canvas only if needed)",
        options: [
            { label: "Auto (Zero-copy Direct Track -> Canvas fallback)", value: "auto", default: true },
            { label: "Direct Track only (Lowest CPU)", value: "direct" },
            { label: "Canvas only (Frame-synced rVFC)", value: "canvas" },
        ],
        onChange: () => {
            directTrackFailed = false;
            directTrackVerified = false;
            closeAllConnections();
            bumpAllActiveVersions();
        },
    },
    fps: {
        type: OptionType.NUMBER,
        description: "Max output FPS (30 by default, 0 = no limit, as many as Discord delivers)",
        default: 30,
    },
    maxWidth: {
        type: OptionType.NUMBER,
        description: "Max width in px (0 = native resolution from Discord)",
        default: 0,
    },
    maxBitrateKbps: {
        type: OptionType.NUMBER,
        description: "Max bitrate per camera in kbps (local connection, so it can be high)",
        default: 20000,
    },
    fullQuality: {
        type: OptionType.BOOLEAN,
        description: "Request full quality (up to 720p) for people watched in OBS, as if each one were focused in Discord",
        default: true,
        onChange: () => refreshSinkWants(),
    },
    smoothWhenMuted: {
        type: OptionType.BOOLEAN,
        description: "Your camera: keep 30 fps while your mic is muted (Discord drops it to 20). Has no effect on other people's cameras.",
        default: true,
    },
    preferHardwareCodec: {
        type: OptionType.BOOLEAN,
        description: "Prefer H.264 / VP8 over heavy software VP9 / AV1 encoding",
        default: true,
    },
    videoFit: {
        type: OptionType.SELECT,
        description: "How the camera video fits inside the OBS Browser Source",
        options: [
            { label: "Cover (fill frame, crop edges)", value: "cover", default: true },
            { label: "Contain (show entire camera, no crop)", value: "contain" },
        ],
        onChange: () => pushRenderOptions(),
    },
    avatarStyle: {
        type: OptionType.SELECT,
        description: "How the profile picture displays when camera is off",
        options: [
            { label: "Circle (centered avatar)", value: "circle", default: true },
            { label: "Contain (centered full image)", value: "contain" },
            { label: "Fill (cover entire frame)", value: "fill" },
        ],
        onChange: () => pushRenderOptions(),
    },
    nameMode: {
        type: OptionType.SELECT,
        description: "Show the user's name in the OBS source",
        options: [
            { label: "Under the avatar (when the camera is off)", value: "avatar", default: true },
            { label: "Always (under the avatar and over the camera)", value: "always" },
            { label: "Never", value: "never" },
        ],
        onChange: () => pushRenderOptions(),
    },
    pinnedIds: {
        type: OptionType.STRING,
        description: "Pinned Discord IDs (manage them in the panel at http://127.0.0.1:<port>/)",
        default: "",
        hidden: true,
    },
    useServerAvatar: {
        type: OptionType.BOOLEAN,
        description: "Use per-server avatar when in a server voice channel",
        default: true,
        onChange: () => refreshUsers(),
    },
});

const cameraStreamIds = new Map<string, string>();
const streamVersions = new Map<string, number>();
const lastCameraState = new Map<string, boolean>();
const watchedUserIds = new Set<string>();
const cachedVideoElements = new Map<string, WeakRef<HTMLVideoElement | HTMLCanvasElement>>();

// Auto-detection flags for whether direct MediaStreamTrack forwarding encodes on this Discord client
let directTrackVerified = false;
let directTrackFailed = false;

interface CaptureSession {
    userId: string;
    mode: "direct" | "canvas";
    stream: MediaStream;
    /** Discord's original track (direct mode sends a clone of it). */
    sourceTrack?: MediaStreamTrack;
    sourceWidth: number;
    /** Handle to Discord's stream, held independently of the preview. */
    handle?: StreamHandle;
    pump?: FramePump;
    stop?: () => void;
    viewers: Set<string>;
}

interface StreamHandle {
    streamId: string;
    stream: MediaStream;
    release(): void;
}

interface FramePump {
    track: MediaStreamTrack;
    setSource(track: MediaStreamTrack): void;
    stats: { frames: number; avgMs: number; error?: string; };
    stop(): void;
}

function getWantsManager(): any {
    try { return RTCConnectionStore.getRTCConnection?.()?._localMediaSinkWantsManager ?? null; } catch { return null; }
}

function getCameraStreamId(userId: string): string | null {
    const id = cameraStreamIds.get(userId) ?? getWantsManager()?.streamIds?.[userId];
    return id != null ? String(id) : null;
}

function acquireStream(userId: string): StreamHandle | null {
    const streamId = getCameraStreamId(userId);
    if (!streamId) return null;
    try {
        const h = DirectVideo.acquire?.(streamId);
        if (!h?.stream) return null;
        if (!h.stream.getVideoTracks().some(t => t.readyState === "live")) {
            h.release();
            return null;
        }
        return { streamId, stream: h.stream, release: () => h.release() };
    } catch (err) {
        logger.warn("Direct stream unavailable, using the preview", err);
        return null;
    }
}

/** Makes Discord recompute the quality it requests from senders; call after the set of people watched in OBS changes. */
function refreshSinkWants(userId?: string) {
    try {
        const m = getWantsManager();
        if (!m) return;
        const ids = userId ? [userId] : Array.from(captureSessions.keys());
        m.update(ids.filter(id => m.videoSsrcs?.[id]?.length > 1));
    } catch (err) {
        logger.warn("Failed to refresh requested quality", err);
    }
}

/*
 * Discord's frames carry broken timestamps. WebRTC then sends them every ~17 ms with a ~300 ms jump
 * every dozen or so frames, and the player in OBS freezes. new VideoFrame(frame, { timestamp }) alone does not help
 * because it keeps the old metadata, so the frame is rebuilt from its pixels. Runs in a worker so Discord's UI cannot stall it.
 */
const PUMP_WORKER = `
let writer, token = 0, n = 0, cost = 0;
setInterval(() => { if (n) postMessage({ frames: n, avgMs: cost / n }); }, 1000);
async function run(readable) {
    const my = ++token;
    const reader = readable.getReader();
    while (true) {
        const { value: src, done } = await reader.read();
        if (done) return;
        if (my !== token) { src.close(); reader.cancel().catch(() => {}); return; }
        const t = performance.now();
        let out;
        try {
            const opts = src.format ? {} : { format: "RGBA" };
            const buf = new ArrayBuffer(src.allocationSize(opts));
            const layout = await src.copyTo(buf, opts);
            out = new VideoFrame(buf, {
                format: src.format || "RGBA",
                codedWidth: src.visibleRect.width,
                codedHeight: src.visibleRect.height,
                layout,
                timestamp: Math.round(t * 1000),
                colorSpace: src.format ? src.colorSpace.toJSON() : undefined,
                transfer: [buf],
            });
        } finally {
            src.close();
        }
        cost += performance.now() - t;
        n++;
        if (my !== token) { out.close(); return; }
        await writer.write(out);
    }
}
onmessage = e => {
    if (e.data.writable) writer = e.data.writable.getWriter();
    if (e.data.readable) run(e.data.readable).catch(err => postMessage({ error: String(err) }));
};`;

function createFramePump(source: MediaStreamTrack, onFail: () => void): FramePump | null {
    const { MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Generator } = window as any;
    if (!Processor || !Generator) return null;

    let worker: Worker | undefined;
    let input: MediaStreamTrack | undefined;
    try {
        const url = URL.createObjectURL(new Blob([PUMP_WORKER], { type: "text/javascript" }));
        worker = new Worker(url);
        URL.revokeObjectURL(url);

        const w = worker;
        const track = new Generator({ kind: "video" });
        track.contentHint = "motion";
        const stats: FramePump["stats"] = { frames: 0, avgMs: 0 };
        let stopped = false;
        const fail = (msg: string) => {
            if (stopped || stats.error) return;
            stats.error = msg;
            logger.warn("Timestamp fix failed, sending the raw track:", msg);
            onFail();
        };
        w.onmessage = e => e.data.error ? fail(e.data.error) : Object.assign(stats, e.data);
        w.onerror = e => fail(e.message || "worker error");
        w.postMessage({ writable: track.writable }, [track.writable]);

        const setSource = (next: MediaStreamTrack) => {
            const old = input;
            input = next.clone();
            const { readable } = new Processor({ track: input });
            w.postMessage({ readable }, [readable]);
            old?.stop();
        };
        setSource(source);
        return {
            track, setSource, stats,
            stop() {
                stopped = true;
                w.terminate();
                input?.stop();
                track.stop();
            },
        };
    } catch (err) {
        logger.warn("Failed to start the timestamp fix", err);
        worker?.terminate();
        input?.stop();
        return null;
    }
}

/** A clone of the track: our own contentHint, invisible to Discord, safe to stop. */
function cloneForEncoding(track: MediaStreamTrack): MediaStreamTrack {
    const c = track.clone();
    try { (c as any).contentHint = "motion"; } catch { }
    return c;
}

/** Swaps the track sent to every viewer of a session without reconnecting. */
function setSessionTrack(session: CaptureSession, track: MediaStreamTrack) {
    const old = session.stream.getTracks();
    session.stream = new MediaStream([track]);
    for (const viewerId of session.viewers) {
        viewerConnections.get(viewerId)?.sender?.replaceTrack(track).catch(err => logger.warn("replaceTrack failed", err));
    }
    setTimeout(() => old.forEach(t => { try { t.stop(); } catch { } }), 1000);
}

function createDirectSession(userId: string, source: DiscoveredSource | null): CaptureSession | null {
    const handle = acquireStream(userId);
    const live = (handle?.stream ?? source?.stream)?.getVideoTracks().find(t => t.readyState === "live");
    if (!live) {
        handle?.release();
        return null;
    }
    const session: CaptureSession = {
        userId,
        mode: "direct",
        stream: new MediaStream(),
        sourceTrack: live,
        sourceWidth: live.getSettings?.().width || source?.width || 0,
        handle: handle ?? undefined,
        viewers: new Set(),
    };
    session.pump = createFramePump(live, () => {
        if (captureSessions.get(userId) !== session || !session.sourceTrack) return;
        const broken = session.pump;
        session.pump = undefined;
        setSessionTrack(session, cloneForEncoding(session.sourceTrack));
        setTimeout(() => broken?.stop(), 1000);
    }) ?? undefined;
    session.stream.addTrack(session.pump?.track ?? cloneForEncoding(live));
    // only stop our own copies, never Discord's tracks
    session.stop = () => {
        session.pump?.stop();
        session.stream.getTracks().forEach(t => { try { t.stop(); } catch { } });
        session.handle?.release();
        session.handle = undefined;
    };
    return session;
}

interface ViewerConnection {
    viewerId: string;
    userId: string;
    pc: RTCPeerConnection;
    sender?: RTCRtpSender;
    verifyTimer?: ReturnType<typeof setTimeout>;
}

const captureSessions = new Map<string, CaptureSession>();
const viewerConnections = new Map<string, ViewerConnection>();

let running = false;
let callSyncTimer: ReturnType<typeof setInterval> | null = null;
let lastSyncHash = "";

function getRenderOptions(): RenderOptions {
    return {
        videoFit: settings.store.videoFit === "contain" ? "contain" : "cover",
        avatarStyle:
            settings.store.avatarStyle === "contain" || settings.store.avatarStyle === "fill"
                ? settings.store.avatarStyle
                : "circle",
        nameMode:
            settings.store.nameMode === "always" || settings.store.nameMode === "never"
                ? settings.store.nameMode
                : "avatar",
    };
}

function getHighResAvatarUrl(user: any, guildId?: string): string {
    if (!user) return "";

    if (settings.store.useServerAvatar && guildId) {
        try {
            const member = GuildMemberStore.getMember(guildId, user.id);
            if (member?.avatar) {
                const ext = member.avatar.startsWith("a_") ? "gif" : "png";
                return `https://cdn.discordapp.com/guilds/${guildId}/users/${user.id}/avatars/${member.avatar}.${ext}?size=512`;
            }
        } catch {}
    }

    if (user.avatar) {
        const ext = String(user.avatar).startsWith("a_") ? "gif" : "png";
        return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=512`;
    }

    try {
        const disc = user.discriminator;
        const idx =
            disc && disc !== "0"
                ? Number(disc) % 5
                : Number((BigInt(user.id) >> 22n) % 6n);
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    } catch {
        return "https://cdn.discordapp.com/embed/avatars/0.png";
    }
}

function getDisplayName(user: any, guildId?: string): string {
    if (!user) return "Unknown";
    if (guildId) {
        try {
            const nick = GuildMemberStore.getNick(guildId, user.id);
            if (nick) return nick;
        } catch {}
    }
    return user.globalName || user.username || user.id;
}

function getOwnFiber(el: Element): any {
    const key = Object.keys(el).find(
        k => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
    );
    return key ? (el as any)[key] : null;
}

/**
 * Discord inserts <video class="media-engine-video"> by hand (outside React),
 * so the fiber has to be looked up on the nearest ancestor.
 */
function getReactFiber(el: Element): any {
    let cur: Element | null = el;
    for (let i = 0; cur && i < 12; i++, cur = cur.parentElement) {
        const f = getOwnFiber(cur);
        if (f) return f;
    }
    return null;
}

/** Whether the MediaStream of a <video> is the stream with the given streamId (from RTC_CONNECTION_VIDEO). */
function streamMatchesId(so: any, streamId: string | undefined): boolean {
    if (!streamId || !isStream(so)) return false;
    if (so.id === streamId) return true;
    return so.getVideoTracks().some(t => t.id === streamId || t.label === streamId);
}

interface DiscoveredSource {
    element?: HTMLVideoElement | HTMLCanvasElement;
    stream?: MediaStream;
    width: number;
}

function isGoLiveScreenshareProps(props: any): boolean {
    if (!props || typeof props !== "object") return false;
    if (props.context === "stream" || props.mediaContext === "stream") return true;
    if (typeof props.streamKey === "string" && /^(guild|call):/.test(props.streamKey)) return true;
    if (props.isStream === true) return true;
    const p = props.participant;
    if (p && typeof p === "object") {
        if (p.type === "STREAM") return true;
        // stream keys look like "guild:<g>:<c>:<u>" or "call:<c>:<u>"
        if (typeof p.id === "string" && /^(guild|call):/.test(p.id)) return true;
    }
    return false;
}

function matchDomElements(
    elements: Array<HTMLVideoElement | HTMLCanvasElement>,
    userId: string,
    knownStreamId?: string
): HTMLVideoElement | HTMLCanvasElement | null {
    let bestMatch: HTMLVideoElement | HTMLCanvasElement | null = null;
    let bestScore = -1;

    for (const el of elements) {
        if (isVideoEl(el)) {
            if (!el.srcObject && el.readyState === 0) continue;
        } else if (el.width < 120 || el.height < 90) {
            continue;
        }

        let fiber = getReactFiber(el);
        let matchedUser = false;
        let matchedStreamId = false;
        let isScreenshare = false;

        if (isVideoEl(el) && streamMatchesId(el.srcObject, knownStreamId)) {
            matchedStreamId = true;
            matchedUser = true;
        }

        for (let depth = 0; fiber && depth < 24; depth++) {
            const props = fiber.memoizedProps || fiber.pendingProps;
            if (props && typeof props === "object") {
                if (isGoLiveScreenshareProps(props)) {
                    isScreenshare = true;
                    break;
                }

                if (knownStreamId && props.streamId != null && String(props.streamId) === knownStreamId) {
                    matchedStreamId = true;
                    matchedUser = true;
                }

                const propUserId =
                    props.userId ??
                    props.participant?.user?.id ??
                    (typeof props.participant?.id === "string" && ID_RE.test(props.participant.id)
                        ? props.participant.id
                        : undefined) ??
                    props.user?.id;

                if (propUserId === userId) {
                    matchedUser = true;
                }
            }
            fiber = fiber.return;
        }

        if ((isScreenshare && !matchedStreamId) || !matchedUser) continue;

        let score = 0;
        if (isVideoEl(el)) score += 20;
        if (matchedStreamId) score += 15;
        if (isVideoEl(el) && el.readyState >= 2 && el.videoWidth > 0) score += 30;
        if (isVideoEl(el) && isStream(el.srcObject)) score += 10;

        if (score > bestScore) {
            bestScore = score;
            bestMatch = el;
        }
    }

    return bestMatch;
}

function findUserCameraInDom(userId: string): HTMLVideoElement | HTMLCanvasElement | null {
    // Fast path: reuse cached WeakRef if element is still mounted and valid
    const cached = cachedVideoElements.get(userId)?.deref();
    if (cached && cached.isConnected) {
        if (isVideoEl(cached) && (cached.srcObject || cached.readyState >= 2)) {
            return cached;
        }
        if (isCanvasEl(cached) && cached.width >= 120) {
            return cached;
        }
    }

    const knownStreamId = cameraStreamIds.get(userId);

    // Scan ONLY <video> elements first (very small list, fast)
    const videos = queryAll<HTMLVideoElement>("video");
    let match = matchDomElements(videos, userId, knownStreamId);

    // Only scan <canvas> if no <video> matched
    if (!match) {
        const canvases = queryAll<HTMLCanvasElement>("canvas");
        match = matchDomElements(canvases, userId, knownStreamId);
    }

    if (match) {
        cachedVideoElements.set(userId, new WeakRef(match));
    }
    return match;
}

function findUserCameraInMediaEngine(userId: string): MediaStream | null {
    try {
        const engine = MediaEngineStore?.getMediaEngine?.();
        if (!engine) return null;

        const currentUserId = UserStore.getCurrentUser()?.id;
        const connections: any[] = engine.connections ? Array.from(engine.connections) : [];

        for (const conn of connections) {
            if (conn.context && conn.context !== "default") continue;

            if (userId === currentUserId) {
                const localStream: MediaStream | undefined = conn.input?.getVideoStream?.();
                if (localStream && localStream.getVideoTracks().some(t => t.readyState === "live")) {
                    return localStream;
                }
            }

            const videoStreams = conn.videoStreams || conn.remoteStreams;
            if (videoStreams) {
                const entry =
                    videoStreams instanceof Map ? videoStreams.get(userId) : videoStreams[userId];
                if (isStream(entry) && entry.getVideoTracks().some(t => t.readyState === "live")) {
                    return entry;
                }
            }
        }
    } catch {}
    return null;
}

function findUserCameraSource(userId: string): DiscoveredSource | null {
    const el = findUserCameraInDom(userId);
    if (el) {
        const stream =
            isVideoEl(el) && isStream(el.srcObject)
                ? el.srcObject
                : undefined;
        const width =
            isVideoEl(el) ? el.videoWidth : el.width;
        return { element: el, stream, width };
    }

    const engineStream = findUserCameraInMediaEngine(userId);
    if (engineStream) {
        const track = engineStream.getVideoTracks()[0];
        const width = track?.getSettings?.().width || 0;
        return { stream: engineStream, width };
    }

    return null;
}

function isSourceReady(src: DiscoveredSource | null): boolean {
    if (!src) return false;
    if (isVideoEl(src.element)) {
        return src.element.readyState >= 2 && src.element.videoWidth > 0 && src.element.videoHeight > 0;
    }
    if (isCanvasEl(src.element)) {
        return src.element.width > 0 && src.element.height > 0;
    }
    if (src.stream) {
        return src.stream.getVideoTracks().some(t => t.readyState === "live");
    }
    return false;
}

async function waitForCameraSource(userId: string, timeoutMs = 2500): Promise<DiscoveredSource | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const src = findUserCameraSource(userId);
        if (isSourceReady(src)) return src;
        // works without a preview on screen (another channel, minimized window)
        if (shouldUseDirectTrack() && getCameraStreamId(userId)) {
            const h = acquireStream(userId);
            if (h) {
                setTimeout(() => h.release(), 3000);
                return { stream: h.stream, width: h.stream.getVideoTracks()[0]?.getSettings?.().width || 0 };
            }
        }
        await new Promise(r => setTimeout(r, 150));
    }
    return findUserCameraSource(userId);
}

function shouldUseDirectTrack(): boolean {
    const mode = settings.store.captureMode;
    if (mode === "canvas") return false;
    if (mode === "direct") return true;
    return !directTrackFailed;
}

function getOrCreateCaptureSession(userId: string, initialSource: DiscoveredSource): CaptureSession | null {
    const existing = captureSessions.get(userId);
    if (existing) {
        const alive = existing.stream.getVideoTracks().some(t => t.readyState === "live");
        if (alive) return existing;
        destroyCaptureSession(userId);
    }

    // 1. ZERO-COPY DIRECT TRACK PATH (~0% JS CPU)
    if (shouldUseDirectTrack()) {
        const session = createDirectSession(userId, initialSource);
        if (session) {
            captureSessions.set(userId, session);
            refreshSinkWants(userId);
            return session;
        }
    }

    // 2. DEMAND-DRIVEN CANVAS FALLBACK (rVFC + frame deduplication + captureStream(0))
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";

    const targetFps = Math.min(60, Math.max(10, Number(settings.store.fps) || 30));
    const minFrameIntervalMs = 1000 / targetFps;
    const maxWidth = Math.max(0, Number(settings.store.maxWidth) || 0);

    let currentElement: HTMLVideoElement | HTMLCanvasElement | null = initialSource.element ?? null;
    let helperVideo: HTMLVideoElement | null = null;

    if (!currentElement && initialSource.stream) {
        helperVideo = document.createElement("video");
        helperVideo.muted = true;
        helperVideo.playsInline = true;
        helperVideo.autoplay = true;
        helperVideo.srcObject = initialSource.stream;
        helperVideo.play().catch(() => {});
        currentElement = helperVideo;
    }

    // captureStream(0) only emits frames when we explicitly call requestFrame()
    const captureStream = canvas.captureStream(0);
    const canvasTrack = captureStream.getVideoTracks()[0] as any;

    let active = true;
    let lastDrawTime = 0;
    let lastDecodedFrames = -1;
    let lastMediaTime = -1;
    let rVfcHandle: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let rVfcVideo: HTMLVideoElement | null = null;

    const drawIfNew = (now: number, force = false) => {
        if (!active) return;
        if (!force && now - lastDrawTime < minFrameIntervalMs - 2) return;

        if (!currentElement || (!helperVideo && !currentElement.isConnected)) {
            cachedVideoElements.delete(userId);
            const rediscovered = findUserCameraInDom(userId);
            if (!rediscovered) return;
            currentElement = rediscovered;
            lastDecodedFrames = -1;
            lastMediaTime = -1;
        }

        let srcW = 0;
        let srcH = 0;

        if (isVideoEl(currentElement)) {
            if (currentElement.readyState < 2 || currentElement.videoWidth === 0 || currentElement.videoHeight === 0) {
                return;
            }
            // Skip duplicate draws if the video hasn't decoded a new frame
            const decoded = (currentElement as any).webkitDecodedFrameCount;
            if (!force && typeof decoded === "number") {
                if (decoded === lastDecodedFrames) return;
                lastDecodedFrames = decoded;
            } else if (!force) {
                if (currentElement.currentTime === lastMediaTime) return;
                lastMediaTime = currentElement.currentTime;
            }
            srcW = currentElement.videoWidth;
            srcH = currentElement.videoHeight;
        } else {
            if (currentElement.width === 0 || currentElement.height === 0) return;
            srcW = currentElement.width;
            srcH = currentElement.height;
        }

        let dstW = srcW;
        let dstH = srcH;
        if (maxWidth > 0 && dstW > maxWidth) {
            const scale = maxWidth / dstW;
            dstW = Math.round(dstW * scale);
            dstH = Math.round(dstH * scale);
        }
        dstW = Math.max(2, dstW & ~1);
        dstH = Math.max(2, dstH & ~1);

        if (canvas.width !== dstW || canvas.height !== dstH) {
            canvas.width = dstW;
            canvas.height = dstH;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "low";
        }

        try {
            ctx.drawImage(currentElement, 0, 0, dstW, dstH);
            canvasTrack?.requestFrame?.();
            lastDrawTime = now;
        } catch {}
    };

    const scheduleNext = () => {
        if (!active) return;

        // Use rVFC when visible & supported on HTMLVideoElement (vsync-aligned, zero wasted wakes)
        if (
            !document.hidden &&
            isVideoEl(currentElement) &&
            typeof (currentElement as any).requestVideoFrameCallback === "function"
        ) {
            rVfcVideo = currentElement;
            rVfcHandle = (currentElement as any).requestVideoFrameCallback((now: number) => {
                rVfcHandle = null;
                rVfcVideo = null;
                drawIfNew(now);
                scheduleNext();
            });
            return;
        }

        // Low-overhead fallback when Discord window is occluded or rendering to <canvas>
        fallbackTimer = setTimeout(() => {
            fallbackTimer = null;
            drawIfNew(performance.now());
            scheduleNext();
        }, Math.max(16, Math.round(minFrameIntervalMs)));
    };

    const onVisibilityChange = () => {
        if (!active) return;
        if (rVfcHandle != null && rVfcVideo) {
            try { (rVfcVideo as any).cancelVideoFrameCallback?.(rVfcHandle); } catch {}
            rVfcHandle = null;
            rVfcVideo = null;
        }
        if (fallbackTimer != null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
        scheduleNext();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    // Draw initial frame immediately and begin frame-synced loop
    drawIfNew(performance.now(), true);
    scheduleNext();

    const session: CaptureSession = {
        userId,
        mode: "canvas",
        stream: captureStream,
        sourceWidth: initialSource.width,
        stop: () => {
            active = false;
            document.removeEventListener("visibilitychange", onVisibilityChange);
            if (rVfcHandle != null && rVfcVideo) {
                try { (rVfcVideo as any).cancelVideoFrameCallback?.(rVfcHandle); } catch {}
            }
            if (fallbackTimer != null) {
                clearTimeout(fallbackTimer);
            }
            for (const track of captureStream.getTracks()) {
                try { track.stop(); } catch {}
            }
            if (helperVideo) {
                helperVideo.srcObject = null;
                helperVideo = null;
            }
            // Release backing store memory immediately
            canvas.width = 1;
            canvas.height = 1;
        },
        viewers: new Set(),
    };

    captureSessions.set(userId, session);
    return session;
}

function destroyCaptureSession(userId: string) {
    const session = captureSessions.get(userId);
    if (!session) return;
    captureSessions.delete(userId);
    session.stop?.();
    refreshSinkWants(userId);
}

function closeViewerConnection(viewerId: string) {
    const conn = viewerConnections.get(viewerId);
    if (!conn) return;
    viewerConnections.delete(viewerId);

    if (conn.verifyTimer) clearTimeout(conn.verifyTimer);
    try { conn.pc.close(); } catch {}

    const session = captureSessions.get(conn.userId);
    if (session) {
        session.viewers.delete(viewerId);
        if (session.viewers.size === 0) {
            destroyCaptureSession(conn.userId);
        }
    }
}

function closeAllViewersForUser(userId: string) {
    for (const [viewerId, conn] of Array.from(viewerConnections.entries())) {
        if (conn.userId === userId) {
            closeViewerConnection(viewerId);
        }
    }
    destroyCaptureSession(userId);
}

function closeAllConnections() {
    for (const viewerId of Array.from(viewerConnections.keys())) {
        closeViewerConnection(viewerId);
    }
    for (const userId of Array.from(captureSessions.keys())) {
        destroyCaptureSession(userId);
    }
}

function bumpAllActiveVersions() {
    for (const [userId, camOn] of lastCameraState.entries()) {
        if (camOn) {
            streamVersions.set(userId, (streamVersions.get(userId) ?? 0) + 1);
        }
    }
    refreshUsers(true);
}

function preferLightweightCodecs(transceiver: RTCRtpTransceiver) {
    if (!settings.store.preferHardwareCodec) return;
    try {
        const caps = RTCRtpSender.getCapabilities?.("video");
        if (!caps?.codecs?.length || !transceiver.setCodecPreferences) return;

        const h264: typeof caps.codecs = [];
        const vp8: typeof caps.codecs = [];
        const rest: typeof caps.codecs = [];

        for (const codec of caps.codecs) {
            const mime = codec.mimeType.toLowerCase();
            if (mime === "video/h264") h264.push(codec);
            else if (mime === "video/vp8") vp8.push(codec);
            else rest.push(codec);
        }

        const ordered = [...h264, ...vp8, ...rest];
        if (ordered.length > 0) {
            transceiver.setCodecPreferences(ordered);
        }
    } catch {}
}

async function applySenderEncodingLimits(sender: RTCRtpSender, session: CaptureSession) {
    try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
        }

        const fpsSetting = Number(settings.store.fps);
        // Discord delivers at most 30 fps; a cap of exactly 30 would drop frames on small jitter, hence the headroom
        const targetFps = fpsSetting === 0 || fpsSetting >= 30 ? 60 : Math.max(10, fpsSetting || 30);
        const bitrateBps = Math.min(50000, Math.max(250, Number(settings.store.maxBitrateKbps) || 20000)) * 1000;
        const maxWidth = Math.max(0, Number(settings.store.maxWidth) || 0);

        params.encodings[0].maxBitrate = bitrateBps;
        params.encodings[0].maxFramerate = targetFps;

        // In direct mode, let WebRTC's native scaler downscale instead of JS Canvas
        if (session.mode === "direct" && maxWidth > 0 && session.sourceWidth > maxWidth) {
            params.encodings[0].scaleResolutionDownBy = Math.max(1, session.sourceWidth / maxWidth);
        } else {
            params.encodings[0].scaleResolutionDownBy = 1;
        }

        // "maintain-framerate" shrank the picture (720p -> 360p) before WebRTC had measured the link
        (params as any).degradationPreference = "maintain-resolution";
        (params.encodings[0] as any).priority = "high";
        (params.encodings[0] as any).networkPriority = "high";
        await sender.setParameters(params);
    } catch {}
}

function waitForIceGathering(pc: RTCPeerConnection, maxMs = 1200): Promise<void> {
    return new Promise((resolve) => {
        if (pc.iceGatheringState === "complete") {
            resolve();
            return;
        }
        let done = false;
        let shortTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(hardTimer);
            if (shortTimer) clearTimeout(shortTimer);
            pc.removeEventListener("icegatheringstatechange", onState);
            pc.removeEventListener("icecandidate", onCand);
            resolve();
        };

        const onState = () => {
            if (pc.iceGatheringState === "complete") finish();
        };

        const onCand = (ev: RTCPeerConnectionIceEvent) => {
            if (!ev.candidate) {
                finish();
            } else if (!shortTimer && ev.candidate.candidate?.includes("typ host")) {
                shortTimer = setTimeout(finish, 150);
            }
        };

        const hardTimer = setTimeout(finish, maxMs);
        pc.addEventListener("icegatheringstatechange", onState);
        pc.addEventListener("icecandidate", onCand);
    });
}

function boostBitrateSdp(sdp: string): string {
    const kbps = Math.min(50000, Math.max(250, Number(settings.store.maxBitrateKbps) || 20000));
    const start = Math.round(kbps * 0.75);
    const min = Math.round(kbps * 0.4);
    const extra = `x-google-min-bitrate=${min};x-google-start-bitrate=${start};x-google-max-bitrate=${kbps}`;
    const EOL = String.fromCharCode(13, 10);
    const lines = sdp.split(EOL);
    const videoPts = new Set<string>();
    for (const l of lines) {
        const m = l.match(/^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//i);
        if (m) videoPts.add(m[1]);
    }
    const seen = new Set<string>();
    const out = lines.map(l => {
        const m = l.match(/^a=fmtp:(\d+) (.*)$/);
        if (m && videoPts.has(m[1]) && !m[2].includes("x-google-")) {
            seen.add(m[1]);
            return `${l};${extra}`;
        }
        return l;
    });
    // codecs without an fmtp line (e.g. VP8) get one
    const final: string[] = [];
    for (const l of out) {
        final.push(l);
        const m = l.match(/^a=rtpmap:(\d+) /);
        if (m && videoPts.has(m[1]) && !seen.has(m[1])) final.push(`a=fmtp:${m[1]} ${extra}`);
    }
    return final.join(EOL);
}

// ---------- track watcher: Discord swaps the stream (e.g. on Pop Out) ----------

let trackWatchTimer: ReturnType<typeof setInterval> | null = null;

let trackSwaps = 0;

function isTrackRendered(track: MediaStreamTrack): boolean {
    for (const v of queryAll<HTMLVideoElement>("video")) {
        const so: any = v.srcObject;
        if (v.isConnected && isStream(so) && so.getVideoTracks().includes(track)) return true;
    }
    return false;
}

/** Real frame rate of a track (independent of Discord's window repaint). */
async function measureTrackFps(track: MediaStreamTrack, ms = 2000): Promise<number | null> {
    const MSTP = (window as any).MediaStreamTrackProcessor;
    if (!MSTP) return null;
    const clone = track.clone();
    try {
        const reader = new MSTP({ track: clone }).readable.getReader();
        let frames = 0;
        const end = performance.now() + ms;
        while (performance.now() < end) {
            const r = await Promise.race([
                reader.read(),
                new Promise<any>(res => setTimeout(() => res({ timeout: true }), Math.max(1, end - performance.now()))),
            ]);
            if (r?.timeout || r?.done) break;
            r.value?.close?.();
            frames++;
        }
        reader.cancel().catch(() => { });
        return frames / (ms / 1000);
    } catch {
        return null;
    } finally {
        clone.stop();
    }
}

function watchTracks() {
    for (const session of captureSessions.values()) {
        if (session.mode !== "direct") continue;
        const current = session.sourceTrack;
        const live = current?.readyState === "live";
        let next: MediaStreamTrack | undefined;
        let handle: StreamHandle | undefined;

        const id = getCameraStreamId(session.userId);
        if (live && session.handle && (!id || session.handle.streamId === id)) continue;

        handle = acquireStream(session.userId) ?? undefined;
        next = handle?.stream.getVideoTracks().find(t => t.readyState === "live");
        if (!next) {
            // without our own handle we depend on Discord's preview
            if (live && isTrackRendered(current!)) continue;
            cachedVideoElements.delete(session.userId);
            next = findUserCameraSource(session.userId)?.stream?.getVideoTracks().find(t => t.readyState === "live");
            if (!next || next === current) continue;
        }

        const oldHandle = session.handle;
        session.handle = handle;
        if (next !== current) {
            logger.info("Swapping camera track without disconnecting viewers");
            trackSwaps++;
            session.sourceTrack = next;
            session.sourceWidth = next.getSettings?.().width || session.sourceWidth;
            if (session.pump) session.pump.setSource(next);
            else setSessionTrack(session, cloneForEncoding(next));
        }
        oldHandle?.release();
    }
}

async function handleOfferCommand(cmd: Extract<SignalingCommand, { type: "offer"; }>) {
    if (!Native) return;
    closeViewerConnection(cmd.viewerId);

    try {
        const source = await waitForCameraSource(cmd.userId, 2500);
        if (!source) {
            await Native.submitAnswer(cmd.requestId, null);
            return;
        }

        const session = getOrCreateCaptureSession(cmd.userId, source);
        const videoTrack = session?.stream.getVideoTracks()[0];
        if (!session || !videoTrack) {
            await Native.submitAnswer(cmd.requestId, null);
            return;
        }

        const pc = new RTCPeerConnection({ iceServers: [] });
        const connRecord: ViewerConnection = { viewerId: cmd.viewerId, userId: cmd.userId, pc };
        viewerConnections.set(cmd.viewerId, connRecord);
        session.viewers.add(cmd.viewerId);

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                closeViewerConnection(cmd.viewerId);
            }
        };

        // the sender reads x-google-* from the RECEIVER's description, so the offer is patched, not the answer
        const offer = cmd.offer as RTCSessionDescriptionInit;
        await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: boostBitrateSdp(offer.sdp ?? "") }));

        const videoTransceiver = pc.getTransceivers().find(t => t.receiver.track?.kind === "video");
        let sender: RTCRtpSender;

        if (videoTransceiver) {
            preferLightweightCodecs(videoTransceiver);
            videoTransceiver.direction = "sendonly";
            await videoTransceiver.sender.replaceTrack(videoTrack);
            sender = videoTransceiver.sender;
        } else {
            sender = pc.addTrack(videoTrack, session.stream);
        }

        connRecord.sender = sender;
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await applySenderEncodingLimits(sender, session);
        await waitForIceGathering(pc, 1200);

        const localDesc = pc.localDescription;
        if (!localDesc) {
            closeViewerConnection(cmd.viewerId);
            await Native.submitAnswer(cmd.requestId, null);
            return;
        }

        await Native.submitAnswer(cmd.requestId, {
            type: localDesc.type,
            sdp: localDesc.sdp,
        });

        // One-time verification in "auto" mode: if direct native track encodes 0 frames, auto-fallback to Canvas
        if (session.mode === "direct" && settings.store.captureMode === "auto" && !directTrackVerified) {
            connRecord.verifyTimer = setTimeout(async () => {
                if (viewerConnections.get(cmd.viewerId)?.pc !== pc) return;
                if (pc.connectionState !== "connected") return;
                try {
                    const stats = await pc.getStats();
                    let framesEncoded = 0;
                    let bytesSent = 0;
                    stats.forEach((report: any) => {
                        if (report.type === "outbound-rtp" && report.kind === "video") {
                            framesEncoded += report.framesEncoded || 0;
                            bytesSent += report.bytesSent || 0;
                        }
                    });

                    if (framesEncoded > 0 || bytesSent > 0) {
                        directTrackVerified = true;
                        logger.info("Zero-copy Direct Track capture verified active.");
                    } else {
                        logger.warn("Direct Track produced 0 encoded frames on this client; switching to frame-synced Canvas fallback.");
                        directTrackFailed = true;
                        closeAllConnections();
                        bumpAllActiveVersions();
                    }
                } catch {}
            }, 2500);
        }
    } catch (err) {
        logger.error("Failed to handle WebRTC offer:", err);
        closeViewerConnection(cmd.viewerId);
        await Native.submitAnswer(cmd.requestId, null);
    }
}

function handleLookupTarget(target: string) {
    const cleaned = target.trim();
    if (!cleaned) return;
    const lower = cleaned.toLowerCase();

    try {
        if (ID_RE.test(cleaned)) {
            watchedUserIds.add(cleaned);
            if (UserStore.getUser(cleaned)) refreshUsers(true);
            else ensureUserLoaded(cleaned);
            return;
        }

        const allUsers = Object.values(UserStore.getUsers?.() || {}) as any[];
        const found = allUsers.find(
            u =>
                u?.username?.toLowerCase() === lower ||
                u?.globalName?.toLowerCase() === lower
        );
        if (found?.id) {
            watchedUserIds.add(found.id);
            refreshUsers(true);
        }
    } catch {}
}

// ---------- pinned people (persistent, by Discord ID) ----------

function loadPinned(): string[] {
    return (settings.store.pinnedIds || "").split(",").map(s => s.trim()).filter(s => ID_RE.test(s));
}

function savePinned(ids: string[]) {
    settings.store.pinnedIds = Array.from(new Set(ids)).join(",");
}

function isPinned(userId: string) {
    return loadPinned().includes(userId);
}

function pinUser(userId: string) {
    if (!ID_RE.test(userId)) return;
    savePinned([...loadPinned(), userId]);
    watchedUserIds.add(userId);
    ensureUserLoaded(userId);
    refreshUsers(true);
}

function unpinUser(userId: string) {
    savePinned(loadPinned().filter(id => id !== userId));
    watchedUserIds.delete(userId);
    refreshUsers(true);
}

const fetchAttempted = new Set<string>();

/** People outside the channel or cache: fetch the profile the way the client does when a profile is opened. */
function ensureUserLoaded(userId: string) {
    if (!ID_RE.test(userId) || UserStore.getUser(userId) || fetchAttempted.has(userId)) return;
    fetchAttempted.add(userId);
    UserUtils.getUser(userId)
        .then(() => refreshUsers(true))
        .catch(err => logger.warn("Failed to fetch user profile:", err));
}

// ---------- pin candidates: DMs + friends ----------

let lastCandidatesHash = "";
let candidatesTimer: ReturnType<typeof setInterval> | null = null;

function buildCandidates(): Candidate[] {
    const out = new Map<string, Candidate>();
    const add = (id: string, source: Candidate["source"]) => {
        if (out.has(id)) return;
        const user = UserStore.getUser(id);
        if (!user || (user as any).bot) return;
        out.set(id, {
            userId: id,
            username: user.username,
            displayName: getDisplayName(user),
            avatarUrl: getHighResAvatarUrl(user).replace("size=512", "size=64"),
            source,
        });
    };
    try {
        const dmChannels: any[] = (ChannelStore as any).getSortedPrivateChannels?.() ?? [];
        for (const ch of dmChannels) {
            const ids: string[] = ch?.recipients ?? [];
            if (ids.length === 1) add(ids[0], "dm");
        }
    } catch { }
    try {
        for (const id of RelationshipStore.getFriendIDs()) add(id, "friend");
    } catch { }
    return Array.from(out.values());
}

function syncCandidates(force = false) {
    if (!running || !Native) return;
    const list = buildCandidates();
    const hash = JSON.stringify(list);
    if (!force && hash === lastCandidatesHash) return;
    lastCandidatesHash = hash;
    Native.syncCandidates(list).catch(() => { });
}

// ---------- diagnostics ----------

function fiberSummary(el: Element) {
    const seen: Record<string, unknown> = {};
    let fiber = getReactFiber(el);
    const userIds = new Set<string>();
    for (let depth = 0; fiber && depth < 24; depth++) {
        const p = fiber.memoizedProps;
        if (p && typeof p === "object") {
            const uid = p.userId ?? p.participant?.user?.id ?? p.user?.id;
            if (typeof uid === "string") userIds.add(uid);
            for (const k of ["context", "mediaContext", "streamId", "streamKey", "isStream", "videoComponent"]) {
                if (p[k] != null && !(k in seen)) seen[k] = typeof p[k] === "object" || typeof p[k] === "function" ? `[${typeof p[k]}]` : p[k];
            }
            if (p.participant && !("participant" in seen)) {
                seen.participant = {
                    type: p.participant.type,
                    id: typeof p.participant.id === "string" ? p.participant.id.replace(/\d{15,21}/g, m => m === p.participant.user?.id ? "<user>" : "<id>") : p.participant.id,
                    keys: Object.keys(p.participant).slice(0, 25),
                };
            }
            if (depth === 0 || depth === 1) seen[`propsKeys${depth}`] = Object.keys(p).slice(0, 30);
        }
        fiber = fiber.return;
    }
    // only the count, never the IDs themselves
    return { userIdsFound: userIds.size, ...seen };
}

function describeEl(el: Element) {
    const doc = el.ownerDocument === document ? "main" : "popout";
    const anc: string[] = [];
    let cur: Element | null = el.parentElement;
    for (let i = 0; cur && i < 4; i++, cur = cur.parentElement) {
        anc.push((cur.className && typeof cur.className === "string" ? cur.className : cur.tagName).slice(0, 60));
    }
    return { doc, cls: (typeof el.className === "string" ? el.className : "").slice(0, 80), ancestors: anc };
}

async function senderStats(): Promise<any[]> {
    const out: any[] = [];
    for (const conn of viewerConnections.values()) {
        const r: any = { viewer: conn.viewerId.slice(0, 8), state: conn.pc.connectionState };
        try {
            (await conn.pc.getStats()).forEach((s: any) => {
                if (s.type === "outbound-rtp" && s.kind === "video") {
                    Object.assign(r, {
                        fps: s.framesPerSecond,
                        size: `${s.frameWidth}x${s.frameHeight}`,
                        framesEncoded: s.framesEncoded,
                        avgEncodeMs: s.framesEncoded ? +((s.totalEncodeTime / s.framesEncoded) * 1000).toFixed(2) : null,
                        encoder: s.encoderImplementation,
                        hwEncoder: s.powerEfficientEncoder,
                        qualityLimit: s.qualityLimitationReason,
                        qualityLimitDurations: s.qualityLimitationDurations,
                        kbps: null,
                        bytesSent: s.bytesSent,
                        targetBitrate: s.targetBitrate,
                    });
                }
                if (s.type === "codec" && s.mimeType?.startsWith("video/")) r.codec = s.mimeType;
            });
        } catch (err) {
            r.error = String(err);
        }
        out.push(r);
    }
    return out;
}

async function sourceFps(el: HTMLVideoElement, ms = 1500): Promise<number | null> {
    const v = el as any;
    if (typeof v.requestVideoFrameCallback !== "function") return null;
    let frames = 0;
    let on = true;
    const tick = () => { if (!on) return; frames++; v.requestVideoFrameCallback(tick); };
    v.requestVideoFrameCallback(tick);
    await new Promise(r => setTimeout(r, ms));
    on = false;
    return frames / (ms / 1000);
}

async function collectDebugFull() {
    const base: any = collectDebug();
    base.senders = await senderStats();
    base.trackSwaps = trackSwaps;
    base.sessions = Array.from(captureSessions.values()).map(sess => ({
        mode: sess.mode,
        viewers: sess.viewers.size,
        ownStream: !!sess.handle,
        pump: sess.pump?.stats ?? null,
        sourceTrack: sess.sourceTrack ? {
            state: sess.sourceTrack.readyState,
            muted: sess.sourceTrack.muted,
            settings: (({ width, height, frameRate }) => ({ width, height, frameRate }))(sess.sourceTrack.getSettings()),
        } : null,
    }));
    // how many frames Discord really delivers to each <video>
    const vids = queryAll<HTMLVideoElement>("video");
    const [fpsList, trackFpsList] = await Promise.all([
        Promise.all(vids.map(v => sourceFps(v))),
        Promise.all(vids.map(v => {
            const so: any = v.srcObject;
            const t = isStream(so) ? so.getVideoTracks()[0] : null;
            return t ? measureTrackFps(t) : Promise.resolve(null);
        })),
    ]);
    base.videos?.forEach((v: any, i: number) => {
        v.discordRenderFps = fpsList[i];
        v.trackFps = trackFpsList[i];
    });

    // how Discord requests quality from the sender (depends on tile size)
    try {
        const e = MediaEngineStore?.getMediaEngine?.();
        const conn: any = e?.connections ? Array.from(e.connections as Iterable<any>).find((c: any) => c.context === "default") : null;
        if (conn) {
            const safe = (v: any) => { try { return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x))); } catch { return String(v); } };
            const proto = Object.getPrototypeOf(conn);
            base.connDetail = {
                remoteVideoSinkWants: safe(conn.remoteVideoSinkWants),
                localVideoSinkWants: safe(conn.localVideoSinkWants),
                remoteSinkWantsMaxFramerate: conn.remoteSinkWantsMaxFramerate,
                isActiveOutputSinksEnabled: conn.isActiveOutputSinksEnabled,
                useElectronVideo: conn.useElectronVideo,
                currentVideoCodec: conn.currentVideoCodec,
                methods: proto ? Object.getOwnPropertyNames(proto).filter(n => /sink|want|quality|video|resolution|framerate/i.test(n)).slice(0, 60) : [],
            };
        }
    } catch (err) {
        base.connDetail = { error: String(err) };
    }
    return base;
}

function collectDebug() {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    const voiceStates = channelId ? VoiceStateStore.getVoiceStatesForChannel(channelId) || {} : {};

    const userIndex = Object.values(voiceStates).map((vs: any) => vs.userId as string);
    const label = (id: string) => (id === UserStore.getCurrentUser()?.id ? "me" : `user#${userIndex.indexOf(id)}`);

    const videos = queryAll<HTMLVideoElement>("video").map(v => {
        const so: any = v.srcObject;
        const matchesStreamOf = Array.from(cameraStreamIds.entries())
            .filter(([, sid]) => streamMatchesId(so, sid))
            .map(([uid]) => label(uid));
        const domMatch = userIndex.filter(uid => findUserCameraInDom(uid) === v).map(label);
        return {
            ...describeEl(v),
            streamObjId: isStream(so) ? so.id : null,
            matchesStreamOf,
            pickedForUser: domMatch,
            readyState: v.readyState,
            size: `${v.videoWidth}x${v.videoHeight}`,
            paused: v.paused,
            srcObject: so ? (isStream(so) ? "MediaStream" : typeof so) : null,
            tracks: isStream(so) ? so.getVideoTracks().map(t => ({ id: t.id, state: t.readyState, label: t.label.slice(0, 40), muted: t.muted })) : [],
            src: v.currentSrc ? v.currentSrc.slice(0, 50) : "",
            fiber: fiberSummary(v),
        };
    });

    const canvases = queryAll<HTMLCanvasElement>("canvas")
        .filter(c => c.width >= 120 && c.height >= 90)
        .map(c => ({ ...describeEl(c), size: `${c.width}x${c.height}`, fiber: fiberSummary(c) }));

    let engine: any = null;
    try {
        const e = MediaEngineStore?.getMediaEngine?.();
        const proto = e ? Object.getPrototypeOf(e) : null;
        engine = {
            present: !!e,
            videoMethods: proto ? Object.getOwnPropertyNames(proto).filter(n => /video|sink|stream|frame/i.test(n)).slice(0, 40) : [],
            connections: e?.connections ? Array.from(e.connections as Iterable<any>).map(c => ({
                context: c.context,
                keys: Object.keys(c).filter(k => /video|stream|sink|remote/i.test(k)).slice(0, 30),
            })) : null,
        };
    } catch (err) {
        engine = { error: String(err) };
    }

    let voiceModule: any = null;
    try {
        const vm = (window as any).DiscordNative?.nativeModules?.requireModule?.("discord_voice");
        voiceModule = vm ? Object.keys(vm).filter(k => /video|sink|frame|stream/i.test(k)).slice(0, 40) : null;
    } catch (err) {
        voiceModule = { error: String(err) };
    }

    cachedVideoElements.clear();
    const users = Object.values(voiceStates).map((vs: any) => {
        const src = findUserCameraSource(vs.userId);
        return {
            user: label(vs.userId),
            streamId: cameraStreamIds.get(vs.userId) ?? null,
            selfVideo: !!vs.selfVideo,
            hasStreamId: cameraStreamIds.has(vs.userId),
            found: src ? (src.element ? src.element.tagName : "engineStream") : null,
            hasMediaStream: !!src?.stream,
            ready: isSourceReady(src),
            session: captureSessions.get(vs.userId)?.mode ?? null,
        };
    });

    return {
        plugin: "OBSCameraPublisher v7",
        inVoice: !!channelId,
        windows: allDocs().length,
        captureMode: settings.store.captureMode,
        directTrackVerified,
        directTrackFailed,
        users,
        videos,
        canvases,
        engine,
        voiceModule,
        viewers: viewerConnections.size,
    };
}

async function loopbackTest(track: MediaStreamTrack): Promise<any> {
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    a.onicecandidate = e => { if (e.candidate) b.addIceCandidate(e.candidate).catch(() => { }); };
    b.onicecandidate = e => { if (e.candidate) a.addIceCandidate(e.candidate).catch(() => { }); };
    let gotTrack = false;
    b.ontrack = () => { gotTrack = true; };
    try {
        a.addTrack(track, new MediaStream([track]));
        const offer = await a.createOffer();
        await a.setLocalDescription(offer);
        await b.setRemoteDescription(offer);
        const answer = await b.createAnswer();
        await b.setLocalDescription(answer);
        await a.setRemoteDescription(answer);
        await new Promise(r => setTimeout(r, 3000));
        let framesEncoded = 0, framesDecoded = 0, frameW = 0, frameH = 0;
        let encoder: string | undefined, hw: boolean | undefined, limit: string | undefined;
        (await a.getStats()).forEach((r: any) => {
            if (r.type === "outbound-rtp" && r.kind === "video") {
                encoder = r.encoderImplementation;
                hw = r.powerEfficientEncoder;
                limit = r.qualityLimitationReason;
                framesEncoded += r.framesEncoded || 0;
                frameW = r.frameWidth || frameW;
                frameH = r.frameHeight || frameH;
            }
        });
        (await b.getStats()).forEach((r: any) => {
            if (r.type === "inbound-rtp" && r.kind === "video") framesDecoded += r.framesDecoded || 0;
        });
        return { connection: a.connectionState, gotTrack, framesEncoded, framesDecoded, fps: framesEncoded / 3, size: `${frameW}x${frameH}`, encoder, hw, limit };
    } catch (err) {
        return { error: String(err) };
    } finally {
        a.close();
        b.close();
    }
}

async function runSelfTest() {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    const voiceStates = channelId ? VoiceStateStore.getVoiceStatesForChannel(channelId) || {} : {};
    const me = UserStore.getCurrentUser()?.id;
    const ids = Object.values(voiceStates).map((vs: any) => vs.userId as string);
    cachedVideoElements.clear();

    const results: any[] = [];
    for (const vs of Object.values(voiceStates) as any[]) {
        if (!vs.selfVideo) continue;
        const who = vs.userId === me ? "me" : `user#${ids.indexOf(vs.userId)}`;
        const src = await waitForCameraSource(vs.userId, 1500);
        if (!src) {
            results.push({ who, step: "find-source", ok: false });
            continue;
        }
        const res: any = {
            who,
            source: src.element ? src.element.tagName : "engineStream",
            hasMediaStream: !!src.stream,
            sourceSize: src.element && isVideoEl(src.element) ? `${src.element.videoWidth}x${src.element.videoHeight}` : src.width,
        };
        res.sourceDoc = src.element ? (src.element.ownerDocument === document ? "main" : "popout") : null;
        if (src.element && isVideoEl(src.element) && typeof (src.element as any).requestVideoFrameCallback === "function") {
            const v = src.element as any;
            let frames = 0;
            let on = true;
            const tick = () => { if (!on) return; frames++; v.requestVideoFrameCallback(tick); };
            v.requestVideoFrameCallback(tick);
            await new Promise(r => setTimeout(r, 2000));
            on = false;
            res.discordSourceFps = frames / 2;
        }
        const direct = src.stream?.getVideoTracks().find(t => t.readyState === "live");
        if (direct) {
            res.trackSettings = (({ width, height, frameRate }) => ({ width, height, frameRate }))(direct.getSettings());
            res.directTrack = await loopbackTest(direct);
        }

        if (src.element) {
            // test the canvas (fallback) path
            const canvas = document.createElement("canvas");
            canvas.width = 320; canvas.height = 180;
            const ctx = canvas.getContext("2d")!;
            const stream = canvas.captureStream(15);
            const timer = setInterval(() => { try { ctx.drawImage(src.element!, 0, 0, 320, 180); } catch { } }, 66);
            try {
                ctx.drawImage(src.element, 0, 0, 320, 180);
                const px = ctx.getImageData(0, 0, 320, 180).data;
                let sum = 0;
                for (let i = 0; i < px.length; i += 400) sum += px[i] + px[i + 1] + px[i + 2];
                res.canvasNotBlack = sum > 0;
            } catch (err) {
                res.canvasError = String(err);
            }
            res.canvasTrack = await loopbackTest(stream.getVideoTracks()[0]);
            clearInterval(timer);
            stream.getTracks().forEach(t => t.stop());
        }
        results.push(res);
    }
    return { inVoice: !!channelId, cameras: results.length, results };
}

async function pollLoop() {
    if (!Native) return;

    while (running) {
        try {
            const cmd = await Native.pollCommand(25000);
            if (!running) break;
            if (!cmd) continue;

            if (cmd.type === "offer") {
                handleOfferCommand(cmd);
            } else if (cmd.type === "disconnect") {
                closeViewerConnection(cmd.viewerId);
            } else if (cmd.type === "lookup") {
                handleLookupTarget(cmd.target);
            } else if (cmd.type === "pin") {
                pinUser(cmd.userId);
            } else if (cmd.type === "unpin") {
                unpinUser(cmd.userId);
            } else if (cmd.type === "selftest") {
                runSelfTest()
                    .then(r => Native.submitAnswer(cmd.requestId, r))
                    .catch(err => Native.submitAnswer(cmd.requestId, { error: String(err) }));
            } else if (cmd.type === "debug") {
                collectDebugFull()
                    .then(info => Native.submitAnswer(cmd.requestId, JSON.parse(JSON.stringify(info))))
                    .catch(err => Native.submitAnswer(cmd.requestId, { error: String(err) }));
            }
        } catch (err) {
            if (running) {
                logger.error("Command poll error:", err);
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }
}

function updateCallSyncTimer(inVoiceCall: boolean) {
    if (inVoiceCall && !callSyncTimer) {
        // Gentle 5s safety reconciliation ONLY while in a voice channel
        callSyncTimer = setInterval(() => refreshUsers(), 5000);
    } else if (!inVoiceCall && callSyncTimer) {
        clearInterval(callSyncTimer);
        callSyncTimer = null;
    }
}

function buildPublishedUsers(): PublishedUser[] {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    updateCallSyncTimer(Boolean(channelId));

    const channel = channelId ? ChannelStore.getChannel(channelId) : null;
    const guildId: string | undefined = channel?.guild_id;

    const voiceStates = channelId ? VoiceStateStore.getVoiceStatesForChannel(channelId) || {} : {};
    const inCallIds = new Set(Object.keys(voiceStates));
    const pinned = new Set(loadPinned());
    const allIds = new Set<string>([...inCallIds, ...watchedUserIds, ...pinned]);

    const published: PublishedUser[] = [];

    for (const userId of allIds) {
        const user = UserStore.getUser(userId);
        if (!user) {
            ensureUserLoaded(userId);
            continue;
        }

        const inCall = inCallIds.has(userId);
        const vs = voiceStates[userId];
        const cameraOn = Boolean(inCall && (vs?.selfVideo || cameraStreamIds.has(userId)));

        const prevCam = lastCameraState.get(userId) ?? false;
        if (cameraOn !== prevCam) {
            lastCameraState.set(userId, cameraOn);
            if (cameraOn) {
                streamVersions.set(userId, (streamVersions.get(userId) ?? 0) + 1);
            } else {
                cachedVideoElements.delete(userId);
                closeAllViewersForUser(userId);
            }
        }

        published.push({
            userId,
            username: user.username,
            globalName: user.globalName ?? null,
            displayName: getDisplayName(user, guildId),
            avatarUrl: getHighResAvatarUrl(user, guildId),
            inCall,
            cameraOn,
            pinned: pinned.has(userId),
            streamVersion: streamVersions.get(userId) ?? 0,
        });
    }

    for (const userId of Array.from(lastCameraState.keys())) {
        if (!inCallIds.has(userId) && lastCameraState.get(userId)) {
            lastCameraState.set(userId, false);
            cachedVideoElements.delete(userId);
            closeAllViewersForUser(userId);
        }
    }

    return published;
}

function refreshUsers(force = false) {
    if (!running || !Native) return;

    const users = buildPublishedUsers();
    const hash = JSON.stringify(users);
    if (!force && hash === lastSyncHash) return;
    lastSyncHash = hash;

    Native.syncUsers(users).catch(err => {
        logger.error("Failed to sync users:", err);
    });
}

async function pushRenderOptions() {
    if (!running || !Native) return;
    await Native.updateRenderOptions(getRenderOptions()).catch(() => {});
}

async function restartServer() {
    if (!running || !Native) return;
    closeAllConnections();

    const port = Number(settings.store.port) || 7878;
    const res = await Native.startServer(port, getRenderOptions());
    if (res.ok) {
        logger.info(`Listening at http://127.0.0.1:${res.port}/`);
        lastSyncHash = "";
        refreshUsers(true);
        lastCandidatesHash = "";
        syncCandidates(true);
    } else {
        logger.error(`Failed to bind port ${port}: ${res.error}`);
        showToast({ text: `OBS Camera Publisher: failed to bind port ${port} (${res.error})`, variant: "critical" });
    }
}

const UserContextMenu: NavContextMenuPatchCallback = (children, { user }: { user?: any; }) => {
    if (!user?.id) return;
    const port = Math.min(65535, Math.max(1024, Math.floor(Number(settings.store.port) || 7878)));
    const url = `http://127.0.0.1:${port}/${user.id}`;
    const pinned = isPinned(user.id);

    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem
                id="obs-camera-publisher-pin"
                label={pinned ? "OBS: copy camera link" : "OBS: pin and copy camera link"}
                action={() => {
                    if (!pinned) pinUser(user.id);
                    copyToClipboard(url);
                    showToast({ text: `Copied ${url}`, variant: "success" });
                }}
            />
            {pinned && (
                <Menu.MenuItem
                    id="obs-camera-publisher-unpin"
                    label="OBS: unpin"
                    color="danger"
                    action={() => unpinUser(user.id)}
                />
            )}
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "OBSCameraPublisher",
    description:
        "High-performance plugin that publishes each voice call user's camera (or profile picture when off) at http://127.0.0.1:<port>/<Discord ID> for OBS Browser Sources.",
    authors: [{ name: "Custom Userplugin", id: 0n }],
    settings,

    patches: [
        {
            // Discord gives full quality only to the one focused person. People watched in OBS are treated the same way.
            find: "getSimulcastOverrideQuality",
            replacement: {
                match: /(\i)===(\i)\.selectedParticipantId(?=&&100!==\i)/,
                replace: "($1===$2.selectedParticipantId||$self.wantsFullQuality($1))",
            },
        },
        {
            find: ".mutedFramerate:",
            replacement: {
                match: /this\.isMuted\?(\i)\.mutedFramerate:/,
                replace: "this.isMuted&&!$self.keepFpsWhenMuted()?$1.mutedFramerate:",
            },
        },
    ],

    wantsFullQuality(userId: string) {
        return running && settings.store.fullQuality && captureSessions.has(userId);
    },

    keepFpsWhenMuted() {
        return running && settings.store.smoothWhenMuted;
    },

    contextMenus: {
        "user-context": UserContextMenu,
    },

    flux: {
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates?: VoiceState[]; }) {
            if (!voiceStates?.length) return;
            const currentChan = SelectedChannelStore.getVoiceChannelId();
            for (const vs of voiceStates) {
                if (vs.userId && (!vs.selfVideo || vs.channelId !== currentChan)) {
                    cameraStreamIds.delete(vs.userId);
                }
            }
            refreshUsers();
        },

        VOICE_CHANNEL_SELECT() {
            cameraStreamIds.clear();
            cachedVideoElements.clear();
            closeAllConnections();
            refreshUsers(true);
        },

        RTC_CONNECTION_VIDEO(event: {
            userId?: string;
            streamId?: string | null;
            context?: string;
        }) {
            if (!event?.userId || (event.context && event.context !== "default")) return;
            if (event.streamId) {
                cameraStreamIds.set(event.userId, String(event.streamId));
            } else {
                cameraStreamIds.delete(event.userId);
            }
            refreshUsers();
        },
    },

    async start() {
        if (!Native) {
            logger.error("Native helper unavailable (Desktop Discord / Equibop / Vesktop required).");
            showToast({ text: "OBS Camera Publisher requires Desktop Discord / Equibop / Vesktop.", variant: "critical" });
            return;
        }

        running = true;
        for (const id of loadPinned()) watchedUserIds.add(id);
        await restartServer();
        syncCandidates(true);
        candidatesTimer = setInterval(() => syncCandidates(), 30000);
        trackWatchTimer = setInterval(watchTracks, 500);
        pollLoop();
    },

    async stop() {
        running = false;
        if (candidatesTimer) clearInterval(candidatesTimer);
        if (trackWatchTimer) clearInterval(trackWatchTimer);
        trackWatchTimer = null;
        candidatesTimer = null;
        lastCandidatesHash = "";
        updateCallSyncTimer(false);
        closeAllConnections();
        cameraStreamIds.clear();
        cachedVideoElements.clear();
        lastCameraState.clear();
        lastSyncHash = "";

        if (Native) {
            await Native.stopServer().catch(() => {});
        }
    },
});