// 동선 파일 (명세서 3.9 동선 파일, 23-2)
import { describe, expect, it } from 'vitest';
import { fixedRateShotJudge } from '../../core/ballistics';
import { FLOWER_CIRCLES } from '../../core/collision';
import { frameChecksum } from '../../core/checksum';
import { DT, ENGINE_VERSION, MATCH_TICKS, SimulationEngine } from '../../core/simulationEngine';
import type { ActionRequest, RobotConfig, ScenarioConfig } from '../../core/types';
import { DEFAULT_DRAFT_VALUES } from '../defaultSetup';
import { parseMatchRecipe } from '../matchRecipe';
import { PATH_FORMAT, PATH_VERSION, buildPathFile, serializePathFile } from '../pathFile';
import type { PathFile } from '../pathFile';

const date = new Date(2026, 11, 28, 10, 0, 0);
const base = DEFAULT_DRAFT_VALUES.robot1.config;
const config: RobotConfig = {
  ...base, width: 18, length: 18, intakeDelay: 100, shooterDelay: 300, flowerSetupDelay: 500, flowerDropDelay: 200, maxControlledPieces: 4, shooterSetup: 'SHARED',
  intakeZones: [{ side: 'FRONT', offset: 0, width: 18, depth: 1 }], flowerDropZones: [], wedgeZones: [], wedgeDeployDelay: 500, liftMaxSpeed: 0,
};
// FLOWER 2 (48, 2)를 보고 0.5 in 떨어져 선 자세
const flower = FLOWER_CIRCLES[1];
const atFlower = { x: flower.center.x, y: flower.center.y + flower.radius + 0.5 + 9, heading: -Math.PI / 2 };

interface Input { vx?: number; omega?: number; request?: ActionRequest; wedge?: boolean }
function run(scenario: Partial<ScenarioConfig>, ticks: number, r1: (tick: number) => Input, over: Partial<RobotConfig> = {}): SimulationEngine {
  const engine = new SimulationEngine({ ...config, ...over }, { ...config, id: 'robot2' }, fixedRateShotJudge(0), 'RED', {
    allianceColor: 'RED', rngSeed: 7, r2Spawn: { x: 110, y: 100, heading: 0 }, ...scenario,
  });
  for (let t = 0; t < ticks; t++) {
    const c = r1(t);
    engine.step({ targetVx: c.vx ?? 0, targetVy: 0, targetOmega: c.omega ?? 0, actionState: c.request ?? 'IDLE', wedgeToggle: c.wedge });
  }
  return engine;
}
const build = (engine: SimulationEngine): PathFile =>
  buildPathFile({ frames: engine.timeline, alliance: 'RED', createdAt: date, robots: { robot1: { teamNumber: '25323', config }, robot2: { teamNumber: '', config } } });

/** 구간이 0틱 ~ 머리 틱을 빈틈없이 덮고 프레임의 actionState와 같은지 */
function expectActionsMatch(file: PathFile, engine: SimulationEngine): void {
  for (const [id, slot] of [['robot1', 'r1'], ['robot2', 'r2']] as const) {
    const states = file.robots[id].actions.flatMap(a => Array.from({ length: a.to - a.from + 1 }, () => a.state));
    expect(states).toEqual(engine.timeline.slice(0, file.headTick + 1).map(f => f[slot].actionState));
    file.robots[id].actions.slice(1).forEach((a, i) => expect(a.from).toBe(file.robots[id].actions[i].to + 1));
  }
}

