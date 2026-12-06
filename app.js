"use strict";

const RELEASE_LINK = Uint8Array.of(0xf3, 0x42, 1);
const EPOCH = Date.UTC(2000, 0, 1);
const PAGES = ["时钟月历", "月历", "图片日历", "自定义图片", "自定义页面", "自定义页面", "自定义图片日历", "纯时钟", "", "API 数据"];
const SET_PAGE = 2, PURE_CLOCK_PAGE = 7;
const IMAGE_START = 5, IMAGE_DATA = 6, IMAGE_END = 7, IMAGE_ABORT = 8;
const CLOCK_CONFIG = 9, RATE_FLAG = 65536, RATE_NOMINAL = 31250, RATE_LIMIT = 1024;
const SCREEN_HEALTH = 1000;
const SHIFT_FIRST = 1024, SHIFT_ZERO = 1232, SHIFT_END = 1440;
const SYNC_BOUND = 0.75;
const BLE_WRITE_TIMEOUT_MS = 8000;
class ClockPrecisionWarning extends Error {}
const DISCOVER = 10, FLEET = 0x10, ADDRESSED = 0x20;
const OBSERVE_OPTIONS = [5, 10, 30, 60];
const REFRESH_SCHEDULES = new Map([[1440, "每天（设备午夜）"], [180, "每 3 小时（设备整点）"]]);
const DEFAULT_OBSERVE_MINUTES = 60;
const MINUTE_MS = 60000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const imageCommand = op => op >= IMAGE_START && op <= IMAGE_ABORT;
const GALLERY = [
    {id: "mist-ridge", title: "云岫"},
    {id: "headland", title: "岬角灯塔"},
    {id: "moon-cranes", title: "月下飞鹤"},
    {id: "bamboo-rain", title: "竹影"},
    {id: "snow-deer", title: "雪林鹿影"},
    {id: "desert-dunes", title: "沙丘远行"},
    {id: "coffee-hour", title: "咖啡一刻"},
    {id: "mountain-train", title: "山间列车"},
];

