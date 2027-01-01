import type {
  LaMetricDeviceConfig,
  LaMetricMessageConfig,
  LaMetricPlatformConfig,
  MessageFrameConfig,
  NormalizedDeviceConfig,
  NormalizedMessageConfig,
  NormalizedPlatformConfig,
  NormalizedSilentHoursConfig,
  SilentHoursConfig,
  SilentHoursMode,
} from './types.js';
import { DEFAULT_PORT_BY_PROTOCOL, DEFAULTS, EMPTY_CONFIG } from './defaults.js';
import type { IconType, NotificationPriority, SoundCategory } from '../lametric/types.js';
import { assertSafeHost, normalizeLaMetricText, validateIcon } from '../utils/security.js';

const PRIORITIES = new Set<NotificationPriority>(['info', 'warning', 'critical']);
const ICON_TYPES = new Set<IconType>(['none', 'info', 'alert']);
const SOUND_CATEGORIES = new Set<SoundCategory>(['notifications', 'alarms']);
const DUPLICATE_STRATEGIES = new Set(['enqueue', 'drop', 'replace']);
const SILENT_HOURS_MODES = new Set<SilentHoursMode>(['criticalOnly', 'mute']);
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export class ConfigValidationError extends Error {
  public constructor(public readonly issues: readonly string[]) {
    super(`Invalid LaMetricTime configuration: ${issues.join('; ')}`);
    this.name = 'ConfigValidationError';
  }
}

export function normalizeConfig(input: unknown): NormalizedPlatformConfig {
  if (!isRecord(input)) {
    return EMPTY_CONFIG;
  }
  const { config, issues } = readConfig(input);
  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
  return config;
}

export function readConfig(input: unknown): { config: NormalizedPlatformConfig; issues: string[] } {
  if (!isRecord(input) || input.platform !== 'LaMetricTime') {
    return { config: EMPTY_CONFIG, issues: ['platform must be LaMetricTime'] };
  }

  const config: LaMetricPlatformConfig = { ...input, platform: input.platform };
  const issues: string[] = [];
  const debug = optionalBoolean(config.debug, DEFAULTS.debug, 'debug', issues);
  const testSwitch = optionalBoolean(config.testSwitch, DEFAULTS.testSwitch, 'testSwitch', issues);
  const queueStrategy = optionalQueueStrategy(config.queueStrategy, issues);
  const duplicateStrategy = optionalDuplicateStrategy(config.duplicateStrategy, issues);
  const { silentHours = [], devices: rawDevices = [], messages: rawMessages = [] } = config;
  const globalSilentHours = normalizeSilentHours(silentHours, 'silentHours', issues);
  const devices = normalizeDevices(rawDevices, globalSilentHours, issues);
  const deviceIds = new Set(devices.map((device) => device.id));
  const messages = normalizeMessages(rawMessages, deviceIds, issues);
  const name = config.name === undefined ? DEFAULTS.platformName : cleanRequiredString(config.name, 'name', issues) || DEFAULTS.platformName;
  const maxQueueSize = boundedInteger(config.maxQueueSize, DEFAULTS.maxQueueSize, 1, 500, 'maxQueueSize', issues);
  const globalDelayMs = boundedInteger(config.globalDelayMs, DEFAULTS.globalDelayMs, 0, 60000, 'globalDelayMs', issues);

  const normalized: NormalizedPlatformConfig = {
    platform: 'LaMetricTime',
    name,
    debug,
    queueStrategy,
    maxQueueSize,
    duplicateStrategy,
    globalDelayMs,
    testSwitch,
    devices,
    messages,
  };
  return { config: normalized, issues };
}

// A malformed row only invalidates its parent, never a sibling row.
function validRows<T, R>(
  rows: readonly T[],
  label: string,
  issues: string[],
  normalize: (row: T, path: string, index: number) => R,
): R[] {
  if (!Array.isArray(rows)) {
    issues.push(`${label} must be an array`);
    return [];
  }
  const valid: R[] = [];
  rows.forEach((row, index) => {
    const path = `${label}[${index}]`;
    if (!isRecord(row)) {
      issues.push(`${path} must be an object`);
      return;
    }
    const before = issues.length;
    const value = normalize(row as T, path, index);
    if (issues.length === before) {
      valid.push(value);
    }
  });
  return valid;
}

function optionalBoolean(value: unknown, fallback: boolean, label: string, issues: string[]): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    issues.push(`${label} must be a boolean`);
    return fallback;
  }
  return value;
}

function optionalQueueStrategy(value: unknown, issues: string[]): 'sequential' {
  if (value === undefined) {
    return 'sequential';
  }
  if (value !== 'sequential') {
    issues.push('queueStrategy must be sequential');
  }
  return 'sequential';
}

