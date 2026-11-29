"use strict";

const SERVICE = "eccb3c47-dafc-3296-ba96-605efd44e4ac";
const CONTROL = "6bc61b23-f80f-3979-b2b1-a6f823bc8064";
const EPOCH = Date.UTC(2000, 0, 1);
const PAGES = ["时钟月历", "月历", "图片日历", "自定义图片", "自定义页面", "自定义页面", "自定义图片日历", "纯时钟"];
const IMAGE_START = 5, IMAGE_DATA = 6, IMAGE_END = 7, IMAGE_ABORT = 8;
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

function checksum(bytes, count = 14) {
    let crc = 0xffff;
    for (const byte of bytes.subarray(0, count)) {
        crc ^= byte << 8;
        for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
    return crc;
}

function requestPacket(op, token, argument, pixels) {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    bytes.set([0x72, 1, op]);
    view.setUint32(3, token, true);
    if (pixels) {
        bytes[1] = pixels[7];
        bytes.set(pixels.subarray(0, 7), 7);
    } else {
        view.setUint32(7, argument, true);
    }
    view.setUint16(14, checksum(bytes), true);
    return bytes;
}

const $ = selector => document.querySelector(selector);
let device, characteristic, pending;
let relayReady = false;
let bridgeRevision = 0;
let bridgeBusy = false;
let targetState = "missing";
let uploading = false;
let preparedImage;
let imagePreparation = 0;
let selectedArtwork;

function status(selector, message, error = false) {
    $(selector).textContent = message;
    $(selector).classList.toggle("error", error);
}

function show(message, error = false, selector = "#message") {
    status(selector, message, error);
    const line = document.createElement("li");
    line.textContent = new Date().toLocaleTimeString() + "  " + message;
    line.classList.toggle("error", error);
    $("#log").prepend(line);
    if ($("#log").children.length > 30) $("#log").lastElementChild.remove();
}

function buttons() {
    $("#scan-bridge").disabled = bridgeBusy || !!characteristic;
    $("#scan-bridge").classList.toggle("primary", !device);
    $("#connect").disabled = bridgeBusy || !device || !!characteristic;
    $("#connect").classList.toggle("primary", !!device && !characteristic);
    $("#disconnect").disabled = !characteristic;
    $("#check-bridge").disabled = !characteristic || bridgeBusy || !!pending || uploading;
    const ready = relayReady && !bridgeBusy && !pending && !uploading;
    $("#scan-target").disabled = !ready;
    $("#target-result").hidden = targetState === "missing";
    $("#use-target").hidden = targetState === "selected";
    $("#use-target").disabled = !ready || targetState !== "found";
    const selected = targetState === "selected";
    const imageReady = selected && bridgeRevision >= 3;
    document.querySelectorAll("[data-op]").forEach(button => {
        button.disabled = !ready || !selected || (button.hasAttribute("data-r3") && !imageReady);
    });
    const r2 = bridgeRevision === 2;
    $("#target-help").hidden = selected && !r2;
    $("#target-help").textContent = r2 ? "这台 4.2 寸转发屏是 R2。纯时钟需要 R3/R4 转发固件。" :
        (relayReady ? "搜索并选用 2.9 寸屏后即可控制。" : "先连接 4.2 寸转发屏。");
    $("#image-help").hidden = imageReady;
    $("#image-help").textContent = r2 ? "这台 4.2 寸转发屏是 R2。传图需要 R3/R4 转发固件。" :
        "连接 R3/R4 转发屏并选用 2.9 寸屏后即可上传。";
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
    $("#page").textContent = "—";
    $("#clock").textContent = "—";
}

function complete(message, error = false) {
    const job = pending;
    if (job) clearTimeout(job.timer);
    pending = null;
    if (message) show(message, error, job?.op >= IMAGE_START ? "#upload-status" : "#message");
    buttons();
    job?.resolve(!error);
}

function replyTimedOut() {
    const job = pending;
    if (!job) return;
    const canConfirm = targetState === "selected" && (job.op === 1 || job.op === 2);
    complete(job.confirm ? "读回目标状态超时，仍无法确认操作结果。" :
        job.op === 0 ? "搜索超时，未收到 2.9 寸回执。" :
        "未收到 2.9 寸的完成回执，结果待确认。", true);
    if (canConfirm) send(0, 0, "正在读回目标状态…", { confirm: job });
}

function confirmStatus(job, page, seconds) {
    if (job.op === 2) {
        const matches = page === job.argument;
        complete("已读回目标状态 · 当前页面是「" + $("#page").textContent + "」。", !matches);
    } else {
        const elapsed = (Date.now() - job.sentAt) / 1000;
        const matches = Math.abs(seconds - job.argument - elapsed) <= 3;
        complete(matches ? "已读回目标时间，与电脑时间相符。" : "已读回目标时间，仍与电脑时间有偏差。", !matches);
    }
}

function notified(event) {
    const raw = event.target.value;
    if (event.target !== characteristic || !pending || raw.byteLength !== 16) return;
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (bytes[0] !== 0x72 || bytes[1] !== 1 || raw.getUint16(14, true) !== checksum(bytes) ||
        raw.getUint32(3, true) !== pending.token || (bytes[2] & 0x3f) !== pending.op) return;
    if (bytes[2] & 0x40 && bytes[13] === 0x42) {
        if (bytes[11] === 0 && pending.op < IMAGE_START) show(pending.op === 0 ? "4.2 寸正在搜索，等待目标屏回执。" : "OM6626 已接收，等待 2.9 寸屏回执。");
        else if (bytes[11] === 4) complete("4.2 寸正在刷新或转发。等它空闲后再试。", true);
        else if (bytes[11] === 5) replyTimedOut();
        return;
    }
    if (!(bytes[2] & 0x80) || bytes[13] !== 0x29) return;
    if (bytes[11] === 1 && pending.op >= IMAGE_START && pending.op !== IMAGE_END) {
        complete();
        return;
    }
    const seconds = raw.getUint32(7, true);
    const page = bytes[12];
    $("#page").textContent = PAGES[page] ?? "其它页面 " + page;
    $("#clock").textContent = new Date(EPOCH + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
    if (bytes[11] === 1 && pending.op === 0) {
        if (pending.confirm) {
            confirmStatus(pending.confirm, page, seconds);
            return;
        }
        targetState = "found";
        complete("已找到 2.9 寸。点击「选用此屏」后可发送命令。");
    } else if (bytes[11] === 1) complete("2.9 寸屏已确认 · " + $("#page").textContent);
    else if (bytes[11] === 2) complete("2.9 寸已收到命令，面板刷新超时。", true);
    else complete("2.9 寸拒绝命令，状态 " + bytes[11] + "。", true);
}

async function checkBridge(control) {
    const config = await control.readValue();
    if (characteristic !== control) return;
    if (config.byteLength !== 15 || ![2, 5].includes(config.getUint8(7))) {
        throw new Error("4.2 寸返回了未知型号。");
    }
    bridgeRevision = config.getUint8(13);
    relayReady = bridgeRevision >= 2 && bridgeRevision <= 4;
    if (!relayReady) clearTarget();
    if (targetState === "missing") {
        status("#message", relayReady ? "可通过 4.2 寸搜索目标屏。" : "4.2 寸需更新到 R2 才能搜索目标屏。");
    }
    show(relayReady ? "4.2 寸蓝牙已连接 · 转发固件 R" + bridgeRevision + "。" :
        "4.2 寸蓝牙已连接。请安装支持转发的 R3/R4 固件。", !relayReady, "#bridge-status");
}

function disconnected(event) {
    if (event.target !== device) return;
    characteristic?.removeEventListener("characteristicvaluechanged", notified);
    characteristic = null;
    relayReady = false;
    bridgeRevision = 0;
    clearTarget();
    show("蓝牙已断开。可重新连接所选设备。", false, "#bridge-status");
    complete("连接 4.2 寸后即可搜索。", true);
}

$("#scan-bridge").addEventListener("click", async () => {
    if (!navigator.bluetooth || !isSecureContext) {
        show("请在支持网页蓝牙的 Chrome 或 Edge 中打开本机地址。", true, "#bridge-status");
        return;
    }
    bridgeBusy = true;
    buttons();
    status("#bridge-status", "正在扫描。请在浏览器列表里选择设备。");
    try {
        const selected = await navigator.bluetooth.requestDevice({filters: [{namePrefix: "E42-Relay-", services: [SERVICE]}]});
        device?.removeEventListener("gattserverdisconnected", disconnected);
        device = selected;
        device.addEventListener("gattserverdisconnected", disconnected);
        $("#device").textContent = device.name || "OM6626";
        $("#device").hidden = false;
        show("已选择设备。点击「连接所选设备」。", false, "#bridge-status");
    } catch (error) {
        if (error.name === "NotFoundError") status("#bridge-status", "已退出扫描。可再次扫描蓝牙设备。");
        else show(error.message, true, "#bridge-status");
    } finally {
        bridgeBusy = false;
        buttons();
    }
});

$("#connect").addEventListener("click", async () => {
    if (!device || bridgeBusy || characteristic) return;
    bridgeBusy = true;
    buttons();
    status("#bridge-status", "正在连接所选设备…");
    try {
        const gatt = await device.gatt.connect();
        const service = await gatt.getPrimaryService(SERVICE);
        const control = await service.getCharacteristic(CONTROL);
        await control.startNotifications();
        if (!device.gatt.connected) throw new Error("4.2 寸连接已断开。");
        characteristic = control;
        control.addEventListener("characteristicvaluechanged", notified);
        await checkBridge(control);
    } catch (error) {
        if (device.gatt.connected) device.gatt.disconnect();
        show(error.message, true, "#bridge-status");
    } finally {
        bridgeBusy = false;
        buttons();
    }
});

$("#disconnect").addEventListener("click", () => device?.gatt?.disconnect());
$("#check-bridge").addEventListener("click", async () => {
    if (!characteristic || bridgeBusy || pending) return;
    bridgeBusy = true;
    buttons();
    try {
        await checkBridge(characteristic);
    } catch (error) {
        relayReady = false;
        clearTarget();
        show(error.message, true, "#bridge-status");
        status("#message", "请先检查 4.2 寸蓝牙连接。");
    } finally {
        bridgeBusy = false;
        buttons();
    }
});

function send(op, argument, message, {token, pixels, confirm} = {}) {
    if (!characteristic || !relayReady || bridgeBusy || pending) return Promise.resolve(false);
    if (op === 0 && !confirm) clearTarget();
    token ??= crypto.getRandomValues(new Uint32Array(1))[0] || 1;
    return new Promise(resolve => {
        const timer = setTimeout(replyTimedOut, op === IMAGE_DATA ? 7000 : 60000);
        pending = {op, token, timer, resolve, argument, sentAt: Date.now(), confirm};
        buttons();
        if (message) show(message, false, op >= IMAGE_START ? "#upload-status" : "#message");
        const packet = requestPacket(op, token, argument, pixels);
        const control = characteristic;
        Promise.resolve().then(() => control.writeValueWithResponse ? control.writeValueWithResponse(packet) : control.writeValue(packet)).catch(error => {
            if (pending?.token === token) complete(error.message, true);
        });
    });
}

$("#scan-target").addEventListener("click", () => send(0, 0, "正在通过 2.4 GHz 搜索 2.9 寸…"));
$("#use-target").addEventListener("click", () => {
    if (targetState !== "found" || !relayReady || pending) return;
    targetState = "selected";
    show("已选用 Stellar-L 2.9 寸，可校时或切换页面。");
    buttons();
});
document.querySelectorAll("[data-op]").forEach(button => button.addEventListener("click", () => {
    if (button.disabled || targetState !== "selected") return;
    const op = Number(button.dataset.op);
    const now = new Date();
    const argument = op === 1 ? Math.floor((now.getTime() - EPOCH) / 1000) - now.getTimezoneOffset() * 60 : Number(button.dataset.page);
    send(op, argument, "发送 · " + button.textContent);
}));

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
        const pixels = new Uint8Array(width * 16).fill(255);
        const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
        for (let y = 0; y < height; y++) {
            const nativeX = height - 1 - y;
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                const gray = preview.data[i] * 0.299 + preview.data[i + 1] * 0.587 + preview.data[i + 2] * 0.114;
                const black = gray < (bayer[(y % 4) * 4 + x % 4] + 0.5) * 16;
                preview.data.fill(black ? 0 : 255, i, i + 3);
                if (black) pixels[x * 16 + (nativeX >> 3)] &= ~(0x80 >> (nativeX & 7));
            }
        }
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
$("#upload").addEventListener("click", async () => {
    if ($("#upload").disabled || !preparedImage || uploading || pending ||
        !characteristic || targetState !== "selected" || bridgeRevision < 3) return;
    const control = characteristic;
    const {layout, pixels} = preparedImage;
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
        started = await send(IMAGE_START, layout, "等待目标屏准备接收图片…", {token: prefix + 4095});
        if (!started) {
            throw new Error("2.9 寸未能开始接收图片。");
        }
        status("#upload-status", "正在发送图片…");
        const transferStart = performance.now();
        for (let index = 0; index < progress.max; index++) {
            const chunk = pixels.subarray(index * 8, (index + 1) * 8);
            if (characteristic !== control || !await send(IMAGE_DATA, 0, "", {token: prefix + index, pixels: chunk})) {
                throw new Error("图片传输中断，请重新上传。");
            }
            progress.value = index + 1;
            const acknowledged = (index + 1) * 8;
            const percent = Math.floor(acknowledged * 100 / pixels.length);
            const elapsedSeconds = Math.max(1, performance.now() - transferStart) / 1000;
            const rate = Math.round(acknowledged / elapsedSeconds);
            metrics.textContent = `${percent}% · ${acknowledged} / ${pixels.length} B · ${rate} B/s`;
        }
        if (!await send(IMAGE_END, checksum(pixels, pixels.length), "图片已传完，等待实屏刷新…", {token: prefix + 4094})) {
            throw new Error("图片刷新没有完成。");
        }
        status("#upload-status", "2.9 寸已确认图片刷新完成。");
    } catch (error) {
        status("#upload-status", error.message, true);
        if (started && characteristic === control) {
            await send(IMAGE_ABORT, 0, "", {token: prefix + 4093});
            status("#upload-status", error.message, true);
        }
    } finally {
        uploading = false;
        buttons();
    }
});

buttons();
