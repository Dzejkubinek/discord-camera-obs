/*
 * OBSCameraPublisher - Native HTTP & WebRTC Signaling Server
 * Runs in Electron's Node.js main process. Listens on 127.0.0.1 only.
 */

import type { IpcMainInvokeEvent } from "electron";
import crypto from "node:crypto";
import http from "node:http";

export interface PublishedUser {
    userId: string;
    username: string;
    globalName: string | null;
    displayName: string;
    avatarUrl: string;
    inCall: boolean;
    cameraOn: boolean;
    pinned: boolean;
    streamVersion: number;
}

export interface Candidate {
    userId: string;
    username: string;
    displayName: string;
    avatarUrl: string;
    source: "friend" | "dm";
}

export interface RenderOptions {
    videoFit: "cover" | "contain";
    avatarStyle: "circle" | "contain" | "fill";
    nameMode: "avatar" | "always" | "never";
}

export type SignalingCommand =
    | {
        type: "offer";
        requestId: string;
        viewerId: string;
        target: string;
        userId: string;
        offer: { type: string; sdp: string; };
    }
    | { type: "disconnect"; viewerId: string; }
    | { type: "lookup"; target: string; }
    | { type: "pin"; userId: string; }
    | { type: "unpin"; userId: string; }
    | { type: "debug"; requestId: string; }
    | { type: "selftest"; requestId: string; };

interface ViewerClient {
    viewerId: string;
    target: string;
    res: http.ServerResponse;
    lastPayload: string;
}

interface PendingRequest {
    resolve: (value: any) => void;
    timer: ReturnType<typeof setTimeout>;
}

let server: http.Server | null = null;
let currentPort = 7878;
let renderOptions: RenderOptions = {
    videoFit: "cover",
    avatarStyle: "circle",
    nameMode: "avatar",
};

const usersById = new Map<string, PublishedUser>();
let candidates: Candidate[] = [];
const viewerClients = new Map<string, ViewerClient>();
const dashboardClients = new Set<http.ServerResponse>();
const pendingRequests = new Map<string, PendingRequest>();
const viewerStats = new Map<string, { at: number; target: string; stats: any; }>();

const commandQueue: SignalingCommand[] = [];
let commandWaiter: ((cmd: SignalingCommand | null) => void) | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

const ID_RE = /^\d{15,21}$/;

/** Diagnostics often get pasted in public, so every Discord ID is stripped from them. */
function redactIds(text: string): string {
    return text.replace(/\d{15,21}/g, "<id>");
}

function enqueueCommand(cmd: SignalingCommand) {
    if (commandWaiter) {
        const waiter = commandWaiter;
        commandWaiter = null;
        waiter(cmd);
    } else {
        commandQueue.push(cmd);
    }
}

function requestFromRenderer<T>(build: (requestId: string) => SignalingCommand, timeoutMs: number): Promise<T | null> {
    const requestId = crypto.randomUUID();
    return new Promise<T | null>(resolve => {
        const timer = setTimeout(() => {
            pendingRequests.delete(requestId);
            resolve(null);
        }, timeoutMs);
        pendingRequests.set(requestId, { resolve, timer });
        enqueueCommand(build(requestId));
    });
}

function resolveUser(rawTarget: string): PublishedUser | null {
    const cleaned = rawTarget.trim();
    if (!cleaned) return null;

    const byId = usersById.get(cleaned);
    if (byId) return byId;

    const lower = cleaned.toLowerCase();
    for (const u of usersById.values()) if (u.username.toLowerCase() === lower) return u;
    for (const u of usersById.values()) if (u.globalName && u.globalName.toLowerCase() === lower) return u;
    for (const u of usersById.values()) if (u.displayName.toLowerCase() === lower) return u;
    return null;
}

function buildViewerStatePayload(target: string): string {
    const user = resolveUser(target);
    if (!user) {
        return JSON.stringify({
            found: false,
            target,
            inCall: false,
            cameraOn: false,
            streamVersion: 0,
            options: renderOptions,
        });
    }
    return JSON.stringify({
        found: true,
        target,
        userId: user.userId,
        username: user.username,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        inCall: user.inCall,
        cameraOn: user.cameraOn,
        streamVersion: user.streamVersion,
        options: renderOptions,
    });
}