function optionalDuplicateStrategy(value: unknown, issues: string[]): 'enqueue' | 'drop' | 'replace' {
  if (value === undefined) {
    return 'drop';
  }
  if (typeof value !== 'string' || !DUPLICATE_STRATEGIES.has(value)) {
    issues.push('duplicateStrategy must be enqueue, drop, or replace');
    return 'drop';
  }
  return value as 'enqueue' | 'drop' | 'replace';
}

function normalizeSilentHours(ranges: readonly SilentHoursConfig[], label: string, issues: string[]): readonly NormalizedSilentHoursConfig[] {
  return validRows(ranges, label, issues, (range, rangeLabel) => {
    const start = cleanTime(range.start, `${rangeLabel}.start`, issues);
    const end = cleanTime(range.end, `${rangeLabel}.end`, issues);
    const mode = range.mode ?? DEFAULTS.silentHoursMode;
    if (!SILENT_HOURS_MODES.has(mode)) {
      issues.push(`${rangeLabel}.mode must be criticalOnly or mute`);
    }
    if (start.minutes === end.minutes) {
      issues.push(`${rangeLabel}.start and ${rangeLabel}.end must be different`);
    }

    return {
      enabled: optionalBoolean(range.enabled, DEFAULTS.silentHoursEnabled, `${rangeLabel}.enabled`, issues),
      start: start.value,
      end: end.value,
      mode: SILENT_HOURS_MODES.has(mode) ? mode : DEFAULTS.silentHoursMode,
      startMinutes: start.minutes,
      endMinutes: end.minutes,
    };
  });
}

function normalizeDevices(
  devices: readonly LaMetricDeviceConfig[],
  globalSilentHours: readonly NormalizedSilentHoursConfig[],
  issues: string[],
): readonly NormalizedDeviceConfig[] {
  const ids = new Set<string>();
  return validRows(devices, 'devices', issues, (device, label): NormalizedDeviceConfig => {
    const before = issues.length;
    const id = cleanId(device.id, `${label}.id`, issues);
    if (ids.has(id)) {
      issues.push(`${label}.id must be unique`);
    }

    const protocol = device.protocol === 'https' ? 'https' : 'http';
    if (device.protocol !== undefined && device.protocol !== 'http' && device.protocol !== 'https') {
      issues.push(`${label}.protocol must be http or https`);
    }

    const host = cleanRequiredString(device.host, `${label}.host`, issues);
    if (host) {
      try {
        assertSafeHost(host);
      } catch (error) {
        issues.push(`${label}.${(error as Error).message}`);
      }
    }

    const apiKey = cleanRequiredString(device.apiKey, `${label}.apiKey`, issues);

    const normalized: NormalizedDeviceConfig = {
      id,
      name: cleanRequiredString(device.name, `${label}.name`, issues),
      host,
      protocol,
      port: boundedInteger(device.port, DEFAULT_PORT_BY_PROTOCOL[protocol], 1, 65535, `${label}.port`, issues),
      apiKey,
      timeoutMs: boundedInteger(device.timeoutMs, DEFAULTS.timeoutMs, 250, 60000, `${label}.timeoutMs`, issues),
      retryCount: boundedInteger(device.retryCount, DEFAULTS.retryCount, 0, 5, `${label}.retryCount`, issues),
      retryBackoffMs: boundedInteger(device.retryBackoffMs, DEFAULTS.retryBackoffMs, 0, 30000, `${label}.retryBackoffMs`, issues),
      connectionTestSwitch: optionalBoolean(device.connectionTestSwitch, DEFAULTS.connectionTestSwitch, `${label}.connectionTestSwitch`, issues),
      displaySwitch: optionalBoolean(device.displaySwitch, DEFAULTS.displaySwitch, `${label}.displaySwitch`, issues),
      silentHours:
        device.silentHours === undefined
          ? globalSilentHours
          : normalizeSilentHours(device.silentHours, `${label}.silentHours`, issues),
    };
    if (issues.length === before) {
      ids.add(id);
    }
    return normalized;
  });
}

