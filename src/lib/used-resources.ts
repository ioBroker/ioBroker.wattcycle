/**
 * The Bluetooth controller in the registry of used resources of js-controller 8.
 *
 * The instance announces the controller it opens as `bluetooth: { hci: 'hciN' }`, so other instances on
 * the host leave it alone (e.g. bluetooth-player, which streams audio to speakers). It also sees which
 * controllers the other instances announced - for a warning and for the controller list of the settings.
 * Without js-controller 8 nothing happens.
 */

/** Feature a js-controller announces once it keeps the registry */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

interface RegisteredController {
    data?: { hci?: unknown };
    instance?: string;
    /** true: the instance runs and uses it; false: it is stopped and would take it when started */
    isBlocked?: boolean;
}

interface ResourcesAdapter {
    namespace: string;
    log: { debug(message: string): void; warn(message: string): void };
    registerUsedResource?(type: 'bluetooth', data: { hci: string }): Promise<void>;
    getHostUsedResources?(type: 'bluetooth'): Promise<RegisteredController[]>;
    supportsFeature?(feature: string): boolean;
}

/** An instance that announced a controller */
export interface ControllerUser {
    instance: string;
    running: boolean;
}

function registry(adapter: unknown): ResourcesAdapter | null {
    const api = adapter as ResourcesAdapter;
    if (typeof api.registerUsedResource !== 'function' || typeof api.getHostUsedResources !== 'function') {
        return null;
    }
    // A controller without the registry would never answer - every call would wait for the timeout
    return api.supportsFeature?.(USED_RESOURCES_FEATURE) ? api : null;
}

/**
 * Name of a controller as the registry stores it.
 *
 * @param value "hci1", "1" or 1
 * @returns "hci1", or '' if it is no controller
 */
export function hciName(value: unknown): string {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        return `hci${value}`;
    }
    if (typeof value !== 'string') {
        return '';
    }
    const v = value.trim().toLowerCase();
    if (/^\d+$/.test(v)) {
        return `hci${v}`;
    }
    return /^hci\d+$/.test(v) ? v : '';
}

/**
 * The controllers other instances on this host announced.
 *
 * @param adapter the adapter instance
 * @returns e.g. "hci0" -> [{ instance: "bluetooth-player.0", running: true }]
 */
export async function bluetoothControllerUsers(adapter: unknown): Promise<Map<string, ControllerUser[]>> {
    const result = new Map<string, ControllerUser[]>();
    const api = registry(adapter);
    if (!api) {
        return result;
    }
    try {
        for (const entry of await api.getHostUsedResources!('bluetooth')) {
            const hci = hciName(entry?.data?.hci);
            const instance = entry?.instance;
            if (!hci || !instance || instance === api.namespace) {
                continue;
            }
            const users = result.get(hci) || [];
            if (!users.some(u => u.instance === instance)) {
                users.push({ instance, running: entry.isBlocked !== false });
            }
            result.set(hci, users);
        }
    } catch (e) {
        api.log.debug(`Cannot read the used Bluetooth controllers: ${(e as Error).message}`);
    }
    return result;
}

/**
 * Announces that this instance uses controller hciN, and warns if another instance announced it too:
 * BLE scanning and e.g. audio streaming on the same radio disturb each other.
 *
 * @param adapter the adapter instance
 * @param hciId number of the controller
 */
export async function claimBluetoothController(adapter: unknown, hciId: number): Promise<void> {
    const api = registry(adapter);
    if (!api) {
        return;
    }
    const hci = `hci${hciId}`;
    const others = (await bluetoothControllerUsers(adapter)).get(hci);
    if (others?.length) {
        api.log.warn(
            `Bluetooth controller ${hci} is also used by ${others.map(u => u.instance).join(', ')} - ` +
                'select another controller in the settings, if the host has one',
        );
    }
    try {
        await api.registerUsedResource!('bluetooth', { hci });
        api.log.debug(`Registered Bluetooth controller ${hci} as used by this instance`);
    } catch (e) {
        api.log.debug(`Could not register Bluetooth controller ${hci} as used: ${(e as Error).message}`);
    }
}

/**
 * Text for the controller list of the settings.
 *
 * @param users result of bluetoothControllerUsers()
 * @param label label of the list entry, starting with "hciN"
 * @returns e.g. " — used by bluetooth-player.0", or ''
 */
export function usedBySuffix(users: Map<string, ControllerUser[]>, label: string): string {
    const hci = /^hci\d+/.exec(label)?.[0];
    const list = hci ? users.get(hci) : undefined;
    if (!list?.length) {
        return '';
    }
    return ` — used by ${list.map(u => (u.running ? u.instance : `${u.instance} (stopped)`)).join(', ')}`;
}
