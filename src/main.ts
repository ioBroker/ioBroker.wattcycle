import { Adapter, type AdapterOptions } from '@iobroker/adapter-core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { BatteryEntry, WattCycleAdapterConfig } from './types';
import {
    WattCycleBle,
    type BatteryAnalog,
    type BatteryBle,
    type BatteryProduct,
    type BatteryReadResult,
    type MinimalLogger,
    type ScanResult,
} from './lib/battery';
import { BleGatewayClient } from './lib/ble-gateway-client';
import { GatewayBle } from './lib/gateway-ble';
import { readHciInfos } from './lib/hci-info';
import { WattCycleDeviceManagement } from './lib/DeviceManagement';
import { bluetoothControllerUsers, claimBluetoothController, usedBySuffix } from './lib/used-resources';

interface HciAdapterInfo {
    value: number | string;
    label: string;
}

interface HciAdapterEntry {
    id: number;
    address: string;
}

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;

function readSysFile(path: string): string {
    try {
        return readFileSync(path, 'utf8').trim();
    } catch {
        return '';
    }
}

async function readHciAdapters(): Promise<HciAdapterEntry[]> {
    // Primary: HCI ioctl (works regardless of sysfs attribute availability).
    try {
        const infos = await readHciInfos();
        if (infos.length) {
            return infos.map(i => ({ id: i.devId, address: i.address.toUpperCase() })).sort((a, b) => a.id - b.id);
        }
    } catch {
        // fall through
    }
    // Fallback: sysfs. Older kernels and non-Linux platforms.
    const out: HciAdapterEntry[] = [];
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                out.push({
                    id: parseInt(m[1], 10),
                    address: readSysFile(`${sysPath}/${name}/address`).toUpperCase(),
                });
            }
        }
    } catch {
        // ignore
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}

// Resolve a configured value (MAC string or numeric index) to the current hciX id.
// Returns -1 if a MAC was given but no controller currently exposes it.
async function resolveHciId(value: number | string | undefined): Promise<number> {
    if (typeof value === 'string' && MAC_RE.test(value.trim())) {
        const wanted = value.trim().toUpperCase();
        // The HCI probe can come back empty on a transient failure (no
        // Command Complete within the timeout); the sysfs fallback then has no
        // MACs on recent kernels. Probe once more before giving up.
        for (let attempt = 0; attempt < 2; attempt++) {
            const adapters = await readHciAdapters();
            const match = adapters.find(a => a.address === wanted);
            if (match) {
                return match.id;
            }
            if (attempt === 0) {
                await new Promise(r => setTimeout(r, 300));
            }
        }
        return -1;
    }
    const n = parseInt(value as string, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function listHciAdapters(): Promise<HciAdapterInfo[]> {
    // Primary: query each controller via raw HCI commands (Read_BD_ADDR /
    // Read_Local_Name). Recent Pi kernels no longer expose those attributes in
    // sysfs, so this is the only reliable source for both name and MAC.
    const out: HciAdapterInfo[] = [];
    try {
        const infos = await readHciInfos();
        for (const info of infos) {
            const parts: string[] = [];
            if (info.name) {
                parts.push(info.name);
            }
            if (info.address) {
                parts.push(info.address);
            }
            const hciName = `hci${info.devId}`;
            const label = parts.length ? `${hciName} — ${parts.join(' · ')}` : hciName;
            out.push({ value: info.address || info.devId, label });
        }
    } catch {
        // fall through to sysfs probe
    }
    if (out.length) {
        return out;
    }

    // Fallback: sysfs (older kernels, non-Linux dev environments).
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                const id = parseInt(m[1], 10);
                const base = `${sysPath}/${name}`;
                const address = readSysFile(`${base}/address`).toUpperCase();
                const product = readSysFile(`${base}/device/product`);
                const manufacturer = readSysFile(`${base}/device/manufacturer`);
                const friendly = product || manufacturer;
                const parts: string[] = [];
                if (friendly) {
                    parts.push(friendly);
                }
                if (address) {
                    parts.push(address);
                }
                const label = parts.length ? `${name} — ${parts.join(' · ')}` : name;
                out.push({ value: address || id, label });
            }
        }
    } catch {
        // ignore
    }
    return out;
}

interface NumberStateDef {
    id: string;
    name: string;
    type: 'number';
    role: string;
    unit?: string;
    read: true;
    write: false;
}

interface StringStateDef {
    id: string;
    name: string;
    type: 'string';
    role: string;
    read: true;
    write: false;
}

interface BoolStateDef {
    id: string;
    name: string;
    type: 'boolean';
    role: string;
    read: true;
    write: false;
}

type StateDef = NumberStateDef | StringStateDef | BoolStateDef;

