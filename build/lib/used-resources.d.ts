/**
 * The Bluetooth controller in the registry of used resources of js-controller 8.
 *
 * The instance announces the controller it opens as `bluetooth: { hci: 'hciN' }`, so other instances on
 * the host leave it alone (e.g. bluetooth-player, which streams audio to speakers). It also sees which
 * controllers the other instances announced - for a warning and for the controller list of the settings.
 * Without js-controller 8 nothing happens.
 */
/** An instance that announced a controller */
export interface ControllerUser {
    instance: string;
    running: boolean;
}
/**
 * Name of a controller as the registry stores it.
 *
 * @param value "hci1", "1" or 1
 * @returns "hci1", or '' if it is no controller
 */
export declare function hciName(value: unknown): string;
/**
 * The controllers other instances on this host announced.
 *
 * @param adapter the adapter instance
 * @returns e.g. "hci0" -> [{ instance: "bluetooth-player.0", running: true }]
 */
export declare function bluetoothControllerUsers(adapter: unknown): Promise<Map<string, ControllerUser[]>>;
/**
 * Announces that this instance uses controller hciN, and warns if another instance announced it too:
 * BLE scanning and e.g. audio streaming on the same radio disturb each other.
 *
 * @param adapter the adapter instance
 * @param hciId number of the controller
 */
export declare function claimBluetoothController(adapter: unknown, hciId: number): Promise<void>;
/**
 * Text for the controller list of the settings.
 *
 * @param users result of bluetoothControllerUsers()
 * @param label label of the list entry, starting with "hciN"
 * @returns e.g. " — used by bluetooth-player.0", or ''
 */
export declare function usedBySuffix(users: Map<string, ControllerUser[]>, label: string): string;