function checksum(bytes, count = 14, crc = 0xffff) {
    for (const byte of bytes.subarray(0, count)) {
        crc ^= byte << 8;
        for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
    return crc;
}

function frameChecksum(bytes) {
    return checksum(bytes, bytes.length - 2);
}

function requestPacket(op, token, argument, pixels, target) {
    const bytes = new Uint8Array(op & FLEET ? 20 : 16);
    const view = new DataView(bytes.buffer);
    bytes.set([0x72, 1, op]);
    view.setUint32(3, token, true);
    if (pixels) {
        bytes[1] = pixels[7];
        bytes.set(pixels.subarray(0, 7), 7);
    } else {
        view.setUint32(7, argument, true);
    }
    if (bytes.length === 20) view.setUint32(14, target, true);
    view.setUint16(bytes.length - 2, frameChecksum(bytes), true);
    return bytes;
}

const $ = selector => document.querySelector(selector);
let device, characteristic, pending;
let relayReady = false;
let bridgeRevision = 0;
let bridgeBusy = false;
let bridgeOpening;
let targetState = "missing";
const targets = new Map();
const foundTargets = new Set();
const LAST_RELAY = "stellar-last-relay";
let directoryBridge = "";
let scanFinished = false;
let storageUnavailable = false;
let activeTarget = 0;
let uploading = false;
let clockBusy = false;
let clockInfo, observation;
let queuedPage, clockOnly = false;
let observationMinutes = DEFAULT_OBSERVE_MINUTES;
let retryObservationAt = 0;
let preparedImage;
let imagePreparation = 0;
let selectedArtwork;

function status(selector, message, error = false) {
    const element = $(selector);
    element.textContent = message;
    element.classList.toggle("error", error === true);
    element.classList.toggle("warning", error === "warning");
}

function show(message, error = false, selector = "#message", targetId = activeTarget) {
    status(selector, message, error);
    const line = document.createElement("li");
    const target = targetId && selector !== "#bridge-status" ? screenName(targetId) + " · " : "";
    line.textContent = new Date().toLocaleTimeString() + "  " + target + message;
    line.classList.toggle("error", error);
    $("#log").prepend(line);
    if ($("#log").children.length > 30) $("#log").lastElementChild.remove();
}

function showClockProgress(label, value, max = 1) {
    $("#clock-progress-panel").hidden = !label;
    $("#clock-observation").textContent = label;
    const bar = $("#clock-progress");
    if (value === undefined) {
        bar.removeAttribute("value");
    } else {
        bar.max = max;
        bar.value = value;
    }
}

function showObservationProgress(now) {
    if (!observation) return showClockProgress("");
    const due = Math.max(observation.nextAt, retryObservationAt);
    const remaining = Math.max(0, Math.ceil((due - now) / 1000));
    const total = Math.max(1, due - observation.at);
    const countdown = `${Math.floor(remaining / 60)} 分 ${String(remaining % 60).padStart(2, "0")} 秒`;
    const label = remaining ?
        (retryObservationAt > observation.nextAt ? `自动复测将在 ${countdown} 后重试` : `观测中 · ${countdown} 后复测`) :
        "观测时间已到，可以复测并保存。";
    showClockProgress(label, Math.min(total, Math.max(0, now - observation.at)), total);
}

function buttons() {
    $("#scan-bridge").hidden = !!characteristic;
    $("#scan-bridge").disabled = bridgeBusy;
    $("#scan-bridge").textContent = device ? "选择其他转发屏" : "选择并连接转发屏";
    $("#scan-bridge").classList.toggle("primary", !device);
    $("#connect").hidden = !device || !!characteristic;
    $("#connect").disabled = bridgeBusy;
    $("#disconnect").hidden = !characteristic && !bridgeOpening;
    $("#disconnect").disabled = (bridgeBusy && !bridgeOpening) || !!bridgeOpening?.signal.aborted;
    $("#disconnect").textContent = bridgeOpening ? "取消连接" : "断开连接";
    $("#check-bridge").hidden = !characteristic;
    $("#check-bridge").disabled = !characteristic || bridgeBusy || !!pending || uploading || clockBusy;
    const ready = relayReady && !bridgeBusy && !pending && !uploading && !clockBusy && targetState !== "checking";
    $("#scan-target").disabled = !ready;
    $("#scan-target").textContent = relayReady && bridgeRevision < 6 ? "查找旧版屏幕" : "搜索附近屏幕";
    $("#target-result").hidden = targetState === "missing";
    $("#use-target").hidden = bridgeRevision >= 6 || targetState !== "found";
    $("#use-target").disabled = !ready || targetState !== "found";
    for (const button of $("#target-fleet").querySelectorAll("[data-screen-use]")) {
        button.disabled = !ready || bridgeRevision < 6 || Number(button.dataset.screenUse) === activeTarget;
    }
    for (const button of $("#target-fleet").querySelectorAll("[data-screen-remove]")) {
        button.disabled = !!pending || uploading || clockBusy || targetState === "checking";
    }
    const selected = targetState === "selected";
    const remaining = observation ? Math.max(0, Math.ceil((observation.nextAt - Date.now()) / 1000)) : 0;
    $("#read-clock").disabled = !ready || !selected || (remaining > 0 && !observation?.review);
    $("#read-clock").textContent = observation && !remaining ? "复测并保存" : "检测时间偏差";
    $("#sync-clock").disabled = !ready || !selected;
    $("#sync-clock").textContent = observation ? "重新校时并观测" :
        clockInfo?.supportsStorage ? "校时并开始观测" : "同步电脑时间";
    const rateReady = ready && selected && clockInfo?.supportsStorage;
    $("#observe-minutes").disabled = !rateReady;
    $("#manual-rate").disabled = !rateReady;
    $("#manual-rate-unit").disabled = !rateReady;
    $("#apply-rate").disabled = !rateReady;
    if (!clockBusy) showObservationProgress(Date.now());
    $("#legacy-refresh").hidden = !!clockInfo?.hourlyOnly;
    $("#refresh-power-help").hidden = !clockInfo?.scheduledRefresh;
    $("#apply-refresh").disabled = !ready || !selected || bridgeRevision < 5 || !!clockInfo?.hourlyOnly;
    $("#refresh-interval").disabled = $("#apply-refresh").disabled;
    const pageReady = selected && (ready || (clockBusy && relayReady && !bridgeBusy && !uploading));
    document.querySelectorAll("[data-op]").forEach(button => {
        button.hidden = clockOnly && Number(button.dataset.page) !== PURE_CLOCK_PAGE;
        button.disabled = !pageReady || button.hidden || (button.hasAttribute("data-r3") && bridgeRevision < 3);
    });
    const r2 = bridgeRevision === 2;
    $("#target-help").hidden = selected && !r2 && !storageUnavailable;
    $("#target-help").textContent = storageUnavailable ? "浏览器存储不可用，当前登记只在此页面保留。" :
        r2 ? "这台 4.2 寸转发屏是 R2。纯时钟需要 R3 或更新的转发固件。" :
        bridgeRevision >= 6 ? "搜索会保存有编号的设备。点卡片上的「选用此屏」开始控制。" :
        relayReady ? "旧版转发只返回一条无编号回执。控制前请只给目标旧屏上电。" : "连接 4.2 寸转发屏后，可搜索或选用已保存的屏幕。";
    const imageReady = selected && bridgeRevision >= 3 && !clockOnly;
    $("#image-section").hidden = clockOnly;
    $("#image-help").hidden = imageReady;
    $("#image-help").textContent = r2 ? "这台 4.2 寸转发屏是 R2。传图需要 R3 或更新的转发固件。" :
        "连接 R3 或更新的转发屏并选用 2.9 寸屏后即可上传。";
    $("#image-file").disabled = uploading;
    $("#image-layout").disabled = uploading;
    $("#gallery").querySelectorAll("button").forEach(button => {
        button.disabled = uploading;
        button.setAttribute("aria-pressed", String(button.dataset.art === selectedArtwork?.id));
    });
    $("#upload").disabled = !ready || !imageReady || !preparedImage;
}

function clearTarget() {
    targetState = "missing";
    activeTarget = 0;
    $("#target-label").textContent = "Stellar-L 2.9 寸";
    $("#page").textContent = "—";
    $("#clock").textContent = "—";
    clearClockDetails();
}

function restoreTargets(bridge) {
    directoryBridge = bridge;
    targets.clear();
    foundTargets.clear();
    scanFinished = false;
    if (bridge) {
        try {
            const records = JSON.parse(localStorage.getItem("stellar-screens:" + bridge));
            for (const entry of Array.isArray(records) ? records : []) {
                if (entry && validTarget(entry.id) &&
                    Number.isInteger(entry.page) && entry.page >= 0 && entry.page <= 15 && Number.isFinite(entry.seenAt)) {
                    targets.set(entry.id, {page: entry.page, seenAt: entry.seenAt});
                }
            }
        } catch { /* The next search can rebuild the list. */ }
    }
    renderTargets();
}

function saveTargets() {
    if (!directoryBridge) return;
    try {
        localStorage.setItem("stellar-screens:" + directoryBridge,
            JSON.stringify(Array.from(targets, ([id, record]) => ({id, ...record}))));
        storageUnavailable = false;
    } catch { storageUnavailable = true; }
}

function renderTargets() {
    const fleet = $("#target-fleet");
    const filter = $("#filter-targets");
    filter.hidden = !targets.size;
    const query = filter.value.trim().toLowerCase();
    const cards = document.createDocumentFragment();
    for (const [id, record] of [...targets].sort(([a], [b]) => a - b)) {
        const label = screenName(id);
        if (query && !label.toLowerCase().includes(query) && (!fleetDirectory() || !identityHex(id).includes(query)))
            continue;
        const card = $("#target-card").content.firstElementChild.cloneNode(true);
        const selected = activeTarget === id;
        card.classList.toggle("selected", selected);
        const name = card.querySelector(".screen-name");
        name.textContent = label;
        if (fleetDirectory()) name.title = identityHex(id).toUpperCase();
        card.querySelector(".screen-presence").textContent =
            selected ? targetState === "checking" ? "正在核对" : "正在控制" :
            foundTargets.has(id) ? "已应答" : scanFinished ? "本次未发现" : "已保存";
        card.querySelector(".screen-page").textContent = PAGES[record.page] || "其它页面";
        card.querySelector(".screen-seen").textContent = new Date(record.seenAt).toLocaleString();
        const use = card.querySelector("[data-screen-use]");
        use.dataset.screenUse = String(id);
        use.textContent = selected ? "当前屏幕" : "选用此屏";
        use.setAttribute("aria-label", `选用 ${screenName(id)}`);
        const remove = card.querySelector("[data-screen-remove]");
        remove.dataset.screenRemove = String(id);
        remove.setAttribute("aria-label", `取消登记 ${screenName(id)}`);
        cards.append(card);
    }
    fleet.replaceChildren(cards);
    fleet.hidden = !fleet.childElementCount;
    $("#target-empty").hidden = !targets.size || !fleet.hidden;
    $("#target-count").textContent = `${targets.size} 台`;
}

$("#filter-targets").addEventListener("input", () => {
    renderTargets();
    buttons();
});

function rememberTarget(id, page) {
    foundTargets.add(id);
    const record = targets.get(id);
    const now = Date.now();
    if (record?.page === page && now - record.seenAt < 1000) return;
    targets.set(id, {page, seenAt: now});
    saveTargets();
    renderTargets();
}

function clearClockDetails() {
    $("#clock-offset").textContent = "—";
    $("#screen-health").textContent = "—";
    $("#refresh-current").textContent = "—";
    $("#rate-current").textContent = "—";
    $("#daily-drift").textContent = "—";
    observationMinutes = DEFAULT_OBSERVE_MINUTES;
    $("#observe-minutes").value = String(observationMinutes);
    $("#manual-rate").value = "";
    clockInfo = observation = undefined;
    queuedPage = undefined;
    clockOnly = false;
    retryObservationAt = 0;
    status("#page-status", "");
    status("#clock-status", "选用目标屏后即可校准。观测越久，估算越精确。");
}

function complete(message, error = false) {
    if (pending?.writing) {
        clearTimeout(pending.timer);
        pending.outcome = {message, error};
        return;
    }
    finishCommand(message, error);
}

function finishCommand(message, error = false) {
    const job = pending;
    if (job) {
        clearTimeout(job.timer);
        clearTimeout(job.writeTimer);
    }
    pending = null;
    try {
        if (message) show(message, error, job?.output, job?.target);
        buttons();
    } finally {
        job?.resolve(!error);
    }
}

function replyTimedOut() {
    const job = pending;
    if (!job) return;
    if (job.op === DISCOVER) {
        finishSearch(true);
        return;
    }
    const canConfirm = !job.writing && !job.statusOnly && targetState === "selected" && (job.op === 1 || job.op === SET_PAGE);
    complete(job.confirm ? "读回目标状态超时，仍无法确认操作结果。" :
        job.op === 0 && !job.statusOnly ? "搜索超时，未收到 2.9 寸回执。" :
        "未收到 2.9 寸的完成回执，结果待确认。", true);
    if (canConfirm) send(0, 0, "正在读回目标状态…", { confirm: job });
}

function confirmStatus(job, page, seconds) {
    if (job.op === SET_PAGE) {
        const matches = page === job.argument;
        complete("已读回目标状态 · 当前页面是「" + $("#page").textContent + "」。", !matches);
    } else {
        const elapsed = (Date.now() - job.sentAt) / 1000;
        const matches = Math.abs(seconds - job.argument - elapsed) <= 3;
        complete(matches ? "已读回目标时间，与电脑时间相符。" : "已读回目标时间，仍与电脑时间有偏差。", !matches);
    }
}

function fleetDirectory() {
    return directoryBridge.endsWith(":fleet");
}

function validTarget(id) {
    return Number.isInteger(id) && id > 0 && id <= (fleetDirectory() ? 0xffffffff : 8);
}

function identityHex(id) {
    return id.toString(16).padStart(8, "0");
}

function screenName(id) {
    if (!fleetDirectory()) return `Stellar-L ${String(id).padStart(2, "0")}`;
    return "L" + identityHex(id).slice(-4).toUpperCase();
}

function finishSearch(timedOut = false) {
    scanFinished = !timedOut;
    renderTargets();
    const result = foundTargets.size ? `本次找到 ${foundTargets.size} 台，已保存 ${targets.size} 台。` :
        targets.size ? `本次未收到编号设备应答，已保存的 ${targets.size} 台仍在列表中。` : "本次未收到带编号的屏幕应答。";
    complete(result + (timedOut ? "搜索结束回执超时。" : ""), timedOut || !foundTargets.size);
}

function apiDevice(id = activeTarget) {
    return id ? `stellar-l-${fleetDirectory() ? identityHex(id) : String(id).padStart(2, "0")}` : "stellar-l";
}

function showTargetStatus(page, seconds) {
    $("#page").textContent = PAGES[page] ?? "其它页面 " + page;
    $("#clock").textContent = screenTime(seconds);
}

function screenTime(seconds) {
    return new Date(EPOCH + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function notified(event) {
    const raw = event.target.value;
    if (event.target !== characteristic || !pending || pending.outcome || raw.byteLength !== pending.length) return;
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (bytes[0] !== 0x72 || bytes[1] !== 1 || raw.getUint16(bytes.length - 2, true) !== frameChecksum(bytes) ||
        raw.getUint32(3, true) !== pending.token || (bytes[2] & 0x3f) !== pending.wireOp) return;
    const id = raw.byteLength === 20 ? raw.getUint32(14, true) : 0;
    if (raw.byteLength === 20 && pending.op !== DISCOVER && id !== pending.target) return;
    if (bytes[2] & 0x40 && bytes[13] === 0x42) {
        if (bytes[11] === 0 && !pending.statusOnly && pending.op < IMAGE_START) show(pending.op === 0 ? "4.2 寸正在搜索，等待目标屏回执。" : "4.2 寸已接收，等待 2.9 寸屏回执。", false, pending.output);
        else if (bytes[11] === 4) complete("4.2 寸正在刷新或转发。等它空闲后再试。", true);
        else if (bytes[11] === 5) replyTimedOut();
        else if (bytes[11] === 6 && pending.op === DISCOVER) finishSearch();
        return;
    }
    if (!(bytes[2] & 0x80) || bytes[13] !== 0x29) return;
    if (bytes[11] === 1 && imageCommand(pending.op) && pending.op !== IMAGE_END) {
        complete();
        return;
    }
    const seconds = raw.getUint32(7, true);
    const page = bytes[12] & 0xf;
    if (pending.op === DISCOVER) {
        const discovered = raw.byteLength === 20 ? id : bytes[12] >>> 4;
        if (bytes[11] !== 1 || !validTarget(discovered) || foundTargets.has(discovered)) return;
        rememberTarget(discovered, page);
        status("#message", `本次已发现 ${foundTargets.size} 台，仍在搜索…`);
        buttons();
        return;
    }
    if (pending.op === CLOCK_CONFIG) {
        if (pending.argument === SCREEN_HEALTH) {
            if (bytes[11] === 1) pending.onReply?.({
                supplyMv: seconds & 0xffff, rxMv: seconds >>> 16 & 0x7fff, resumed: !!(seconds & 0x80000000)
            });
            complete("", bytes[11] !== 1);
            return;
        }
        if (bytes[11] === 1) pending.onReply?.({
            period: seconds >>> 16 & 0x7fff, minutes: seconds & 0x7fff,
            supportsStorage: !!(seconds & 0x80000000), stored: !!(seconds & 0x8000),
            hourlyOnly: !!(bytes[12] & 0x80), scheduledRefresh: !!(bytes[12] & 0x40)
        });
        complete(bytes[11] === 1 ? "" : "屏幕未接受时钟设置。", bytes[11] !== 1);
        return;
    }
    if (pending.target === activeTarget) showTargetStatus(page, seconds);
    if (bytes[11] === 1 && pending.target) rememberTarget(pending.target, page);
    if (bytes[11] === 1 && pending.statusOnly) {
        const rtt = performance.now() - pending.sentMono;
        pending.onReply?.({seconds, phase: bytes[12] >>> 4,
            rtt, started: pending.sentAt, mono: pending.sentMono,
            wallJump: Math.abs(Date.now() - pending.sentAt - rtt) > 125});
        complete();
        return;
    }
    if (bytes[11] === 1 && pending.op === 0) {
        if (pending.confirm) {
            confirmStatus(pending.confirm, page, seconds);
            return;
        }
        targetState = "found";
        complete("已收到一条无编号应答。确认只有目标旧屏上电后，可选用此屏。");
    } else if (bytes[11] === 1 && pending.op === IMAGE_END) {
        complete(bytes[12] & 0x80 ? "图片已暂存，设备整点显示。" : "2.9 寸已确认图片刷新完成。");
    } else if (pending.op === SET_PAGE && clockInfo?.scheduledRefresh && page === PURE_CLOCK_PAGE &&
               ((bytes[11] === 1 && pending.argument === 0) || (bytes[11] === 3 && [1, 2].includes(pending.argument)))) {
        // The clock-only build acknowledges page 0 as page 7 and rejects the other calendar pages.
        clockOnly = true;
        complete("当前为低功耗纯时钟固件，仅支持纯时钟。切换到其他画面需要完整版固件。", true);
    } else if (bytes[11] === 1 && pending.op === SET_PAGE && page !== pending.argument) {
        if (clockInfo?.scheduledRefresh) complete(`设备仍显示「${PAGES[page] || "其它页面"}」，切页未确认。`, true);
        else complete("切页已排队，设备整点切换。");
    } else if (bytes[11] === 1) complete("2.9 寸屏已确认 · " + (PAGES[page] || "其它页面"));
    else if (bytes[11] === 2) complete("2.9 寸已收到命令，面板刷新超时。", true);
    else complete("2.9 寸拒绝命令，状态 " + bytes[11] + "。", true);
}

function validateBridgeConfig(config) {
    if (config.byteLength !== 15 || ![2, 5].includes(config.getUint8(7))) {
        throw new Error("设备已连接，但转发固件型号无法识别。请核对 4.2 寸固件。");
    }
}

function applyBridgeConfig(config) {
    const wasAddressed = bridgeRevision >= 6;
    bridgeRevision = config.getUint8(13);
    relayReady = bridgeRevision >= 2 && bridgeRevision <= 7;
    if (!relayReady || wasAddressed !== (bridgeRevision >= 6)) {
        clearTarget();
        foundTargets.clear();
        scanFinished = false;
        renderTargets();
    }
    if (relayReady) {
        const relay = device.id || device.name;
        const bridge = relay && bridgeRevision === 7 ? relay + ":fleet" : relay;
        if (bridge && bridge !== directoryBridge) {
            clearTarget();
            restoreTargets(bridge);
            try { localStorage.setItem(LAST_RELAY, bridge); } catch { storageUnavailable = true; }
        }
    }
    if (targetState === "missing") {
        status("#message", relayReady ? "可通过 4.2 寸搜索目标屏。" : "4.2 寸需更新到 R2 才能搜索目标屏。");
    }
    show(relayReady ? "4.2 寸蓝牙已连接 · 转发固件 R" + bridgeRevision + "。" :
        "4.2 寸蓝牙已连接。请安装支持转发的固件。", !relayReady, "#bridge-status");
}

function clearBridge(message = "蓝牙连接已断开，本次操作未确认。") {
    characteristic?.removeEventListener("characteristicvaluechanged", notified);
    characteristic = null;
    relayReady = false;
    bridgeRevision = 0;
    clearTarget();
    foundTargets.clear();
    scanFinished = false;
    renderTargets();
    finishCommand(pending ? message : "", true);
    status("#message", "连接 4.2 寸后即可搜索。");
}

function disconnected(event) {
    if (event.target !== device || device.gatt.connected || !characteristic) return;
    clearBridge();
    if (!bridgeBusy) openBridge({reconnecting: true});
}

function selectBridge(selected) {
    device?.removeEventListener("gattserverdisconnected", disconnected);
    device = selected;
    device.addEventListener("gattserverdisconnected", disconnected);
    $("#device").textContent = device.name || "OM6626";
    $("#device").hidden = false;
}

async function openBridge({choose = false, reconnecting = false} = {}) {
    if (bridgeBusy || characteristic || (!choose && !device)) return;
    if (typeof StellarBridge === "undefined") {
        show("蓝牙连接没有加载，请刷新控制台。", true, "#bridge-status");
        return;
    }
    if (!navigator.bluetooth || !isSecureContext) {
        show("请用支持网页蓝牙的 Chrome 或 Edge 打开 HTTPS 或本机控制台，再刷新页面。", true, "#bridge-status");
        return;
    }
    bridgeBusy = true;
    buttons();
    try {
        if (choose) {
            status("#bridge-status", "请在浏览器列表选择 E42-Relay 转发屏。");
            selectBridge(await StellarBridge.choose(navigator.bluetooth));
        }
        bridgeOpening = new AbortController();
        buttons();
        const prefix = reconnecting ? "蓝牙断线，正在恢复。 " : "";
        const {control, config} = await StellarBridge.open(device, bridgeOpening.signal,
            stage => status("#bridge-status", prefix + stage));
        validateBridgeConfig(config);
        characteristic = control;
        control.addEventListener("characteristicvaluechanged", notified);
        applyBridgeConfig(config);
    } catch (error) {
        if (!bridgeOpening && error.name === "NotFoundError") {
            status("#bridge-status", device ? "已退出选择。可重新连接原设备。" : "已退出选择。可再次搜索转发屏。");
        } else if (bridgeOpening?.signal.aborted) {
            status("#bridge-status", "已取消连接。");
        } else {
            if (characteristic) clearBridge();
            if (bridgeOpening && device.gatt.connected) device.gatt.disconnect();
            show(StellarBridge.errorMessage(error), true, "#bridge-status");
        }
    } finally {
        bridgeOpening = undefined;
        bridgeBusy = false;
        buttons();
    }
}

$("#scan-bridge").addEventListener("click", () => openBridge({choose: true}));
$("#connect").addEventListener("click", () => openBridge());

$("#disconnect").addEventListener("click", async () => {
    if (bridgeOpening) {
        bridgeOpening.abort();
        status("#bridge-status", "正在取消连接…");
        buttons();
        return;
    }
    if (!characteristic || bridgeBusy) return;
    const selected = device;
    const control = characteristic;
    const release = bridgeRevision >= 5 && !pending && !uploading && !clockBusy;
    bridgeBusy = true;
    clearBridge();
    status("#bridge-status", "正在释放 4.2 寸蓝牙连接…");
    let disconnectListener, timeout;
    try {
        if (release && selected.gatt.connected) {
            await new Promise(resolve => {
                disconnectListener = resolve;
                selected.addEventListener("gattserverdisconnected", disconnectListener, {once: true});
                timeout = setTimeout(resolve, 1200);
                Promise.resolve().then(() => StellarBridge.write(control, RELEASE_LINK)).catch(resolve);
            });
        }
    } finally {
        clearTimeout(timeout);
        if (disconnectListener) selected.removeEventListener("gattserverdisconnected", disconnectListener);
        if (selected.gatt.connected) selected.gatt.disconnect();
        bridgeBusy = false;
        status("#bridge-status", "连接已断开。");
        buttons();
    }
});
$("#check-bridge").addEventListener("click", async () => {
    if (!characteristic || bridgeBusy || pending || uploading || clockBusy) return;
    const control = characteristic;
    bridgeBusy = true;
    buttons();
    let reconnect = false;
    try {
        const config = await control.readValue();
        if (characteristic !== control) throw new DOMException("Bluetooth disconnected during verification", "NetworkError");
        validateBridgeConfig(config);
        applyBridgeConfig(config);
    } catch (error) {
        reconnect = !device.gatt.connected || StellarBridge.isTransient(error);
        clearBridge();
        if (device.gatt.connected) device.gatt.disconnect();
        show(StellarBridge.errorMessage(error), true, "#bridge-status");
    } finally {
        bridgeBusy = false;
        buttons();
    }
    if (reconnect) openBridge({reconnecting: true});
});

function send(op, argument, message, {token, pixels, confirm, statusOnly, onReply, target = activeTarget} = {}) {
    if (!characteristic || !relayReady || bridgeBusy || pending) return Promise.resolve(false);
    const fleet = bridgeRevision === 7;
    const addressed = bridgeRevision === 6;
    if (op === DISCOVER) target = 0;
    if ((addressed || fleet) && op !== DISCOVER && !validTarget(target)) return Promise.resolve(false);
    if (op === 0 && !confirm && !statusOnly) clearTarget();
    token ??= crypto.getRandomValues(new Uint32Array(1))[0] || 1;
    if (addressed) token = ((token & 0x0fffffff) + target * 0x10000000) || 1;
    const wireOp = op | (fleet ? FLEET : addressed ? ADDRESSED : 0);
    if (typeof argument === "function") argument = argument();
    const packet = requestPacket(wireOp, token, argument, pixels, target);
    const output = op === SET_PAGE || confirm?.op === SET_PAGE ? "#page-status" : imageCommand(op) ? "#upload-status" :
        statusOnly || op === CLOCK_CONFIG ? "#clock-status" : "#message";
    return new Promise(resolve => {
        const timer = setTimeout(replyTimedOut, op === IMAGE_DATA ? 7000 : fleet && op === DISCOVER ? 74000 : 60000);
        const job = pending = {op, wireOp, token, timer, resolve, argument, target, length: packet.length,
            sentAt: Date.now(), sentMono: performance.now(), confirm, statusOnly, onReply, output, writing: true};
        buttons();
        if (message) show(message, false, output, target);
        const control = characteristic;
        const recoverWrite = () => {
            if (pending !== job) return;
            clearBridge("蓝牙写入未确认。正在重新连接转发屏。");
            if (device.gatt.connected) device.gatt.disconnect();
            openBridge({reconnecting: true});
        };
        job.writeTimer = setTimeout(recoverWrite, BLE_WRITE_TIMEOUT_MS);
        // A radio notification can arrive before the browser resolves the ATT write.
        Promise.resolve().then(() => pending === job && StellarBridge.write(control, packet)).then(() => {
            if (pending !== job) return;
            clearTimeout(job.writeTimer);
            job.writing = false;
            if (job.outcome) finishCommand(job.outcome.message, job.outcome.error);
        }, error => {
            if (pending !== job) return;
            if (StellarBridge.isTransient(error)) recoverWrite();
            else finishCommand(StellarBridge.errorMessage(error), true);
        });
    });
}

$("#scan-target").addEventListener("click", () => {
    if (bridgeRevision >= 6) {
        foundTargets.clear();
        scanFinished = false;
        renderTargets();
        send(DISCOVER, 0, bridgeRevision === 7 ? "正在搜索附近屏幕，设备会陆续出现…" : "正在搜索附近屏幕，约需 32 秒…");
    } else {
        send(0, 0, "正在通过 2.4 GHz 搜索 2.9 寸…");
    }
});
$("#target-fleet").addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    if (button.dataset.screenRemove) {
        const id = Number(button.dataset.screenRemove);
        if (activeTarget === id) clearTarget();
        targets.delete(id);
        foundTargets.delete(id);
        saveTargets();
        renderTargets();
        show(`已取消登记 ${screenName(id)}。`);
        buttons();
        return;
    }
    const id = Number(button.dataset.screenUse);
    if (!targets.has(id) || bridgeRevision < 6 || !characteristic || pending || bridgeBusy || uploading || clockBusy) return;
    const control = characteristic;
    clearTarget();
    activeTarget = id;
    targetState = "checking";
    $("#target-label").textContent = `正在核对 ${screenName(id)}`;
    renderTargets();
    show(`正在读取 ${screenName(id)} 的实机状态…`);
    buttons();
    try {
        await clockStatus();
    } catch {
        if (characteristic !== control || activeTarget !== id) return;
        clearTarget();
        foundTargets.delete(id);
        renderTargets();
        buttons();
        show(`${screenName(id)} 暂无应答。可再次选用或搜索。`, true);
        return;
    }
    if (characteristic !== control || activeTarget !== id) return;
    targetState = "selected";
    $("#target-label").textContent = `正在控制 ${screenName(id)}`;
    renderTargets();
    show(`已选用 ${screenName(id)}。`);
    buttons();
    $("#target-label").focus();
    runClock(null, () => initializeClock(true));
});
$("#use-target").addEventListener("click", () => {
    if ($("#use-target").disabled || !relayReady || pending) return;
    clearClockDetails();
    targetState = "selected";
    show("已选用单台旧版 Stellar-L，可校时或切换页面。");
    buttons();
    if (bridgeRevision >= 5) runClock(null, initializeClock);
});
document.querySelectorAll("[data-op]").forEach(button => button.addEventListener("click", () => {
    if (button.disabled || targetState !== "selected") return;
    const page = Number(button.dataset.page);
    if (!clockBusy) return changePage(page);
    queuedPage = page;
    status("#page-status", `正在校时，通信结束后发送「${PAGES[page]}」。`);
}));

function changePage(page) {
    if (clockOnly) {
        status("#page-status", "当前已显示纯时钟。切换到其他画面需要完整版固件。");
        return;
    }
    return send(SET_PAGE, page, `正在切换到「${PAGES[page]}」，等待 2.9 寸屏回执…`);
}

function localSeconds(stamp) {
    return (stamp - EPOCH) / 1000 - new Date(stamp).getTimezoneOffset() * 60;
}

async function clockStatus() {
    let response;
    if (!await send(0, 0, "", {statusOnly: true, onReply: value => { response = value; }}))
        throw new Error("读不到目标屏时间。");
    return response;
}

async function measureClock(label = "正在读取屏幕时间") {
    const precise = !!clockInfo?.supportsStorage;
    const count = precise ? 3 : 2;
    let sample;
    for (let i = 0; i < count; i++) {
        showClockProgress(`${label} · 第 ${i + 1}/${count} 次`, i, count);
        try {
            const candidate = await clockStatus();
            if (!candidate.wallJump && new Date(candidate.started).getTimezoneOffset() ===
                new Date(candidate.started + candidate.rtt).getTimezoneOffset() &&
                (!sample || candidate.rtt < sample.rtt)) sample = candidate;
        } catch (error) {
            if (!characteristic || targetState !== "selected" || (!sample && i > 0)) throw error;
        }
        if (!precise && sample?.rtt <= 1000) break;
    }
    if (!sample) throw new Error("校时采样无效，电脑时间或时区在通信期间发生变化。");
    const at = sample.started + sample.rtt / 2;
    const step = precise ? 1 / 16 : 1;
    return {
        seconds: sample.seconds, at, mono: sample.mono + sample.rtt / 2, origin: performance.timeOrigin,
        zone: new Date(at).getTimezoneOffset(),
        offset: sample.seconds + (precise ? sample.phase * step : 0) + step / 2 - localSeconds(at),
        error: step / 2 + sample.rtt / 2000, rtt: sample.rtt
    };
}

function displayOffset(sample) {
    const offset = Math.round(sample.offset * 10) / 10;
    const magnitude = Math.abs(offset);
    $("#clock-offset").textContent = offset === 0 ? "约 0 秒" :
        `${offset > 0 ? "快" : "慢"} ${magnitude >= 60 ? Math.floor(magnitude / 60) + " 分 " : ""}${(magnitude % 60).toFixed(1)} 秒`;
}

function logClockReading(sample) {
    displayOffset(sample);
    show(`屏幕读回 ${screenTime(sample.seconds)}，相对电脑${$("#clock-offset").textContent}（±${sample.error.toFixed(1)} 秒）。`,
        false, "#clock-status");
}

async function clockConfig(argument = 0) {
    let response;
    if (!await send(CLOCK_CONFIG, argument, "", {onReply: value => { response = value; }}))
        throw new Error("无法读取或应用设置。请确认两块屏都已更新。");
    const select = $("#refresh-interval");
    const entry = Array.from(select.options).find(option => Number(option.value) === response.minutes);
    if (!entry || !response.period || (response.scheduledRefresh && !REFRESH_SCHEDULES.has(response.minutes)))
        throw new Error("屏幕返回的时钟设置无效。");
    for (const option of select.options) {
        const minutes = Number(option.value);
        const label = REFRESH_SCHEDULES.get(minutes);
        option.hidden = option.disabled = response.scheduledRefresh && !label;
        if (label) option.text = response.scheduledRefresh ? label : (minutes === 180 ? "3 小时" : "24 小时");
    }
    select.value = entry.value;
    $("#refresh-current").textContent = response.hourlyOnly ? "定时全刷在设备整点" : entry.text;
    const ppm = Math.round((response.period / RATE_NOMINAL - 1) * 1000000);
    $("#rate-current").textContent = `${ppm > 0 ? "+" : ""}${ppm} ppm${response.stored ? " · 屏幕已保存" : ""}`;
    clockInfo = response;
    return response;
}

async function readScreenHealth() {
    if (bridgeRevision !== 7 || !clockInfo?.supportsStorage) return;
    let reading;
    if (!await send(CLOCK_CONFIG, SCREEN_HEALTH, "", {statusOnly: true, onReply: value => { reading = value; }}))
        return;
    const voltage = mv => mv ? `${(Math.floor(mv / 10) / 100).toFixed(2)} V` : "—";
    $("#screen-health").textContent = `刷新前 ${voltage(reading.supplyMv)} · 接收时 ${voltage(reading.rxMv)}` +
        (reading.resumed ? " · 曾从复位恢复" : "");
}

function profileKey() {
    const bridge = device.id || device.name;
    return activeTarget ? `stellar-clock-profile:${bridge}:${activeTarget}` : `stellar-clock-profile:${bridge}`;
}

function loadProfile() {
    try { return JSON.parse(localStorage.getItem(profileKey())) || {}; }
    catch { return {}; }
}

function saveProfile(change) {
    try { localStorage.setItem(profileKey(), JSON.stringify({...loadProfile(), ...change})); }
    catch { /* Current settings still apply to the connected screen. */ }
}

function displayDailyDrift(seconds) {
    if (!Number.isFinite(seconds)) {
        $("#daily-drift").textContent = "—";
        return;
    }
    const rounded = Math.round(seconds);
    $("#daily-drift").textContent = rounded ?
        `约${rounded > 0 ? "快" : "慢"} ${Math.abs(rounded)} 秒/天` : "约 0 秒/天";
}

function saveObservation(value) {
    observation = value;
    retryObservationAt = 0;
    saveProfile({observation: value || null});
}

async function runClock(button, work) {
    if (clockBusy || pending || uploading || bridgeBusy || targetState !== "selected" ||
        !characteristic || (button && $(button).disabled)) return;
    clockBusy = true;
    try {
        showClockProgress("正在与 2.9 寸屏通信，等待回执…");
        buttons();
        status("#clock-status", "正在读取 2.9 寸屏…");
        await work();
    } catch (error) {
        status("#clock-status", error.message, error instanceof ClockPrecisionWarning ? "warning" : true);
        if (observation) retryObservationAt = Date.now() + observationMinutes * MINUTE_MS;
    } finally {
        clockBusy = false;
        buttons();
        const page = queuedPage;
        queuedPage = undefined;
        if (page !== undefined && targetState === "selected") changePage(page);
    }
}

async function beginObservation() {
    const sample = await syncAndReadBack();
    saveObservation({...sample, period: clockInfo.period, nextAt: sample.at + observationMinutes * MINUTE_MS});
    status("#clock-status", `已校时并记录起点，读回不确定度 ±${Math.ceil(sample.error * 100) / 100} 秒。到时自动复测。`);
}

function startRateReview(sample) {
    saveObservation({...sample, period: clockInfo.period, review: true, nextAt: sample.at + DAY_MS});
}

async function initializeClock(statusChecked = false) {
    if (!statusChecked) await clockStatus();
    const profile = loadProfile();
    let current = await clockConfig();
    const preferred = current.scheduledRefresh ? profile.scheduledMinutes : profile.minutes;
    if (!current.hourlyOnly && preferred && preferred !== current.minutes &&
        (!current.scheduledRefresh || REFRESH_SCHEDULES.has(preferred)))
        current = await clockConfig(preferred);
    if (!current.supportsStorage) {
        status("#clock-status", "此版本可校时。自动观测和屏上保存需要更新 2.9 寸固件。");
        return;
    }
    await readScreenHealth();
    observationMinutes = OBSERVE_OPTIONS.includes(profile.observationMinutes) ?
        profile.observationMinutes : DEFAULT_OBSERVE_MINUTES;
    $("#observe-minutes").value = String(observationMinutes);
    let sample = await measureClock();
    logClockReading(sample);
    const prior = profile.observation;
    if (prior && prior.period === current.period && Date.now() >= prior.at &&
        Date.now() - prior.at <= 604800000) {
        const earliest = prior.at + (prior.review ? DAY_MS : observationMinutes * MINUTE_MS);
        saveObservation({...prior, nextAt: Math.max(prior.nextAt || earliest, earliest)});
        status("#clock-status", "已接续上次的观测，期间保留屏幕原来的走时。");
        return finishObservation(sample);
    }
    saveObservation(null);
    if (current.stored) {
        displayDailyDrift(profile.days);
        if (Math.abs(sample.offset) > 2 + sample.error) sample = await syncAndReadBack();
        if (profile.days === null) {
            status("#clock-status", "已读回手动补偿。");
        } else {
            startRateReview(sample);
            status("#clock-status", "已读回走时补偿。24 小时后可用同一浏览器复核离线偏差。");
        }
    } else {
        await beginObservation();
    }
}

async function setCoarseClock(sample) {
    // Re-read the browser clock at send time. Any remaining transit delay is
    // measured again and corrected on the screen by the relative adjustment.
    const lead = Math.min(sample.rtt / 2000, 0.5);
    if (!await send(1, () => Math.round(localSeconds(Date.now()) + lead), "", {statusOnly: true}))
        throw new Error("校时未收到完成回执，请重新检测。");
}

async function syncAndReadBack() {
    const relative = bridgeRevision === 7 && !!clockInfo?.supportsStorage &&
        await send(CLOCK_CONFIG, SHIFT_ZERO, "", {statusOnly: true});
    let sample = await measureClock("正在测量时差和转发延迟");
    let correction = SHIFT_ZERO - Math.round(sample.offset * 4);
    if (!relative || correction < SHIFT_FIRST || correction >= SHIFT_END) {
        showClockProgress("正在对齐日期和整秒…");
        await setCoarseClock(sample);
        sample = await measureClock("正在读回初次校时结果");
    }
    if (!relative) {
        displayOffset(sample);
        if (Math.abs(sample.offset) > 2 + sample.error)
            throw new Error("旧固件校时读回偏差仍较大。请重试或更新 2.9 寸固件。");
        return sample;
    }
    for (let attempts = 0; attempts < 2; attempts++) {
        if (Math.abs(sample.offset) + sample.error <= SYNC_BOUND) break;
        correction = SHIFT_ZERO - Math.round(sample.offset * 4);
        if (sample.error <= 0.5 && correction !== SHIFT_ZERO && correction >= SHIFT_FIRST && correction < SHIFT_END) {
            showClockProgress("正在由屏幕补偿时间差…");
            if (!await send(CLOCK_CONFIG, correction, "", {statusOnly: true}))
                throw new Error("屏幕未确认相对校时，请先重新读回时间。");
        }
        sample = await measureClock("正在验证校时误差");
    }
    displayOffset(sample);
    if (Math.abs(sample.offset) + sample.error > SYNC_BOUND)
        throw new ClockPrecisionWarning(`校时精度暂未确认在 ${SYNC_BOUND} 秒内（测量不确定度 ±${sample.error.toFixed(2)} 秒）。可继续读时、切页或传图。`);
    return sample;
}

async function finishObservation(sample) {
    const baseline = observation;
    if (!sample) {
        sample = await measureClock("正在复测时钟偏差");
        logClockReading(sample);
    }
    const elapsed = (sample.at - baseline.at) / 1000;
    const pcJump = sample.origin === baseline.origin && Math.abs(elapsed - (sample.mono - baseline.mono) / 1000) > 1;
    const change = sample.offset - baseline.offset;
    const uncertainty = sample.error + baseline.error;
    if (pcJump || sample.zone !== baseline.zone || elapsed < 0 || Math.abs(change) > elapsed * 0.073 + 2 + uncertainty) {
        saveObservation(null);
        show("观测期间日期、时区或参考时间发生跳变，保留原走时补偿并重新校时。", false, "#clock-status");
        return beginObservation();
    }
    const interval = baseline.review ? DAY_MS : observationMinutes * MINUTE_MS;
    if (sample.at < baseline.nextAt || elapsed * 1000 < interval) return;
    const perDay = change * 86400 / elapsed;
    displayDailyDrift(perDay);
    // A period step is about 32 ppm. Only write when rounding still changes
    // the period after allowing for the uncertainty of both radio readings.
    if (Math.abs(change) <= uncertainty + elapsed / (2 * baseline.period)) {
        saveObservation({...baseline, nextAt: Date.now() + interval});
        status("#clock-status", "在本次测量精度内无需调整走时补偿，已延长观测。");
        return;
    }
    const info = await clockConfig();
    if (!info.supportsStorage || info.period !== baseline.period) {
        saveObservation(null);
        throw new Error("屏幕速率在观测期间改变。请重新开始观测。");
    }
    const period = Math.round(info.period * (1 + change / elapsed));
    if (Math.abs(period - RATE_NOMINAL) > RATE_LIMIT) {
        saveObservation(null);
        throw new Error("测得的偏差超出屏幕可调范围。请重新开始观测。");
    }
    await saveClockRate(period, perDay);
}

async function saveClockRate(period, days) {
    showClockProgress("正在写入走时补偿…");
    await clockConfig(RATE_FLAG + period);
    showClockProgress("正在读回并核对走时补偿…");
    const checked = await clockConfig();
    if (checked.period !== period || !checked.stored)
        throw new Error("屏幕尚未确认保存走时补偿。");
    saveObservation(null);
    saveProfile({days});
    displayDailyDrift(days);
    try {
        const sample = await syncAndReadBack();
        if (days !== null) startRateReview(sample);
    } catch (error) {
        if (error instanceof ClockPrecisionWarning) {
            status("#clock-status", `补偿已写入并读回。${error.message}`, "warning");
            return;
        }
        throw new Error(`补偿已写入并读回。${error.message}`);
    }
    status("#clock-status", days === null ? "已保存手动补偿并重新校时。" :
        "已保存补偿并重新校时。24 小时后连回此屏可复核离线走时。");
}

$("#observe-minutes").addEventListener("change", () => {
    const select = $("#observe-minutes");
    const minutes = Number(select.value);
    if (select.disabled || !OBSERVE_OPTIONS.includes(minutes)) return;
    const previous = observationMinutes;
    observationMinutes = minutes;
    saveProfile({observationMinutes});
    if (observation && !observation.review) {
        saveObservation({...observation, nextAt: observation.nextAt + (minutes - previous) * MINUTE_MS});
    }
    status("#clock-status", `已保存 ${minutes} 分钟观测时长。`);
    buttons();
});

$("#manual-rate-form").addEventListener("submit", event => {
    event.preventDefault();
    if ($("#apply-rate").disabled) return;
    const value = $("#manual-rate").valueAsNumber;
    if (!Number.isFinite(value)) {
        status("#clock-status", "请输入手动补偿数值。", true);
        return;
    }
    const perDay = $("#manual-rate-unit").value === "day";
    const units = perDay ? 86400 : 1000000;
    const limit = RATE_LIMIT * units / RATE_NOMINAL;
    if (Math.abs(value) > limit) {
        status("#clock-status", `超出补偿范围，最大可调 ±${limit} ${perDay ? "秒/天" : "ppm"}。`, true);
        return;
    }
    const period = RATE_NOMINAL + Math.round(value * RATE_NOMINAL / units);
    runClock("#apply-rate", () => saveClockRate(period, null));
});

$("#read-clock").addEventListener("click", () => runClock("#read-clock", async () => {
    await readScreenHealth();
    if (observation && Date.now() >= observation.nextAt) return finishObservation();
    const sample = await measureClock();
    displayOffset(sample);
    status("#clock-status", `测量误差约 ±${Math.ceil(sample.error * 10) / 10} 秒。`);
}));

$("#sync-clock").addEventListener("click", () => runClock("#sync-clock", async () => {
    await clockStatus();
    if (bridgeRevision >= 5 && (await clockConfig()).supportsStorage) {
        saveObservation(null);
        return beginObservation();
    }
    await syncAndReadBack();
    status("#clock-status", "已同步并读回屏幕时间。");
}));

$("#apply-refresh").addEventListener("click", () => runClock("#apply-refresh", async () => {
    const minutes = Number($("#refresh-interval").value);
    await clockStatus();
    const config = await clockConfig(minutes);
    if (config.minutes !== minutes) throw new Error("读回间隔与所选值不一致。");
    saveProfile(config.scheduledRefresh ? {scheduledMinutes: minutes} : {minutes});
    status("#clock-status", config.scheduledRefresh ? `设备已采用「${REFRESH_SCHEDULES.get(minutes)}」。` : "已保存并读回全刷间隔。");
}));

setInterval(() => {
    if (!observation) return;
    buttons();
    if (Date.now() >= Math.max(observation.nextAt, retryObservationAt))
        runClock(null, finishObservation);
}, 1000);

function galleryPath(artwork, layout) {
    return `gallery/${artwork.id}-${layout === 6 ? 192 : 296}x128.png`;
}

function updateGallery() {
    const layout = Number($("#image-layout").value);
    $("#gallery").querySelectorAll("img").forEach((image, index) => {
        image.width = layout === 6 ? 192 : 296;
        image.src = galleryPath(GALLERY[index], layout);
    });
}

function packPixels(preview) {
    const {width, height, data} = preview;
    const pixels = new Uint8Array(width * 16).fill(255);
    const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
    for (let y = 0; y < height; y++) {
        const nativeX = height - 1 - y;
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const gray = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
            const black = gray < (bayer[(y % 4) * 4 + x % 4] + 0.5) * 16;
            data.fill(black ? 0 : 255, i, i + 3);
            if (black) pixels[x * 16 + (nativeX >> 3)] &= ~(0x80 >> (nativeX & 7));
        }
    }
    return pixels;
}

