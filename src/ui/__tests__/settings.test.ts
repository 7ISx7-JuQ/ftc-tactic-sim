// SETTINGS 값 / 설정 자동 보관 (명세서 3.8 SETTINGS 탭, 09-8b)
import { describe, expect, it } from 'vitest';
import { DEFAULT_DRAFT_VALUES } from '../../app/defaultSetup';
import { DEFAULT_GAMEPAD_MAPPING } from '../../input/inputConfig';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  SETTINGS_VERSION,
  keyCodeLabel,
  loadStoredConfig,
  parseStoredConfig,
  mergeWithDefaults,
  sanitizeSettings,
  saveStoredConfig,
  serializeStoredConfig,
} from '../settings';
import type { SettingsStorage, UiSettings } from '../settings';

const memory = () => {
  const data = new Map<string, string>();
  const storage: SettingsStorage = {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: k => void data.delete(k),
  };
  return { storage, data };
};
const custom: UiSettings = {
  language: 'ko',
  lengthUnit: 'cm',
  defaultView: 'AUDIENCE',
  renderOptions: { aimGuide: true, muzzleMark: true, intakeProgress: false, hitProbability: true, flightTrail: false, flightResult: true, robotPath: true },
  devices: { gamepads: { 0: 'robot2', 1: null }, keyboard: null },
  gamepadMappings: { 0: { buttons: { intake: 4, shoot: 5, lift: 2, drop: 3, wedge: 6 }, swapSticks: true }, 1: DEFAULT_GAMEPAD_MAPPING },
  driveModes: { robot1: 'ROBOT', robot2: 'FIELD' },
  smoothMotion: false,
};
const defaults = DEFAULT_DRAFT_VALUES;

