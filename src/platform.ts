import type {
  API,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { normalizeMac, VoiceIqApi, type VoiceIqDevice } from './api.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

interface VoiceIqConfig extends PlatformConfig {
  name?: string;
  accessToken?: string;
  macAddress?: string;
}

export class VoiceIqPlatform implements DynamicPlatformPlugin {
  private readonly accessories: PlatformAccessory[] = [];
  private readonly active = new Map<string, boolean>();

  constructor(
    public readonly log: Logger,
    public readonly config: VoiceIqConfig,
    public readonly api: API,
  ) {
    this.api.on('didFinishLaunching', () => {
      void this.discover();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.push(accessory);
  }

  private async discover(): Promise<void> {
    const token = this.config.accessToken?.trim();
    if (!token) {
      this.log.error('VoiceIQ access token is not set. Add it in the plugin settings.');
      return;
    }

    const client = new VoiceIqApi(token);
    let devices: VoiceIqDevice[] = [];
    try {
      devices = await client.listDevices();
    } catch (err) {
      this.log.warn(`Could not list VoiceIQ faucets: ${(err as Error).message}`);
    }

    const configuredMac = this.config.macAddress?.trim()
      ? normalizeMac(this.config.macAddress)
      : '';
    if (configuredMac) {
      const match = devices.find(device => device.mac === configuredMac);
      devices = [{ mac: configuredMac, name: match?.name || this.config.name || 'Faucet' }];
    } else if (devices.length === 1 && this.config.name?.trim()) {
      devices[0].name = this.config.name.trim();
    }

    if (devices.length === 0) {
      this.log.error('No VoiceIQ faucet found. Set the faucet MAC address, or check the access token.');
      return;
    }

    const seen = new Set<string>();
    for (const device of devices) {
      seen.add(device.mac);
      this.registerFaucet(client, device);
    }

    for (const accessory of this.accessories) {
      const mac = accessory.context.mac as string | undefined;
      if (mac && !seen.has(mac)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.log.info('Removed faucet that is no longer on the account: %s', accessory.displayName);
      }
    }
  }

  private registerFaucet(client: VoiceIqApi, device: VoiceIqDevice): void {
    const uuid = this.api.hap.uuid.generate(`voiceiq:${device.mac}`);
    const existing = this.accessories.find(accessory => accessory.UUID === uuid);
    const accessory = existing ?? new this.api.platformAccessory(device.name, uuid);
    accessory.category = this.api.hap.Categories.FAUCET;
    accessory.context.mac = device.mac;
    accessory.displayName = device.name;

    const { Characteristic, Service } = this.api.hap;
    const info = accessory.getService(Service.AccessoryInformation)
      ?? accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Delta')
      .setCharacteristic(Characteristic.Model, 'VoiceIQ')
      .setCharacteristic(Characteristic.SerialNumber, device.mac);

    const valve = accessory.getService(Service.Valve) ?? accessory.addService(Service.Valve, device.name);
    valve
      .setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.WATER_FAUCET)
      .setCharacteristic(Characteristic.Name, device.name);

    valve.getCharacteristic(Characteristic.Active)
      .onGet(() => this.getActive(device.mac))
      .onSet(value => this.setActive(client, valve, device, value));
    valve.getCharacteristic(Characteristic.InUse)
      .onGet(() => this.getInUse(device.mac));

    if (existing) {
      this.log.info('Restored faucet: %s', device.name);
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.log.info('Added faucet: %s', device.name);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.push(accessory);
    }
  }

  private getActive(mac: string): CharacteristicValue {
    const { Characteristic } = this.api.hap;
    return this.active.get(mac)
      ? Characteristic.Active.ACTIVE
      : Characteristic.Active.INACTIVE;
  }

  private getInUse(mac: string): CharacteristicValue {
    const { Characteristic } = this.api.hap;
    return this.active.get(mac)
      ? Characteristic.InUse.IN_USE
      : Characteristic.InUse.NOT_IN_USE;
  }

  private async setActive(
    client: VoiceIqApi,
    valve: Service,
    device: VoiceIqDevice,
    value: CharacteristicValue,
  ): Promise<void> {
    const { Characteristic } = this.api.hap;
    const on = value === Characteristic.Active.ACTIVE;
    this.log.info('%s water: %s', on ? 'Opening' : 'Closing', device.name);
    await client.setWater(device.mac, on);
    this.active.set(device.mac, on);
    valve.updateCharacteristic(
      Characteristic.InUse,
      on ? Characteristic.InUse.IN_USE : Characteristic.InUse.NOT_IN_USE,
    );
  }
}
