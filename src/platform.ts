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
  warmUp?: boolean;
  handWash?: boolean;
  glass?: boolean;
  coffeePot?: boolean;
  sink?: boolean;
  hidePresets?: string[];
}

const DEFAULT_PRESETS: DispensePreset[] = [
  { name: 'Glass', milliliters: 237 },
  { name: 'Coffee Pot', milliliters: 946 },
];

export class VoiceIqPlatform implements DynamicPlatformPlugin {
  private readonly accessories: PlatformAccessory[] = [];
  private readonly waterOn = new Map<string, boolean>();
  private readonly running = new Map<string, string>();
  private readonly quiet = new Set<string>();
  private readonly recent = new Map<string, number>();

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
    const hidden = new Set(
      (this.config.hidePresets ?? []).map(name => name.trim().toLowerCase()).filter(Boolean),
    );
    const source = accountPresets.length ? accountPresets : DEFAULT_PRESETS;
    for (const preset of [...source, ...(this.config.presets ?? [])]) {
      if (!preset?.name?.trim() || preset.milliliters < 30) continue;
      const name = preset.name.trim();
      if (preset.enabled === false) hidden.add(name.toLowerCase());
      else byName.set(name, Math.round(preset.milliliters));
    }
    for (const name of [...byName.keys()]) {
      if (hidden.has(name.toLowerCase()) || !this.presetEnabled(name)) byName.delete(name);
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

  private presetEnabled(name: string): boolean {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const flags: Record<string, boolean | undefined> = {
      glass: this.config.glass,
      coffeepot: this.config.coffeePot,
      sink: this.config.sink,
    };
    return flags[key] !== false;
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
    if (this.config.warmUp !== false) {
      actions.set('warm', {
        name: 'Warm Up',
        run: () => client.warmUp(device.name),
      });
    }
    if (this.config.handWash !== false) {
      actions.set('handwash', {
        name: 'Hand Wash',
        run: () => client.handWash(),
      });
    }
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
      const onChar = service.getCharacteristic(Characteristic.On);
      onChar.updateValue(false);
      onChar.onSet(async (value) => {
        if (this.quiet.has(device.mac)) return;
        const turnOn = value === true;
        if (!turnOn) {
          if (this.running.get(device.mac) !== subtype) return;
          this.log.info('Stopping %s', action.name);
          this.running.delete(device.mac);
          this.markWater(accessory, valve, device.mac, false);
          await client.setWater(device.mac, false);
          return;
        }
        const key = `${device.mac}:${subtype}`;
        const now = Date.now();
        if (now - (this.recent.get(key) ?? 0) < 1000) return;
        this.recent.set(key, now);
        this.log.info('%s: %s', action.name, device.name);
        this.running.set(device.mac, subtype);
        this.markWater(accessory, valve, device.mac, true);
        this.setActionSwitches(accessory, subtype);
        await action.run();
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

  private markWater(accessory: PlatformAccessory, valve: Service, mac: string, on: boolean): void {
    const { Characteristic } = this.api.hap;
    this.waterOn.set(mac, on);
    if (!on) this.running.delete(mac);
    const apply = () => {
      this.quiet.add(mac);
      valve.updateCharacteristic(
        Characteristic.Active,
        on ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
      );
      valve.updateCharacteristic(
        Characteristic.InUse,
        on ? Characteristic.InUse.IN_USE : Characteristic.InUse.NOT_IN_USE,
      );
      if (!on) this.setActionSwitches(accessory, undefined);
    };
    apply();
    setTimeout(apply, 300);
    setTimeout(() => this.quiet.delete(mac), 600);
  }

  private setActionSwitches(accessory: PlatformAccessory, activeSubtype: string | undefined): void {
    const { Characteristic, Service } = this.api.hap;
    const mac = accessory.context.mac as string;
    this.quiet.add(mac);
    for (const service of accessory.services) {
      if (service.UUID !== Service.Switch.UUID || !service.subtype) continue;
      service.updateCharacteristic(Characteristic.On, service.subtype === activeSubtype);
    }
    this.quiet.delete(mac);
  }

  private async setActive(
    client: VoiceIqApi,
    valve: Service,
    device: VoiceIqDevice,
    value: CharacteristicValue,
  ): Promise<void> {
    if (this.quiet.has(device.mac)) return;
    const on = value === this.api.hap.Characteristic.Active.ACTIVE;
    const accessory = this.accessories.find(item => item.context.mac === device.mac);
    if (this.waterOn.get(device.mac) === on) {
      if (accessory) this.markWater(accessory, valve, device.mac, on);
      return;
    }
    this.log.info('%s water: %s', on ? 'Opening' : 'Closing', device.name);
    if (accessory) this.markWater(accessory, valve, device.mac, on);
    else this.waterOn.set(device.mac, on);
    try {
      await client.setWater(device.mac, on);
    } catch (err) {
      this.waterOn.delete(device.mac);
      throw err;
    }
  }
}