function broadcastViewerStates() {
    for (const client of viewerClients.values()) {
        const payload = buildViewerStatePayload(client.target);
        if (payload !== client.lastPayload) {
            client.lastPayload = payload;
            try { client.res.write(`event: state\ndata: ${payload}\n\n`); } catch { }
        }
    }
}

function dashboardPayload(): string {
    const users = Array.from(usersById.values())
        .filter(u => u.inCall || u.pinned)
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
    return JSON.stringify({ port: currentPort, users, candidates });
}

function broadcastDashboard() {
    if (dashboardClients.size === 0) return;
    const payload = dashboardPayload();
    for (const res of dashboardClients) {
        try { res.write(`event: users\ndata: ${payload}\n\n`); } catch { }
    }
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error("Body too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try {
                const raw = Buffer.concat(chunks).toString("utf8");
                resolve(raw ? JSON.parse(raw) : {});
            } catch (err) {
                reject(err);
            }
        });
        req.on("error", reject);
    });
}

function safeJsonForScript(value: unknown): string {
    return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function renderViewerHtml(target: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OBS Camera - ${target.replace(/[<>&"]/g, "")}</title>
<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
        width: 100vw; height: 100vh; overflow: hidden;
        background: transparent; user-select: none;
        font-family: "gg sans", "Segoe UI", system-ui, sans-serif;
    }
    #stage {
        position: relative; width: 100vw; height: 100vh;
        display: flex; align-items: center; justify-content: center; overflow: hidden;
    }
    #avatar-wrap {
        position: absolute; inset: 0;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        gap: 3vmin; z-index: 1;
    }
    #avatar-wrap.hidden { visibility: hidden; opacity: 0; }
    #avatar { display: block; opacity: 0; }
    #avatar.loaded { opacity: 1; }
    #avatar.style-circle {
        width: min(65vw, 65vh); height: min(65vw, 65vh);
        border-radius: 50%; object-fit: cover;
    }
    body.with-name #avatar.style-circle { width: min(55vw, 55vh); height: min(55vw, 55vh); }
    #avatar.style-contain { max-width: 100%; max-height: 100%; object-fit: contain; }
    body.with-name #avatar.style-contain { max-height: 80%; }
    #avatar.style-fill { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .name {
        color: #fff; font-weight: 700; line-height: 1.15;
        text-shadow: 0 0.4vmin 1.2vmin rgba(0,0,0,.85), 0 0 0.3vmin rgba(0,0,0,.9);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 94vw;
    }
    #avatar-name { font-size: 9vmin; position: relative; z-index: 2; }
    #avatar.style-fill ~ #avatar-name {
        position: absolute; bottom: 4vmin; left: 50%; transform: translateX(-50%);
    }
    #video-name {
        position: absolute; left: 3vmin; bottom: 3vmin; z-index: 3;
        font-size: 6vmin; padding: 0.6vmin 2vmin; border-radius: 1.5vmin;
        background: rgba(0,0,0,.45); display: none;
    }
    body.name-always #cam.active ~ #video-name { display: block; }
    body:not(.with-name) #avatar-name { display: none; }
    #cam {
        position: absolute; inset: 0; width: 100%; height: 100%;
        visibility: hidden; opacity: 0; z-index: 2; background: transparent;
    }
    #cam.fit-cover { object-fit: cover; }
    #cam.fit-contain { object-fit: contain; }
    #cam.active { visibility: visible; opacity: 1; }
</style>
</head>
<body>
<div id="stage">
    <div id="avatar-wrap">
        <img id="avatar" alt="" decoding="async" />
        <div id="avatar-name" class="name"></div>
    </div>
    <video id="cam" autoplay playsinline muted disablepictureinpicture></video>
    <div id="video-name" class="name"></div>