const ANALOG_STATES: StateDef[] = [
    { id: 'soc', name: 'State of charge', type: 'number', role: 'value.battery', unit: '%', read: true, write: false },
    { id: 'voltage', name: 'Voltage', type: 'number', role: 'value.voltage', unit: 'V', read: true, write: false },
    { id: 'current', name: 'Current', type: 'number', role: 'value.current', unit: 'A', read: true, write: false },
    { id: 'power', name: 'Power', type: 'number', role: 'value.power', unit: 'W', read: true, write: false },
    {
        id: 'remaining_ah',
        name: 'Remaining capacity',
        type: 'number',
        role: 'value',
        unit: 'Ah',
        read: true,
        write: false,
    },
    { id: 'total_ah', name: 'Total capacity', type: 'number', role: 'value', unit: 'Ah', read: true, write: false },
    { id: 'design_ah', name: 'Design capacity', type: 'number', role: 'value', unit: 'Ah', read: true, write: false },
    { id: 'cycles', name: 'Cycle count', type: 'number', role: 'value', read: true, write: false },
    {
        id: 'cell_spread_mv',
        name: 'Cell spread',
        type: 'number',
        role: 'value',
        unit: 'mV',
        read: true,
        write: false,
    },
    {
        id: 'mos_temp',
        name: 'MOSFET temperature',
        type: 'number',
        role: 'value.temperature',
        unit: '°C',
        read: true,
        write: false,
    },
    {
        id: 'pcb_temp',
        name: 'PCB temperature',
        type: 'number',
        role: 'value.temperature',
        unit: '°C',
        read: true,
        write: false,
    },
    { id: 'cells_v', name: 'Cell voltages (JSON)', type: 'string', role: 'json', read: true, write: false },
    {
        id: 'cell_temps',
        name: 'Cell temperatures (JSON)',
        type: 'string',
        role: 'json',
        read: true,
        write: false,
    },
];

const PRODUCT_STATES: StateDef[] = [
    { id: 'product.model_or_fw', name: 'Model / Firmware', type: 'string', role: 'text', read: true, write: false },
    { id: 'product.manufacturer', name: 'Manufacturer', type: 'string', role: 'text', read: true, write: false },
    { id: 'product.serial', name: 'Serial number', type: 'string', role: 'text', read: true, write: false },
];

const STATUS_STATES: StateDef[] = [
    { id: 'lastUpdate', name: 'Last successful read', type: 'number', role: 'date', read: true, write: false },
    { id: 'reachable', name: 'Reachable', type: 'boolean', role: 'indicator.reachable', read: true, write: false },
    { id: 'lastError', name: 'Last error', type: 'string', role: 'text', read: true, write: false },
];

const TOTAL_STATES: StateDef[] = [
    {
        id: 'soc',
        name: 'Average state of charge',
        type: 'number',
        role: 'value.battery',
        unit: '%',
        read: true,
        write: false,
    },
    {
        id: 'soc_min',
        name: 'Lowest state of charge',
        type: 'number',
        role: 'value.battery',
        unit: '%',
        read: true,
        write: false,
    },
    {
        id: 'soc_max',
        name: 'Highest state of charge',
        type: 'number',
        role: 'value.battery',
        unit: '%',
        read: true,
        write: false,
    },
    {
        id: 'voltage',
        name: 'Average voltage',
        type: 'number',
        role: 'value.voltage',
        unit: 'V',
        read: true,
        write: false,
    },
    {
        id: 'voltage_min',
        name: 'Lowest pack voltage',
        type: 'number',
        role: 'value.voltage',
        unit: 'V',
        read: true,
        write: false,
    },
    {
        id: 'voltage_max',
        name: 'Highest pack voltage',
        type: 'number',
        role: 'value.voltage',
        unit: 'V',
        read: true,
        write: false,
    },
    {
        id: 'current',
        name: 'Total current',
        type: 'number',
        role: 'value.current',
        unit: 'A',
        read: true,
        write: false,
    },
    { id: 'power', name: 'Total power', type: 'number', role: 'value.power', unit: 'W', read: true, write: false },
    {
        id: 'remaining_ah',
        name: 'Total remaining capacity',
        type: 'number',
        role: 'value',
        unit: 'Ah',
        read: true,
        write: false,
    },
    { id: 'total_ah', name: 'Total capacity', type: 'number', role: 'value', unit: 'Ah', read: true, write: false },
    {
        id: 'design_ah',
        name: 'Total design capacity',
        type: 'number',
        role: 'value',
        unit: 'Ah',
        read: true,
        write: false,
    },
    { id: 'cycles_avg', name: 'Average cycle count', type: 'number', role: 'value', read: true, write: false },
    {
        id: 'cell_spread_mv_max',
        name: 'Max cell spread',
        type: 'number',
        role: 'value',
        unit: 'mV',
        read: true,
        write: false,
    },
    {
        id: 'mos_temp_max',
        name: 'Max MOSFET temperature',
        type: 'number',
        role: 'value.temperature',
        unit: '°C',
        read: true,
        write: false,
    },
    {
        id: 'pcb_temp_max',
        name: 'Max PCB temperature',
        type: 'number',
        role: 'value.temperature',
        unit: '°C',
        read: true,
        write: false,
    },
    { id: 'count', name: 'Number of reachable batteries', type: 'number', role: 'value', read: true, write: false },
    { id: 'lastUpdate', name: 'Last aggregate update', type: 'number', role: 'date', read: true, write: false },
];

