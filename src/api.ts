const BASE_URL = 'https://device.deltafaucet.com';

const HEADERS_BASE = {
  'dfc-source': 'mobile',
  'User-Agent': 'DFCatHome/2.6.0 CFNetwork/3860.400.51 Darwin/25.3.0',
  Accept: 'application/json',
};

export interface VoiceIqDevice {
  mac: string;
  name: string;
}

export interface DispensePreset {
  name: string;
  milliliters: number;
}

export class VoiceIqApi {
  constructor(private readonly accessToken: string) {}

  async listDevices(): Promise<{ devices: VoiceIqDevice[]; userId?: string }> {
    const body = await this.request('GET', '/api/user/v2/UserInfo');
    const found = new Map<string, string>();
    collectDevices(body, found);
    return {
      devices: [...found.entries()].map(([mac, name]) => ({ mac, name })),
      userId: findUserId(body),
    };
  }

  async listContainers(userId: string): Promise<DispensePreset[]> {
    const body = await this.request('GET', `/api/user/v2/getContainers?userId=${encodeURIComponent(userId)}`);
    const found = new Map<string, number>();
    collectContainers(body, found);
    return [...found.entries()].map(([name, milliliters]) => ({ name, milliliters }));
  }

  async setWater(mac: string, on: boolean): Promise<void> {
    const toggle = on ? 'on' : 'off';
    const path = `/api/device/v3/ToggleWater?macAddress=${encodeURIComponent(mac)}&toggle=${toggle}`;
    await this.request('POST', path);
  }

  async dispense(mac: string, milliliters: number): Promise<void> {
    const ml = Math.round(milliliters);
    const path = `/api/device/v2/dispense?macAddress=${encodeURIComponent(mac)}&milliliters=${ml}`;
    await this.request('POST', path);
  }

  async warmUp(deviceName: string): Promise<void> {
    await this.request('POST', '/api/voice/v4/changeState', {
      Device: deviceName,
      State: 'preheat',
    });
  }

  async handWash(): Promise<void> {
    await this.request('POST', '/api/voice/v4/handWashMode');
  }

  private async request(method: 'GET' | 'POST', path: string, jsonBody?: unknown): Promise<unknown> {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        ...HEADERS_BASE,
        Authorization: authorizationHeader(this.accessToken),
        ...(jsonBody === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: jsonBody === undefined ? undefined : JSON.stringify(jsonBody),
    });

    const text = await response.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }

    if (!response.ok) {
      const detail = response.status === 401
        ? 'VoiceIQ token was rejected. Sign in at device.deltafaucet.com and paste a new token.'
        : `VoiceIQ ${method} ${path.split('?')[0]} failed (${response.status})`;
      throw new Error(detail);
    }

    if (body && typeof body === 'object' && 'retCode' in body) {
      const retCode = (body as { retCode?: unknown }).retCode;
      if (typeof retCode === 'number' && retCode !== 0) {
        const retMessage = (body as { retMessage?: unknown }).retMessage;
        throw new Error(`VoiceIQ rejected the command (${String(retMessage ?? retCode)})`);
      }
    }

    return body;
  }
}

export function authorizationHeader(token: string): string {
  const trimmed = token.trim();
  if (/^bearer\s+/i.test(trimmed)) return trimmed;
  return `Bearer ${trimmed}`;
}

export function normalizeMac(value: string): string {
  return value.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
}

function isMac(value: string): boolean {
  const hex = normalizeMac(value);
  return hex.length === 12 && /^[0-9A-F]+$/.test(hex);
}

export function findUserId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = findUserId(item);
      if (id) return id;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(record)) {
    if (/^userId$/i.test(key) && (typeof entry === 'string' || typeof entry === 'number') && String(entry).trim()) {
      return String(entry).trim();
    }
  }
  for (const entry of Object.values(record)) {
    if (entry && typeof entry === 'object') {
      const id = findUserId(entry);
      if (id) return id;
    }
  }
  return undefined;
}

export function collectContainers(value: unknown, found: Map<string, number>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectContainers(item, found);
    return;
  }
  const record = value as Record<string, unknown>;
  let name: string | undefined;
  let milliliters: number | undefined;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string' && /^(name|label|containerName)$/i.test(key) && entry.trim()) {
      name = entry.trim();
    }
    if (typeof entry === 'number' && Number.isFinite(entry) && /milli|volume|amount/i.test(key) && entry > 0) {
      milliliters = entry;
    }
  }
  if (name && milliliters !== undefined && milliliters >= 30 && milliliters <= 20000) {
    found.set(name, Math.round(milliliters));
  }
  for (const entry of Object.values(record)) {
    if (entry && typeof entry === 'object') collectContainers(entry, found);
  }
}

function collectDevices(value: unknown, found: Map<string, string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectDevices(item, found);
    return;
  }

  const record = value as Record<string, unknown>;
  let mac: string | undefined;
  let name: string | undefined;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string') continue;
    if (/mac/i.test(key) && isMac(entry)) mac = normalizeMac(entry);
    if (/name|label|nickname/i.test(key) && entry.trim()) name = entry.trim();
  }
  if (mac) found.set(mac, name || 'Faucet');

  for (const entry of Object.values(record)) {
    if (entry && typeof entry === 'object') collectDevices(entry, found);
  }
}
