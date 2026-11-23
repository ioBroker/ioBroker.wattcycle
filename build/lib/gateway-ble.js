"use strict";
// Gateway transport: the batteries are read through the ble-gateway adapter,
// which owns the Bluetooth controller and holds the GATT connections for us.
// Lets wattcycle share one controller with other BLE adapters (e.g. mopeka).
Object.defineProperty(exports, "__esModule", { value: true });
exports.GatewayBle = void 0;
const battery_1 = require("./battery");
// How long a battery may take to show up / to accept the link. The gateway
// connects immediately when it saw the battery in the last 30 s.
const DISCOVER_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 15000;
// Connect errors where the controller lost the link while setting it up
// (HCI 0x02 / 0x3E). They are common with cheap USB dongles and batteries at
// the edge of the range, and a second attempt usually succeeds.
const RETRYABLE_CONNECT_ERROR = /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i;
const RETRY_DELAY_MS = 500;
// Retry only if the first attempt failed this fast, so both attempts and the
// read fit into READ_BATTERY_BUDGET_MS.
const RETRY_WITHIN_MS = 20000;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
function gatewayLink(conn) {
    return {
        hasCharacteristic: short => !!conn.findCharacteristic(short),
        subscribe: (short, onData) => conn.subscribe(short, onData),
        write: (short, data, withoutResponse) => conn.write(short, data, withoutResponse),
    };
}
class GatewayBle {
    client;
    adapter;
    gateway;
    aliveId;
    log;
    alive = false;
    busy = false;
    stopped = false;
    aliveWaiters = [];
    constructor(client, adapter, gateway, log) {
        this.client = client;
        this.adapter = adapter;
        this.gateway = gateway;
        this.aliveId = `system.adapter.${gateway}.alive`;
        this.log = log;
    }
    /** Start watching whether the gateway runs. */
    async init() {
        await this.adapter.subscribeForeignStatesAsync(this.aliveId);
        const st = await this.adapter.getForeignStateAsync(this.aliveId);
        this.setAlive(!!st?.val);
    }
    /**
     * Feed every stateChange in here.
     *
     * @returns true if the gateway's alive state changed
     */
    handleStateChange(id, state) {
        if (id !== this.aliveId) {
            return false;
        }
        const was = this.alive;
        this.setAlive(!!state?.val);
        return was !== this.alive;
    }
    describe() {
        return this.gateway;
    }
    isPoweredOn() {
        return this.alive;
    }
    getPowerState() {
        return this.alive ? `${this.gateway} running` : `${this.gateway} not running`;
    }
    isBusy() {
        return this.busy;
    }
    async waitPoweredOn(timeoutMs = 10000) {
        if (this.alive) {
            return;
        }
        await (0, battery_1.withTimeout)(new Promise(resolve => this.aliveWaiters.push(resolve)), timeoutMs, `${this.gateway} is not running`);
    }
    async scan(timeoutMs = 8000) {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        try {
            const list = await this.client.request('scan', { duration: timeoutMs }, timeoutMs + 30000);
            return (Array.isArray(list) ? list : [])
                .map(d => ({
                address: String(d.address || '').toLowerCase(),
                localName: d.localName || '',
                rssi: typeof d.rssi === 'number' ? d.rssi : 0,
            }))
                .filter(d => d.address)
                .sort((a, b) => b.rssi - a.rssi);
        }
        finally {
            this.busy = false;
        }
    }
    async readBatteries(macs) {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        const results = new Map();
        try {
            // One battery after the other: the gateway connects one at a time anyway.
            for (const mac of macs) {
                if (this.stopped) {
                    results.set(mac, new Error('Adapter is stopping'));
                    continue;
                }
                try {
                    const data = await (0, battery_1.withTimeout)(this.readOne(mac), battery_1.READ_BATTERY_BUDGET_MS, `readBattery budget exceeded for ${mac}`);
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
    /** Do not start new connects; the client's destroy() closes open connections. */
    stop() {
        this.stopped = true;
        return Promise.resolve();
    }
    async readOne(mac) {
        const conn = await this.connect(mac);
        try {
            return await (0, battery_1.readLink)(gatewayLink(conn), mac, this.log);
        }
        finally {
            await conn.disconnect();
        }
    }
    // Connect through the gateway; a connect that failed while the link was
    // being set up is tried once more.
    async connect(mac) {
        const started = Date.now();
        this.log.debug(`Connecting to ${mac} via ${this.gateway}...`);
        try {
            return await this.gattConnect(mac);
        }
        catch (e) {
            const msg = errorText(e);
            if (this.stopped || !RETRYABLE_CONNECT_ERROR.test(msg) || Date.now() - started > RETRY_WITHIN_MS) {
                throw mapConnectError(msg);
            }
            this.log.debug(`Connect to ${mac} failed (${msg}) — retrying`);
        }
        await sleep(RETRY_DELAY_MS);
        try {
            return await this.gattConnect(mac);
        }
        catch (e) {
            throw mapConnectError(errorText(e));
        }
    }
    gattConnect(mac) {
        return this.client.gattConnect(mac, {
            discoverTimeoutMs: DISCOVER_TIMEOUT_MS,
            connectTimeoutMs: CONNECT_TIMEOUT_MS,
        });
    }
    setAlive(alive) {
        this.alive = alive;
        if (alive && this.aliveWaiters.length) {
            const waiters = this.aliveWaiters;
            this.aliveWaiters = [];
            waiters.forEach(w => w());
        }
    }
}
exports.GatewayBle = GatewayBle;
function errorText(e) {
    return (e instanceof Error ? e.message : '') || String(e);
}
// Same wording as the direct mode, so the states look alike.
function mapConnectError(msg) {
    return new Error(/not seen within/.test(msg) ? 'Battery not seen during scan' : msg);
}
//# sourceMappingURL=gateway-ble.js.map