describe('동선 파일 (23-2)', () => {
  it('A. 머리말 / 시료: 끝나지 않은 가지, 틱마다 [x, y, heading] 반올림, 프레임은 바뀌지 않음', () => {
    const engine = run({ r1Spawn: { x: 40, y: 110, heading: 0 } }, 100, () => ({ vx: 30, omega: 1 }));
    const before = engine.timeline.map(frameChecksum);
    const file = build(engine);
    expect(file).toMatchObject({ format: PATH_FORMAT, pathVersion: PATH_VERSION, engineVersion: ENGINE_VERSION, alliance: 'RED', dt: DT, headTick: 100 });
    expect(file.createdAt).toMatch(/^2026-12-28T10:00:00[+-]\d\d:\d\d$/);
    expect(file.robots.robot1).toMatchObject({ teamNumber: '25323', width: 18, length: 18 });
    expect(file.robots.robot1.samples).toHaveLength(101);
    expect(file.robots.robot1.samples[0]).toEqual([40, 110, 0]);
    file.robots.robot1.samples.forEach(([x, y, h], tick) => {
      const r = engine.getFrame(tick)!.r1;
      expect(Math.max(Math.abs(x - r.x), Math.abs(y - r.y))).toBeLessThanOrEqual(0.0005 + 1e-9);
      expect(Math.abs(h - r.heading)).toBeLessThanOrEqual(0.00005 + 1e-9);
      expect([x, y, h].every(v => String(v).replace(/^.*\.|^[^.]*$/, '').length <= 4)).toBe(true);
    });
    expect(file.robots.robot1.samples[100][0]).toBeGreaterThan(60); // 실제로 움직였는지
    expect(engine.timeline.map(frameChecksum)).toEqual(before);
    expectActionsMatch(file, engine);
  });

  it('B. 줍기: FLOWER에서 빼오면 from FLOWER, 바닥이면 FLOOR (0틱에 실린 기물은 사건 아님)', () => {
    const fromFlower = build(run({ r1Spawn: atFlower, r1Loadout: [] }, 40, () => ({ request: 'INTAKING' })));
    expect(fromFlower.robots.robot1.events).toEqual([6, 12, 18, 24].map(tick => ({ tick, type: 'PICKUP', piece: 'POLLEN', from: 'FLOWER' })));
    expect(fromFlower.robots.robot2.events).toEqual([]);

    // 앞면에서 0.1 in 떨어진 바닥 POLLEN
    const floor = build(run({ r1Spawn: { x: 30, y: 110, heading: 0 }, r1Loadout: [], gardenPiecesCount: { ally: 4, opponent: 4 }, flowerPiecesCount: [4, 4, 4, 4], floorPieces: [{ type: 'POLLEN', x: 40.5, y: 110 }] }, 10, () => ({ request: 'INTAKING' })));
    expect(floor.robots.robot1.events).toEqual([{ tick: 5, type: 'PICKUP', piece: 'POLLEN', from: 'FLOOR' }]);
  });

  it('C. 발사 = SHOT, FLOWER 투입 = FLOWER_DROP, 사건 틱 = 적재 수가 준 틱', () => {
    const drops = (engine: SimulationEngine) => engine.timeline.flatMap((f, t) => (t > 0 && f.r1.controlledPieces.length < engine.getFrame(t - 1)!.r1.controlledPieces.length ? [t] : []));
    const shooting = run({ r1Spawn: { x: 40, y: 110, heading: 0 } }, 100, () => ({ request: 'SHOOTING' }));
    const shots = build(shooting);
    expect(shots.robots.robot1.events).toEqual(drops(shooting).map(tick => ({ tick, type: 'SHOT', piece: 'POLLEN' })));
    expect(shots.robots.robot1.events).toHaveLength(4);
    expectActionsMatch(shots, shooting);

    const dropping = run({ r1Spawn: atFlower }, 80, t => ({ request: t < 40 ? 'FLOWER_SETUP' : 'FLOWER_DROPPING' }));
    const dropped = build(dropping);
    expect(dropped.robots.robot1.events.length).toBeGreaterThan(0);
    expect(dropped.robots.robot1.events).toEqual(drops(dropping).map(tick => ({ tick, type: 'FLOWER_DROP', piece: 'POLLEN' })));
    expect(dropped.robots.robot1.actions.map(a => a.state)).toEqual(expect.arrayContaining(['FLOWER_SETUP', 'FLOWER_READY', 'FLOWER_DROPPING']));
    expectActionsMatch(dropped, dropping);
  });

  it('D. 끝난 경기: 0:00까지만 (정착 구간 제외), 한 줄 JSON, IMPORT MATCH는 거부', () => {
    const engine = run({ r1Spawn: { x: 40, y: 110, heading: 0 } }, MATCH_TICKS, t => ({ vx: t % 200 < 100 ? 50 : -50 }));
    expect(engine.endFrame!.tick).toBeGreaterThan(MATCH_TICKS); // 정착 구간이 있는 경기
    const file = build(engine);
    expect(file.headTick).toBe(MATCH_TICKS);
    expect(file.robots.robot2.samples).toHaveLength(MATCH_TICKS + 1);
    expect(file.robots.robot1.actions.at(-1)!.to).toBe(MATCH_TICKS);
    const text = serializePathFile(file);
    expect(JSON.parse(text)).toEqual(file);
    expect(text.trimEnd()).not.toContain('\n');
    expect(text.length).toBeLessThan(400_000);
    expect(parseMatchRecipe(text, DEFAULT_DRAFT_VALUES)).toEqual({ ok: false, error: { code: 'NOT_RECIPE' } });
  }, 60_000);

  it('E. 쐐기 (24-2): WEDGE_OPEN / READY / CLOSE, 펴는 시간 0이면 OPEN과 READY가 같은 틱, 쐐기 없는 로봇은 없음', () => {
    const wedge = { wedgeZones: [{ side: 'FRONT' as const, offset: 0, width: 6, depth: 4 }], wedgeDeployDelay: 500 };
    const events = (presses: number[], over: Partial<RobotConfig>) =>
      build(run({ r1Spawn: atFlower, r1Loadout: [] }, 65, t => ({ request: 'INTAKING', wedge: presses.includes(t + 1) }), over)).robots.robot1.events;
    const picks = (...ticks: number[]) => ticks.map(tick => ({ tick, type: 'PICKUP', piece: 'POLLEN', from: 'FLOWER' }));
    expect(events([1, 60], wedge)).toEqual([{ tick: 1, type: 'WEDGE_OPEN' }, { tick: 25, type: 'WEDGE_READY' }, ...picks(30, 36, 42, 48), { tick: 60, type: 'WEDGE_CLOSE' }]);
    expect(events([1, 10], wedge)).toEqual([{ tick: 1, type: 'WEDGE_OPEN' }, { tick: 10, type: 'WEDGE_CLOSE' }]); // 다 펴기 전에 접음
    expect(events([1], { ...wedge, wedgeDeployDelay: 0 }).slice(0, 3)).toEqual([{ tick: 1, type: 'WEDGE_OPEN' }, { tick: 1, type: 'WEDGE_READY' }, ...picks(6)]);
    expect(events([1], {})).toEqual(picks(6, 12, 18, 24));
  });
});
