"use strict";
// WattCycle / XDZN BLE battery reader (TDT protocol).
// JS-Port von wattcycle.py mit @stoprocent/noble.
Object.defineProperty(exports, "__esModule", { value: true });
exports.WattCycleBle = exports.READ_BATTERY_BUDGET_MS = void 0;
exports.withTimeout = withTimeout;
exports.readLink = readLink;
const FRAME_HEAD_TX = 0x1e;
const FRAME_HEAD_RX = 0x7e;
const FRAME_TAIL = 0x0d;
const DP_ANALOG = 0x008c;
const DP_PRODUCT = 0x0092;
const UUID_NOTIFY = 'fff1';
const UUID_WRITE = 'fff2';
const UUID_AUTH = 'fffa';
const AUTH_KEY = Buffer.from('HiLink', 'utf8');
const SCAN_TIMEOUT_MS = 15000;
const FRAME_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 15000;
const DISCOVER_SERVICES_TIMEOUT_MS = 10000;
const SUBSCRIBE_TIMEOUT_MS = 5000;
const WRITE_TIMEOUT_MS = 5000;
const DISCONNECT_TIMEOUT_MS = 5000;
const STOP_SCAN_TIMEOUT_MS = 3000;
// Upper bound for an entire readBattery call. Belt-and-suspenders watchdog —
// even if a noble call hangs forever, the polling loop will move on.
exports.READ_BATTERY_BUDGET_MS = 60000;
function withTimeout(p, ms, msg) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(msg)), ms);
        p.then(v => {
            clearTimeout(t);
            resolve(v);
        }, e => {
            clearTimeout(t);
            reject(e instanceof Error ? e : new Error(String(e)));
        });
    });
}
function modbusCrc16(buf) {
    let crc = 0xffff;
    for (const b of buf) {
        crc ^= b;
        for (let i = 0; i < 8; i++) {
            crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
        }
    }
    return crc;
}
function buildReadFrame(dp) {
    const body = Buffer.from([FRAME_HEAD_TX, 0x00, 0x01, 0x03, (dp >> 8) & 0xff, dp & 0xff, 0x00, 0x00]);
    const crc = modbusCrc16(body);
    return Buffer.concat([body, Buffer.from([(crc >> 8) & 0xff, crc & 0xff, FRAME_TAIL])]);
}
function parseCurrentSigned(data, off) {
    const b0 = data[off];
    const b1 = data[off + 1];
    const neg = (b0 & 0x80) !== 0;
    const dec = (b0 & 0x40) !== 0;
    const raw = b1 | ((b0 & 0x3f) << 8);
    let val = dec ? raw / 10.0 : raw;
    if (neg) {
        val = -val;
    }
    return [val, off + 2];
}
function parseAnalog(payload) {
    let o = 0;
    const nCells = payload[o++];
    const cells = [];
    for (let i = 0; i < nCells; i++) {
        cells.push(payload.readUInt16BE(o) / 1000.0);
        o += 2;
    }
    const nTemps = payload[o++];
    const mos = (payload.readUInt16BE(o) - 2730) / 10.0;
    o += 2;
    const pcb = (payload.readUInt16BE(o) - 2730) / 10.0;
    o += 2;
    const cellTemps = [];
    for (let i = 0; i < nTemps - 2; i++) {
        cellTemps.push((payload.readUInt16BE(o) - 2730) / 10.0);
        o += 2;
    }
    const result = parseCurrentSigned(payload, o);
    const current = result[0];
    o = result[1];
    const voltage = payload.readUInt16BE(o) / 100.0;
    o += 2;
    const remCap = payload.readUInt16BE(o) / 10.0;
    o += 2;
    const totCap = payload.readUInt16BE(o) / 10.0;
    o += 2;
    const cycles = payload.readUInt16BE(o);
    o += 2;
    const desCap = payload.readUInt16BE(o) / 10.0;
    o += 2;
    const soc = payload.readUInt16BE(o);
    o += 2;
    const r = (n, d) => Number(n.toFixed(d));
    return {
        soc,
        voltage: r(voltage, 2),
        current: r(current, 1),
        power: r(voltage * current, 1),
        remaining_ah: r(remCap, 1),
        total_ah: r(totCap, 1),
        design_ah: r(desCap, 1),
        cycles,
        cells_v: cells.map(v => r(v, 3)),
        cell_spread_mv: Math.round((Math.max(...cells) - Math.min(...cells)) * 1000),
        mos_temp: r(mos, 1),
        pcb_temp: r(pcb, 1),
        cell_temps: cellTemps.map(t => r(t, 1)),
    };
}
function parseProduct(payload) {
    if (payload.length !== 60) {
        return {
            model_or_fw: payload.toString('hex'),
            manufacturer: '',
            serial: `unexpected length ${payload.length}`,
        };
    }
    // eslint-disable-next-line no-control-regex
    const trim = (b) => b.toString('ascii').replace(/[\x00 ]+$/g, '');
    return {
        model_or_fw: trim(payload.subarray(0, 20)),
        manufacturer: trim(payload.subarray(20, 40)),
        serial: trim(payload.subarray(40, 60)),
    };
}
function uuidMatches(actual, short) {
    if (!actual) {
        return false;
    }
    const a = actual.toLowerCase().replace(/-/g, '');
    const s = short.toLowerCase().replace(/-/g, '');
    return a === s || a === `0000${s}00001000800000805f9b34fb`;
}
function parseFrame(frame) {
    if (frame.length < 11) {
        return null;
    }
    if (frame[0] !== FRAME_HEAD_RX) {
        return null;
    }
    if (frame[frame.length - 1] !== FRAME_TAIL) {
        return null;
    }
    const dataLen = frame.readUInt16BE(6);
    return frame.subarray(8, 8 + dataLen);
}
class FrameAssembler {
    buf = Buffer.alloc(0);
    expected = null;
    _resolve = null;
    waitFor() {
        this.buf = Buffer.alloc(0);
        this.expected = null;
        this._resolve = null;
        return new Promise(resolve => {
            this._resolve = resolve;
        });
    }
    feed(data) {
        this.buf = Buffer.concat([this.buf, data]);
        if (this.expected === null && this.buf.length >= 8) {
            this.expected = this.buf.readUInt16BE(6) + 11;
        }
        if (this.expected !== null && this.buf.length >= this.expected && this._resolve) {
            const frame = this.buf.subarray(0, this.expected);
            const r = this._resolve;
            this._resolve = null;
            r(frame);
        }
    }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/**
 * Read product info and analog values from a connected battery (TDT protocol):
 * subscribe to notifications on fff1, authenticate on fffa, then request each
 * data point on fff2 and collect the answer frame from the notifications.
 * Transport-independent — the caller connects before and disconnects after.
 */
async function readLink(link, mac, log) {
    if (!link.hasCharacteristic(UUID_WRITE) ||
        !link.hasCharacteristic(UUID_NOTIFY) ||
        !link.hasCharacteristic(UUID_AUTH)) {
        throw new Error('Required characteristics (fff1/fff2/fffa) missing');
    }
    const asm = new FrameAssembler();
    await withTimeout(link.subscribe(UUID_NOTIFY, data => asm.feed(data)), SUBSCRIBE_TIMEOUT_MS, `Subscribe timeout for ${mac}`);
    await withTimeout(link.write(UUID_AUTH, AUTH_KEY, false), WRITE_TIMEOUT_MS, `Auth write timeout for ${mac}`);
    await sleep(300);
    const result = {};
    for (const [name, dp] of [
        ['product', DP_PRODUCT],
        ['analog', DP_ANALOG],
    ]) {
        const wait = asm.waitFor();
        const cmd = buildReadFrame(dp);
        await withTimeout(link.write(UUID_WRITE, cmd, true), WRITE_TIMEOUT_MS, `DP 0x${dp.toString(16)} write timeout for ${mac}`);
        const frame = await Promise.race([wait, sleep(FRAME_TIMEOUT_MS).then(() => null)]);
        if (!frame) {
            log.warn(`Timeout reading DP 0x${dp.toString(16)} from ${mac}`);
            continue;
        }
        const payload = parseFrame(frame);
        if (!payload) {
            log.warn(`Invalid frame from ${mac} for DP 0x${dp.toString(16)}`);
            continue;
        }
        if (name === 'product') {
            result.product = parseProduct(payload);
        }
        else {
            result.analog = parseAnalog(payload);
        }
    }
    return result;
}
// GattLink over the characteristics noble discovered on a connected peripheral.
function nobleLink(characteristics) {
    const find = (short) => characteristics.find((c) => uuidMatches(c.uuid, short));
    return {
        hasCharacteristic: short => !!find(short),
        subscribe: async (short, onData) => {
            const ch = find(short);
            ch.on('data', (data) => onData(data));
            await Promise.resolve(ch.subscribeAsync());
        },
        write: async (short, data, withoutResponse) => {
            await Promise.resolve(find(short).writeAsync(data, withoutResponse));
        },
    };
}
/** Direct transport: this adapter owns the Bluetooth controller via noble. */
class WattCycleBle {
    noble;
    log;
    hciId;
    busy = false;
    constructor(noble, log, hciId = -1) {
        this.noble = noble;
        this.log = log;
        this.hciId = hciId;
    }
    describe() {
        return this.hciId >= 0 ? `hci${this.hciId}` : 'own controller';
    }
    async waitPoweredOn(timeoutMs = 10000) {
        if (typeof this.noble?.on !== 'function') {
            throw new Error('Bluetooth binding not initialised correctly');
        }
        const state = this.noble._state || this.noble.state;
        if (state === 'poweredOn') {
            return;
        }
        await new Promise((resolve, reject) => {
            let onState = null;
            const safeRemove = () => {
                try {
                    if (typeof this.noble.removeListener === 'function' && onState) {
                        this.noble.removeListener('stateChange', onState);
                    }
                }
                catch {
                    // ignore
                }
            };
            const timer = setTimeout(() => {
                safeRemove();
                reject(new Error(`Bluetooth adapter not powered on (state=${this.noble._state || this.noble.state})`));
            }, timeoutMs);
            onState = (s) => {
                if (s === 'poweredOn') {
                    clearTimeout(timer);
                    safeRemove();
                    resolve();
                }
            };
            try {
                this.noble.on('stateChange', onState);
            }
            catch (e) {
                clearTimeout(timer);
                reject(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }
    isBusy() {
        return this.busy;
    }
    getPowerState() {
        return this.noble._state || this.noble.state || 'unknown';
    }
    isPoweredOn() {
        return this.getPowerState() === 'poweredOn';
    }
    async scan(timeoutMs = 8000) {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        const found = new Map();
        try {
            await this.waitPoweredOn();
            const onDiscover = (p) => {
                const addr = (p.address || '').toLowerCase();
                if (!addr) {
                    return;
                }
                const localName = p.advertisement?.localName || '';
                const rssi = typeof p.rssi === 'number' ? p.rssi : 0;
                const prev = found.get(addr);
                if (!prev || (localName && !prev.localName)) {
                    found.set(addr, { address: addr, localName, rssi });
                }
            };
            this.noble.on('discover', onDiscover);
            try {
                await this.noble.startScanningAsync([], false);
                await sleep(timeoutMs);
            }
            finally {
                try {
                    await this.noble.stopScanningAsync();
                }
                catch {
                    // ignore
                }
                try {
                    if (typeof this.noble.removeListener === 'function') {
                        this.noble.removeListener('discover', onDiscover);
                    }
                }
                catch {
                    // ignore — noble may be in a degraded state
                }
            }
            return Array.from(found.values()).sort((a, b) => b.rssi - a.rssi);
        }
        finally {
            this.busy = false;
        }
    }
    /**
     * Single scan that collects all peripherals matching the given MACs.
     * Stops as soon as either every requested mac was seen, or the timeout
     * elapses. Returns a map keyed by lowercase mac. Macs not seen during
     * the scan window are simply absent from the map.
     */
    async findPeripherals(targetMacs, timeoutMs) {
        const wanted = new Set(targetMacs.map(m => m.toLowerCase()));
        const found = new Map();
        if (!wanted.size) {
            return found;
        }
        const stopScanFireAndForget = () => {
            withTimeout(Promise.resolve(this.noble.stopScanningAsync()), STOP_SCAN_TIMEOUT_MS, 'stopScanningAsync timeout').catch(() => {
                /* ignore */
            });
        };
        return new Promise((resolve, reject) => {
            let settled = false;
            let onDiscover = null;
            let timer = null;
            const cleanup = () => {
                if (onDiscover) {
                    try {
                        if (typeof this.noble.removeListener === 'function') {
                            this.noble.removeListener('discover', onDiscover);
                        }
                    }
                    catch {
                        // ignore — noble may be in a degraded state
                    }
                }
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
            };
            const finish = (stopScan) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                // Only call stopScanningAsync on the success path. On some HCI
                // stacks stopping after a long failed scan flips the controller
                // to poweredOff, killing every subsequent poll.
                if (stopScan) {
                    stopScanFireAndForget();
                }
                resolve(found);
            };
            const fail = (e) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(e);
            };
            timer = setTimeout(() => finish(found.size > 0), timeoutMs);
            onDiscover = (p) => {
                if (settled) {
                    return;
                }
                const addr = (p.address || '').toLowerCase();
                if (!addr || !wanted.has(addr) || found.has(addr)) {
                    return;
                }
                found.set(addr, p);
                if (found.size >= wanted.size) {
                    finish(true);
                }
            };
            this.noble.on('discover', onDiscover);
            this.noble.startScanningAsync([], false).catch((e) => fail(e));
        });
    }
    /**
     * Read every battery sequentially using a single up-front scan. This
     * minimises the number of LE-scans per polling round (1 instead of N),
     * which is critical on HCI stacks where an unsuccessful scan can knock
     * the controller into poweredOff. Offline batteries are simply absent
     * from the result map; the caller decides how to record that.
     */
    async readBatteries(macs) {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        const results = new Map();
        try {
            await this.waitPoweredOn();
            this.log.debug(`Single-scan for ${macs.length} battery/batteries (max ${SCAN_TIMEOUT_MS} ms)...`);
            const peripherals = await this.findPeripherals(macs, SCAN_TIMEOUT_MS);
            this.log.debug(`Scan finished: ${peripherals.size}/${macs.length} battery/batteries seen`);
            for (const mac of macs) {
                const lowerMac = mac.toLowerCase();
                const peripheral = peripherals.get(lowerMac);
                if (!peripheral) {
                    results.set(mac, new Error('Battery not seen during scan'));
                    continue;
                }
                try {
                    const data = await withTimeout(this.readPeripheral(peripheral, mac), exports.READ_BATTERY_BUDGET_MS, `readBattery budget exceeded for ${mac}`);
                    results.set(mac, data);
                }
                catch (e) {
                    results.set(mac, e instanceof Error ? e : new Error(String(e)));
                }
            }
            return results;
        }
        finally {
            this.busy = false;
        }
    }
    async readPeripheral(peripheral, mac) {
        this.log.debug(`Connecting to ${mac}...`);
        await withTimeout(Promise.resolve(peripheral.connectAsync()), CONNECT_TIMEOUT_MS, `Connect timeout for ${mac}`);
        try {
            const { characteristics } = await withTimeout(Promise.resolve(peripheral.discoverAllServicesAndCharacteristicsAsync()), DISCOVER_SERVICES_TIMEOUT_MS, `Service discovery timeout for ${mac}`);
            return await readLink(nobleLink(characteristics), mac, this.log);
        }
        finally {
            try {
                await withTimeout(Promise.resolve(peripheral.disconnectAsync()), DISCONNECT_TIMEOUT_MS, `Disconnect timeout for ${mac}`);
            }
            catch {
                // ignore
            }
        }
    }
    async stop() {
        try {
            await this.noble.stopScanningAsync();
        }
        catch {
            // ignore
        }
    }
}
exports.WattCycleBle = WattCycleBle;
//# sourceMappingURL=battery.js.map