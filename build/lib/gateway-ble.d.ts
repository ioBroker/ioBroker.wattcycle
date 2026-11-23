import type { BleGatewayClient } from './ble-gateway-client';
import { type BatteryBle, type BatteryReadResult, type MinimalLogger, type ScanResult } from './battery';
interface AdapterLike {
    subscribeForeignStatesAsync(pattern: string): Promise<void>;
    getForeignStateAsync(id: string): Promise<{
        val: unknown;
    } | null | undefined>;
}
export declare class GatewayBle implements BatteryBle {
    private readonly client;
    private readonly adapter;
    private readonly gateway;
    private readonly aliveId;
    private readonly log;
    private alive;
    private busy;
    private stopped;
    private aliveWaiters;
    constructor(client: BleGatewayClient, adapter: AdapterLike, gateway: string, log: MinimalLogger);
    /** Start watching whether the gateway runs. */
    init(): Promise<void>;
    /**
     * Feed every stateChange in here.
     *
     * @returns true if the gateway's alive state changed
     */
    handleStateChange(id: string, state: ioBroker.State | null | undefined): boolean;
    describe(): string;
    isPoweredOn(): boolean;
    getPowerState(): string;
    isBusy(): boolean;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    scan(timeoutMs?: number): Promise<ScanResult[]>;
    readBatteries(macs: string[]): Promise<Map<string, BatteryReadResult | Error>>;
    /** Do not start new connects; the client's destroy() closes open connections. */
    stop(): Promise<void>;
    private readOne;
    private connect;
    private gattConnect;
    private setAlive;
}
export {};
