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
        this.log.debug(`Connecting to ${mac} via ${this.gateway}...`);
        let conn;
        try {
            conn = await this.client.gattConnect(mac, {
                discoverTimeoutMs: DISCOVER_TIMEOUT_MS,
                connectTimeoutMs: CONNECT_TIMEOUT_MS,
            });
        }
        catch (e) {
            const msg = e.message || String(e);
            // Same wording as the direct mode, so the states look alike.
            throw new Error(/not seen within/.test(msg) ? 'Battery not seen during scan' : msg);
        }
        try {
            return await (0, battery_1.readLink)(gatewayLink(conn), mac, this.log);
        }
        finally {
            await conn.disconnect();
        }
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
//# sourceMappingURL=gateway-ble.js.map