</div>
<script>
(() => {
    const TARGET = ${safeJsonForScript(target)};
    const params = new URLSearchParams(location.search);
    const paramFit = params.get("fit");
    const paramAvatar = params.get("avatar");
    const paramBg = params.get("bg");
    const paramName = params.get("name");

    if (paramBg) {
        document.documentElement.style.background = paramBg;
        document.body.style.background = paramBg;
    }

    const viewerId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    const videoEl = document.getElementById("cam");
    const avatarWrap = document.getElementById("avatar-wrap");
    const avatarEl = document.getElementById("avatar");
    const avatarName = document.getElementById("avatar-name");
    const videoName = document.getElementById("video-name");

    let pc = null;
    let currentState = null;
    let connectedVersion = -1;
    let connectingVersion = -1;
    let retryTimer = null;
    let retryDelay = 900;
    let disconnectedSent = false;

    function applyStyles(options) {
        const fit = (paramFit === "contain" || paramFit === "cover")
            ? paramFit
            : (options && options.videoFit === "contain" ? "contain" : "cover");
        const avatarStyle = (paramAvatar === "circle" || paramAvatar === "contain" || paramAvatar === "fill")
            ? paramAvatar
            : (options && options.avatarStyle ? options.avatarStyle : "circle");
        const nameMode = (paramName === "avatar" || paramName === "always" || paramName === "never")
            ? paramName
            : (paramName === "0" ? "never" : (options && options.nameMode ? options.nameMode : "avatar"));

        videoEl.classList.remove("fit-cover", "fit-contain");
        videoEl.classList.add("fit-" + fit);
        avatarEl.classList.remove("style-circle", "style-contain", "style-fill");
        avatarEl.classList.add("style-" + avatarStyle);
        document.body.classList.toggle("with-name", nameMode !== "never");
        document.body.classList.toggle("name-always", nameMode === "always");
    }

    function showAvatar() {
        videoEl.classList.remove("active");
        avatarWrap.classList.remove("hidden");
    }

    function showVideo() {
        videoEl.classList.add("active");
        avatarWrap.classList.add("hidden");
    }

    function cleanupWebRTC() {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        connectedVersion = -1;
        connectingVersion = -1;
        videoEl.onloadeddata = null;
        videoEl.onplaying = null;
        if (pc) {
            try { pc.onconnectionstatechange = null; } catch {}
            try { pc.ontrack = null; } catch {}
            try { pc.close(); } catch {}
            pc = null;
        }
        if (videoEl.srcObject) {
            try { for (const t of videoEl.srcObject.getTracks()) t.stop(); } catch {}
            videoEl.srcObject = null;
        }
        showAvatar();
    }

    function waitForIceGathering(peer, maxMs) {
        return new Promise((resolve) => {
            if (peer.iceGatheringState === "complete") { resolve(); return; }
            let done = false;
            let shortTimer = null;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(hardTimer);
                clearTimeout(shortTimer);
                peer.removeEventListener("icegatheringstatechange", onState);
                peer.removeEventListener("icecandidate", onCand);
                resolve();
            };
            const onState = () => { if (peer.iceGatheringState === "complete") finish(); };
            const onCand = (ev) => {
                if (!ev.candidate) finish();
                else if (!shortTimer && ev.candidate.candidate && ev.candidate.candidate.includes("typ host")) {
                    shortTimer = setTimeout(finish, 150);
                }
            };
            const hardTimer = setTimeout(finish, maxMs);
            peer.addEventListener("icegatheringstatechange", onState);
            peer.addEventListener("icecandidate", onCand);
        });
    }

    function scheduleRetry() {
        if (!currentState || !currentState.cameraOn || retryTimer) return;
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 1.6, 5000);
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (currentState && currentState.cameraOn) connectWebRTC(currentState.streamVersion);
        }, delay);
    }

    async function connectWebRTC(streamVersion) {
        if (connectingVersion === streamVersion) return;
        cleanupWebRTC();
        connectingVersion = streamVersion;

        const peer = new RTCPeerConnection({ iceServers: [] });
        pc = peer;
        peer.addTransceiver("video", { direction: "recvonly" });

        peer.ontrack = (ev) => {
            if (pc !== peer) return;
            const stream = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
            videoEl.muted = true;
            videoEl.srcObject = stream;
            videoEl.play().catch(() => {});

            const revealWhenReady = () => {
                if (pc !== peer || !currentState || !currentState.cameraOn) return;
                if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
                    connectedVersion = streamVersion;
                    retryDelay = 900;
                    showVideo();
                }
            };
            // a small buffer smooths out tiny hiccups (local connection)
            try { ev.receiver.jitterBufferTarget = 80; } catch {}
            try { ev.receiver.playoutDelayHint = 0.08; } catch {}
            if ("requestVideoFrameCallback" in videoEl) videoEl.requestVideoFrameCallback(revealWhenReady);
            videoEl.onloadeddata = revealWhenReady;
            videoEl.onplaying = revealWhenReady;

            ev.track.onended = () => {
                if (pc === peer) { showAvatar(); scheduleRetry(); }
            };
        };

        peer.onconnectionstatechange = () => {
            if (pc !== peer) return;
            if (peer.connectionState === "failed" || peer.connectionState === "disconnected" || peer.connectionState === "closed") {
                showAvatar();
                if (currentState && currentState.cameraOn) scheduleRetry();
            }
        };

        try {
            const offer = await peer.createOffer();
            await peer.setLocalDescription(offer);
            await waitForIceGathering(peer, 1200);
            if (pc !== peer) return;

            const res = await fetch("/api/offer", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ viewerId, target: TARGET, offer: peer.localDescription }),
            });
            if (pc !== peer) return;
            if (!res.ok) throw new Error("Offer HTTP " + res.status);

            const data = await res.json();
            if (!data || !data.answer) throw new Error("Empty answer");
            if (pc !== peer) return;
            await peer.setRemoteDescription(new RTCSessionDescription(data.answer));
            connectingVersion = -1;
        } catch {
            if (pc === peer) { cleanupWebRTC(); scheduleRetry(); }
        }
    }

    function handleState(state) {
        currentState = state;
        applyStyles(state.options);

        const name = state.displayName || state.username || "";
        avatarName.textContent = name;
        videoName.textContent = name;

        if (state.avatarUrl && avatarEl.dataset.src !== state.avatarUrl) {
            avatarEl.dataset.src = state.avatarUrl;
            avatarEl.onload = () => avatarEl.classList.add("loaded");
            avatarEl.src = state.avatarUrl;
        } else if (!state.avatarUrl) {
            avatarEl.classList.remove("loaded");
            avatarEl.removeAttribute("src");
            delete avatarEl.dataset.src;
        }

        if (state.found && state.inCall && state.cameraOn) {
            if (connectedVersion !== state.streamVersion && connectingVersion !== state.streamVersion) {
                retryDelay = 900;
                connectWebRTC(state.streamVersion);
            }
        } else {
            cleanupWebRTC();
        }
    }

    let lastFrames = 0, lastAt = 0;
    setInterval(async () => {
        if (!pc) return;
        try {
            const out = { viewerId, target: TARGET, conn: pc.connectionState, visible: document.visibilityState };
            (await pc.getStats()).forEach((r) => {
                if (r.type === "inbound-rtp" && r.kind === "video") {
                    const now = performance.now();
                    out.fps = r.framesPerSecond;
                    out.measuredFps = lastAt ? +(((r.framesDecoded - lastFrames) * 1000) / (now - lastAt)).toFixed(1) : null;
                    lastFrames = r.framesDecoded; lastAt = now;
                    out.size = r.frameWidth + "x" + r.frameHeight;
                    out.framesDecoded = r.framesDecoded;
                    out.framesDropped = r.framesDropped;
                    out.freezeCount = r.freezeCount;
                    out.totalFreezesSec = r.totalFreezesDuration;
                    out.pauseCount = r.pauseCount;
                    out.jitterMs = r.jitter != null ? +(r.jitter * 1000).toFixed(1) : null;
                    out.jitterBufferMs = r.jitterBufferEmittedCount ? +((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000).toFixed(1) : null;
                    out.packetsLost = r.packetsLost;
                    out.decoder = r.decoderImplementation;
                    out.hwDecoder = r.powerEfficientDecoder;
                }
            });
            out.videoEl = videoEl.videoWidth + "x" + videoEl.videoHeight;
            const q = videoEl.getVideoPlaybackQuality ? videoEl.getVideoPlaybackQuality() : null;
            if (q) { out.playbackDropped = q.droppedVideoFrames; out.playbackTotal = q.totalVideoFrames; }
            fetch("/api/viewer-stats", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(out) }).catch(() => {});
        } catch {}
    }, 2000);

    const sseUrl = "/api/events?target=" + encodeURIComponent(TARGET) + "&viewerId=" + encodeURIComponent(viewerId);
    const es = new EventSource(sseUrl);
    es.addEventListener("state", (ev) => {
        try { handleState(JSON.parse(ev.data)); } catch {}
    });
    es.onerror = () => { cleanupWebRTC(); };

    function notifyDisconnect() {
        if (disconnectedSent) return;
        disconnectedSent = true;
        try { es.close(); } catch {}
        cleanupWebRTC();
        try { navigator.sendBeacon("/api/disconnect", JSON.stringify({ viewerId })); } catch {}
    }
    window.addEventListener("pagehide", notifyDisconnect);
    window.addEventListener("beforeunload", notifyDisconnect);
})();
</script>
</body>
</html>`;
}

function renderDashboardHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OBS Camera Publisher</title>
<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
        font-family: "gg sans", "Segoe UI", system-ui, sans-serif;
        background: #1e1f22; color: #f2f3f5; padding: 28px; line-height: 1.5;
    }
    .container { max-width: 860px; margin: 0 auto; }
    h1 { font-size: 22px; margin-bottom: 4px; }
    h2 { font-size: 15px; text-transform: uppercase; letter-spacing: .04em; color: #b5bac1; margin: 26px 0 10px; }
    .sub { color: #b5bac1; font-size: 14px; }
    .card {
        background: #2b2d31; border-radius: 10px; padding: 12px 14px; margin-bottom: 8px;
        display: flex; align-items: center; gap: 14px;
    }
    .avatar { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; background: #1e1f22; flex-shrink: 0; }
    .info { flex: 1; min-width: 0; }
    .name { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .uname { color: #949ba4; font-size: 13px; font-weight: 400; }
    .badge { font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; text-transform: uppercase; }
    .badge.on { background: #23a55a; color: #fff; }
    .badge.off { background: #4e5058; color: #dbdee1; }
    .badge.away { background: #3f4147; color: #949ba4; }
    .badge.pin { background: #5865f2; color: #fff; }
    .url { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; color: #00a8fc; word-break: break-all; }
    .actions { display: flex; gap: 6px; flex-shrink: 0; }
    button, a.btn {
        background: #5865f2; color: #fff; border: none; border-radius: 6px; padding: 7px 11px;
        font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; font-family: inherit;
    }
    button:hover, a.btn:hover { background: #4752c4; }
    .secondary { background: #4e5058 !important; }
    .secondary:hover { background: #6d6f78 !important; }
    .danger { background: #da373c !important; }
    .empty { background: #2b2d31; border-radius: 10px; padding: 20px; text-align: center; color: #b5bac1; font-size: 14px; }
    input[type=search] {
        width: 100%; padding: 10px 12px; border-radius: 8px; border: none; outline: none;
        background: #111214; color: #f2f3f5; font-size: 14px; margin-bottom: 10px; font-family: inherit;
    }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
    code { background: #111214; padding: 1px 6px; border-radius: 4px; font-size: 13px; }
    .tabs { display: flex; gap: 6px; margin-bottom: 10px; }
    .tabs button { background: #2b2d31; }
    .tabs button.active { background: #5865f2; }
</style>
</head>
<body>
<div class="container">
    <h1>OBS Camera Publisher</h1>
    <p class="sub">
        In OBS add a <b>Browser</b> source and paste a person's link. The link is bound to a <b>Discord ID</b>,
        so it always works, even when that person is not in the channel (then it shows their avatar and name).
        Parameters: <code>?name=never|avatar|always</code>, <code>?fit=contain</code>, <code>?avatar=fill</code>.
    </p>
    <div class="row">
        <button id="debug-btn" class="secondary">Copy camera diagnostics</button>
        <span id="debug-msg" class="sub"></span>
    </div>

    <h2>In the voice channel</h2>
    <div id="incall"><div class="empty">Connecting...</div></div>

    <h2>Pinned people</h2>
    <div id="pinned"></div>

    <h2>Add a person</h2>
    <div class="tabs">
        <button data-src="all" class="active">All</button>
        <button data-src="dm">Direct messages</button>
        <button data-src="friend">Friends</button>
    </div>
    <input type="search" id="search" placeholder="Search by name, @username or paste a Discord ID..." />
    <div id="candidates"></div>
</div>
<script>
(() => {
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;" }[c]));
    let data = { port: location.port, users: [], candidates: [] };
    let srcFilter = "all";

    const urlFor = (id) => location.origin + "/" + id;

    async function post(path, body) {
        await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    }

    function userCard(u) {
        const url = urlFor(u.userId);
        const badges =
            (u.inCall ? (u.cameraOn ? '<span class="badge on">Camera</span>' : '<span class="badge off">Avatar</span>') : '<span class="badge away">Not in channel</span>') +
            (u.pinned ? ' <span class="badge pin">Pinned</span>' : '');
        return '<div class="card">' +
            '<img class="avatar" src="' + esc(u.avatarUrl) + '" alt="" />' +
            '<div class="info">' +
                '<div class="name">' + esc(u.displayName) + ' <span class="uname">@' + esc(u.username) + '</span> ' + badges + '</div>' +
                '<div class="url">' + esc(url) + '</div>' +
            '</div>' +
            '<div class="actions">' +
                '<button data-copy="' + esc(url) + '">Copy link</button>' +
                '<a class="btn secondary" href="' + esc(url) + '" target="_blank">Preview</a>' +
                (u.pinned
                    ? '<button class="secondary" data-unpin="' + esc(u.userId) + '">Unpin</button>'
                    : '<button class="secondary" data-pin="' + esc(u.userId) + '">Pin</button>') +
            '</div>' +
        '</div>';
    }

    function candidateCard(c) {
        return '<div class="card">' +
            '<img class="avatar" src="' + esc(c.avatarUrl) + '" alt="" />' +
            '<div class="info">' +
                '<div class="name">' + esc(c.displayName) + ' <span class="uname">@' + esc(c.username) + '</span>' +
                ' <span class="badge away">' + (c.source === "dm" ? "DM" : "Friend") + '</span></div>' +
                '<div class="url">' + esc(c.userId) + '</div>' +
            '</div>' +
            '<div class="actions"><button data-pin="' + esc(c.userId) + '">Pin</button></div>' +
        '</div>';
    }

    function render() {
        const incall = data.users.filter(u => u.inCall);
        const pinned = data.users.filter(u => u.pinned && !u.inCall);
        $("incall").innerHTML = incall.length ? incall.map(userCard).join("") :
            '<div class="empty">You are not in a voice channel.</div>';
        $("pinned").innerHTML = pinned.length ? pinned.map(userCard).join("") :
            '<div class="empty">No pinned people outside the channel. Pin someone below, or in Discord: right-click a person → <b>OBS: pin and copy camera link</b>.</div>';
        renderCandidates();
    }

    function renderCandidates() {
        const q = $("search").value.trim().toLowerCase();
        const known = new Set(data.users.filter(u => u.pinned).map(u => u.userId));
        let list = data.candidates.filter(c => !known.has(c.userId));
        if (srcFilter !== "all") list = list.filter(c => c.source === srcFilter);
        if (q) list = list.filter(c =>
            c.userId === q || c.displayName.toLowerCase().includes(q) || c.username.toLowerCase().includes(q));

        let html = "";
        if (/^\\d{15,21}$/.test(q) && !list.some(c => c.userId === q) && !known.has(q)) {
            html += '<div class="card"><div class="info"><div class="name">ID ' + esc(q) + '</div>' +
                '<div class="uname">Not on the list: the plugin will fetch their avatar and name.</div></div>' +
                '<div class="actions"><button data-pin="' + esc(q) + '">Pin by ID</button></div></div>';
        }
        html += list.slice(0, 60).map(candidateCard).join("");
        $("candidates").innerHTML = html || '<div class="empty">No results.</div>';
    }

    document.addEventListener("click", async (e) => {
        const t = e.target.closest("button");
        if (!t) return;
        if (t.dataset.copy) {
            await navigator.clipboard.writeText(t.dataset.copy);
            const prev = t.textContent;
            t.textContent = "Copied!";
            setTimeout(() => t.textContent = prev, 1200);
        } else if (t.dataset.pin) {
            await post("/api/pin", { userId: t.dataset.pin });
        } else if (t.dataset.unpin) {
            await post("/api/unpin", { userId: t.dataset.unpin });
        } else if (t.dataset.src) {
            srcFilter = t.dataset.src;
            document.querySelectorAll(".tabs button").forEach(b => b.classList.toggle("active", b === t));
            renderCandidates();
        }
    });

    $("search").addEventListener("input", renderCandidates);

    $("debug-btn").addEventListener("click", async () => {
        $("debug-msg").textContent = "Collecting...";
        try {
            const res = await fetch("/api/debug");
            const text = await res.text();
            await navigator.clipboard.writeText(text);
            $("debug-msg").textContent = "Copied to clipboard. Paste it into your bug report.";
        } catch (err) {
            $("debug-msg").textContent = "Error: " + err;
        }
    });

    const es = new EventSource("/api/dashboard-events");
    es.addEventListener("users", (ev) => {
        try { data = JSON.parse(ev.data); render(); } catch {}
    });
})();
</script>
</body>
</html>`;
}