describe('SETTINGS / 자동 보관 (09-8b)', () => {
  it('A. 기본값: 영어, in, 드라이버 시점, 표시 옵션 모두 꺼짐, 장치 배정 = 패드 0 → R1 · 패드 1 / 키보드 → R2, 필드 기준, 부드러운 움직임 켜짐(17-1b)', () => {
    expect(DEFAULT_SETTINGS).toEqual({
      language: 'en',
      lengthUnit: 'in',
      defaultView: 'DRIVER',
      renderOptions: { aimGuide: false, muzzleMark: false, intakeProgress: false, hitProbability: false, flightTrail: false, flightResult: false, robotPath: false },
      devices: { gamepads: { 0: 'robot1', 1: 'robot2' }, keyboard: 'robot2' },
      gamepadMappings: { 0: DEFAULT_GAMEPAD_MAPPING, 1: DEFAULT_GAMEPAD_MAPPING },
      driveModes: { robot1: 'FIELD', robot2: 'FIELD' },
      smoothMotion: true,
    });
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it('B. 저장 → 복원 왕복 (설정 + 적용한 로봇 / 시나리오), 입력 출처는 보관하지 않음', () => {
    const applied = {
      ...defaults,
      robot1: { teamNumber: '19049', teamName: 'Bumblebees', config: { ...defaults.robot1.config, maxSpeed: 72 }, ballistics: { ...defaults.robot1.ballistics, shooterPitch: 1 } },
      scenario: { allianceColor: 'BLUE' as const, flowerPiecesCount: [4, 3, 2, 1] as [number, number, number, number] },
    };
    const text = serializeStoredConfig({ settings: custom, applied });
    const back = parseStoredConfig(text, defaults);
    expect(back.settings).toEqual(custom);
    expect(back.applied).toEqual(applied);
    expect(JSON.parse(text).version).toBe(SETTINGS_VERSION);
    expect(text.includes('AUTO') || text.includes('LIVE')).toBe(false);
  });

  it('C. 없음 / JSON 손상 / 버전 다름 → 전부 기본값, 항목별 형식 오류 → 그 항목만 기본값', () => {
    for (const text of [null, '', '{not json', JSON.stringify({ version: 999, settings: custom }), JSON.stringify([1, 2])]) {
      const r = parseStoredConfig(text, defaults);
      expect(r.settings).toEqual(DEFAULT_SETTINGS);
      expect(r.applied).toBeNull();
    }
    const partial = parseStoredConfig(
      JSON.stringify({ version: SETTINGS_VERSION, settings: { ...custom, language: 'fr', defaultView: 'SIDE', renderOptions: { aimGuide: 'yes', flightTrail: true }, driveModes: { robot1: 'X' } } }),
      defaults,
    );
    expect(partial.settings.language).toBe('en');
    expect(partial.settings.defaultView).toBe('DRIVER');
    expect(partial.settings.lengthUnit).toBe('cm');
    expect(partial.settings.renderOptions).toEqual({ ...DEFAULT_SETTINGS.renderOptions, flightTrail: true });
    expect(partial.settings.renderOptions.robotPath).toBe(false); // 16-3 이전에 저장한 설정 = 새 옵션은 기본값 (SETTINGS_VERSION 그대로)
    // 13-6 이전(조준선에 사출구 포함) 설정: 조준선을 켜 두었어도 새 사출구 옵션은 기본값(꺼짐)
    const before136 = parseStoredConfig(JSON.stringify({ version: SETTINGS_VERSION, settings: { ...custom, renderOptions: { ...DEFAULT_SETTINGS.renderOptions, aimGuide: true, muzzleMark: undefined } } }), defaults);
    expect(before136.settings.renderOptions).toEqual({ ...DEFAULT_SETTINGS.renderOptions, aimGuide: true, muzzleMark: false });
    expect(partial.settings.driveModes).toEqual({ robot1: 'FIELD', robot2: 'FIELD' });
    expect(partial.settings.devices).toEqual(custom.devices);
    // 18-2: 장치별 틀린 값은 그 장치만 기본값, 18-2 이전 설정(devices 없음)은 키보드 토글을 옮김 (끔 = 키보드 배정 없음)
    const devicesOf = (extra: object) => parseStoredConfig(JSON.stringify({ version: SETTINGS_VERSION, settings: { ...custom, devices: undefined, ...extra } }), defaults).settings.devices;
    expect(devicesOf({ devices: { gamepads: { 0: 'robot3', 1: null }, keyboard: 'robot1' } })).toEqual({ gamepads: { 0: 'robot1', 1: null }, keyboard: 'robot1' });
    expect(devicesOf({ keyboardEnabled: false })).toEqual({ gamepads: { 0: 'robot1', 1: 'robot2' }, keyboard: null });
    expect(devicesOf({ keyboardEnabled: true })).toEqual(DEFAULT_SETTINGS.devices);
    expect(devicesOf({})).toEqual(DEFAULT_SETTINGS.devices);
    expect(devicesOf({ devices: 'pads', keyboardEnabled: false })).toEqual({ gamepads: { 0: 'robot1', 1: 'robot2' }, keyboard: null });
    // 18-3: 매핑은 슬롯별, 버튼별 틀린 값만 기본값 / 그래서 겹치면 버튼 전체 기본값, 없으면 기본 매핑
    const mappingsOf = (gamepadMappings: unknown) => parseStoredConfig(JSON.stringify({ version: SETTINGS_VERSION, settings: { ...custom, gamepadMappings } }), defaults).settings.gamepadMappings;
    expect(mappingsOf(undefined)).toEqual(DEFAULT_SETTINGS.gamepadMappings);
    expect(mappingsOf({ 0: { buttons: { intake: 4, shoot: 5, lift: 2, drop: 'x' }, swapSticks: 'yes' } })[0]).toEqual({ buttons: { intake: 4, shoot: 5, lift: 2, drop: 1, wedge: 0 }, swapSticks: false });
    expect(mappingsOf({ 0: { buttons: { intake: 4, shoot: 5, lift: 1, drop: 99 } } })[0].buttons).toEqual(DEFAULT_GAMEPAD_MAPPING.buttons); // 99 → 기본 1 = 리프트와 겹침
    expect(mappingsOf({ 1: { buttons: { intake: 7, shoot: 6, lift: 1, drop: 0 }, swapSticks: true } })).toEqual({ 0: DEFAULT_GAMEPAD_MAPPING, 1: { buttons: { intake: 7, shoot: 6, lift: 1, drop: 0, wedge: 5 }, swapSticks: true } });
    // 24-3: 쐐기 버튼이 없는 이전 설정은 나머지 4개를 지키고 쐐기만 RB → LB → 남은 가장 낮은 인덱스
    const wedgeOf = (buttons: object) => mappingsOf({ 0: { buttons } })[0].buttons;
    expect(wedgeOf({ intake: 6, shoot: 7, lift: 0, drop: 1 })).toEqual(DEFAULT_GAMEPAD_MAPPING.buttons);
    expect(wedgeOf({ intake: 5, shoot: 7, lift: 0, drop: 1 })).toEqual({ intake: 5, shoot: 7, lift: 0, drop: 1, wedge: 4 });
    expect(wedgeOf({ intake: 5, shoot: 4, lift: 0, drop: 1 })).toEqual({ intake: 5, shoot: 4, lift: 0, drop: 1, wedge: 2 });
    // 항목이 있으면 다른 버튼과 같은 규칙: 틀린 값 = 기본 RB, 겹치면 버튼 전체 기본값
    expect(wedgeOf({ intake: 4, shoot: 7, lift: 0, drop: 1, wedge: 'x' })).toEqual({ intake: 4, shoot: 7, lift: 0, drop: 1, wedge: 5 });
    expect(wedgeOf({ intake: 4, shoot: 7, lift: 0, drop: 1, wedge: 4 })).toEqual(DEFAULT_GAMEPAD_MAPPING.buttons);
    expect(partial.settings.smoothMotion).toBe(false); // 저장한 값(끔) 유지
    // 17-1a: 이전에 저장한 설정(항목 없음) / 형식 오류 → 부드러운 움직임만 기본값(켜짐, 17-1b), 다른 항목은 보존 (SETTINGS_VERSION 그대로)
    const older: Partial<UiSettings> = { ...custom };
    delete older.smoothMotion;
    const restored = parseStoredConfig(JSON.stringify({ version: SETTINGS_VERSION, settings: older }), defaults).settings;
    expect(restored).toEqual({ ...custom, smoothMotion: true });
    expect(parseStoredConfig(JSON.stringify({ version: SETTINGS_VERSION, settings: { ...custom, smoothMotion: 'on' } }), defaults).settings).toEqual({ ...custom, smoothMotion: true });
  });

  it('D. 적용 값 검사: 없는 항목은 기본값으로 채우고, 종류가 다르거나 범위 / 시나리오 검증 실패면 버림 (기본값 사용)', () => {
    const wrap = (applied: unknown) => JSON.stringify({ version: SETTINGS_VERSION, settings: custom, applied });
    const cfg = (patch: Record<string, unknown>) => ({ ...defaults.robot1, config: { ...defaults.robot1.config, ...patch } });
    expect(parseStoredConfig(wrap({ ...defaults, robot1: cfg({ maxSpeed: 'fast' }) }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, robot2: { ...defaults.robot2, config: { ...defaults.robot2.config, intakeZones: null } } }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, robot1: cfg({ width: Number.NaN }) }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, robot1: cfg({ width: 30 }) }), defaults).applied).toBeNull(); // 범위 밖 (6 ~ 18 in)
    expect(parseStoredConfig(wrap({ ...defaults, robot1: { ...defaults.robot1, teamNumber: '12345678' } }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, scenario: { allianceColor: 'GREEN' } }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, scenario: { allianceColor: 'RED', flowerPiecesCount: [9, 4, 4, 4] } }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap({ ...defaults, scenario: { allianceColor: 'RED', r1Spawn: { x: 50, y: 72, heading: 0 } } }), defaults).applied).toBeNull(); // HIVE 기둥과 겹침
    expect(parseStoredConfig(wrap({ ...defaults, scenario: { allianceColor: 'RED', gardenPiecesCount: 'many' } }), defaults).applied).toBeNull();
    expect(parseStoredConfig(wrap(defaults), defaults).applied).toEqual(defaults);
    // 없는 항목 채우기: 팀명이 없던 저장값 → 기본값(빈 팀명)으로 채우고 나머지 유지, 슬롯 id 강제
    const noName = { robot1: { teamNumber: '19049', config: { ...defaults.robot1.config, maxSpeed: 80, id: 'robot2' } }, robot2: defaults.robot2, scenario: defaults.scenario };
    const filled = parseStoredConfig(wrap(noName), defaults).applied;
    expect(filled?.robot1).toEqual({ teamNumber: '19049', teamName: '', config: { ...defaults.robot1.config, maxSpeed: 80 }, ballistics: defaults.robot1.ballistics }); // 09-9a 저장값(탄도 없음)도 유지
    // 09-8b 형식 (RobotConfig를 프로필 없이 저장) → 기본 프로필
    expect(parseStoredConfig(wrap({ robot1: defaults.robot1.config, robot2: defaults.robot2.config, scenario: defaults.scenario }), defaults).applied).toEqual(defaults);
    // 모양 맞추기
    expect(mergeWithDefaults({ a: 1, b: [1], c: { d: 'x' }, extra: 5 }, { a: 2, b: [] as number[], c: { d: 'y', e: 3 } })).toEqual({ a: 1, b: [1], c: { d: 'x', e: 3 } });
    expect(mergeWithDefaults({ a: 1, b: {} }, { a: 2, b: [] as number[] })).toBeNull();
    expect(mergeWithDefaults({ a: Infinity }, { a: 1 })).toBeNull();
    expect(mergeWithDefaults('x', { a: 1 })).toBeNull();
  });

  it('G. (11-2) v2.0.0 이전에 보관한 로봇: 새 항목은 v1 동작 값, NECTAR 슈터 = 보관된 주 슈터 복사 (SETTINGS_VERSION 유지)', () => {
    expect(SETTINGS_VERSION).toBe(1);
    const wrap = (applied: unknown) => JSON.stringify({ version: SETTINGS_VERSION, settings: custom, applied });
    const omit = (o: object, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
    const oldConfig = omit(defaults.robot1.config, ['shooterSetup', 'nectarShooter', 'flowerDropZones', 'liftMaxSpeed', 'wedgeZones', 'wedgeDeployDelay']);
    const oldBallistics = omit(defaults.robot1.ballistics, ['shooterLateralOffset', 'nectarShooter']);
    const stored = { ...defaults.robot1, config: { ...oldConfig, shooterDelay: 400, turretType: 'TURRET', turretRange: [-1, 1] }, ballistics: { ...oldBallistics, dz: 41 } };
    const back = parseStoredConfig(wrap({ ...defaults, robot1: stored }), defaults).applied;
    expect(back?.robot1.config).toEqual({
      ...defaults.robot1.config,
      shooterDelay: 400,
      turretType: 'TURRET',
      turretRange: [-1, 1],
      nectarShooter: { ...defaults.robot1.config.nectarShooter, shooterDelay: 400, turretType: 'TURRET', turretRange: [-1, 1] },
    });
    expect(back?.robot1.ballistics).toEqual({ ...defaults.robot1.ballistics, dz: 41, nectarShooter: { ...defaults.robot1.ballistics.nectarShooter, dz: 41 } });
    // 24-1 전에 보관한 로봇: 쐐기 없음 / 500 ms로 채우고 나머지는 그대로
    const beforeWedge = { ...stored, config: omit({ ...defaults.robot1.config, maxSpeed: 48 }, ['wedgeZones', 'wedgeDeployDelay']), ballistics: defaults.robot1.ballistics };
    expect(parseStoredConfig(wrap({ ...defaults, robot1: beforeWedge }), defaults).applied?.robot1.config).toEqual({ ...defaults.robot1.config, maxSpeed: 48, wedgeZones: [], wedgeDeployDelay: 500 });
    // v2.0.0 항목이 있는 보관값은 그대로
    const v2 = { ...defaults.robot1, config: { ...defaults.robot1.config, shooterSetup: 'POLLEN_ONLY', liftMaxSpeed: 15 } };
    expect(parseStoredConfig(wrap({ ...defaults, robot1: v2 }), defaults).applied?.robot1).toEqual(v2);
  });

  it('E. 저장소: 메모리 저장 / 불러오기, 저장소 없음 / 오류는 기본값 · 저장 실패(false)', () => {
    const { storage, data } = memory();
    expect(saveStoredConfig(storage, { settings: custom, applied: null })).toBe(true);
    expect(data.has(SETTINGS_STORAGE_KEY)).toBe(true);
    expect(loadStoredConfig(storage, defaults).settings).toEqual(custom);
    expect(loadStoredConfig(null, defaults).settings).toEqual(DEFAULT_SETTINGS);
    expect(saveStoredConfig(null, { settings: custom, applied: null })).toBe(false);
    const broken: SettingsStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {},
    };
    expect(loadStoredConfig(broken, defaults).settings).toEqual(DEFAULT_SETTINGS);
    expect(saveStoredConfig(broken, { settings: custom, applied: null })).toBe(false);
  });

  it('F. 키보드 조작표 키 이름', () => {
    expect(['KeyW', 'ArrowLeft', 'ArrowRight', 'Comma', 'Period', 'Slash', 'KeyM', 'Space', 'Digit1', 'Enter'].map(keyCodeLabel)).toEqual(['W', '←', '→', ',', '.', '/', 'M', 'Space', '1', 'Enter']);
  });
});
