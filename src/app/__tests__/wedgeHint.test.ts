import { describe, expect, it } from 'vitest';
import { fixedRateShotJudge } from '../../core/ballistics';
import { FLOWER_CIRCLES, createIntakeZonePreset } from '../../core/collision';
import { SimulationEngine } from '../../core/simulationEngine';
import type { RobotDriveInput } from '../../core/simulationEngine';
import type { BumperZone, RobotConfig, RobotPose, ScenarioConfig } from '../../core/types';
import { WEDGE_HINT_TICKS, wedgeHint } from '../wedgeHint';

const ZONE: BumperZone = { side: 'FRONT', offset: 0, width: 6, depth: 4 };
const cfg = (id: 'robot1' | 'robot2', over: Partial<RobotConfig> = {}): RobotConfig => ({
  id, name: id, width: 18, length: 18, maxSpeed: 60, maxTurnRate: 4, maxLinearAccel: 120, maxAngularAccel: 10,
  intakeDelay: 100, canIntakeNectar: true, maxControlledPieces: 4, intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }, 1),
  shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0], flowerSetupDelay: 500, flowerDropDelay: 200,
  shooterSetup: 'SHARED', nectarShooter: { shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0] }, flowerDropZones: [], wedgeZones: [ZONE], wedgeDeployDelay: 500, liftMaxSpeed: 0, ...over,
});
const F2 = FLOWER_CIRCLES[1];
const AT_FLOWER: RobotPose = { x: F2.center.x, y: F2.center.y + F2.radius + 9.5, heading: -Math.PI / 2 };
const ON_FLOOR: RobotPose = { x: 30, y: 110, heading: 0 }; // 앞면 0.1 in 앞에 바닥 공 (floor)
const floor = (type: 'POLLEN' | 'NECTAR' = 'POLLEN', y = 110): Partial<ScenarioConfig> =>
  ({ r1Loadout: [], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 }, floorPieces: [{ type, x: type === 'POLLEN' ? 40.5 : 40.9, y }] });

/** press 틱에 쐐기 버튼, intakeFrom 틱부터 줍기를 누르며 n틱 진행 → 안내가 처음 / 마지막 뜬 틱과 종류 */
function run(over: Partial<RobotConfig>, pose: RobotPose, sc: Partial<ScenarioConfig>, press: number[], n = 80, intakeFrom = 1, start = 0) {
  const config = cfg('robot1', over);
  const e = new SimulationEngine(config, cfg('robot2'), fixedRateShotJudge(0), 'RED', { allianceColor: 'RED', r1Spawn: pose, r2Spawn: { x: 110, y: 100, heading: 0 }, r1Loadout: [], ...sc });
  const idle: RobotDriveInput = { targetVx: 0, targetVy: 0, targetOmega: 0, actionState: 'IDLE' };
  const hits: [number, string][] = [];
  for (let t = 1; t <= n; t++) {
    e.step({ ...idle, actionState: t >= intakeFrom ? 'INTAKING' : 'IDLE', wedgeToggle: press.includes(t) }, idle);
    const hint = wedgeHint(tick => e.getFrame(tick), t, start, 'r1', config);
    if (hint) hits.push([t, hint]);
  }
  return { kinds: [...new Set(hits.map(h => h[1]))], first: hits[0]?.[0] ?? null };
}
const NONE = { kinds: [], first: null };

describe('쐐기 안내 (24-5, 명세서 3.8)', () => {
  it('접힘 + FLOWER: 줍기를 25틱 이어 누르면 "펴기" 안내, 쐐기 구역만 걸쳐도 안내', () => {
    expect(WEDGE_HINT_TICKS).toBe(25);
    expect(run({}, AT_FLOWER, {}, [])).toEqual({ kinds: ['OPEN_WEDGE'], first: 25 });
    expect(run({}, AT_FLOWER, {}, [], 80, 11)).toEqual({ kinds: ['OPEN_WEDGE'], first: 35 });
    expect(run({}, { ...AT_FLOWER, y: AT_FLOWER.y + 2.5 }, {}, [])).toEqual({ kinds: ['OPEN_WEDGE'], first: 25 }); // 인테이크(1 in)는 안 닿음
    expect(run({}, { ...AT_FLOWER, y: AT_FLOWER.y + 5 }, {}, [])).toEqual(NONE);
    expect(run({}, AT_FLOWER, {}, [], 80, 1, 40)).toEqual({ kinds: ['OPEN_WEDGE'], first: 65 }); // 진행을 시작한 틱부터 셈
  });

  it('안내 없음: 쐐기 없는 로봇 / 줍기를 누르지 않음 / 펴는 중 · 빼오는 중 / 적재함이 참 / 빼올 POLLEN이 없음', () => {
    expect(run({ wedgeZones: [] }, AT_FLOWER, {}, [])).toEqual(NONE);
    expect(run({}, AT_FLOWER, {}, [], 80, 1000)).toEqual(NONE);
    expect(run({}, AT_FLOWER, {}, [1], 48)).toEqual(NONE);
    expect(run({ wedgeDeployDelay: 2000 }, AT_FLOWER, {}, [1])).toEqual(NONE);
    expect(run({}, AT_FLOWER, { r1Loadout: ['POLLEN', 'POLLEN', 'POLLEN', 'POLLEN'] }, [])).toEqual(NONE);
    // 4개를 다 빼와 적재함이 차면 접어도 안내 없음
    expect(run({}, AT_FLOWER, {}, [1, 60], 120)).toEqual(NONE);
  });

  it('다 펴짐 + 쐐기에 막힌 바닥 공: 다 편 뒤 25틱째 "접기" 안내', () => {
    // 틱 1에 누르면 틱 25에 다 펴짐 → 틱 25 ~ 49가 25틱
    expect(run({}, ON_FLOOR, floor(), [1])).toEqual({ kinds: ['CLOSE_WEDGE'], first: 49 });
    expect(run({}, ON_FLOOR, floor('NECTAR'), [1])).toEqual({ kinds: ['CLOSE_WEDGE'], first: 49 });
    expect(run({ canIntakeNectar: false }, ON_FLOOR, floor('NECTAR'), [1])).toEqual(NONE); // 원래 못 줍는 종류
    expect(run({}, ON_FLOOR, floor(), [])).toEqual(NONE);                                     // 접혀 있으면 주움
    expect(run({}, ON_FLOOR, floor(), [1, 60], 120).kinds).toEqual(['CLOSE_WEDGE']);         // 접으면 줍고 안내도 끝
    expect(run({ wedgeZones: [{ ...ZONE, side: 'BACK' }] }, ON_FLOOR, floor(), [1])).toEqual(NONE);
  });
});