async function prepareImage() {
    const file = $("#image-file").files[0];
    const artwork = selectedArtwork;
    const layout = Number($("#image-layout").value);
    const revision = ++imagePreparation;
    const canvas = $("#image-preview");
    canvas.hidden = true;
    $("#upload-progress").hidden = true;
    $("#upload-metrics").hidden = true;
    preparedImage = null;
    status("#upload-status", "");
    buttons();
    if (!file && !artwork) return;
    try {
        let source = file;
        if (artwork) {
            const response = await fetch(galleryPath(artwork, layout));
            if (!response.ok) throw new Error("图库图片读取失败。");
            source = await response.blob();
        }
        const image = await createImageBitmap(source);
        if (revision !== imagePreparation) {
            image.close();
            return;
        }
        const width = layout === 6 ? 192 : 296;
        const height = 128;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        const scale = Math.max(width / image.width, height / image.height);
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(image, (width - image.width * scale) / 2, (height - image.height * scale) / 2, image.width * scale, image.height * scale);
        image.close();
        const preview = ctx.getImageData(0, 0, width, height);
        const pixels = packPixels(preview);
        ctx.putImageData(preview, 0, 0);
        canvas.hidden = false;
        preparedImage = {layout, pixels};
        status("#upload-status", (artwork ? `「${artwork.title}」 · ` : "") +
            `${width} × ${height} 黑白预览` + (layout === 6 ? " · 右侧日期栏由屏幕生成" : ""));
    } catch {
        if (revision === imagePreparation) status("#upload-status", artwork ? "无法读取这张图库图片，请重试。" :
            "无法读取这张图片。请选 PNG、JPEG 或 WebP。", true);
    }
    buttons();
}

