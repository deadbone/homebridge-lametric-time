import { afterEach, describe, expect, it, vi } from 'vitest';
import { LaMetricTimePlatform } from '../src/platform.js';
import { createHomebridgeMocks, response } from './helpers.js';

describe('LaMetricTimePlatform accessories', () => {
  it('keeps working switches and preserves the cache when a host or target is invalid', () => {
    const mocks = createHomebridgeMocks();
    const settings = config();
    const invalid = {
      ...settings,
      devices: [
        { ...settings.devices[0], id: 'bad', host: 'http://192.168.1.50', connectionTestSwitch: true, displaySwitch: true },
        ...settings.devices,
      ],
      messages: [
        { ...settings.messages[0], id: 'offline', deviceIds: ['bad'] },
        { ...settings.messages[0], id: 'typo', deviceIds: ['salon', 'unknown'] },
        ...settings.messages,
      ],
    };
    const platform = new LaMetricTimePlatform(mocks.log as never, invalid as never, mocks.api as never);
    const cached = ['offline', 'typo', 'connection-test:bad', 'display:bad'].map((id) =>
      new mocks.PlatformAccessory(id, `uuid:homebridge-lametric-time-messenger:${id}`),
    );
    for (const accessory of cached) {
      platform.configureAccessory(accessory as never);
    }
    mocks.eventHandlers.get('didFinishLaunching')?.();

    expect(platform.configData.devices.map(device => device.id)).toEqual(['salon']);
    expect(mocks.registered).toMatchObject([{ displayName: 'Front Door Open' }]);
    expect(mocks.unregistered).toEqual([]);
    expect(mocks.updated).toEqual([]);
    expect(mocks.log.error).toHaveBeenCalledTimes(3);
    const errors = JSON.stringify(mocks.log.error.mock.calls);
    expect(errors).toContain('devices[0].host');
    expect(errors).toContain('messages[1].deviceIds[1]');
    expect(errors).not.toContain('SECRET');

    const restart = createHomebridgeMocks();
    const fixed = new LaMetricTimePlatform(restart.log as never, config({
      messages: [{ ...settings.messages[0], id: 'typo' }],
    }) as never, restart.api as never);
    for (const accessory of cached) {
      fixed.configureAccessory(accessory as never);
    }
    restart.eventHandlers.get('didFinishLaunching')?.();
    expect(restart.updated).toEqual([cached[1]]);
    expect(restart.registered).toEqual([]);
    expect(restart.unregistered).toEqual([cached[0], cached[2], cached[3]]);
  });

  it('survives malformed lists and retains cached accessories even if no entry is usable', () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(mocks.log as never, config({ devices: null, messages: {} }) as never, mocks.api as never);
    platform.configureAccessory(new mocks.PlatformAccessory('Saved', 'cached') as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    expect(mocks.log.error).toHaveBeenCalledTimes(2);
    expect(mocks.registered).toEqual([]);
    expect(mocks.unregistered).toEqual([]);
  });

  it('logs the device and reason when a message is refused during cooldown', async () => {
    const send = vi.fn(async () => response(200));
    vi.stubGlobal('fetch', send);
    try {
      const mocks = createHomebridgeMocks();
      const platform = new LaMetricTimePlatform(mocks.log as never, config() as never, mocks.api as never);
      const [message] = platform.configData.messages;
      if (!message) {
        throw new Error('Missing test message');
      }
      const task = { ...message, cooldownMs: 60000 };
      expect(await platform.dispatchMessage(task)).toEqual({ queued: 1, targets: 1 });
      await vi.waitFor(() => expect(mocks.log.info).toHaveBeenCalledWith(
        '[%s] Notification sent to %s', 'Front Door Open', 'LaMetric Salon',
      ));
      expect(await platform.dispatchMessage(task)).toEqual({ queued: 0, targets: 1 });
      expect(mocks.log.info).toHaveBeenCalledWith(
        '[%s] Notification skipped for %s: %s', 'Front Door Open', 'LaMetric Salon', 'cooldown active',
      );
      expect(send).toHaveBeenCalledOnce();
      expect(JSON.stringify(mocks.log.info.mock.calls)).not.toMatch(/SECRET|Door open/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores cached accessories without duplicating them', () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(mocks.log as never, config() as never, mocks.api as never);
    const cached = new mocks.PlatformAccessory('Old Name', 'uuid:homebridge-lametric-time-messenger:front-door-open');
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    expect(mocks.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(mocks.api.updatePlatformAccessories).toHaveBeenCalledTimes(1);
  });

  it('removes stale cached accessories', () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(mocks.log as never, config({ messages: [] }) as never, mocks.api as never);
    const cached = new mocks.PlatformAccessory('Removed', 'uuid:homebridge-lametric-time-messenger:removed');
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    expect(mocks.unregistered).toHaveLength(1);
  });

  it('auto resets the switch to off', async () => {
    vi.useFakeTimers();
    const mocks = createHomebridgeMocks();
    new LaMetricTimePlatform(mocks.log as never, config() as never, mocks.api as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    const accessory = mocks.registered[0] as InstanceType<typeof mocks.PlatformAccessory>;
    const service = accessory.getService('Switch');
    await service?.characteristic.onSetHandler?.(true);
    vi.advanceTimersByTime(1000);
    expect(service?.updateCharacteristic).toHaveBeenCalledWith('On', false);
    vi.useRealTimers();
  });

  it('registers per-device connection test switches', async () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(
      mocks.log as never,
      config({ devices: [{ id: 'salon', name: 'LaMetric Salon', host: '192.168.1.50', apiKey: 'SECRET', retryCount: 0, connectionTestSwitch: true }] }) as never,
      mocks.api as never,
    );
    platform.dispatchDeviceConnectionTest = vi.fn(async () => ({ queued: 1, targets: 1 }));

    mocks.eventHandlers.get('didFinishLaunching')?.();

    const accessory = mocks.registered[1] as InstanceType<typeof mocks.PlatformAccessory>;
    expect(accessory.displayName).toBe('Test LaMetric Salon');
    expect(accessory.context.connectionTestSwitch).toBe(true);
    await accessory.getService('Switch')?.characteristic.onSetHandler?.(true);
    expect(platform.dispatchDeviceConnectionTest).toHaveBeenCalledWith('salon');
  });

  it('skips non-critical messages during critical-only silent hours', async () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(
      mocks.log as never,
      config({ devices: [{ id: 'salon', name: 'LaMetric Salon', host: '192.168.1.50', apiKey: 'SECRET', retryCount: 0, silentHours: [{ start: '00:00', end: '23:59', mode: 'criticalOnly' }] }] }) as never,
      mocks.api as never,
    );

    const message = platform.configData.messages[0];
    expect(message).toBeDefined();

    const result = await platform.dispatchMessage(message as NonNullable<typeof message>);

    expect(result).toEqual({ queued: 0, targets: 1 });
    expect(mocks.log.info).toHaveBeenCalledWith(
      '[%s] Notification skipped for %s by silent hours because priority is %s',
      'Front Door Open',
      'LaMetric Salon',
      'info',
    );
  });

  it('applies silent hours only to the targeted device', async () => {
    const mocks = createHomebridgeMocks();
    const platform = new LaMetricTimePlatform(
      mocks.log as never,
      config({
        devices: [
          { id: 'salon', name: 'LaMetric Salon', host: '192.168.1.50', apiKey: 'SECRET', retryCount: 0, silentHours: [{ start: '00:00', end: '23:59', mode: 'criticalOnly' }] },
          { id: 'bureau', name: 'LaMetric Bureau', host: '192.168.1.51', apiKey: 'SECRET', retryCount: 0 },
        ],
        messages: [{ id: 'front-door-open', name: 'Front Door Open', deviceIds: ['salon', 'bureau'], exposeSwitch: true, autoResetMs: 1000, frames: [{ text: 'Door open' }] }],
      }) as never,
      mocks.api as never,
    );

    const message = platform.configData.messages[0];
    expect(message).toBeDefined();

    const result = await platform.dispatchMessage(message as NonNullable<typeof message>);

    expect(result).toEqual({ queued: 1, targets: 2 });
    expect(mocks.log.info).toHaveBeenCalledWith(
      '[%s] Notification skipped for %s by silent hours because priority is %s',
      'Front Door Open',
      'LaMetric Salon',
      'info',
    );
  });
});

describe('LaMetricTimePlatform display switches', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const originalMode = { enabled: false, start_time: '19:00:00', end_time: '06:00:00' };
  const initialDisplay = {
    brightness: 47,
    brightness_mode: 'manual',
    screensaver: { enabled: true, modes: { when_dark: { enabled: true }, time_based: originalMode } },
  };
  const displayConfig = config({
    devices: [
      { id: 'salon', name: 'LaMetric Salon', host: '192.168.1.50', apiKey: 'SECRET', displaySwitch: true },
      { id: 'bureau', name: 'LaMetric Bureau', host: '192.168.1.51', apiKey: 'SECRET' },
    ],
    messages: [],
  });

  it('starts the built-in screensaver and restores the settings after a restart without polling', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, { display: initialDisplay }))
      .mockResolvedValueOnce(response(200))
      .mockResolvedValueOnce(response(200, { success: { data: { screensaver: { enabled: false } } } }))
      .mockResolvedValueOnce(response(200, { success: { data: {
        screensaver: { enabled: false, modes: { time_based: { enabled: true } } },
      } } }))
      .mockResolvedValueOnce(response(200))
      .mockResolvedValueOnce(response(200));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();

    expect(mocks.registered).toHaveLength(1);
    const accessory = mocks.registered[0] as InstanceType<typeof mocks.PlatformAccessory>;
    expect(accessory.displayName).toBe('Display LaMetric Salon');
    const characteristic = accessory.getService('Switch')?.characteristic;
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(characteristic?.onSetHandler?.(false)).toBeUndefined();
    characteristic?.onSetHandler?.(false);
    await vi.waitFor(() => expect(characteristic?.updateValue).toHaveBeenCalledWith(false));
    expect(await characteristic?.onGetHandler?.()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://192.168.1.50:8080/api/v2/device?fields=display');
    expect(fetchImpl.mock.calls[1]?.[0]).toBe('http://192.168.1.50:8080/api/v2/device/display');
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toMatchObject({
      brightness_mode: 'auto',
      screensaver: {
        enabled: true,
        mode: 'time_based',
        mode_params: { enabled: true, start_time: expect.stringMatching(/^\d{2}:\d{2}:\d{2}$/u) },
      },
    });
    expect(mocks.api.updatePlatformAccessories).toHaveBeenCalledWith([accessory]);

    const restarted = createHomebridgeMocks();
    const cached = new restarted.PlatformAccessory(accessory.displayName, accessory.UUID);
    cached.context = structuredClone(accessory.context);
    const platform = new LaMetricTimePlatform(restarted.log as never, displayConfig as never, restarted.api as never);
    platform.configureAccessory(cached as never);
    restarted.eventHandlers.get('didFinishLaunching')?.();
    expect(restarted.registered).toHaveLength(0);

    const restored = cached.getService('Switch')?.characteristic;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    restored?.onSetHandler?.(true);
    await vi.waitFor(() => expect(cached.context.displayBeforeStandby).toBeUndefined());
    expect(restored?.updateValue).toHaveBeenCalledWith(true);
    expect(await restored?.onGetHandler?.()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({ screensaver: { enabled: false } });
    const { start_time, end_time } = originalMode;
    expect(JSON.parse(String(fetchImpl.mock.calls[3]?.[1]?.body))).toEqual({
      screensaver: { mode: 'time_based', mode_params: { start_time, end_time } },
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[4]?.[1]?.body))).toEqual({
      screensaver: { mode: 'when_dark', mode_params: { enabled: true } },
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[5]?.[1]?.body))).toEqual({ brightness: 47, brightness_mode: 'manual' });
  });

  it.each([
    {
      name: 'an active darkness mode with no schedule',
      previous: { enabled: true, mode_params: { enabled: false }, whenDarkEnabled: true },
      mode: [{ screensaver: { mode: 'when_dark', mode_params: { enabled: true } } }],
    },
    {
      name: 'a disabled screensaver with incomplete times',
      previous: { enabled: false, mode_params: { enabled: false, end_time: '06:00:00' }, whenDarkEnabled: false },
      mode: [],
    },
  ])('wakes a device with $name saved by 0.1.13', async ({ previous, mode }) => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(response(200)))
      .mockResolvedValueOnce(response(200, { success: { data: { screensaver: { enabled: false } } } }));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    const cached = new mocks.PlatformAccessory('Display LaMetric Salon', 'uuid:homebridge-lametric-time-messenger:display:salon');
    cached.context.screensaverActive = true;
    cached.context.displayBeforeStandby = { brightness: 40, brightness_mode: 'manual', screensaver: previous };
    const platform = new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();

    const characteristic = cached.getService('Switch')?.characteristic;
    expect(fetchImpl).not.toHaveBeenCalled();
    characteristic?.onSetHandler?.(true);
    await vi.waitFor(() => expect(cached.context.displayBeforeStandby).toBeUndefined());
    expect(characteristic?.updateValue).toHaveBeenCalledWith(true);
    expect(fetchImpl.mock.calls.map(([, options]) => [options?.method, JSON.parse(String(options?.body))])).toEqual([
      ['PUT', { screensaver: { enabled: false } }],
      ...mode.map(payload => ['PUT', payload]),
      ['PUT', { brightness: 40, brightness_mode: 'manual' }],
    ]);
  });

  it('reports the display as on once the device wakes even if restoring a saved setting fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, { success: { data: { screensaver: { enabled: false } } } }))
      .mockResolvedValueOnce(response(400, { errors: [{ message: 'Invalid schedule' }] }));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    const cached = new mocks.PlatformAccessory('Display LaMetric Salon', 'uuid:homebridge-lametric-time-messenger:display:salon');
    cached.context.screensaverActive = true;
    cached.context.displayBeforeStandby = {
      brightness: 100, brightness_mode: 'auto',
      screensaver: { enabled: true, mode_params: { enabled: false, start_time: '16:17:55', end_time: '16:17:54' } },
    };
    const platform = new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    const characteristic = cached.getService('Switch')?.characteristic;

    characteristic?.onSetHandler?.(true);
    await vi.waitFor(() => expect(mocks.log.warn).toHaveBeenCalledWith(
      '[%s] Could not %s: %s', 'Display LaMetric Salon', 'restore the saved display settings', expect.stringContaining('Invalid schedule'),
    ));
    expect(await characteristic?.onGetHandler?.()).toBe(true);
    expect(characteristic?.updateValue).toHaveBeenCalledWith(true);
    expect(cached.context.screensaverActive).toBeUndefined();
    expect(cached.context.displayBeforeStandby).toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps HomeKit responsive when display calls time out and logs the failed command once', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
      .mockResolvedValueOnce(response(200, initialDisplay))
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();

    const accessory = mocks.registered[0] as InstanceType<typeof mocks.PlatformAccessory>;
    const characteristic = accessory.getService('Switch')?.characteristic;
    expect(characteristic?.onSetHandler?.(false)).toBeUndefined();
    expect(await characteristic?.onGetHandler?.()).toBe(true);
    await vi.waitFor(() => expect(characteristic?.updateValue).toHaveBeenCalledWith(true));
    expect(mocks.log.warn).toHaveBeenCalledExactlyOnceWith(
      '[%s] Could not %s: %s', 'Display LaMetric Salon', 'start the screensaver', expect.stringContaining('PUT display'),
    );
    expect(fetchImpl.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
      ['http://192.168.1.50:8080/api/v2/device?fields=display', 'GET'],
      ['http://192.168.1.50:8080/api/v2/device/display', 'GET'],
      ['http://192.168.1.50:8080/api/v2/device/display', 'PUT'],
    ]);
    expect(accessory.context.displayBeforeStandby).toBeDefined();
  });

  it('restores a manual brightness saved by 0.1.12 without a read', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response(200));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    const cached = new mocks.PlatformAccessory('Display LaMetric Salon', 'uuid:homebridge-lametric-time-messenger:display:salon');
    cached.context.displayBeforeOff = { brightness: 30, brightness_mode: 'manual' };
    const platform = new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();

    const characteristic = cached.getService('Switch')?.characteristic;
    characteristic?.onSetHandler?.(true);
    await vi.waitFor(() => expect(characteristic?.updateValue).toHaveBeenCalledWith(true));
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'http://192.168.1.50:8080/api/v2/device/display',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ brightness: 30, brightness_mode: 'manual' }) }),
    );
  });

  it.each([
    { name: 'awake after a previous standby', screensaver: { enabled: false }, on: true },
    {
      name: 'in a screensaver interval that crosses midnight',
      screensaver: { enabled: true, modes: { time_based: { enabled: true, start_time: '16:17:55', end_time: '16:17:54' } } },
      on: false,
    },
    {
      name: 'awake outside the configured interval',
      screensaver: { enabled: true, modes: { time_based: { enabled: true, start_time: '01:00:00', end_time: '06:00:00' } } },
      on: true,
    },
  ])('reads the reported state on opening Maison when the display is $name', async ({ screensaver, on }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-19T17:10:00Z'));
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(200, { on: true, brightness: 100, screensaver }));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    const cached = new mocks.PlatformAccessory('Display LaMetric Salon', 'uuid:homebridge-lametric-time-messenger:display:salon');
    cached.context.screensaverActive = on;
    const platform = new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    const characteristic = cached.getService('Switch')?.characteristic;

    expect(fetchImpl).not.toHaveBeenCalled();
    const results = await Promise.all([characteristic?.onGetHandler?.(), characteristic?.onGetHandler?.()]);
    expect(results).toEqual([on, on]);
    expect(await characteristic?.onGetHandler?.()).toBe(on);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('http://192.168.1.50:8080/api/v2/device/display', expect.objectContaining({ method: 'GET' }));
  });

  it('returns the last confirmed state within the HomeKit read deadline when the device is unreachable', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    const cached = new mocks.PlatformAccessory('Display LaMetric Salon', 'uuid:homebridge-lametric-time-messenger:display:salon');
    cached.context.screensaverActive = true;
    const platform = new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    platform.configureAccessory(cached as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    const result = cached.getService('Switch')?.characteristic.onGetHandler?.();

    await vi.advanceTimersByTimeAsync(1500);
    await expect(result).resolves.toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  it('keeps a newly confirmed standby when a previous read returns an older awake state', async () => {
    let finishRead: (value: Response) => void = () => undefined;
    const pending = new Promise<Response>(resolve => { finishRead = resolve; });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(response(200, { display: initialDisplay }))
      .mockResolvedValueOnce(response(200));
    vi.stubGlobal('fetch', fetchImpl);
    const mocks = createHomebridgeMocks();
    new LaMetricTimePlatform(mocks.log as never, displayConfig as never, mocks.api as never);
    mocks.eventHandlers.get('didFinishLaunching')?.();
    const accessory = mocks.registered[0] as InstanceType<typeof mocks.PlatformAccessory>;
    const characteristic = accessory.getService('Switch')?.characteristic;

    const read = characteristic?.onGetHandler?.();
    characteristic?.onSetHandler?.(false);
    await vi.waitFor(() => expect(characteristic?.updateValue).toHaveBeenCalledWith(false));
    finishRead(response(200, { on: true, brightness: 100, screensaver: { enabled: false } }));
    await expect(read).resolves.toBe(false);
    expect(await characteristic?.onGetHandler?.()).toBe(false);
  });
});

function config(overrides: Record<string, unknown> = {}) {
  return {
    platform: 'LaMetricTime',
    name: 'LaMetric Time',
    devices: [{ id: 'salon', name: 'LaMetric Salon', host: '192.168.1.50', apiKey: 'SECRET', retryCount: 0 }],
    messages: [
      {
        id: 'front-door-open',
        name: 'Front Door Open',
        deviceIds: ['salon'],
        exposeSwitch: true,
        autoResetMs: 1000,
        frames: [{ text: 'Door open' }],
      },
    ],
    ...overrides,
  };
}