function normalizeMessages(
  messages: readonly LaMetricMessageConfig[],
  deviceIds: ReadonlySet<string>,
  issues: string[],
): readonly NormalizedMessageConfig[] {
  const ids = new Set<string>();
  return validRows(messages, 'messages', issues, (message, label): NormalizedMessageConfig => {
    const before = issues.length;
    const id = cleanId(message.id, `${label}.id`, issues);
    if (ids.has(id)) {
      issues.push(`${label}.id must be unique`);
    }

    const targetDeviceIds = Array.isArray(message.deviceIds) ? [...message.deviceIds] : [];
    if (targetDeviceIds.length === 0) {
      issues.push(`${label}.deviceIds must reference at least one device`);
    }
    targetDeviceIds.forEach((deviceId, index) => {
      if (!deviceIds.has(deviceId)) {
        issues.push(`${label}.deviceIds[${index}] references an unknown device`);
      }
    });
    if (message.value !== undefined && typeof message.value !== 'string') {
      issues.push(`${label}.value must be a string`);
    }

    const priority = message.priority ?? DEFAULTS.priority;
    if (!PRIORITIES.has(priority)) {
      issues.push(`${label}.priority must be info, warning, or critical`);
    }

    const iconType = message.iconType ?? DEFAULTS.iconType;
    if (!ICON_TYPES.has(iconType)) {
      issues.push(`${label}.iconType must be none, info, or alert`);
    }

    const sound = normalizeSound(message.sound, `${label}.sound`, issues);

    const normalized: Omit<NormalizedMessageConfig, 'sound'> & { sound?: NonNullable<NormalizedMessageConfig['sound']> } = {
      id,
      name: cleanRequiredString(message.name, `${label}.name`, issues),
      deviceIds: targetDeviceIds,
      exposeSwitch: optionalBoolean(message.exposeSwitch, true, `${label}.exposeSwitch`, issues),
      autoResetMs: boundedInteger(message.autoResetMs, DEFAULTS.autoResetMs, 100, 60000, `${label}.autoResetMs`, issues),
      cooldownMs: boundedInteger(message.cooldownMs, DEFAULTS.cooldownMs, 0, 86400000, `${label}.cooldownMs`, issues),
      priority,
      iconType,
      cycles: boundedInteger(message.cycles, DEFAULTS.cycles, 1, 100, `${label}.cycles`, issues),
      frames: normalizeFrames(message.frames, `${label}.frames`, issues),
      value: message.value ?? DEFAULTS.value,
    };
    if (sound) {
      normalized.sound = sound;
    }
    if (issues.length === before) {
      ids.add(id);
    }
    return normalized;
  });
}

function normalizeFrames(frames: readonly MessageFrameConfig[], label: string, issues: string[]): readonly Required<MessageFrameConfig>[] {
  if (!Array.isArray(frames) || frames.length === 0) {
    issues.push(`${label} must contain at least one frame`);
    return [];
  }

  return validRows(frames, label, issues, (frame, path, index) => {
    const text = typeof frame.text === 'string' ? normalizeLaMetricText(frame.text) : '';
    if (text.length === 0) {
      issues.push(`${path}.text is required`);
    }
    const icon = frame.icon ?? '';
    if (typeof icon !== 'string' || (icon && !validateIcon(icon))) {
      issues.push(`${path}.icon must be a LaMetric i/a icon id or a small PNG data URI`);
    }
    return {
      text,
      icon,
      order: boundedInteger(frame.order, index, 0, 999, `${path}.order`, issues),
    };
  }).sort((left, right) => left.order - right.order);
}

function normalizeSound(sound: LaMetricMessageConfig['sound'], label: string, issues: string[]) {
  if (sound === undefined) {
    return undefined;
  }
  if (typeof sound !== 'object' || sound === null || Array.isArray(sound)) {
    issues.push(`${label} must be an object`);
    return undefined;
  }
  if (!optionalBoolean(sound.enabled, false, `${label}.enabled`, issues)) {
    return undefined;
  }
  const category = sound.category ?? 'notifications';
  if (!SOUND_CATEGORIES.has(category)) {
    issues.push(`${label}.category must be notifications or alarms`);
  }
  const id = cleanRequiredString(sound.id, `${label}.id`, issues);
  return {
    enabled: true,
    category,
    id,
    repeat: boundedInteger(sound.repeat, DEFAULTS.soundRepeat, 0, 20, `${label}.repeat`, issues),
  };
}

function cleanId(value: string | undefined, label: string, issues: string[]): string {
  const id = cleanRequiredString(value, label, issues);
  if (!ID_PATTERN.test(id)) {
    issues.push(`${label} must be 1-64 characters and contain only letters, numbers, underscore, or dash`);
  }
  return id;
}

function cleanRequiredString(value: string | undefined, label: string, issues: string[]): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (normalized.length === 0) {
    issues.push(`${label} is required`);
  }
  return normalized;
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
  issues: string[],
): number {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < min || candidate > max) {
    issues.push(`${label} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  return candidate;
}

function cleanTime(value: string | undefined, label: string, issues: string[]): { value: string; minutes: number } {
  const normalized = cleanRequiredString(value, label, issues);
  const match = TIME_PATTERN.exec(normalized);
  if (!match) {
    issues.push(`${label} must use HH:mm 24-hour format`);
    return { value: normalized, minutes: 0 };
  }
  return { value: normalized, minutes: Number(match[1]) * 60 + Number(match[2]) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
