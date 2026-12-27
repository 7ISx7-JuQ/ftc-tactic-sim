// SETTINGS 탭 값 + 설정 자동 보관 (명세서 3.8 SETTINGS 탭 / "설정 자동 보관", 09-8b): React / DOM 비의존
// - SETTINGS는 바꾸는 즉시 적용 (APPLY 없음). 입력 출처는 보관하지 않는다 (앱을 켤 때마다 AUTO).
// - localStorage 키 하나에 버전 + JSON. 없음 / 버전 다름 / JSON 손상 → 전부 기본값, 항목별로 형식이 틀리면 그 항목만 기본값.
// - 마지막으로 적용한 로봇 프로필 / 시나리오도 함께 보관. 없는 항목은 기본값으로 채우고, 형식이 다르거나 검증에 실패하면 버림.
// - 경기 기록은 보관하지 않는다 (새로고침 = 경기 폐기).

import { CONTROL_BUTTONS, DEFAULT_DRIVE_MODE, DEFAULT_GAMEPAD_MAPPING, DEFAULT_GAMEPAD_MAPPINGS, DEVICE_ASSIGNMENT, MAX_GAMEPAD_BUTTON_INDEX } from '../input/inputConfig';
import type { ControlButton, DeviceAssignment, DriveMode, GamepadMapping, GamepadMappings, RobotId } from '../input/inputConfig';
import { DEFAULT_RENDER_OPTIONS } from '../renderer/renderOptions';
import type { RenderOptions } from '../renderer/renderOptions';
import type { ViewMode } from '../renderer/viewTransform';
import { DEFAULT_LANGUAGE, toLanguage } from './i18n';
import type { Language } from './i18n';
import { DEFAULT_LENGTH_UNIT, toLengthUnit } from './units';
import type { LengthUnit } from './units';
import { tabIssues } from './configDraft';
import { robotProfileIssues } from './robotForm';
import { upgradeRobotProfileData } from './presetFile';
import type { DraftValues } from './configDraft';

export const SETTINGS_STORAGE_KEY = 'ftc-tactic-sim/settings';
export const SETTINGS_VERSION = 1;

export interface UiSettings {
  language: Language;
  lengthUnit: LengthUnit;
  defaultView: ViewMode;                   // 새 경기의 경기 중 보기 (경기 전 화면은 항상 관중석)
  renderOptions: RenderOptions;
  devices: DeviceAssignment;               // 장치 → 로봇 배정 (18-2, 키보드 없음 = 09-8b 키보드 주행 끔을 대신함)
  gamepadMappings: GamepadMappings;        // 게임패드 슬롯별 버튼 / 스틱 매핑 (18-3)
  driveModes: Record<RobotId, DriveMode>;  // 09-8 확정: 조작 모드도 보관 (드라이버 개인 설정)
  smoothMotion: boolean;                   // 부드러운 움직임: 진행 중 프레임 보간 (17-1a, 화면이 최대 20 ms 늦음 — 17-1b에서 기본 켜짐)
}

export const DEFAULT_SETTINGS: Readonly<UiSettings> = {
  language: DEFAULT_LANGUAGE,
  lengthUnit: DEFAULT_LENGTH_UNIT,
  defaultView: 'DRIVER',
  renderOptions: { ...DEFAULT_RENDER_OPTIONS },
  devices: DEVICE_ASSIGNMENT,
  gamepadMappings: DEFAULT_GAMEPAD_MAPPINGS,
  driveModes: { robot1: DEFAULT_DRIVE_MODE, robot2: DEFAULT_DRIVE_MODE },
  smoothMotion: true,
};