for (const artwork of GALLERY) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gallery-item";
    button.dataset.art = artwork.id;
    const image = document.createElement("img");
    image.alt = "";
    image.height = 128;
    const caption = document.createElement("span");
    caption.textContent = artwork.title;
    button.append(image, caption);
    button.addEventListener("click", () => {
        selectedArtwork = artwork;
        $("#image-file").value = "";
        prepareImage();
    });
    $("#gallery").append(button);
}
updateGallery();
$("#image-file").addEventListener("change", () => {
    if (!$("#image-file").files.length && selectedArtwork) return;
    selectedArtwork = undefined;
    prepareImage();
});
$("#image-layout").addEventListener("change", () => {
    updateGallery();
    prepareImage();
});
async function upload({layout, pixels}, target = activeTarget) {
    if (uploading || clockBusy || pending || bridgeBusy || !characteristic ||
        (bridgeRevision >= 6 ? !targets.has(target) : targetState !== "selected") ||
        bridgeRevision < (layout === 9 ? 5 : 3)) return false;
    const control = characteristic;
    const prefix = ((crypto.getRandomValues(new Uint32Array(1))[0] & 0xfffff) || 1) * 4096;
    const progress = $("#upload-progress");
    const metrics = $("#upload-metrics");
    progress.max = pixels.length / 8;
    progress.value = 0;
    progress.hidden = false;
    metrics.textContent = `0% · 0 / ${pixels.length} B · — B/s`;
    metrics.hidden = false;
    uploading = true;
    buttons();
    let started = false;
    try {
        started = await send(IMAGE_START, layout, "等待目标屏准备接收图片…", {token: prefix + 4095, target});
        if (!started) {
            throw new Error("2.9 寸未能开始接收图片。");
        }
        status("#upload-status", "正在发送图片…");
        const transferStart = performance.now();
        for (let index = 0; index < progress.max; index++) {
            const chunk = pixels.subarray(index * 8, (index + 1) * 8);
            if (characteristic !== control || !await send(IMAGE_DATA, 0, "", {token: prefix + index, pixels: chunk, target})) {
                throw new Error("图片传输中断，请重新上传。");
            }
            progress.value = index + 1;
            const acknowledged = (index + 1) * 8;
            const percent = Math.floor(acknowledged * 100 / pixels.length);
            const elapsedSeconds = Math.max(1, performance.now() - transferStart) / 1000;
            const rate = Math.round(acknowledged / elapsedSeconds);
            metrics.textContent = `${percent}% · ${acknowledged} / ${pixels.length} B · ${rate} B/s`;
        }
        if (!await send(IMAGE_END, checksum(pixels, pixels.length), "图片已传完，正在校验。", {token: prefix + 4094, target})) {
            throw new Error("图片提交未确认。");
        }
        return true;
    } catch (error) {
        status("#upload-status", error.message, true);
        if (started && characteristic === control) {
            await send(IMAGE_ABORT, 0, "", {token: prefix + 4093, target});
            status("#upload-status", error.message, true);
        }
        return false;
    } finally {
        uploading = false;
        buttons();
    }
}

