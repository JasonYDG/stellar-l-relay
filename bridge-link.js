"use strict";

const StellarBridge = (() => {
    const serviceId = "eccb3c47-dafc-3296-ba96-605efd44e4ac";
    const controlId = "6bc61b23-f80f-3979-b2b1-a6f823bc8064";
    const delays = [0, 800, 2000];
    const timeoutMs = 15000;

    function choose(bluetooth) {
        return bluetooth.requestDevice({
            filters: [{namePrefix: "E42-Relay-"}],
            optionalServices: [serviceId],
        });
    }

    function disconnectedError() {
        return new DOMException("Bluetooth disconnected during setup", "NetworkError");
    }

    function isTransient(error) {
        return ["NetworkError", "TimeoutError", "InvalidStateError"].includes(error.name);
    }

    function waitForRetry(delay, signal) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                signal.removeEventListener("abort", abort);
                resolve();
            }, delay);
            function abort() {
                clearTimeout(timer);
                reject(signal.reason);
            }
            signal.addEventListener("abort", abort, {once: true});
        });
    }

    async function attempt(gatt, signal, progress) {
        let timer, abort, interrupted;
        const stopped = new Promise((_, reject) => {
            const stop = error => {
                interrupted = error;
                reject(error);
            };
            abort = () => stop(signal.reason);
            signal.addEventListener("abort", abort, {once: true});
            timer = setTimeout(() => stop(new DOMException("Bluetooth setup timed out", "TimeoutError")), timeoutMs);
        });
        const requireConnection = () => {
            if (interrupted) throw interrupted;
            if (!gatt.connected) throw disconnectedError();
        };
        try {
            return await Promise.race([stopped, (async () => {
                progress("正在建立蓝牙连接…");
                await gatt.connect();
                requireConnection();
                progress("正在读取转发屏服务…");
                const service = await gatt.getPrimaryService(serviceId);
                requireConnection();
                const control = await service.getCharacteristic(controlId);
                requireConnection();
                progress("正在启用回执并核对转发固件…");
                // Web Bluetooth operations must finish before starting the next one.
                await control.startNotifications();
                requireConnection();
                const config = await control.readValue();
                requireConnection();
                return {control, config};
            })()]);
        } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
        }
    }

    async function open(device, signal, progress) {
        const gatt = device.gatt;
        if (!gatt) throw new DOMException("Bluetooth GATT is unavailable", "NotFoundError");
        for (let i = 0; i < delays.length; i++) {
            signal.throwIfAborted();
            if (i) {
                progress(`连接短暂中断，正在准备第 ${i + 1}/${delays.length} 次连接…`);
                await waitForRetry(delays[i], signal);
            }
            signal.throwIfAborted();
            try {
                return await attempt(gatt, signal, progress);
            } catch (error) {
                // Cancel pending connects as well as discarding stale GATT handles.
                gatt.disconnect();
                if (signal.aborted || !isTransient(error) || i + 1 === delays.length) throw error;
            }
        }
    }

    function write(control, data) {
        return control.writeValueWithResponse ? control.writeValueWithResponse(data) : control.writeValue(data);
    }

    function errorMessage(error) {
        switch (error.name) {
        case "NetworkError":
        case "TimeoutError":
        case "InvalidStateError":
            return "蓝牙连接未能稳定建立。请确认转发屏已上电，并断开其他正在使用它的页面后重连。";
        case "NotFoundError":
            return "找不到转发服务。请重新选择 E42-Relay 设备，并核对转发固件。";
        case "SecurityError":
        case "NotAllowedError":
            return "浏览器未允许访问转发屏。请重新选择设备并授予蓝牙权限。";
        default:
            return error.message || "转发屏连接失败，请重试。";
        }
    }

    return {choose, open, write, errorMessage, isTransient};
})();