export interface StoredConfig {
  settings: UiSettings;
  applied: DraftValues | null; // 마지막으로 적용한 로봇 / 시나리오 (없거나 무효면 null → 기본값)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const toView = (v: unknown): ViewMode => (v === 'AUDIENCE' ? 'AUDIENCE' : 'DRIVER');
const toMode = (v: unknown): DriveMode => (v === 'ROBOT' ? 'ROBOT' : v === 'FIELD' ? 'FIELD' : DEFAULT_DRIVE_MODE);
const toBool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
const toTarget = (v: unknown, fallback: RobotId | null): RobotId | null => (v === 'robot1' || v === 'robot2' || v === null ? v : fallback);

/** 쐐기 버튼이 없는 이전 설정 (24-3 전)에 줄 버튼: RB → LB → 남은 가장 낮은 인덱스 (이미 쓰는 버튼은 건드리지 않음) */
function freeWedgeButton(used: readonly number[]): number {
  const order = [DEFAULT_GAMEPAD_MAPPING.buttons.wedge, 4, ...Array.from({ length: MAX_GAMEPAD_BUTTON_INDEX + 1 }, (_, i) => i)];
  return order.find(i => !used.includes(i))!;
}

/**
 * 게임패드 매핑 한 슬롯 (18-3): 버튼별로 틀린 인덱스는 그 버튼만 기본값, 그래도 겹치면 버튼 전체 기본값, 스틱 좌우 바꾸기는 불리언.
 * 쐐기 버튼 항목이 없으면(24-3 전에 보관한 설정) 나머지 4개를 지키고 쐐기만 빈 버튼으로 채운다
 */
function toMapping(raw: unknown): GamepadMapping {
  const r = isRecord(raw) ? raw : {};
  const b = isRecord(r.buttons) ? r.buttons : {};
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_GAMEPAD_BUTTON_INDEX;
  const buttons = Object.fromEntries(CONTROL_BUTTONS.map(k => [k, valid(b[k]) ? b[k] : DEFAULT_GAMEPAD_MAPPING.buttons[k]])) as Record<ControlButton, number>;
  if (b.wedge === undefined) buttons.wedge = freeWedgeButton(CONTROL_BUTTONS.filter(k => k !== 'wedge').map(k => buttons[k]));
  const distinct = new Set(Object.values(buttons)).size === CONTROL_BUTTONS.length;
  return { buttons: distinct ? buttons : DEFAULT_GAMEPAD_MAPPING.buttons, swapSticks: toBool(r.swapSticks, DEFAULT_GAMEPAD_MAPPING.swapSticks) };
}

/**
 * 장치 배정 (18-2): 장치별로 R1 / R2 / 없음(null), 틀린 값은 그 장치만 기본값.
 * 18-2 이전에 보관한 설정(devices 없음)은 키보드 토글을 옮긴다 — keyboardEnabled: false = 키보드 배정 없음
 */
function toDevices(raw: Record<string, unknown>): DeviceAssignment {
  const d = isRecord(raw.devices) ? raw.devices : null;
  const pads = d && isRecord(d.gamepads) ? d.gamepads : {};
  const legacyKeyboard = raw.keyboardEnabled === false ? null : DEVICE_ASSIGNMENT.keyboard;
  return {
    gamepads: { 0: toTarget(pads[0], DEVICE_ASSIGNMENT.gamepads[0]), 1: toTarget(pads[1], DEVICE_ASSIGNMENT.gamepads[1]) },
    keyboard: d ? toTarget(d.keyboard, DEVICE_ASSIGNMENT.keyboard) : legacyKeyboard,
  };
}

/** 저장된 값 → 설정 (항목별로 형식이 틀리면 그 항목만 기본값) */
export function sanitizeSettings(raw: unknown): UiSettings {
  const r = isRecord(raw) ? raw : {};
  const opts = isRecord(r.renderOptions) ? r.renderOptions : {};
  const modes = isRecord(r.driveModes) ? r.driveModes : {};
  const renderOptions = Object.fromEntries(
    (Object.keys(DEFAULT_RENDER_OPTIONS) as (keyof RenderOptions)[]).map(k => [k, toBool(opts[k], DEFAULT_RENDER_OPTIONS[k])]),
  ) as unknown as RenderOptions;
  return {
    language: toLanguage(r.language),
    lengthUnit: toLengthUnit(r.lengthUnit),
    defaultView: toView(r.defaultView),
    renderOptions,
    devices: toDevices(r),
    gamepadMappings: { 0: toMapping(isRecord(r.gamepadMappings) ? r.gamepadMappings[0] : null), 1: toMapping(isRecord(r.gamepadMappings) ? r.gamepadMappings[1] : null) },
    driveModes: { robot1: toMode(modes.robot1), robot2: toMode(modes.robot2) },
    smoothMotion: toBool(r.smoothMotion, DEFAULT_SETTINGS.smoothMotion),
  };
}

/**
 * 저장값을 기본값 모양에 맞춤: 기본값에 있는 키가 저장값에 없으면 기본값으로 채우고(나중에 항목이 늘어도 저장한 로봇이 사라지지 않음),
 * 있는데 종류가 다르면(숫자는 유한값만, 배열은 배열, 객체는 재귀) 전체를 버림(null). 기본값에 없는 키는 버림.
 */
export function mergeWithDefaults<T>(value: unknown, template: T): T | null {
  if (Array.isArray(template)) return Array.isArray(value) ? (value as T) : null;
  if (isRecord(template)) {
    if (!isRecord(value)) return null;
    const out: Record<string, unknown> = {};
    for (const [k, def] of Object.entries(template)) {
      if (value[k] === undefined) {
        out[k] = def;
        continue;
      }
      const merged = mergeWithDefaults(value[k], def);
      if (merged === null) return null;
      out[k] = merged;
    }
    return out as T;
  }
  if (typeof template === 'number') return typeof value === 'number' && Number.isFinite(value) ? (value as T) : null;
  return typeof value === typeof template ? (value as T) : null;
}

/**
 * 저장된 로봇 프로필 / 시나리오: 로봇은 기본 프로필 모양에 맞춘 뒤 값 범위 검사(robotProfileIssues) 통과, 시나리오는 진영 유효 +
 * 시나리오 · 배치 검증 통과일 때만. 하나라도 실패하면 전체 null (기본값 사용). 09-8b 형식(RobotConfig 직접)은 기본값이 됨
 */
export function sanitizeApplied(raw: unknown, defaults: DraftValues): DraftValues | null {
  if (!isRecord(raw)) return null;
  // 11-2: v2.0.0 새 로봇 항목이 없으면 기본값이 아니라 이전 형식 변환으로 채움 (NECTAR 슈터 = 주 슈터 복사, 명세서 3.8 · 3.9)
  const robot1 = mergeWithDefaults(upgradeRobotProfileData(raw.robot1), defaults.robot1);
  const robot2 = mergeWithDefaults(upgradeRobotProfileData(raw.robot2), defaults.robot2);
  const { scenario } = raw;
  if (!robot1 || !robot2) return null;
  if (!isRecord(scenario) || (scenario.allianceColor !== 'RED' && scenario.allianceColor !== 'BLUE')) return null;
  // 슬롯 id는 항상 고정 (엔진도 슬롯으로 강제)
  const values = {
    robot1: { ...robot1, config: { ...robot1.config, id: 'robot1' } },
    robot2: { ...robot2, config: { ...robot2.config, id: 'robot2' } },
    scenario,
  } as unknown as DraftValues;
  try {
    const ok = robotProfileIssues(values.robot1).length === 0 && robotProfileIssues(values.robot2).length === 0 && tabIssues(values, 'scenario').length === 0;
    return ok ? values : null;
  } catch {
    return null; // 시나리오 안 선택 항목의 형식이 틀려 검증 자체가 실패
  }
}

/** 저장 문자열 → 설정 + 적용 값. 없음 / JSON 손상 / 버전 다름 → 기본값 */
export function parseStoredConfig(text: string | null, defaults: DraftValues): StoredConfig {
  const fallback: StoredConfig = { settings: sanitizeSettings(null), applied: null };
  if (!text) return fallback;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return fallback;
  }
  if (!isRecord(data) || data.version !== SETTINGS_VERSION) return fallback;
  return { settings: sanitizeSettings(data.settings), applied: sanitizeApplied(data.applied, defaults) };
}

