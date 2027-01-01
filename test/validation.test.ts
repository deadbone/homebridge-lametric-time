import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeConfig, readConfig } from '../src/config/validation.js';

describe('normalizeConfig', () => {
  const validConfig = {
    platform: 'LaMetricTime',
    name: 'LaMetric Time',
    devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET' }],
    messages: [{ id: 'm1', name: 'M1', deviceIds: ['salon'], frames: [{ text: 'Hello' }] }],
  };

  it('leaves the UI port blank and honors protocol defaults and explicit ports', () => {
    const schema = JSON.parse(readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'));
    expect(schema.schema.properties.devices.items.properties.port).not.toHaveProperty('default');
    const device = validConfig.devices[0];
    const { devices } = normalizeConfig({
      ...validConfig,
      devices: [device, { ...device, id: 'secure', protocol: 'https' }, { ...device, id: 'custom', protocol: 'https', port: 8080 }],
    });
    expect(devices.map(item => item.port)).toEqual([8080, 4343, 8080]);
  });

  it('isolates malformed nested values and keeps the first valid row with each ID', () => {
    const device = validConfig.devices[0];
    const message = validConfig.messages[0];
    const { config, issues } = readConfig({
      ...validConfig,
      maxQueueSize: -1,
      devices: [null, { ...device, silentHours: [null] }, device, device],
      messages: [
        null, { ...message, deviceIds: {} }, { ...message, frames: [null] },
        { ...message, frames: [{ text: 42 }] }, { ...message, sound: 'yes' }, message, message,
      ],
    });
    expect(config.maxQueueSize).toBe(50);
    expect(config.devices).toMatchObject([{ id: 'salon' }]);
    expect(config.messages).toMatchObject([{ id: 'm1' }]);
    expect(issues).toContain('devices[1].silentHours[0] must be an object');
    expect(issues).toContain('messages[6].id must be unique');
  });

  it('validates unique identifiers', () => {
    expect(() =>
      normalizeConfig({
        platform: 'LaMetricTime',
        name: 'LaMetric Time',
        devices: [
          { id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET' },
          { id: 'salon', name: 'Two', host: '192.168.1.3', apiKey: 'SECRET2' },
        ],
        messages: [],
      }),
    ).toThrow(/unique/u);
  });

  it('rejects references to unknown devices', () => {
    expect(() =>
      normalizeConfig({
        platform: 'LaMetricTime',
        name: 'LaMetric Time',
        devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET' }],
        messages: [{ id: 'm1', name: 'M1', deviceIds: ['missing'], frames: [{ text: 'Hello' }] }],
      }),
    ).toThrow(/unknown device/u);
  });

  it('rejects invalid debug values', () => {
    expect(() => normalizeConfig({ ...validConfig, debug: 'true' })).toThrow(/debug must be a boolean/u);
  });

  it('rejects invalid testSwitch values', () => {
    expect(() => normalizeConfig({ ...validConfig, testSwitch: 'false' })).toThrow(/testSwitch must be a boolean/u);
  });

  it('normalizes per-device connection test switches', () => {
    const normalized = normalizeConfig({
      ...validConfig,
      devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', connectionTestSwitch: true }],
    });
    expect(normalized.devices[0]?.connectionTestSwitch).toBe(true);
  });

  it('rejects invalid per-device connection test switch values', () => {
    expect(() =>
      normalizeConfig({
        ...validConfig,
        devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', connectionTestSwitch: 'true' }],
      }),
    ).toThrow(/devices\[0\]\.connectionTestSwitch must be a boolean/u);
  });

  it('rejects invalid duplicateStrategy values', () => {
    expect(() => normalizeConfig({ ...validConfig, duplicateStrategy: 'merge' })).toThrow(/duplicateStrategy must be enqueue, drop, or replace/u);
  });

  it('rejects invalid queueStrategy values', () => {
    expect(() => normalizeConfig({ ...validConfig, queueStrategy: 'parallel' })).toThrow(/queueStrategy must be sequential/u);
  });

  it('rejects invalid top-level queue bounds', () => {
    expect(() => normalizeConfig({ ...validConfig, maxQueueSize: 0 })).toThrow(/maxQueueSize must be an integer between 1 and 500/u);
    expect(() => normalizeConfig({ ...validConfig, globalDelayMs: -1 })).toThrow(/globalDelayMs must be an integer between 0 and 60000/u);
  });

  it('normalizes silent hours ranges', () => {
    const normalized = normalizeConfig({
      ...validConfig,
      devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: [{ start: '22:00', end: '07:00', mode: 'mute' }] }],
    });
    expect(normalized.devices[0]?.silentHours[0]).toMatchObject({
      enabled: true,
      start: '22:00',
      end: '07:00',
      mode: 'mute',
      startMinutes: 1320,
      endMinutes: 420,
    });
  });

  it('uses global silent hours as a compatibility fallback for devices', () => {
    const normalized = normalizeConfig({
      ...validConfig,
      silentHours: [{ start: '22:00', end: '07:00', mode: 'criticalOnly' }],
    });
    expect(normalized.devices[0]?.silentHours[0]).toMatchObject({
      start: '22:00',
      end: '07:00',
      mode: 'criticalOnly',
    });
  });

  it('prefers per-device silent hours over the global fallback', () => {
    const normalized = normalizeConfig({
      ...validConfig,
      silentHours: [{ start: '22:00', end: '07:00', mode: 'criticalOnly' }],
      devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: [{ start: '20:00', end: '21:00', mode: 'mute' }] }],
    });
    expect(normalized.devices[0]?.silentHours).toHaveLength(1);
    expect(normalized.devices[0]?.silentHours[0]).toMatchObject({
      start: '20:00',
      end: '21:00',
      mode: 'mute',
    });
  });

  it('rejects invalid silent hours ranges', () => {
    expect(() => normalizeConfig({ ...validConfig, devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: 'night' }] })).toThrow(
      /devices\[0\]\.silentHours must be an array/u,
    );
    expect(() =>
      normalizeConfig({ ...validConfig, devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: [{ start: '24:00', end: '07:00' }] }] }),
    ).toThrow(/devices\[0\]\.silentHours\[0\]\.start must use HH:mm/u);
    expect(() =>
      normalizeConfig({ ...validConfig, devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: [{ start: '22:00', end: '22:00' }] }] }),
    ).toThrow(/must be different/u);
    expect(() =>
      normalizeConfig({ ...validConfig, devices: [{ id: 'salon', name: 'One', host: '192.168.1.2', apiKey: 'SECRET', silentHours: [{ start: '22:00', end: '07:00', mode: 'quiet' }] }] }),
    ).toThrow(
      /devices\[0\]\.silentHours\[0\]\.mode must be criticalOnly or mute/u,
    );
  });
});