function sanitizeId(s: string): string {
    return (s || '').toString().replace(/[^a-zA-Z0-9_]/g, '_');
}

function macToId(mac: string): string {
    return mac.toLowerCase().replace(/[^a-f0-9]/g, '');
}

function parsePrefixes(raw: string | undefined): string[] {
    if (!raw) {
        return [];
    }
    return raw
        .split(',')
        .map(p => p.trim().toLowerCase())
        .filter(p => p.length > 0);
}

function matchesPrefix(name: string, prefixes: string[]): boolean {
    if (!prefixes.length) {
        return true;
    }
    if (!name) {
        return false;
    }
    const lower = name.toLowerCase();
    return prefixes.some(p => lower.startsWith(p));
}

class WattcycleAdapter extends Adapter {
    declare public config: WattCycleAdapterConfig;

    private ble: BatteryBle | null = null;
    private noble: any = null;
    private currentHci = -1;
    // Gateway mode only: the ble-gateway adapter owns the controller.
    private gatewayClient: BleGatewayClient | null = null;
    private gatewayBle: GatewayBle | null = null;
    private gatewayDownLogged = false;
    private pollTimer: NodeJS.Timeout | null = null;
    private polling = false;
    private stopping = false;
    // Last good analog read per battery (key = lowercased mac). Used so that
    // aggregate totals can include batteries that were unreachable in the
    // current poll cycle — their previously known values are kept until they
    // are next read successfully.
    private lastAnalog: Map<string, BatteryAnalog> = new Map();
    private lastUpdate: Map<string, number> = new Map();
    private deviceManagement: WattCycleDeviceManagement | null = null;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'wattcycle',
            unload: cb => this.onUnload(cb),
            message: obj => this.onAdapterMessage(obj),
            stateChange: (id, state) => this.onGatewayStateChange(id, state),
            ready: () => this.onReady(),
        });
    }

    private isGatewayMode(): boolean {
        return this.config.source === 'gateway';
    }

    private get bleLog(): MinimalLogger {
        return {
            info: m => this.log.info(m),
            warn: m => this.log.warn(m),
            error: m => this.log.error(m),
            debug: m => this.log.debug(m),
        };
    }

    // Gateway mode: connect to the ble-gateway adapter instead of opening a controller.
    private async setupGateway(): Promise<void> {
        const gateway = (this.config.gatewayInstance || '').trim() || 'ble-gateway.0';
        this.gatewayClient = new BleGatewayClient(this, gateway);
        this.gatewayBle = new GatewayBle(this.gatewayClient, this, gateway, this.bleLog);
        await this.gatewayBle.init();
        this.ble = this.gatewayBle;
        if (this.gatewayBle.isPoweredOn()) {
            this.log.info(`Using Bluetooth through ${gateway}`);
        } else {
            this.log.warn(`Using Bluetooth through ${gateway}, but it is not running — waiting for it`);
            this.gatewayDownLogged = true;
        }
        await this.setStateAsync('info.connection', this.gatewayBle.isPoweredOn(), true);
    }

    private onGatewayStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.gatewayClient?.handleStateChange(id, state);
        if (!this.gatewayBle?.handleStateChange(id, state) || this.stopping) {
            return;
        }
        const running = this.gatewayBle.isPoweredOn();
        if (running) {
            this.log.info(`${this.gatewayBle.describe()} is running again`);
            this.gatewayDownLogged = false;
        } else {
            this.log.warn(`${this.gatewayBle.describe()} stopped — batteries cannot be read until it is back`);
            this.gatewayDownLogged = true;
        }
        void this.setStateAsync('info.connection', running, true);
    }

    private onUnload(cb: () => void): void {
        this.stopping = true;
        this.deviceManagement = null;
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
        const finish = (): void => {
            try {
                cb();
            } catch {
                // ignore
            }
        };
        // In gateway mode destroy() makes the gateway drop our GATT connections.
        const stopBle = Promise.all([
            this.ble ? this.ble.stop() : Promise.resolve(),
            this.gatewayClient ? this.gatewayClient.destroy() : Promise.resolve(),
        ]);
        void stopBle.catch(() => undefined).finally(finish);
    }

    private async onReady(): Promise<void> {
        // The device manager only reads the configuration and the states, so it works even while
        // the Bluetooth controller is not (yet) usable.
        this.deviceManagement = new WattCycleDeviceManagement(this);

        if (this.isGatewayMode()) {
            await this.setupGateway();
        } else {
            if (process.platform !== 'linux' && process.platform !== 'darwin') {
                this.log.error(
                    `This adapter requires Linux (BlueZ) or macOS. Current platform: ${process.platform}. Stopping.`,
                );
                await this.setStateAsync('info.connection', false, true);
                if (typeof this.terminate === 'function') {
                    this.terminate('Unsupported platform', 11);
                }
                return;
            }

            const hci = await resolveHciId(this.config.hciDevice);
            if (hci < 0) {
                const adapters = await readHciAdapters();
                this.log.error(
                    `Configured Bluetooth controller MAC ${String(this.config.hciDevice)} is not present. ` +
                        `Available: ${adapters.map(a => `hci${a.id}=${a.address || '?'}`).join(', ') || 'none'}`,
                );
                await this.setStateAsync('info.connection', false, true);
                return;
            }

            try {
                await this.setupBle(hci);
                await this.setStateAsync('info.connection', true, true);
            } catch (e) {
                this.log.error(`Bluetooth not ready: ${(e as Error).message}`);
                await this.setStateAsync('info.connection', false, true);
                return;
            }
        }

        const batteries = Array.isArray(this.config.batteries) ? this.config.batteries : [];
        const enabled = batteries.filter(b => b && b.mac && b.enabled !== false);

        await this.syncBatteryObjects(enabled);
        await this.restoreAnalogCache(enabled);

        if (!enabled.length) {
            this.log.info('No batteries configured. Use the admin UI to scan and add batteries.');
            return;
        }

        const interval = parseInt(this.config.pollInterval as string, 10);
        const pollMs = Number.isFinite(interval) && interval >= 5000 ? interval : 60000;
        this.log.info(`Starting polling for ${enabled.length} battery/batteries every ${pollMs} ms`);
        this.schedulePoll(0);
    }

    private async setupBle(hciId: number): Promise<void> {
        this.log.debug(`setupBle(hci${hciId}) start`);
        if (this.noble && this.currentHci === hciId) {
            this.log.debug('setupBle: already initialised, skip');
            return;
        }
        if (this.noble) {
            // The @stoprocent/noble HCI binding holds native socket state that
            // cannot be cleanly reset in-process. Switching to a different
            // controller requires a process restart so noble can re-initialise
            // against the new device.
            throw new Error(
                `Cannot switch to hci${hciId} in-process — please restart the adapter to apply the change.`,
            );
        }

        process.env.NOBLE_HCI_DEVICE_ID = String(hciId);
        this.log.debug('setupBle: requiring @stoprocent/noble');
        const nobleModule = require('@stoprocent/noble');
        try {
            this.noble = nobleModule.withBindings('hci', { deviceId: hciId });
            this.log.debug('setupBle: created noble binding via withBindings("hci", { deviceId })');
        } catch (e) {
            this.log.debug(`setupBle: withBindings(deviceId) failed: ${(e as Error).message}`);
            this.noble = nobleModule.withBindings ? nobleModule.withBindings('hci') : nobleModule;
            this.log.debug('setupBle: fallback noble binding created');
        }
        this.currentHci = hciId;
        void claimBluetoothController(this, hciId);

        this.ble = new WattCycleBle(this.noble, this.bleLog, hciId);

        this.log.debug(`setupBle: waiting for poweredOn (current state="${this.ble.getPowerState()}")`);
        await this.ble.waitPoweredOn(15000);
        this.log.info(`Bluetooth adapter hci${hciId} powered on`);
    }

    private schedulePoll(delay: number): void {
        if (this.stopping) {
            return;
        }
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
        }
        this.pollTimer = setTimeout(() => {
            this.pollTimer = null;
            void this.pollAll();
        }, delay);
    }

    private async pollAll(): Promise<void> {
        if (this.stopping || this.polling || !this.ble) {
            return;
        }
        this.polling = true;
        const interval = parseInt(this.config.pollInterval as string, 10);
        const pollMs = Number.isFinite(interval) && interval >= 5000 ? interval : 60000;
        const gap = parseInt(this.config.perBatteryGapMs as string, 10);
        const gapMs = Number.isFinite(gap) && gap >= 0 ? gap : 1000;

        const start = Date.now();
        const batteries = (Array.isArray(this.config.batteries) ? this.config.batteries : []).filter(
            b => b && b.mac && b.enabled !== false,
        );
        try {
            // Gateway mode: a stopped gateway is not fixed by restarting us —
            // skip the round and try again at the next interval.
            if (this.gatewayBle && !this.gatewayBle.isPoweredOn()) {
                if (!this.gatewayDownLogged) {
                    this.log.warn(`${this.gatewayBle.describe()} is not running — skipping this poll round`);
                    this.gatewayDownLogged = true;
                }
                return;
            }
            // Recover from a stuck/poweredOff HCI controller. The @stoprocent/noble
            // HCI binding holds native socket state that cannot be reset cleanly
            // in-process — re-requiring the module after a cache purge yields a
            // broken instance. The only reliable cure is a process restart, so
            // exit and let js-controller bring us back up with a fresh BLE stack.
            if (!this.gatewayBle && !this.ble.isPoweredOn()) {
                const state = this.ble.getPowerState();
                this.log.error(
                    `Bluetooth controller hci${this.currentHci} is "${state}". ` +
                        `Terminating adapter so js-controller restarts it with a fresh BLE stack.`,
                );
                this.stopping = true;
                if (this.pollTimer) {
                    clearTimeout(this.pollTimer);
                    this.pollTimer = null;
                }
                this.terminate('BLE controller poweredOff', 156);
                return;
            }
            // Single up-front scan, then sequential connect/read for every
            // battery that was actually seen. This avoids one LE-scan per
            // battery — a single failed scan is enough to flip some HCI
            // controllers to poweredOff, so doing fewer scans means a far
            // more stable polling loop.
            const macs = batteries.map(b => b.mac);
            let resultMap: Map<string, BatteryReadResult | Error>;
            try {
                resultMap = await this.ble.readBatteries(macs);
            } catch (e) {
                this.log.error(`Polling round failed: ${(e as Error).message}`);
                return;
            }
            for (const bat of batteries) {
                if (this.stopping) {
                    break;
                }
                const devId = this.getDeviceId(bat);
                const prefix = `${devId}.`;
                const r = resultMap.get(bat.mac);
                if (r instanceof Error) {
                    const msg = r.message || String(r);
                    this.log.warn(`Poll ${bat.mac}: ${msg}`);
                    await this.setStateAsync(`${prefix}reachable`, false, true);
                    await this.setStateAsync(`${prefix}lastError`, msg, true);
                    continue;
                }
                if (!r) {
                    // Should not happen: readBatteries always returns one
                    // entry per requested mac. Treat as not reachable.
                    await this.setStateAsync(`${prefix}reachable`, false, true);
                    await this.setStateAsync(`${prefix}lastError`, 'No result returned', true);
                    continue;
                }
                if (r.analog) {
                    await this.writeAnalog(prefix, r.analog);
                    this.lastAnalog.set(bat.mac.toLowerCase(), r.analog);
                }
                if (r.product) {
                    await this.writeProduct(prefix, r.product);
                }
                this.lastUpdate.set(bat.mac.toLowerCase(), Date.now());
                await this.setStateAsync(`${prefix}lastUpdate`, Date.now(), true);
                await this.setStateAsync(`${prefix}reachable`, true, true);
                await this.setStateAsync(`${prefix}lastError`, '', true);
                this.log.debug(`Polled ${bat.mac}${r.analog ? ` SOC=${r.analog.soc}% V=${r.analog.voltage}V` : ''}`);
                if (gapMs > 0 && !this.stopping) {
                    await new Promise<void>(resolve => setTimeout(resolve, gapMs));
                }
            }
            await this.writeTotal(batteries);
        } finally {
            this.polling = false;
            const elapsed = Date.now() - start;
            const next = Math.max(1000, pollMs - elapsed);
            this.schedulePoll(next);
        }
    }

    private async writeAnalog(prefix: string, a: BatteryAnalog): Promise<void> {
        await this.setStateAsync(`${prefix}soc`, a.soc, true);
        await this.setStateAsync(`${prefix}voltage`, a.voltage, true);
        await this.setStateAsync(`${prefix}current`, a.current, true);
        await this.setStateAsync(`${prefix}power`, a.power, true);
        await this.setStateAsync(`${prefix}remaining_ah`, a.remaining_ah, true);
        await this.setStateAsync(`${prefix}total_ah`, a.total_ah, true);
        await this.setStateAsync(`${prefix}design_ah`, a.design_ah, true);
        await this.setStateAsync(`${prefix}cycles`, a.cycles, true);
        await this.setStateAsync(`${prefix}cell_spread_mv`, a.cell_spread_mv, true);
        await this.setStateAsync(`${prefix}mos_temp`, a.mos_temp, true);
        await this.setStateAsync(`${prefix}pcb_temp`, a.pcb_temp, true);
        await this.setStateAsync(`${prefix}cells_v`, JSON.stringify(a.cells_v), true);
        await this.setStateAsync(`${prefix}cell_temps`, JSON.stringify(a.cell_temps), true);
    }

    private async writeProduct(prefix: string, p: BatteryProduct): Promise<void> {
        await this.setStateAsync(`${prefix}product.model_or_fw`, p.model_or_fw, true);
        await this.setStateAsync(`${prefix}product.manufacturer`, p.manufacturer, true);
        await this.setStateAsync(`${prefix}product.serial`, p.serial, true);
    }

    private async writeTotal(batteries: BatteryEntry[]): Promise<void> {
        const r = (n: number, d: number): number => Number(n.toFixed(d));
        // Aggregate only over batteries flagged to participate in totals.
        // For each one, prefer the freshest reading; if it was unreachable
        // in this cycle, fall back to the last good reading we have cached.
        // Batteries that have never been read are simply skipped.
        const reads: BatteryAnalog[] = [];
        for (const bat of batteries) {
            if (bat.includeInTotals === false) {
                continue;
            }
            const cached = this.lastAnalog.get(bat.mac.toLowerCase());
            const lastUpdate = this.lastUpdate.get(bat.mac.toLowerCase());
            // If the last reading is less than an hour old, include it in the totals. Otherwise, skip it.
            if (cached && lastUpdate && Date.now() - lastUpdate < 3600 * 1000) {
                reads.push(cached);
            }
        }
        const n = reads.length;
        await this.setStateAsync('total.count', n, true);
        await this.setStateAsync('total.lastUpdate', Date.now(), true);
        if (!n) {
            return;
        }
        const sum = (sel: (a: BatteryAnalog) => number): number => reads.reduce((s, a) => s + sel(a), 0);
        const avg = (sel: (a: BatteryAnalog) => number): number => sum(sel) / n;
        const max = (sel: (a: BatteryAnalog) => number): number =>
            reads.reduce((m, a) => Math.max(m, sel(a)), -Infinity);
        const min = (sel: (a: BatteryAnalog) => number): number =>
            reads.reduce((m, a) => Math.min(m, sel(a)), Infinity);

        await this.setStateAsync(
            'total.soc',
            r(
                avg(a => a.soc),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.soc_min',
            r(
                min(a => a.soc),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.soc_max',
            r(
                max(a => a.soc),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.voltage',
            r(
                avg(a => a.voltage),
                2,
            ),
            true,
        );
        await this.setStateAsync(
            'total.voltage_min',
            r(
                min(a => a.voltage),
                2,
            ),
            true,
        );
        await this.setStateAsync(
            'total.voltage_max',
            r(
                max(a => a.voltage),
                2,
            ),
            true,
        );
        await this.setStateAsync(
            'total.current',
            r(
                sum(a => a.current),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.power',
            r(
                sum(a => a.power),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.remaining_ah',
            r(
                sum(a => a.remaining_ah),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.total_ah',
            r(
                sum(a => a.total_ah),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.design_ah',
            r(
                sum(a => a.design_ah),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.cycles_avg',
            r(
                avg(a => a.cycles),
                1,
            ),
            true,
        );
        await this.setStateAsync('total.cell_spread_mv_max', Math.round(max(a => a.cell_spread_mv)), true);
        await this.setStateAsync(
            'total.mos_temp_max',
            r(
                max(a => a.mos_temp),
                1,
            ),
            true,
        );
        await this.setStateAsync(
            'total.pcb_temp_max',
            r(
                max(a => a.pcb_temp),
                1,
            ),
            true,
        );
    }

    /** Object ID of a battery device relative to the instance, e.g. `batteries.Watt3` */
    public getDeviceId(bat: BatteryEntry): string {
        const named = bat.name ? sanitizeId(bat.name) : '';
        return `batteries.${named || `b_${macToId(bat.mac)}`}`;
    }

    /** Whether the Bluetooth stack is up, so polls and scans can run */
    public isBleReady(): boolean {
        return !!this.ble && this.ble.isPoweredOn();
    }

    /**
     * Start a poll cycle right now.
     *
     * @returns false if a cycle is already running or Bluetooth is not ready
     */
    public requestPoll(): boolean {
        if (this.polling || !this.ble) {
            return false;
        }
        this.schedulePoll(0);
        return true;
    }

    /**
     * Run a BLE scan on the current controller with the configured duration and name filter.
     *
     * @returns the found devices that match the name prefixes
     */
    public async scanBatteries(): Promise<ScanResult[]> {
        const ms = parseInt(this.config.scanDurationMs as string, 10) || 8000;
        return this.runScan(ms, this.currentHci, parsePrefixes(this.config.namePrefixes));
    }

    /**
     * Change the list of configured batteries.
     *
     * The in-memory configuration is updated at once, so the device manager shows the change on its
     * next refresh. The instance object is written a moment later: that restarts the adapter, and the
     * answer to the GUI must leave before.
     *
     * @param mutate receives a copy of the current list and returns the new one
     */
    public async updateBatteries(mutate: (batteries: BatteryEntry[]) => BatteryEntry[]): Promise<void> {
        const current = Array.isArray(this.config.batteries) ? this.config.batteries : [];
        const batteries = mutate(current.map(b => ({ ...b })));
        this.config.batteries = batteries;
        const objId = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(objId);
        if (!obj) {
            throw new Error(`Instance object ${objId} not found`);
        }
        obj.native.batteries = batteries;
        setTimeout(() => {
            this.setForeignObject(objId, obj, err => err && this.log.error(`Cannot save configuration: ${err}`));
        }, 500);
    }

    private async runScan(ms: number, targetHci: number, prefixes: string[]): Promise<ScanResult[]> {
        if (this.polling) {
            throw new Error('Adapter is currently polling, please retry in a moment');
        }
        // In gateway mode the gateway's controller is used, a requested hciX does not apply.
        if (!this.gatewayBle && targetHci !== this.currentHci) {
            this.log.info(`Switching scan to hci${targetHci} (was hci${this.currentHci})`);
            await this.setupBle(targetHci);
        }
        if (!this.ble) {
            throw new Error('BLE not initialized');
        }
        this.log.info(
            `Scanning via ${this.ble.describe()} for ${ms} ms${prefixes.length ? ` (filter: ${prefixes.join(', ')})` : ''}...`,
        );
        const raw: ScanResult[] = await this.ble.scan(ms);
        const list = raw.filter(d => matchesPrefix(d.localName, prefixes));
        this.log.info(
            `Scan finished: ${list.length} matching device(s)${prefixes.length ? ` (out of ${raw.length} total)` : ''}`,
        );
        for (const item of list) {
            this.log.debug(`  ${item.address} — ${item.localName || '<no name>'} (${item.rssi} dBm)`);
        }
        return list;
    }

    // Repopulate the in-memory analog cache from previously persisted states
    // so that aggregate totals include known-but-currently-unreachable
    // batteries from the very first poll after an adapter restart.
    private async restoreAnalogCache(batteries: BatteryEntry[]): Promise<void> {
        for (const bat of batteries) {
            const prefix = `${this.getDeviceId(bat)}.`;
            try {
                const readNum = async (id: string): Promise<number | null> => {
                    const s = await this.getStateAsync(`${prefix}${id}`);
                    const v = s?.val;
                    return typeof v === 'number' && Number.isFinite(v) ? v : null;
                };
                const readJson = async (id: string): Promise<number[]> => {
                    const s = await this.getStateAsync(`${prefix}${id}`);
                    if (typeof s?.val !== 'string' || !s.val) {
                        return [];
                    }
                    try {
                        const parsed = JSON.parse(s.val);
                        return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'number') : [];
                    } catch {
                        return [];
                    }
                };
                const soc = await readNum('soc');
                const voltage = await readNum('voltage');
                if (soc === null || voltage === null) {
                    continue;
                }
                const analog: BatteryAnalog = {
                    soc,
                    voltage,
                    current: (await readNum('current')) ?? 0,
                    power: (await readNum('power')) ?? 0,
                    remaining_ah: (await readNum('remaining_ah')) ?? 0,
                    total_ah: (await readNum('total_ah')) ?? 0,
                    design_ah: (await readNum('design_ah')) ?? 0,
                    cycles: (await readNum('cycles')) ?? 0,
                    cell_spread_mv: (await readNum('cell_spread_mv')) ?? 0,
                    mos_temp: (await readNum('mos_temp')) ?? 0,
                    pcb_temp: (await readNum('pcb_temp')) ?? 0,
                    cells_v: await readJson('cells_v'),
                    cell_temps: await readJson('cell_temps'),
                };
                this.lastAnalog.set(bat.mac.toLowerCase(), analog);
            } catch (e) {
                this.log.debug(`restoreAnalogCache ${bat.mac}: ${(e as Error).message}`);
            }
        }
        this.log.debug(`Restored analog cache for ${this.lastAnalog.size}/${batteries.length} battery/batteries`);
    }

    private async syncBatteryObjects(batteries: BatteryEntry[]): Promise<void> {
        await this.setObjectNotExistsAsync('batteries', {
            type: 'channel',
            common: { name: 'Batteries' },
            native: {},
        });

        await this.setObjectNotExistsAsync('total', {
            type: 'device',
            common: { name: 'Aggregated total (sums and averages over all batteries)' },
            native: {},
        });
        for (const s of TOTAL_STATES) {
            const common: ioBroker.StateCommon = {
                name: s.name,
                type: s.type,
                role: s.role,
                read: true,
                write: false,
            };
            if (s.type === 'number' && s.unit) {
                common.unit = s.unit;
            }
            await this.setObjectNotExistsAsync(`total.${s.id}`, {
                type: 'state',
                common,
                native: {},
            });
        }

        const wantedDeviceIds = new Set<string>();

        for (const bat of batteries) {
            const devId = this.getDeviceId(bat);
            wantedDeviceIds.add(devId);

            await this.setObjectAsync(devId, {
                type: 'device',
                common: { name: bat.name || bat.mac },
                native: { mac: bat.mac },
            });
            await this.setObjectNotExistsAsync(`${devId}.product`, {
                type: 'channel',
                common: { name: 'Product info' },
                native: {},
            });
            for (const s of [...ANALOG_STATES, ...PRODUCT_STATES, ...STATUS_STATES]) {
                const common: ioBroker.StateCommon = {
                    name: s.name,
                    type: s.type,
                    role: s.role,
                    read: true,
                    write: false,
                };
                if (s.type === 'number' && s.unit) {
                    common.unit = s.unit;
                }
                await this.setObjectNotExistsAsync(`${devId}.${s.id}`, {
                    type: 'state',
                    common,
                    native: { mac: bat.mac },
                });
            }
        }

        // delete devices that are no longer configured
        try {
            const existing = await this.getDevicesAsync();
            for (const dev of existing) {
                const idParts = dev._id.split('.');
                if (idParts.length < 4 || idParts[2] !== 'batteries') {
                    continue;
                }
                const relId = idParts.slice(2).join('.');
                if (!wantedDeviceIds.has(relId)) {
                    this.log.info(`Removing battery device no longer configured: ${dev._id}`);
                    await this.delObjectAsync(dev._id, { recursive: true });
                }
            }
        } catch (e) {
            this.log.debug(`syncBatteryObjects cleanup: ${(e as Error).message}`);
        }
    }

    private async onAdapterMessage(obj: ioBroker.Message): Promise<void> {
        // `dm:*` commands are answered by the device manager, which listens on its own
        if (!obj?.command || obj.command.startsWith('dm:')) {
            return;
        }
        // Notifications and link losses pushed by the ble-gateway
        if (this.gatewayClient?.handleMessage(obj)) {
            return;
        }
        switch (obj.command) {
            case 'scan': {
                const msg =
                    (obj.message as {
                        duration?: number;
                        hciDevice?: number | string;
                        namePrefixes?: string;
                    }) || {};
                const ms =
                    parseInt(msg.duration as unknown as string, 10) ||
                    parseInt(this.config.scanDurationMs as string, 10) ||
                    8000;
                const targetHci =
                    !this.isGatewayMode() && msg.hciDevice !== undefined && msg.hciDevice !== ''
                        ? await resolveHciId(msg.hciDevice)
                        : this.currentHci;
                if (targetHci < 0) {
                    if (obj.callback) {
                        this.sendTo(
                            obj.from,
                            obj.command,
                            { error: `Controller ${String(msg.hciDevice)} not present on this host` },
                            obj.callback,
                        );
                    }
                    return;
                }
                const prefixes = parsePrefixes(
                    typeof msg.namePrefixes === 'string' ? msg.namePrefixes : this.config.namePrefixes,
                );

                try {
                    const list = await this.runScan(ms, targetHci, prefixes);
                    if (obj.callback) {
                        // Combine the result with current settings
                        const batteries = this.config.batteries;
                        for (const item of list) {
                            if (!batteries.find(it => it.mac === item.address)) {
                                batteries.push({
                                    name: item.localName,
                                    mac: item.address,
                                    enabled: true,
                                    includeInTotals: true,
                                });
                            }
                        }

                        this.sendTo(obj.from, obj.command, { native: { batteries } }, obj.callback);
                    }
                } catch (e) {
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
                    }
                }
                break;
            }

            case 'pollNow': {
                if (this.polling) {
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { ok: false, busy: true }, obj.callback);
                    }
                    return;
                }
                this.schedulePoll(0);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
                }
                break;
            }

            case 'listHciAdapters': {
                let adapters = await listHciAdapters();
                if (!adapters.length) {
                    adapters = [
                        { value: 0, label: 'hci0' },
                        { value: 1, label: 'hci1' },
                    ];
                }
                // controllers other instances announced (js-controller 8) stay visible, but are marked
                const users = await bluetoothControllerUsers(this);
                adapters = adapters.map(a => ({ ...a, label: `${a.label}${usedBySuffix(users, a.label)}` }));
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, adapters, obj.callback);
                }
                break;
            }
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<AdapterOptions> | undefined) => new WattcycleAdapter(options);
} else {
    (() => new WattcycleAdapter())();
}