export function serializeStoredConfig(config: StoredConfig): string {
  return JSON.stringify({ version: SETTINGS_VERSION, settings: config.settings, applied: config.applied });
}

/** 저장소 (브라우저: localStorage, 테스트: 메모리). 쓸 수 없으면 null */
export type SettingsStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function browserSettingsStorage(): SettingsStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // 보안 정책 등으로 접근 불가
  }
}

/** 불러오기 (저장소 오류는 기본값) */
export function loadStoredConfig(storage: SettingsStorage | null, defaults: DraftValues): StoredConfig {
  try {
    return parseStoredConfig(storage?.getItem(SETTINGS_STORAGE_KEY) ?? null, defaults);
  } catch {
    return parseStoredConfig(null, defaults);
  }
}

/** 저장 (용량 초과 / 비공개 모드 등 오류는 무시 — 다음 실행은 기본값). 성공하면 true */
export function saveStoredConfig(storage: SettingsStorage | null, config: StoredConfig): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SETTINGS_STORAGE_KEY, serializeStoredConfig(config));
    return true;
  } catch {
    return false;
  }
}

/** 키보드 조작표용 키 이름 (event.code → 화면 글자): KeyW → W, ArrowLeft → ←, Comma → , 등 */
export function keyCodeLabel(code: string): string {
  const named: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Comma: ',', Period: '.', Slash: '/', Space: 'Space' };
  if (named[code]) return named[code];
  const m = /^(?:Key|Digit)(.+)$/.exec(code);
  return m ? m[1] : code;
}