$("#upload").addEventListener("click", () => {
    if (!$("#upload").disabled) upload(preparedImage);
});

function dataCard({title, lines}) {
    const text = [title, ...lines];
    if (text.every(line => /^[ -~]{0,33}$/.test(line))) {
        const pixels = new Uint8Array(128);
        const encoder = new TextEncoder();
        text.forEach((line, index) => pixels.set(encoder.encode(line), index * 34));
        return {layout: 9, pixels};
    }
    const canvas = document.createElement("canvas");
    canvas.width = 296;
    canvas.height = 128;
    const context = canvas.getContext("2d", {willReadFrequently: true});
    context.fillStyle = "white";
    context.fillRect(0, 0, 296, 128);
    context.fillStyle = "black";
    context.textBaseline = "middle";
    context.font = "600 22px 'Microsoft YaHei UI', sans-serif";
    context.fillText(title, 14, 23, 268);
    context.fillRect(14, 41, 268, 1);
    context.font = "16px 'Microsoft YaHei UI', sans-serif";
    lines.forEach((line, index) => context.fillText(line, 14, 63 + index * 31, 268));
    return {layout: 3, pixels: packPixels(context.getImageData(0, 0, 296, 128))};
}

async function startLocalApi() {
    if (!["127.0.0.1", "localhost"].includes(location.hostname)) return;
    let key, targeting, apiVersion;
    try {
        const reply = await fetch("/api/local", {cache: "no-store"});
        if (!reply.ok) return;
        ({key, targeting, apiVersion} = await reply.json());
        if (!/^[a-f0-9]{48}$/.test(key)) return;
    } catch { return; }
    const client = crypto.randomUUID();
    const headers = {"Content-Type": "application/json", "Authorization": `Bearer ${key}`};
    const post = async (path, data) => {
        const reply = await fetch(path, {method: "POST", headers, body: JSON.stringify({client, ...data})});
        if (!reply.ok) throw new Error("本机 API 请求失败。");
        return reply.json();
    };
    const copy = $("#copy-api");
    copy.hidden = false;
    copy.addEventListener("click", async () => {
        const body = JSON.stringify({device: apiDevice(), title: "Weather", lines: ["25 C", "Humidity 48%"]});
        await navigator.clipboard.writeText(`Invoke-RestMethod -Method Post -Uri '${location.origin}/api/push' -Headers @{Authorization='Bearer ${key}'} -ContentType 'application/json' -Body '${body}'`);
        status("#api-status", "已复制示例。请保持控制台连接目标屏。");
    });
    let claiming = false, apiJob = false;
    let lastApiStatus;
    setInterval(async () => {
        const modern = apiVersion >= 2;
        const supportsTarget = bridgeRevision < 6 || (bridgeRevision === 6 ? targeting === true : modern);
        const control = characteristic;
        const routes = new Map();
        if (control && bridgeRevision >= 5 && supportsTarget) {
            if (modern && bridgeRevision >= 6) {
                for (const id of targets.keys()) routes.set(apiDevice(id), id);
            } else if (targetState === "selected") {
                routes.set(apiDevice(), activeTarget);
            }
        }
        const apiStatus = routes.size ? `可向 ${routes.size} 台已登记屏幕推送数据。` :
            supportsTarget ? "选用新版 2.9 寸目标屏后即可接收推送。" : "本机 API 服务需更新后才能按编号推送。";
        if (!apiJob && apiStatus !== lastApiStatus) {
            status("#api-status", apiStatus);
            lastApiStatus = apiStatus;
        }
        copy.disabled = !supportsTarget || (bridgeRevision >= 6 && !activeTarget);
        const idle = !pending && !uploading && !clockBusy && !bridgeBusy && targetState !== "checking" && !apiJob;
        if (claiming || !modern && (!routes.size || !idle)) return;
        claiming = true;
        let job;
        try {
            ({job} = await post("/api/claim", modern ? {devices: [...routes.keys()], take: idle} : {device: apiDevice()}));
        } catch (error) {
            status("#api-status", error.message, true);
        } finally {
            claiming = false;
        }
        if (!job) return;
        apiJob = true;
        let ok = false;
        try {
            const target = routes.get(job.device ?? "stellar-l");
            if (characteristic === control && target !== undefined &&
                (target ? targets.has(target) : targetState === "selected" && !activeTarget)) {
                status("#api-status", `正在向 ${target ? screenName(target) : "Stellar-L"} 推送…`);
                ok = await upload(dataCard(job), target);
            }
        } catch (error) {
            status("#api-status", error.message, true);
        } finally {
            try {
                await post("/api/done", {id: job.id, ok});
                status("#api-status", ok ? "目标屏已确认显示这条数据。" : "本次推送没有完成。", !ok);
            } catch (error) {
                status("#api-status", error.message, true);
            }
            apiJob = false;
        }
    }, 1000);
}

try { restoreTargets(localStorage.getItem(LAST_RELAY) || ""); }
catch { storageUnavailable = true; }
buttons();
if (directoryBridge && isSecureContext && navigator.bluetooth?.getDevices) {
    const saved = directoryBridge.replace(/:fleet$/, "");
    navigator.bluetooth.getDevices().then(devices => {
        const selected = devices.find(entry => (entry.id || entry.name) === saved);
        if (!selected || device || bridgeBusy) return;
        selectBridge(selected);
        status("#bridge-status", "可重新连接上次使用的转发屏。");
        buttons();
    }).catch(() => { /* The device picker is available when saved access is unavailable. */ });
}
startLocalApi();
