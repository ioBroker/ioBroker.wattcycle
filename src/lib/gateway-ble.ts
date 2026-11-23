// Gateway transport: the batteries are read through the ble-gateway adapter,
// which owns the Bluetooth controller and holds the GATT connections for us.
// Lets wattcycle share one controller with other BLE adapters (e.g. mopeka).

import type { BleGatewayClient, BleGattConnection } from './ble-gateway-client';
import {
    READ_BATTERY_BUDGET_MS,
    readLink,
    withTimeout,
    type BatteryBle,
    type BatteryReadResult,
    type GattLink,
    type MinimalLogger,
    type ScanResult,
} from './battery';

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

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface AdapterLike {
    subscribeForeignStatesAsync(pattern: string): Promise<void>;
    getForeignStateAsync(id: string): Promise<{ val: unknown } | null | undefined>;
}

function gatewayLink(conn: BleGattConnection): GattLink {
    return {
        hasCharacteristic: short => !!conn.findCharacteristic(short),
        subscribe: (short, onData) => conn.subscribe(short, onData),
        write: (short, data, withoutResponse) => conn.write(short, data, withoutResponse),
    };
}

export class GatewayBle implements BatteryBle {
    private readonly client: BleGatewayClient;
    private readonly adapter: AdapterLike;
    private readonly gateway: string;
    private readonly aliveId: string;
    private readonly log: MinimalLogger;
    private alive = false;
    private busy = false;
    private stopped = false;
    private aliveWaiters: (() => void)[] = [];

    public constructor(client: BleGatewayClient, adapter: AdapterLike, gateway: string, log: MinimalLogger) {
        this.client = client;
        this.adapter = adapter;
        this.gateway = gateway;
        this.aliveId = `system.adapter.${gateway}.alive`;
        this.log = log;
    }

    /** Start watching whether the gateway runs. */
    public async init(): Promise<void> {
        await this.adapter.subscribeForeignStatesAsync(this.aliveId);
        const st = await this.adapter.getForeignStateAsync(this.aliveId);
        this.setAlive(!!st?.val);
    }

    /**
     * Feed every stateChange in here.
     *
     * @returns true if the gateway's alive state changed
     */
    public handleStateChange(id: string, state: ioBroker.State | null | undefined): boolean {
        if (id !== this.aliveId) {
            return false;
        }
        const was = this.alive;
        this.setAlive(!!state?.val);
        return was !== this.alive;
    }

    public describe(): string {
        return this.gateway;
    }

    public isPoweredOn(): boolean {
        return this.alive;
    }

    public getPowerState(): string {
        return this.alive ? `${this.gateway} running` : `${this.gateway} not running`;
    }

    public isBusy(): boolean {
        return this.busy;
    }

    public async waitPoweredOn(timeoutMs = 10000): Promise<void> {
        if (this.alive) {
            return;
        }
        await withTimeout(
            new Promise<void>(resolve => this.aliveWaiters.push(resolve)),
            timeoutMs,
            `${this.gateway} is not running`,
        );
    }

    public async scan(timeoutMs = 8000): Promise<ScanResult[]> {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        try {
            const list = await this.client.request<{ address: string; localName?: string; rssi?: number }[]>(
                'scan',
                { duration: timeoutMs },
                timeoutMs + 30000,
            );
            return (Array.isArray(list) ? list : [])
                .map(d => ({
                    address: String(d.address || '').toLowerCase(),
                    localName: d.localName || '',
                    rssi: typeof d.rssi === 'number' ? d.rssi : 0,
                }))
                .filter(d => d.address)
                .sort((a, b) => b.rssi - a.rssi);
        } finally {
            this.busy = false;
        }
    }

    public async readBatteries(macs: string[]): Promise<Map<string, BatteryReadResult | Error>> {
        if (this.busy) {
            throw new Error('BLE adapter is busy');
        }
        this.busy = true;
        const results = new Map<string, BatteryReadResult | Error>();
        try {
            // One battery after the other: the gateway connects one at a time anyway.
            for (const mac of macs) {
                if (this.stopped) {
                    results.set(mac, new Error('Adapter is stopping'));
                    continue;
                }
                try {
                    const data = await withTimeout(
                        this.readOne(mac),
                        READ_BATTERY_BUDGET_MS,
                        `readBattery budget exceeded for ${mac}`,
                    );
                    results.set(mac, data);
                } catch (e) {
                    results.set(mac, e instanceof Error ? e : new Error(String(e)));
                }
            }
            return results;
        } finally {
            this.busy = false;
        }
    }

    /** Do not start new connects; the client's destroy() closes open connections. */
    public stop(): Promise<void> {
        this.stopped = true;
        return Promise.resolve();
    }

    private async readOne(mac: string): Promise<BatteryReadResult> {
        const conn = await this.connect(mac);
        try {
            return await readLink(gatewayLink(conn), mac, this.log);
        } finally {
            await conn.disconnect();
        }
    }

    // Connect through the gateway; a connect that failed while the link was
    // being set up is tried once more.
    private async connect(mac: string): Promise<BleGattConnection> {
        const started = Date.now();
        this.log.debug(`Connecting to ${mac} via ${this.gateway}...`);
        try {
            return await this.gattConnect(mac);
        } catch (e) {
            const msg = errorText(e);
            if (this.stopped || !RETRYABLE_CONNECT_ERROR.test(msg) || Date.now() - started > RETRY_WITHIN_MS) {
                throw mapConnectError(msg);
            }
            this.log.debug(`Connect to ${mac} failed (${msg}) — retrying`);
        }
        await sleep(RETRY_DELAY_MS);
        try {
            return await this.gattConnect(mac);
        } catch (e) {
            throw mapConnectError(errorText(e));
        }
    }

    private gattConnect(mac: string): Promise<BleGattConnection> {
        return this.client.gattConnect(mac, {
            discoverTimeoutMs: DISCOVER_TIMEOUT_MS,
            connectTimeoutMs: CONNECT_TIMEOUT_MS,
        });
    }

    private setAlive(alive: boolean): void {
        this.alive = alive;
        if (alive && this.aliveWaiters.length) {
            const waiters = this.aliveWaiters;
            this.aliveWaiters = [];
            waiters.forEach(w => w());
        }
    }
}

function errorText(e: unknown): string {
    return (e instanceof Error ? e.message : '') || String(e);
}

// Same wording as the direct mode, so the states look alike.
function mapConnectError(msg: string): Error {
    return new Error(/not seen within/.test(msg) ? 'Battery not seen during scan' : msg);
}
