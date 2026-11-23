export declare const READ_BATTERY_BUDGET_MS = 60000;
export declare function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T>;
export interface BatteryAnalog {
    soc: number;
    voltage: number;
    current: number;
    power: number;
    remaining_ah: number;
    total_ah: number;
    design_ah: number;
    cycles: number;
    cells_v: number[];
    cell_spread_mv: number;
    mos_temp: number;
    pcb_temp: number;
    cell_temps: number[];
}
export interface BatteryProduct {
    model_or_fw: string;
    manufacturer: string;
    serial: string;
}
export interface BatteryReadResult {
    product?: BatteryProduct;
    analog?: BatteryAnalog;
}
export interface ScanResult {
    address: string;
    localName: string;
    rssi: number;
}
export interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/**
 * The few GATT operations the TDT protocol needs on a connected battery.
 * Implemented over noble directly, or over the ble-gateway adapter.
 */
export interface GattLink {
    hasCharacteristic(shortUuid: string): boolean;
    subscribe(shortUuid: string, onData: (data: Buffer) => void): Promise<void>;
    write(shortUuid: string, data: Buffer, withoutResponse: boolean): Promise<void>;
}
/** What the adapter needs from a BLE transport — own controller (noble) or ble-gateway. */
export interface BatteryBle {
    /** For log messages, e.g. "hci1" or "ble-gateway.0". */
    describe(): string;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    isPoweredOn(): boolean;
    getPowerState(): string;
    isBusy(): boolean;
    scan(timeoutMs?: number): Promise<ScanResult[]>;
    readBatteries(macs: string[]): Promise<Map<string, BatteryReadResult | Error>>;
    stop(): Promise<void>;
}
/**
 * Read product info and analog values from a connected battery (TDT protocol):
 * subscribe to notifications on fff1, authenticate on fffa, then request each
 * data point on fff2 and collect the answer frame from the notifications.
 * Transport-independent — the caller connects before and disconnects after.
 */
export declare function readLink(link: GattLink, mac: string, log: MinimalLogger): Promise<BatteryReadResult>;
/** Direct transport: this adapter owns the Bluetooth controller via noble. */
export declare class WattCycleBle implements BatteryBle {
    private readonly noble;
    private readonly log;
    private readonly hciId;
    private busy;
    constructor(noble: any, log: MinimalLogger, hciId?: number);
    describe(): string;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    isBusy(): boolean;
    getPowerState(): string;
    isPoweredOn(): boolean;
    scan(timeoutMs?: number): Promise<ScanResult[]>;
    /**
     * Single scan that collects all peripherals matching the given MACs.
     * Stops as soon as either every requested mac was seen, or the timeout
     * elapses. Returns a map keyed by lowercase mac. Macs not seen during
     * the scan window are simply absent from the map.
     */
    private findPeripherals;
    /**
     * Read every battery sequentially using a single up-front scan. This
     * minimises the number of LE-scans per polling round (1 instead of N),
     * which is critical on HCI stacks where an unsuccessful scan can knock
     * the controller into poweredOff. Offline batteries are simply absent
     * from the result map; the caller decides how to record that.
     */
    readBatteries(macs: string[]): Promise<Map<string, BatteryReadResult | Error>>;
    private readPeripheral;
    stop(): Promise<void>;
}
