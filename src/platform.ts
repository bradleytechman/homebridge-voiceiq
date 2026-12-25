import type {
  API,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { normalizeMac, VoiceIqApi, type DispensePreset, type VoiceIqDevice } from './api.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

interface VoiceIqConfig extends PlatformConfig {
  name?: string;
  accessToken?: string;
  macAddress?: string;
  presets?: DispensePreset[];
}

const DEFAULT_PRESETS: DispensePreset[] = [
  { name: 'Glass', milliliters: 237 },
  { name: 'Coffee Pot', milliliters: 946 },
];

export class VoiceIqPlatform implements DynamicPlatformPlugin {
  private readonly accessories: PlatformAccessory[] = [];
  private readonly waterOn = new Map<string, boolean>();
  private pollTimer: NodeJS.Timeout | undefined;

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
    if (this.pollTimer) clearInterval(this.pollTimer);
    const token = this.config.accessToken?.trim();
    if (!token) {
      this.log.error('VoiceIQ access token is not set. Add it in the plugin settings.');
      return;
    }

    const client = new VoiceIqApi(token);
    let devices: VoiceIqDevice[] = [];
    let userId: string | undefined;
    let accountPresets: DispensePreset[] = [];
    try {
      const account = await client.listDevices();
      devices = account.devices;
      userId = account.userId;
      accountPresets = account.presets;
    } catch (err) {
      this.log.warn(`Could not list VoiceIQ faucets: ${(err as Error).message}`);
    }

    const configuredMac = this.config.macAddress?.trim()
      ? normalizeMac(this.config.macAddress)
      : '';
    if (configuredMac) {
      const match = devices.find(device => device.mac === configuredMac);
      devices = [{ mac: configuredMac, name: match?.name || 'Faucet' }];
    }

    if (devices.length === 0) {
      this.log.error('No VoiceIQ faucet found. Set the faucet MAC address, or check the access token.');
      return;
    }

    const presets = await this.loadPresets(client, userId, accountPresets);
    const seen = new Set<string>();
    for (const device of devices) {
      seen.add(device.mac);
      this.registerFaucet(client, device, presets);
    }
    this.pollTimer = setInterval(() => {
      void this.poll(client, devices);
    }, 10000);
    void this.poll(client, devices);

    for (const accessory of this.accessories) {
      const mac = accessory.context.mac as string | undefined;
      if (mac && !seen.has(mac)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.log.info('Removed faucet that is no longer on the account: %s', accessory.displayName);
      }
    }
  }

  private async loadPresets(
    client: VoiceIqApi,
    userId: string | undefined,
    accountPresets: DispensePreset[],
  ): Promise<DispensePreset[]> {
    const byName = new Map<string, number>();
    const configured = this.config.presets?.length ? this.config.presets : accountPresets;
    const source = configured.length ? configured : DEFAULT_PRESETS;
    for (const preset of source) {
      if (preset?.name?.trim() && preset.milliliters >= 30) {
        byName.set(preset.name.trim(), Math.round(preset.milliliters));
      }
    }
    if (userId && accountPresets.length === 0) {
      try {
        for (const container of await client.listContainers(userId)) {
          byName.set(container.name, container.milliliters);
        }
      } catch (err) {
        this.log.warn(`Could not load VoiceIQ containers: ${(err as Error).message}`);
      }
    }
    return [...byName.entries()].map(([name, milliliters]) => ({ name, milliliters }));
  }

  private async poll(client: VoiceIqApi, devices: VoiceIqDevice[]): Promise<void> {
    for (const device of devices) {
      try {
        const on = await client.getWaterOn(device.mac);
        if (on === undefined || on === this.waterOn.get(device.mac)) continue;
        this.waterOn.set(device.mac, on);
        this.log.info('%s is %s', device.name, on ? 'running' : 'off');
        const uuid = this.api.hap.uuid.generate(`voiceiq:${device.mac}`);
        const accessory = this.accessories.find(item => item.UUID === uuid);
        const valve = accessory?.getService(this.api.hap.Service.Valve);
        if (valve) this.publishValve(valve, on);
      } catch (err) {
        this.log.debug(`Could not read ${device.name}: ${(err as Error).message}`);
      }
    }
  }

  private registerFaucet(client: VoiceIqApi, device: VoiceIqDevice, presets: DispensePreset[]): void {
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
      .setCharacteristic(Characteristic.Model, 'VoiceIQ 2')
      .setCharacteristic(Characteristic.SerialNumber, device.mac);

    const valve = accessory.getService(Service.Valve) ?? accessory.addService(Service.Valve, device.name);
    valve
      .setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.WATER_FAUCET)
      .setCharacteristic(Characteristic.Name, device.name)
      .setCharacteristic(Characteristic.ConfiguredName, device.name);

    valve.getCharacteristic(Characteristic.Active)
      .onGet(() => this.getActive(device.mac))
      .onSet(value => this.setActive(client, valve, device, value));
    valve.getCharacteristic(Characteristic.InUse)
      .onGet(() => this.getInUse(device.mac));

    const actions = new Map<string, { name: string; run: () => Promise<void> }>();
    actions.set('warm', {
      name: 'Warm Up',
      run: () => client.warmUp(device.name),
    });
    actions.set('handwash', {
      name: 'Hand Wash',
      run: () => client.handWash(),
    });
    for (const preset of presets) {
      actions.set(`dispense:${preset.name}`, {
        name: preset.name,
        run: () => client.dispense(device.mac, preset.milliliters),
      });
    }

    for (const service of [...accessory.services]) {
      if (service.UUID !== Service.Switch.UUID) continue;
      if (!service.subtype || !actions.has(service.subtype)) {
        accessory.removeService(service);
      }
    }

    for (const [subtype, action] of actions) {
      const service = accessory.getServiceById(Service.Switch, subtype)
        ?? accessory.addService(Service.Switch, action.name, subtype);
      service
        .setCharacteristic(Characteristic.Name, action.name)
        .setCharacteristic(Characteristic.ConfiguredName, action.name);
      service.getCharacteristic(Characteristic.On).onSet(async (value) => {
        if (value !== true) return;
        this.log.info('%s: %s', action.name, device.name);
        try {
          await action.run();
        } finally {
          service.updateCharacteristic(Characteristic.On, false);
        }
      });
    }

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
    return this.waterOn.get(mac)
      ? Characteristic.Active.ACTIVE
      : Characteristic.Active.INACTIVE;
  }

  private getInUse(mac: string): CharacteristicValue {
    const { Characteristic } = this.api.hap;
    return this.waterOn.get(mac)
      ? Characteristic.InUse.IN_USE
      : Characteristic.InUse.NOT_IN_USE;
  }

  private publishValve(valve: Service, on: boolean): void {
    const { Characteristic } = this.api.hap;
    valve.updateCharacteristic(
      Characteristic.Active,
      on ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
    );
    valve.updateCharacteristic(
      Characteristic.InUse,
      on ? Characteristic.InUse.IN_USE : Characteristic.InUse.NOT_IN_USE,
    );
  }

  private async setActive(
    client: VoiceIqApi,
    valve: Service,
    device: VoiceIqDevice,
    value: CharacteristicValue,
  ): Promise<void> {
    const on = value === this.api.hap.Characteristic.Active.ACTIVE;
    if (this.waterOn.get(device.mac) === on) {
      this.publishValve(valve, on);
      return;
    }
    this.waterOn.set(device.mac, on);
    this.publishValve(valve, on);
    this.log.info('%s water: %s', on ? 'Opening' : 'Closing', device.name);
    try {
      await client.setWater(device.mac, on);
    } catch (err) {
      this.waterOn.delete(device.mac);
      throw err;
    }
  }
}