function isAllowedHost(req: http.IncomingMessage): boolean {
    const host = (req.headers.host || "").toLowerCase();
    return host === `127.0.0.1:${currentPort}` || host === `localhost:${currentPort}`;
}

function isSameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // OBS / direct navigation
    return origin === `http://${req.headers.host}`;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    // Protects against DNS rebinding and foreign pages in a browser
    if (!isAllowedHost(req)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
    }

    const method = req.method || "GET";
    const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${currentPort}`);
    const pathname = parsedUrl.pathname;

    if (method === "POST" && !isSameOrigin(req)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
    }

    if (method === "GET" && pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
    }

    if (method === "GET" && (pathname === "/" || pathname === "")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(renderDashboardHtml());
        return;
    }

    if (method === "GET" && pathname === "/api/users") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(dashboardPayload());
        return;
    }

    if (method === "GET" && pathname === "/api/debug") {
        const info: any = await requestFromRenderer<any>(requestId => ({ type: "debug", requestId }), 8000) ?? { error: "renderer did not respond" };
        const now = Date.now();
        for (const [id, v] of viewerStats) if (now - v.at > 15000) viewerStats.delete(id);
        info.obsViewers = Array.from(viewerStats.values()).map(v => {
            const { viewerId, target, ...rest } = v.stats;
            return { viewer: String(viewerId).slice(0, 8), ageSec: Math.round((now - v.at) / 1000), ...rest };
        });
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("```json\n" + redactIds(JSON.stringify(info, null, 2)) + "\n```");
        return;
    }

    if (method === "GET" && pathname === "/api/selftest") {
        const info = await requestFromRenderer<any>(requestId => ({ type: "selftest", requestId }), 30000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(redactIds(JSON.stringify(info ?? { error: "renderer did not respond" }, null, 2)));
        return;
    }

    if (method === "GET" && pathname === "/api/dashboard-events") {
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
        });
        dashboardClients.add(res);
        res.write(`event: users\ndata: ${dashboardPayload()}\n\n`);
        req.on("close", () => { dashboardClients.delete(res); });
        return;
    }

    if (method === "GET" && pathname === "/api/events") {
        const target = (parsedUrl.searchParams.get("target") || "").trim();
        const viewerId = (parsedUrl.searchParams.get("viewerId") || crypto.randomUUID()).trim();

        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
        });

        const payload = buildViewerStatePayload(target);
        viewerClients.set(viewerId, { viewerId, target, res, lastPayload: payload });
        res.write(`event: state\ndata: ${payload}\n\n`);

        if (target && !resolveUser(target)) enqueueCommand({ type: "lookup", target });

        req.on("close", () => {
            if (viewerClients.delete(viewerId)) enqueueCommand({ type: "disconnect", viewerId });
        });
        return;
    }

    if (method === "POST" && pathname === "/api/viewer-stats") {
        try {
            const body = await readJsonBody(req, 16384);
            const id = String(body?.viewerId || "").slice(0, 64);
            if (id) viewerStats.set(id, { at: Date.now(), target: String(body.target || ""), stats: body });
        } catch { }
        res.writeHead(204);
        res.end();
        return;
    }

    if (method === "POST" && (pathname === "/api/pin" || pathname === "/api/unpin")) {
        try {
            const body = await readJsonBody(req, 4096);
            const userId = String(body?.userId || "").trim();
            if (!ID_RE.test(userId)) return sendJson(res, 400, { error: "Invalid user id" });
            enqueueCommand({ type: pathname === "/api/pin" ? "pin" : "unpin", userId });
            return sendJson(res, 200, { ok: true });
        } catch {
            return sendJson(res, 400, { error: "Bad request" });
        }
    }

    if (method === "POST" && pathname === "/api/disconnect") {
        try {
            const body = await readJsonBody(req, 4096);
            const viewerId = String(body?.viewerId || "").trim();
            if (viewerId) {
                const client = viewerClients.get(viewerId);
                viewerClients.delete(viewerId);
                if (client) { try { client.res.end(); } catch { } }
                enqueueCommand({ type: "disconnect", viewerId });
            }
        } catch { }
        res.writeHead(204);
        res.end();
        return;
    }

    if (method === "POST" && pathname === "/api/offer") {
        try {
            const body = await readJsonBody(req);
            const viewerId = String(body.viewerId || "").trim();
            const target = String(body.target || "").trim();
            const { offer } = body;

            if (!viewerId || !target || !offer || !offer.sdp || !offer.type) {
                return sendJson(res, 400, { error: "Invalid offer payload" });
            }

            const user = resolveUser(target);
            if (!user || !user.inCall || !user.cameraOn) {
                return sendJson(res, 409, { error: "User camera is not active" });
            }

            const answer = await requestFromRenderer<{ type: string; sdp: string; }>(requestId => ({
                type: "offer",
                requestId,
                viewerId,
                target,
                userId: user.userId,
                offer: { type: String(offer.type), sdp: String(offer.sdp) },
            }), 10000);

            if (!answer) return sendJson(res, 503, { error: "Camera stream unavailable" });
            return sendJson(res, 200, { answer });
        } catch (err: any) {
            return sendJson(res, 400, { error: err?.message || "Bad request" });
        }
    }

    if (method === "GET") {
        let target = pathname.replace(/^\/+|\/+$/g, "");
        try { target = decodeURIComponent(target); } catch { }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(renderViewerHtml(target));
        return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
}

function cleanupServerState() {
    if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
    }
    if (commandWaiter) {
        const w = commandWaiter;
        commandWaiter = null;
        w(null);
    }
    commandQueue.length = 0;

    for (const [id, pending] of pendingRequests) {
        clearTimeout(pending.timer);
        pending.resolve(null);
        pendingRequests.delete(id);
    }
    for (const client of viewerClients.values()) {
        try { client.res.end(); } catch { }
    }
    viewerClients.clear();
    for (const res of dashboardClients) {
        try { res.end(); } catch { }
    }
    dashboardClients.clear();
}

export async function stopServer(_: IpcMainInvokeEvent): Promise<void> {
    cleanupServerState();
    const srv = server;
    server = null;
    if (!srv) return;
    try { (srv as any).closeAllConnections?.(); } catch { }
    await new Promise<void>(resolve => { srv.close(() => resolve()); });
}

export async function startServer(
    event: IpcMainInvokeEvent,
    port: number,
    options: RenderOptions
): Promise<{ ok: boolean; port: number; error?: string; }> {
    await stopServer(event);

    const safePort = Math.min(65535, Math.max(1024, Math.floor(Number(port) || 7878)));
    currentPort = safePort;
    renderOptions = { ...options };

    const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch(() => {
            if (!res.headersSent) {
                res.writeHead(500);
                res.end("Internal Server Error");
            }
        });
    });

    return await new Promise(resolve => {
        srv.once("error", (err: NodeJS.ErrnoException) => {
            server = null;
            resolve({ ok: false, port: safePort, error: err.message });
        });
        srv.listen(safePort, "127.0.0.1", () => {
            server = srv;
            keepaliveTimer = setInterval(() => {
                for (const c of viewerClients.values()) { try { c.res.write(": keepalive\n\n"); } catch { } }
                for (const r of dashboardClients) { try { r.write(": keepalive\n\n"); } catch { } }
            }, 25000);
            resolve({ ok: true, port: safePort });
        });
    });
}

export async function updateRenderOptions(_: IpcMainInvokeEvent, options: RenderOptions): Promise<void> {
    renderOptions = { ...options };
    broadcastViewerStates();
}

export async function syncUsers(_: IpcMainInvokeEvent, users: PublishedUser[]): Promise<void> {
    usersById.clear();
    for (const u of users) usersById.set(u.userId, u);
    broadcastViewerStates();
    broadcastDashboard();
}

export async function syncCandidates(_: IpcMainInvokeEvent, list: Candidate[]): Promise<void> {
    candidates = list;
    broadcastDashboard();
}

export async function pollCommand(_: IpcMainInvokeEvent, timeoutMs = 25000): Promise<SignalingCommand | null> {
    if (commandQueue.length > 0) return commandQueue.shift()!;
    if (!server) return null;

    return await new Promise<SignalingCommand | null>(resolve => {
        const timer = setTimeout(() => {
            if (commandWaiter === finish) commandWaiter = null;
            resolve(null);
        }, timeoutMs);

        const finish = (cmd: SignalingCommand | null) => {
            clearTimeout(timer);
            resolve(cmd);
        };

        if (commandWaiter) {
            const prev = commandWaiter;
            commandWaiter = null;
            prev(null);
        }
        commandWaiter = finish;
    });
}

/** Renderer's reply to a request (offer → SDP answer, debug → diagnostics object). */
export async function submitAnswer(_: IpcMainInvokeEvent, requestId: string, answer: unknown): Promise<void> {
    const pending = pendingRequests.get(requestId);
    if (!pending) return;
    pendingRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(answer);
}
