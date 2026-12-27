import { describe, expect, it } from 'vitest';
import { SimulationEngine, DEFAULT_RNG_SEED, DEFAULT_SPAWN_POSES, validateScenario, validateRobotPlacement, PLACEMENT_TOLERANCE, HIVE_SHOOT_TOLERANCE, isRobotUnderHive, getCarryCapacity, DT, DEFAULT_RP_THRESHOLDS, AUTO_MOVEMENT_POINTS, SWARM_MAX_POINTS, autoMovementParks, autoMovementPoints, resolveAutoMovement, resolveRPThresholds, scenarioWarnings, acceptedFloorPieces, isFloorPiecePositionValid, findLandingSpot, LANDING_SEARCH_STEP, LANDING_SEARCH_MAX_RADIUS, SETTLE_MAX_TICKS } from '../simulationEngine';
import type { RobotDriveInput } from '../simulationEngine';
import type { BumperZone, RobotConfig, RobotPose, RobotState, ScenarioConfig, ShotJudge, ShotJudgement } from '../types';
import { liftDriveRatio, stepRobotKinematics } from '../kinematics';
import { generateRobotLUTs, bearingTo, shooterBallisticsFrom, planShotFlight, intersectHiveBox, DEFAULT_SHOOTER_BALLISTICS, fixedRateShotJudge, judgeShotTrajectory, hiveCellCrossing } from '../ballistics';
import { FLOWER_CIRCLES, GARDEN_AABB, LOADING_ZONE_AABB, testCircleVsAABB, createIntakeZonePreset, getBumperZoneOBB, getRobotOBB, testOBBvsCircle, DEFAULT_PRESET_ZONE_DEPTH, HIVE_AABB, HIVE_PILLARS, HIVE_TUNNEL, testOBBvsAABB, HIVE_HEIGHT, HIVE_OPENING_CENTROID_S, HIVE_RIM_Y, HIVE_RIM_Z, GRAVITY, PIECE_PHYSICS, hiveCellAimPoint } from '../collision';

const cfg = (id: 'robot1' | 'robot2', over: Partial<RobotConfig> = {}): RobotConfig => ({
  id, name: id, width: 18, length: 18, maxSpeed: 60, maxTurnRate: 4, maxLinearAccel: 120, maxAngularAccel: 10,
  intakeDelay: 100, canIntakeNectar: true, intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }, 3),
  shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0],
  flowerSetupDelay: 500, flowerDropDelay: 200,
  shooterSetup: 'SHARED', nectarShooter: { shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0] }, flowerDropZones: [], wedgeZones: [], wedgeDeployDelay: 500, liftMaxSpeed: 0, maxControlledPieces: 4, ...over,
});
const pose = (x: number, y: number, heading = 0): RobotPose => ({ x, y, heading });
const C1 = cfg('robot1'), C2 = cfg('robot2');
// 고정 결과 판정 함수 (실제 궤적 판정 대신 주입, 명목 궤적 + 첫 편차 난수 < p): R1 = p1, R2 = p2
const fixedP = (p1: number, p2 = p1): ShotJudge => fixedRateShotJudge(({ robotId }) => (robotId === 'robot1' ? p1 : p2));
const ALWAYS_HIT = fixedP(1);
// 로봇을 빈 상태로 시작하되 빠진 POLLEN 4개를 아군 GARDEN으로 돌려 무작위 산포가 생기지 않게 함
const EMPTY_R1: Partial<ScenarioConfig> = { r1Loadout: [], gardenPiecesCount: { ally: 8, opponent: 4 } };
const EMPTY_R2: Partial<ScenarioConfig> = { r2Loadout: [], gardenPiecesCount: { ally: 8, opponent: 4 } };
const fillFlower1 = (e: SimulationEngine, n: number) => {
  const f = e.field.flowers[0];
  while (f.pieces.length < n) {
    const p = e.pieces.find(q => q.state === 'IN_GARDEN')!;
    p.state = 'IN_FLOWER';
    f.pieces.push(p);
  }
};
const eng = (sc: Partial<ScenarioConfig> = {}, c1 = C1, c2 = C2, judge = ALWAYS_HIT) =>
  new SimulationEngine(c1, c2, judge, sc.allianceColor ?? 'RED', { allianceColor: 'RED', ...sc });
// 각 검증은 메시지와 함께 expect로 확인 (실패 시 어떤 조건이 깨졌는지 메시지로 표시)
const assert = (c: boolean, m: string) => {
  expect(c, m).toBe(true);
};
const count = (e: SimulationEngine, s: string) => e.pieces.filter(p => p.state === s).length;
const inp = (actionState: RobotDriveInput['actionState'], vx = 0, vy = 0, w = 0): RobotDriveInput => ({ targetVx: vx, targetVy: vy, targetOmega: w, actionState });
const SHOOT = inp('SHOOTING'), INTAKE = inp('INTAKING'), DROP = inp('FLOWER_DROPPING'), LIFT = inp('FLOWER_SETUP');
// 리프트 FSM(명세서 2.6.3): A 토글 켬 + B 유지와 같은 입력 — 리프트가 올라가 있으면 투입, 아니면 올림 요청
const isLifted = (s: string) => s === 'FLOWER_READY' || s === 'FLOWER_DROPPING';
const liftDrop = (e: SimulationEngine) => (isLifted(e.r2.actionState) ? DROP : LIFT);
// R2가 n틱 동안 올림 → 투입 (올림 25틱 + 투입 10틱 = 35틱에 첫 투입, 이후 10틱마다)
const stepDrop = (e: SimulationEngine, n: number) => { for (let i = 0; i < n; i++) e.step(undefined, liftDrop(e)); };
// 비행 중인 발사가 모두 도착할 때까지 입력 없이 진행 (발사 → 도착 분리, 명세서 2.6.2)
const settle = (e: SimulationEngine) => { let guard = 0; while (e.field.pendingShots.length > 0 && guard++ < 500) e.step(); };
// 발사 틱에 기록된 비행의 도착 틱 (그 틱에 발사가 없으면 -1)
const arrivalOf = (e: SimulationEngine, launchTick: number) => e.getFrame(launchTick)?.field.pendingShots.find(s => s.launchTick === launchTick)?.arriveTick ?? -1;

// 풀매치(6000틱) 시뮬레이션을 여러 번 돌리는 그룹이 있어 기본 5초보다 넉넉하게
const TEST_TIMEOUT_MS = 120_000;

describe('SimulationEngine 통합 회귀 테스트', () => {
  it('A. 스폰 자세 (ScenarioConfig 이전)', () => {
    {
      const e = new SimulationEngine(C1, C2, ALWAYS_HIT); // 시나리오 없음 → RED 기본
      assert(e.r1.x === 9 && e.r1.y === 36 && e.r1.heading === 0 && e.r2.x === 9 && e.r2.y === 108, 'no scenario -> RED default spawn');
      const b = eng({ allianceColor: 'BLUE' });
      assert(b.r1.x === 135 && b.r1.y === 108 && b.r1.heading === Math.PI && b.r2.y === 36, 'BLUE alliance -> BLUE default spawn (auto, RED 기본의 점대칭 — 14-1a)');
      const c = eng({ r1Spawn: pose(40, 20, 1.2) });
      assert(c.r1.x === 40 && c.r1.y === 20 && c.r1.heading === 1.2, 'custom r1Spawn applied');
      assert(c.r2.x === 9 && c.r2.y === 108, 'r2 unspecified -> default');
      const d = eng({ r1Spawn: pose(NaN, 20), r2Spawn: pose(30, Infinity) });
      assert(d.r1.x === 9 && d.r1.y === 36 && d.r2.y === 108, 'non-finite pose -> default fallback');
      assert(d.getFrame(0)!.r1.x === 9, 'frame 0 records spawn');
      // 동일 RobotConfig를 진영만 바꿔 재사용 (과거 버그 시나리오)
      const e2 = new SimulationEngine(C1, C2, ALWAYS_HIT, 'RED');
      e2.reset({ allianceColor: 'BLUE' });
      assert(e2.r1.x === 135 && e2.field.allianceColor === 'BLUE', 'reset(BLUE) with same configs moves robots to BLUE side');
      assert(DEFAULT_SPAWN_POSES.RED.robot1.x === 9, 'DEFAULT_SPAWN_POSES untouched');
      // 산포 데드존이 실제 스폰 자세를 회피
      const s = eng({ r1Spawn: pose(72, 120), flowerPiecesCount: [0, 0, 0, 0], gardenPiecesCount: { ally: 0, opponent: 0 }, hiveInitialPieces: { pollenCount: 0, nectarCount: 0 } });
      const near = s.pieces.filter(p => p.state === 'ON_FIELD' && Math.abs(p.x - 72) < 9 + 1.4 && Math.abs(p.y - 120) < 9 + 1.4);
      assert(near.length === 0, 'scatter avoids custom spawn OBB');
    }
  }, TEST_TIMEOUT_MS);

  it('B. 초기화', () => {
    {
      const e = eng();
      assert(e.pieces.length === 40, '40 pieces');
      assert(e.r1.controlledPieces.length === 4 && e.r2.controlledPieces.length === 4, 'preload 4/4');
      assert(e.field.flowers.every(f => f.pieces.length === 4), 'flowers 4 each');
      assert(count(e, 'IN_GARDEN') === 8 && count(e, 'IN_HIVE') === 3 && e.field.nectarStock === 5, 'garden 8, hive 3, stock 5');
      assert(e.getFrame(0)!.r1.controlledPieces[0] !== e.r1.controlledPieces[0], 'frame is clone');
    }
  }, TEST_TIMEOUT_MS);

  it('C. 슈팅 / HIVE 팁', () => {
    {
      const e = eng();
      let tip = -1;
      for (let i = 0; i < 200; i++) { e.step(SHOOT); if (tip < 0 && e.field.hive.tipCount === 1) tip = e.currentTick; }
      const third = arrivalOf(e, 45);
      assert(third > 46 && tip === third, `default hive {N3,P0}: 3rd POLLEN (fired tick 45 = 3 × 300ms) reaches {3,3} and tips on arrival (tick ${tip}, arrive ${third})`);
      assert(e.timeline[tip].totalScore === 20, 'tip score 20 live');
      assert(e.field.hive.upwardCell === 'OPPOSITE_CELL' && e.field.nectarStock === 4, 'cell flipped, human nectar spawned');
      assert(!e.field.hive.isTipping && e.r1.controlledPieces.length === 0, 'drops finished, all shot');
    }
  }, TEST_TIMEOUT_MS);

  it('D. FLOWER deQ / 잼 / 투입', () => {
    {
      const ANY2 = cfg('robot2', { intakeZones: createIntakeZonePreset('ANY', { length: 18, width: 18 }) });
      const e = eng({ ...EMPTY_R2, r2Spawn: pose(9, 107.9) }, C1, ANY2);
      for (let i = 0; i < 60; i++) e.step(undefined, INTAKE);
      assert(e.r2.controlledPieces.length === 4 && e.field.flowers[0].pieces.length === 0, 'deQ 4 pollen');
      const j = eng({ ...EMPTY_R2, r2Spawn: pose(9, 107.9) }, C1, ANY2);
      j.field.flowers[0].pieces.splice(2, 0, { ...j.pieces.find(p => p.type === 'NECTAR' && p.state === 'OUT_OF_BOUNDS')!, state: 'IN_FLOWER' });
      for (let i = 0; i < 60; i++) j.step(undefined, INTAKE);
      assert(j.field.flowers[0].pieces[0] === null && j.r2.controlledPieces.length === 2, 'nectar jam blocks deQ');
      const d = eng({ r2Spawn: pose(9, 107.9) });
      stepDrop(d, 25 + 10 * 4);
      assert(d.field.flowers[0].pieces.length === 8 && d.r2.controlledPieces.length === 0 && d.r2.actionState === 'FLOWER_READY', 'FLOWER 4 + 4 drops = 8 POLLEN (≤ 9), all dropped, lift stays up');
      const d9 = eng({ r2Spawn: pose(9, 107.9) });
      fillFlower1(d9, 8);
      stepDrop(d9, 45);
      assert(d9.field.flowers[0].pieces.length === 9 && d9.r2.controlledPieces.length === 3 && d9.r2.actionState === 'FLOWER_READY', 'FLOWER 8 + 1 drop = 9 (table max), next drop refused -> READY');
    }
  }, TEST_TIMEOUT_MS);

  it('E. 바닥 흡입', () => {
    {
      const e = eng({ ...EMPTY_R1, r1Spawn: pose(9, 20) });
      Object.assign(e.pieces.find(p => p.state === 'IN_GARDEN')!, { state: 'ON_FIELD', x: 40, y: 20 });
      for (let i = 0; i < 100; i++) e.step(inp('INTAKING', 30));
      assert(e.r1.controlledPieces.length === 1, 'floor intake');
    }
  }, TEST_TIMEOUT_MS);

  it('F. PARK (부분 진입)', () => {
    {
      const fin = (sc: Partial<ScenarioConfig>) => { const e = eng(sc); e.runFullMatch(); return e.getFrame(6000)!; };
      assert(fin({ r1Spawn: pose(9, 36), r2Spawn: pose(9, 55) }).rpAchieved.swarm, 'both partial -> swarm');
      assert(!fin({}).rpAchieved.swarm, 'one parked -> no swarm');
      const before = fin({ r1Spawn: pose(20, 36), r2Spawn: pose(60, 120) }).totalScore;
      const after = fin({ r1Spawn: pose(19.9, 36), r2Spawn: pose(60, 120) }).totalScore;
      assert(after - before === 5, `edge touch no, 0.1in overlap +5 (${before}->${after})`);
      assert(fin({ allianceColor: 'BLUE', r2Spawn: pose(135, 89, Math.PI) }).rpAchieved.swarm, 'blue swarm');
    }
  }, TEST_TIMEOUT_MS);

  it('G. 시드', () => {
    {
      const run = (sc: Partial<ScenarioConfig>) => { const e = eng({ flowerPiecesCount: [1, 1, 4, 4], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 }, ...sc }, C1, C2, fixedP(0.5, 1));
        e.inputProvider = (t) => ({ r1: t % 300 < 150 ? SHOOT : inp('INTAKING', 20, 10 * Math.sin(t / 40), 0.3), r2: SHOOT }); e.runFullMatch(); return JSON.stringify(e.timeline); };
      const def = run({});
      assert(def === run({ rngSeed: DEFAULT_RNG_SEED }), 'no seed == default');
      const s42 = run({ rngSeed: 42 });
      assert(s42 === run({ rngSeed: 42 }) && s42 !== run({ rngSeed: 43 }), 'seed reproducible / diverges');
      assert(run({ rngSeed: NaN }) === def && run({ rngSeed: 42.9 }) === s42, 'NaN->default, float truncated');
    }
  }, TEST_TIMEOUT_MS);

  it('H. 풀매치 결정론 / 스크러빙 / 분기', () => {
    {
      const prov = (t: number) => ({ r1: t < 400 ? SHOOT : inp('INTAKING', 20 * Math.sin(t / 50), 15, 1), r2: inp('INTAKING', 25, -10 * Math.cos(t / 80), -0.5) });
      const mk = () => { const s = eng({ flowerPiecesCount: [2, 2, 4, 4], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 }, r1Spawn: pose(30, 30, 0.5) }); s.inputProvider = prov; s.runFullMatch(); return s; };
      const a = mk(), b = mk();
      assert(a.timeline.length === a.endFrame!.tick + 1 && JSON.stringify(a.timeline) === JSON.stringify(b.timeline), `${a.timeline.length} frames (0:00 + settle), deterministic`);
      assert(a.timeline[2999].field.matchPhase === 'TELEOP' && a.timeline[3000].field.matchPhase === 'ENDGAME' && a.timeline[3000].field.nectarStock === 0, 'endgame at 3000');
      const ref = JSON.stringify(b.timeline);
      a.scrubTo(3000);
      for (let t = 3000; t < 6000; t++) { const i = prov(t); a.step(i.r1, i.r2); }
      assert(JSON.stringify(a.timeline) === ref, 'scrub@3000 + resim identical');
      a.scrubTo(1234); a.scrubTo(5000);
      assert(a.timeline.length === a.endFrame!.tick + 1 && a.currentTick === 5000, 'scrub back/forward keeps future (settle frames included)');
      a.scrubTo(2000); a.step(inp('IDLE', -60));
      assert(a.timeline.length === 2002 && JSON.stringify(a.timeline.slice(0, 2001)) === JSON.stringify(b.timeline.slice(0, 2001)), 'branch truncates future, past intact');
    }
  }, TEST_TIMEOUT_MS);

  it('I. GARDEN 정사영 판정 (원-사각형 겹침)', () => {
    {
      // RED 아군 GARDEN: x 0~23, y 142~144. 로봇은 가든과 먼 곳, 프리로드 0
      const endState = (place: (e: SimulationEngine) => void) => {
        const e = eng({ r1Spawn: pose(60, 30), r2Spawn: pose(100, 30) });
        place(e);
        while (e.currentTick < 6000) e.step();
        return e;
      };
      const redGarden = (e: SimulationEngine) => e.pieces.filter(p => p.state === 'IN_GARDEN' && p.y > 100);
      const cases: [number, boolean][] = [[142.6, true], [142.0, true], [141.9, true], [141.0, true], [140.7, true], [140.6, false], [140.0, false]];
      for (const [y, expect] of cases) {
        const e = endState((x) => redGarden(x).forEach(p => { p.y = y; }));
        const f = e.getFrame(6000)!;
        assert(f.scoreBreakdown!.garden === (expect ? 4 : 0), `POLLEN center y=${y} -> ${expect ? 'counted' : 'not counted'} (garden ${f.scoreBreakdown!.garden})`);
      }
      // x 방향 측면 걸침: 중심 x=24.3 (가든 끝 23 + 1.3) 걸침 인정, x=24.4 (접함) 불인정
      for (const [x, expect] of [[24.3, 1], [24.41, 0]] as [number, number][]) {
        const e = endState((en) => { const g = redGarden(en); g.slice(1).forEach(p => { p.state = 'OUT_OF_BOUNDS'; p.x = -10; p.y = -10; }); g[0].x = x; });
        assert(e.getFrame(6000)!.scoreBreakdown!.garden === expect, `side overlap x=${x} -> ${expect}`);
      }
      // NECTAR (반지름 1.8): 중심 y=140.3 걸침 인정, 140.2 접함 불인정
      for (const [y, expect] of [[140.3, 1], [140.19, 0]] as [number, number][]) {
        const e = endState((en) => {
          redGarden(en).forEach(p => { p.state = 'OUT_OF_BOUNDS'; p.x = -10; p.y = -10; });
          Object.assign(en.pieces.find(p => p.type === 'NECTAR' && p.state === 'OUT_OF_BOUNDS')!, { state: 'ON_FIELD', x: 10, y });
        });
        // 엔드게임에 대기 NECTAR가 로딩 존에 스폰되므로 가든 점수만 분리 확인
        const f = e.getFrame(6000)!;
        const n = f.pieces.filter(p => p.type === 'NECTAR' && p.x === 10 && p.y === y)[0];
        assert(f.scoreBreakdown!.garden === expect && n.state === (expect ? 'IN_GARDEN' : 'ON_FIELD'), `NECTAR center y=${y} -> ${expect}`);
        assert(f.scoreBreakdown!.gardenPieces.nectar === expect && f.scoreBreakdown!.gardenPieces.pollen === 0, `NECTAR counted by type (${JSON.stringify(f.scoreBreakdown!.gardenPieces)})`);
      }
      // 상대 GARDEN (BLUE, y 0~2) 공은 IN_GARDEN 상태지만 아군 점수 제외
      {
        const e = endState(() => {});
        const f = e.getFrame(6000)!;
        const blue = f.pieces.filter(p => p.state === 'IN_GARDEN' && p.y < 10).length;
        assert(blue === 4 && f.scoreBreakdown!.garden === 4, `opponent garden labeled (${blue}) but only ally scored (${f.scoreBreakdown!.garden})`);
      }
      // 경기 중 점수 미반영 + 틱마다 재판정 (로봇이 가든 공을 밀어내면 해제)
      {
        const e = eng({ r1Spawn: pose(11.5, 125, Math.PI / 2), r2Spawn: pose(100, 30) });
        e.step();
        assert(e.getFrame(1)!.totalScore === 0 && redGarden(e).length === 4, 'mid-match: labeled IN_GARDEN, score 0');
        for (let i = 0; i < 120; i++) e.step(inp('IDLE', 0, 40));
        assert(redGarden(e).length < 4, `robot pushing re-evaluates garden each tick (left ${redGarden(e).length})`);
      }
    }
  }, TEST_TIMEOUT_MS);

  it('J. BumperZone 인테이크 구역', () => {
    {
      const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
      const body0 = getRobotOBB({ x: 50, y: 50, heading: 0 } as never, C1);          // 앞 = +x, 오른쪽 = +y(화면 아래)
      const z = (side: BumperZone['side'], offset: number, width = 10, depth = 2): BumperZone => ({ side, offset, width, depth });
      const c = (zone: BumperZone, body = body0) => getBumperZoneOBB(body, zone)!;
      let o = c(z('FRONT', 0));
      assert(near(o.center.x, 60) && near(o.center.y, 50) && near(o.halfExtents[0], 1) && near(o.halfExtents[1], 5), 'FRONT zone: center on front edge + depth/2, extents [depth/2, width/2]');
      o = c(z('FRONT', 3));
      assert(near(o.center.x, 60) && near(o.center.y, 53), 'FRONT offset + = robot right');
      o = c(z('BACK', 3));
      assert(near(o.center.x, 40) && near(o.center.y, 53), 'BACK offset + = robot right');
      o = c(z('RIGHT', 3));
      assert(near(o.center.x, 53) && near(o.center.y, 60) && near(o.halfExtents[0], 5) && near(o.halfExtents[1], 1), 'RIGHT zone: offset + = robot front, extents [width/2, depth/2]');
      o = c(z('LEFT', 3));
      assert(near(o.center.x, 53) && near(o.center.y, 40), 'LEFT zone mirrored, offset + = robot front');
      const body90 = getRobotOBB({ x: 50, y: 50, heading: Math.PI / 2 } as never, C1);  // 앞 = +y, 오른쪽 = -x
      o = c(z('FRONT', 3), body90);
      assert(near(o.center.x, 47) && near(o.center.y, 60), 'rotates with heading (heading 90°: FRONT offset + → -x)');
      assert(near(c(z('FRONT', 20)).center.y, 59), 'offset clamped to edge (|offset| ≤ side/2)');
      assert(getBumperZoneOBB(body0, z('FRONT', 0, 0, 2)) === null && getBumperZoneOBB(body0, z('FRONT', 0, 5, -1)) === null, 'non-positive width/depth -> no zone');

      const front = createIntakeZonePreset('FRONT', { length: 18, width: 16 });
      assert(front.length === 1 && front[0].side === 'FRONT' && front[0].width === 16 && front[0].depth === DEFAULT_PRESET_ZONE_DEPTH && DEFAULT_PRESET_ZONE_DEPTH === 1, 'FRONT preset: 1 zone, width = robot width, depth 1');
      const any = createIntakeZonePreset('ANY', { length: 18, width: 16 });
      const w = Object.fromEntries(any.map(q => [q.side, q.width]));
      assert(any.length === 4 && w.FRONT === 18 && w.BACK === 18 && w.LEFT === 20 && w.RIGHT === 20, 'ANY preset: 4 zones, width = side + 2·depth');

      // ANY 프리셋 ≡ 구 ANY (차체를 사방으로 depth 확장한 박스): 차체와 겹치지 않는 모든 공 위치에서 판정 일치
      let mismatch = 0, samples = 0;
      for (const heading of [0, 0.4, Math.PI / 2, 2.2, -1.1]) {
        const cfgA = { ...C1, length: 18, width: 16 };
        const body = getRobotOBB({ x: 72, y: 72, heading } as never, cfgA);
        const zones = createIntakeZonePreset('ANY', cfgA, 2).map(q => getBumperZoneOBB(body, q)!);
        const expanded = { ...body, halfExtents: [body.halfExtents[0] + 2, body.halfExtents[1] + 2] as [number, number] };
        for (let x = 52; x <= 92; x += 0.37) for (let y = 52; y <= 92; y += 0.37) {
          const circle = { center: { x, y }, radius: 1.4 };
          if (testOBBvsCircle(body, circle).colliding) continue;
          samples++;
          if (zones.some(q => testOBBvsCircle(q, circle).colliding) !== testOBBvsCircle(expanded, circle).colliding) mismatch++;
        }
      }
      assert(mismatch === 0, `ANY preset equals legacy expanded box (${samples} samples, ${mismatch} mismatches)`);

      // 정사영 판정: 공 중심이 구역 밖이어도 걸치면 흡입 (FRONT depth 1, 공 중심은 전면에서 2.0in → 걸침 0.4in)
      const runIntake = (c1: RobotConfig, ballX: number, ballY: number, vx = 0) => {
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(40, 40) }, c1);
        Object.assign(e.pieces.find(p => p.state === 'IN_GARDEN')!, { state: 'ON_FIELD', x: ballX, y: ballY });
        for (let i = 0; i < 30; i++) e.step(inp('INTAKING', vx));
        return e.r1.controlledPieces.length;
      };
      const F1 = cfg('robot1', { intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }) });
      assert(runIntake(F1, 51, 40) === 1, 'ball center outside zone but projection overlaps -> intake');
      assert(runIntake(F1, 51.5, 40) === 0, 'ball projection just clear of zone (0.1in gap) -> no intake');
      assert(runIntake(F1, 28.9, 40) === 0, 'FRONT-only robot ignores ball behind');
      const B1 = cfg('robot1', { intakeZones: [{ side: 'BACK', offset: 0, width: 18, depth: 1 }] });
      assert(runIntake(B1, 28.9, 40) === 1, 'BACK zone intakes ball behind');
      const R1 = cfg('robot1', { intakeZones: [{ side: 'RIGHT', offset: 4, width: 6, depth: 1 }] });
      assert(runIntake(R1, 44, 50.9) === 1 && runIntake(R1, 36, 50.9) === 0, 'RIGHT zone with offset: front-right intakes, rear-right does not');
      const split = cfg('robot1', { intakeZones: [{ side: 'FRONT', offset: -6, width: 4, depth: 1 }, { side: 'FRONT', offset: 6, width: 4, depth: 1 }] });
      assert(runIntake(split, 50.9, 46) === 1 && runIntake(split, 50.9, 40) === 0, 'two zones on one edge: gap in the middle does not intake');
      assert(runIntake(cfg('robot1', { intakeZones: [] }), 50.9, 40) === 0, 'empty intakeZones -> cannot intake');

      // FLOWER 하단 추출: 인테이크 구역이 FLOWER에 겹쳐야 함 (r2 왼쪽 면이 FLOWER1과 0.9in 간격)
      const deq = (c2: RobotConfig, spawn = pose(9, 107.9)) => {
        const e = eng({ ...EMPTY_R2, r2Spawn: spawn }, C1, c2);
        for (let i = 0; i < 60; i++) e.step(undefined, INTAKE);
        return e.r2.controlledPieces.length;
      };
      assert(deq(cfg('robot2', { intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }) })) === 0, 'FRONT-only robot cannot deQ with its side');
      assert(deq(cfg('robot2', { intakeZones: [{ side: 'LEFT', offset: 0, width: 18, depth: 1 }] })) === 4, 'LEFT zone deQ from flower on robot left');
      assert(deq(cfg('robot2', { intakeZones: [{ side: 'LEFT', offset: 0, width: 18, depth: 0.5 }] })) === 0, 'zone depth 0.5 does not reach flower 0.9in away');
      assert(deq(cfg('robot2', { intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }) }), pose(96, 131.5, Math.PI / 2)) === 4, 'FRONT zone facing flower4 deQ');
      // FLOWER 투입은 방향 무관 (버전 1): FRONT 전용 로봇이 왼쪽 면으로 투입
      const d = eng({ r2Spawn: pose(9, 107.9) });
      stepDrop(d, 45);
      assert(d.field.flowers[0].pieces.length === 6, 'flower drop remains direction-independent (reach 1.0in, 2 drops by tick 45)');
    }
  }, TEST_TIMEOUT_MS);

  it('K. 시작 상황 (적재물 / 잔여 공 / 오토 팁 / 검증)', () => {
    {
      const where = (e: SimulationEngine) => {
        const c = (type: string, st: string) => e.pieces.filter(p => p.type === type && p.state === st).length;
        return { pField: c('POLLEN', 'ON_FIELD'), pOOB: c('POLLEN', 'OUT_OF_BOUNDS'), nField: c('NECTAR', 'ON_FIELD'), nOOB: c('NECTAR', 'OUT_OF_BOUNDS'), stock: e.field.nectarStock };
      };
      // 기본 시나리오는 이전과 동일: 산포 없음, 재고 5, 밖으로 빠진 POLLEN 없음
      const d = eng();
      const w0 = where(d);
      assert(w0.pField === 0 && w0.pOOB === 0 && w0.nField === 0 && w0.stock === 5 && w0.nOOB === 5, 'default: no scatter, stock 5, all 32 POLLEN placed');
      assert(validateScenario({ allianceColor: 'RED' }, C1, C2).length === 0, 'default scenario valid');

      // 남는 POLLEN / NECTAR는 바닥 산포 (FLOWER 3개 감소 + GARDEN 1개 감소 + HIVE NECTAR 1개 감소)
      const e = eng({ flowerPiecesCount: [4, 2, 3, 4], gardenPiecesCount: { ally: 3, opponent: 4 }, hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } });
      const w1 = where(e);
      assert(w1.pField === 4 && w1.pOOB === 0 && w1.nField === 1 && w1.stock === 5, `leftover POLLEN 4 + NECTAR 1 scattered, stock stays 5 (${JSON.stringify(w1)})`);
      assert(e.pieces.filter(p => p.state === 'IN_GARDEN' && p.y > 100).length === 3, 'ally garden count 3');

      // 적재 한도 3: 기본 적재 3개, 남은 POLLEN 1개 산포, 흡입도 3개에서 정지
      const C3 = cfg('robot1', { maxControlledPieces: 3 });
      const c3 = eng({}, C3);
      assert(getCarryCapacity(C3) === 3 && c3.r1.controlledPieces.length === 3 && where(c3).pField === 1, 'capacity 3: default loadout 3, 1 POLLEN scattered');
      assert(getCarryCapacity(cfg('robot1', { maxControlledPieces: 9 })) === 4 && getCarryCapacity(cfg('robot1', { maxControlledPieces: -2 })) === 0, 'capacity clamped to 0..4');
      {
        const e3 = eng({ r1Loadout: ['POLLEN', 'POLLEN'], r1Spawn: pose(40, 40), gardenPiecesCount: { ally: 6, opponent: 4 } }, C3);
        const balls = e3.pieces.filter(p => p.state === 'IN_GARDEN' && p.y > 100).slice(0, 3);
        balls.forEach((b, i) => Object.assign(b, { state: 'ON_FIELD', x: 50.9, y: 34 + i * 6 }));
        for (let i = 0; i < 60; i++) e3.step(INTAKE);
        assert(e3.r1.controlledPieces.length === 3, 'intake stops at capacity 3');
      }

      // FIFO: 0번이 먼저 나감. [NECTAR, POLLEN] → 텔레옵 FLOWER 투입 거부(NECTAR는 엔드게임만), 맨 앞 원복
      {
        const f = eng({ r2Loadout: ['NECTAR', 'POLLEN'], r2Spawn: pose(9, 107.9), hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } });
        assert(f.r2.controlledPieces[0].type === 'NECTAR', 'loadout order preserved (index 0 = NECTAR)');
        stepDrop(f, 35);
        assert(f.field.flowers[0].pieces.length === 4 && f.r2.controlledPieces[0].type === 'NECTAR' && f.r2.controlledPieces.length === 2 && f.r2.actionState === 'IDLE'
          && f.timeline.every(fr => fr.r2.actionState === 'IDLE'),
          'TELEOP: NECTAR at front -> lift request refused (never enters FLOWER_SETUP), loadout untouched');
        const g = eng({ r1Loadout: ['NECTAR', 'POLLEN', 'POLLEN'], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } });
        for (let i = 0; i < 15; i++) g.step(SHOOT);
        assert(g.r1.controlledPieces.map(p => p.type).join() === 'POLLEN,POLLEN' && g.field.pendingShots.map(s => s.pieceType).join() === 'NECTAR', 'FIFO shooting: NECTAR (index 0) fired first');
        settle(g);   // 사격은 잠금 동작이라 15틱에 예약된 둘째 발(POLLEN)도 발사됨
        assert(g.pieces.filter(p => p.type === 'NECTAR' && p.state === 'IN_HIVE').length === 3, 'NECTAR arrives in HIVE');
      }

      // 오토 팁 2회: 로딩 존에 NECTAR 2개 결정론 배치, 재고 3, 산포는 그 뒤 (겹치지 않음)
      {
        const t = eng({ autoTipCount: 2, r1Spawn: pose(40, 20), flowerPiecesCount: [0, 0, 0, 0] });
        const lz = LOADING_ZONE_AABB.RED;
        const inLZ = t.pieces.filter(p => p.type === 'NECTAR' && p.state === 'ON_FIELD' && p.x >= lz.minX && p.x <= lz.maxX && p.y >= lz.minY && p.y <= lz.maxY);
        assert(inLZ.length === 2 && t.field.nectarStock === 3, `autoTipCount 2 -> 2 NECTAR in loading zone, stock 3`);
        const t2 = eng({ autoTipCount: 2, r1Spawn: pose(40, 20), flowerPiecesCount: [0, 0, 0, 0], rngSeed: 99 });
        const pos = (x: SimulationEngine) => x.pieces.filter(p => p.type === 'NECTAR' && p.state === 'ON_FIELD').map(p => `${p.x},${p.y}`).join('|');
        assert(pos(t) === pos(t2), 'loading-zone NECTAR placement independent of seed (deterministic slots)');
        const field = t.pieces.filter(p => p.state === 'ON_FIELD');
        let overlap = 0;
        for (let i = 0; i < field.length; i++) for (let j = i + 1; j < field.length; j++) if (Math.hypot(field[i].x - field[j].x, field[i].y - field[j].y) < 2.8) overlap++;
        assert(where(t).pField === 16 && overlap === 0, '16 scattered POLLEN avoid loading-zone NECTAR and each other');
        // 텔레옵 첫 팁 → 재고에서 1개 추가 스폰
        for (let i = 0; i < 200; i++) t.step(SHOOT);
        assert(t.field.hive.tipCount === 1 && t.field.nectarStock === 2, 'teleop tip spawns from remaining stock (3 -> 2)');
      }

      // canIntakeNectar = false: 엔진은 NECTAR를 적재하지 않고, 검증은 오류
      {
        const noN = cfg('robot1', { canIntakeNectar: false });
        const n = eng({ r1Loadout: ['NECTAR', 'POLLEN'], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } }, noN);
        assert(n.r1.controlledPieces.map(p => p.type).join() === 'POLLEN', 'NECTAR stripped from loadout of non-NECTAR robot');
        assert(validateScenario({ allianceColor: 'RED', r1Loadout: ['NECTAR'], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } }, noN, C2).some(i => i.code === 'LOADOUT_NECTAR_NOT_ALLOWED'), 'validate: LOADOUT_NECTAR_NOT_ALLOWED');
      }

      // 검증 규칙
      const codes = (sc: Partial<ScenarioConfig>, c1 = C1) => validateScenario({ allianceColor: 'RED', ...sc }, c1, C2).map(i => i.code);
      assert(codes({ flowerPiecesCount: [5, 4, 4, 4] }).includes('FLOWER_COUNT'), 'validate: FLOWER > 4');
      // 팁 임계 테이블: 도달 조합은 오류, 한 개 모자란 조합은 허용 (시작 NECTAR는 최대 3)
      for (const [n, p] of [[3, 3], [2, 5], [1, 7], [0, 8]]) {
        const small = { flowerPiecesCount: [0, 0, 0, 0] as [number, number, number, number] };
        assert(codes({ ...small, hiveInitialPieces: { nectarCount: n, pollenCount: p } }).includes('HIVE_OVER_THRESHOLD'), `validate: HIVE {N${n},P${p}} reaches tip table -> error`);
        assert(!codes({ ...small, hiveInitialPieces: { nectarCount: n, pollenCount: p - 1 } }).includes('HIVE_OVER_THRESHOLD'), `validate: HIVE {N${n},P${p - 1}} below table -> ok`);
      }
      assert(codes({ gardenPiecesCount: { ally: 8, opponent: 8 } }).includes('POLLEN_TOTAL_EXCEEDED'), 'validate: POLLEN total > 32');
      assert(codes({ gardenPiecesCount: { ally: 9, opponent: 0 } }).includes('GARDEN_COUNT'), 'validate: GARDEN > 8');
      assert(codes({ r1Loadout: ['POLLEN', 'POLLEN', 'POLLEN', 'POLLEN'] }, C3).includes('LOADOUT_OVER_CAPACITY'), 'validate: loadout > capacity');
      assert(codes({ r1Loadout: ['NECTAR'] }).includes('NECTAR_IN_PLAY_EXCEEDED'), 'validate: HIVE 3 + robot 1 NECTAR > 3');
      assert(codes({ autoTipCount: 6 }).includes('AUTO_TIP_COUNT') && codes({ autoTipCount: 1.5 }).includes('AUTO_TIP_COUNT'), 'validate: autoTipCount 0..5 integer');
      // 엔진 안전장치: 검증 실패 값도 잘라서 수용, 총량 보존
      const bad = eng({ flowerPiecesCount: [9, 9, 9, 9], gardenPiecesCount: { ally: 20, opponent: 20 }, hiveInitialPieces: { pollenCount: 5, nectarCount: 5 }, autoTipCount: 10 });
      const types = (t: string) => bad.pieces.filter(p => p.type === t).length;
      assert(bad.field.flowers.every(f => f.pieces.length === 4) && bad.field.hive.nectarInUpwardCell === 3 && bad.field.hive.pollenInUpwardCell === 2 && bad.field.nectarStock === 0 && types('POLLEN') === 32 && types('NECTAR') === 8,
        'engine clamps invalid scenario (flower 4, hive {N3,P2} below table, stock ≥ 0), totals conserved');
    }
  }, TEST_TIMEOUT_MS);

  it('L. 끼인 공 역보정 (로봇-벽/장애물 사이 공)', () => {
    {
      // 로봇 OBB 안으로 공이 파고든 최대 깊이 (원-OBB 겹침 깊이)
      const pen = (e: SimulationEngine, id: string) => {
        const b = e.pieces.find(p => p.id === id)!;
        if (b.state !== 'ON_FIELD') return 0; // 흡입된 기물은 로봇 중심에 동기화되므로 제외
        const hit = testOBBvsCircle(getRobotOBB(e.r1, C1), { center: { x: b.x, y: b.y }, radius: 1.4 });
        return hit.colliding ? hit.depth : 0;
      };
      // 뒷면(인테이크 없음)으로 공을 아래 벽(y=144)에 밀어붙임: heading -90° → 뒤쪽 = +y
      const pinRun = (heading: number, ballDx: number, steps = 150, input = inp('IDLE', 0, 30), c1 = C1) => {
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(70, 110, heading), r2Spawn: pose(30, 30) }, c1);
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x: 70 + ballDx, y: 121 });
        let maxPen = 0;
        for (let i = 0; i < steps; i++) { e.step(input); maxPen = Math.max(maxPen, pen(e, ball.id)); }
        return { e, ball: e.pieces.find(p => p.id === ball.id)!, maxPen };
      };
      let r = pinRun(-Math.PI / 2, 0);
      assert(r.maxPen < 0.05 && Math.abs(r.e.r1.y - (144 - 2.8 - 9)) < 0.1 && r.e.r1.vy === 0,
        `face parallel to wall: robot stops at ball (robot y=${r.e.r1.y.toFixed(2)}, max pen ${r.maxPen.toFixed(3)}in)`);
      r = pinRun(-Math.PI / 2, 7);
      assert(r.maxPen < 0.05, `ball near robot corner also blocks (max pen ${r.maxPen.toFixed(3)}in)`);
      r = pinRun(-Math.PI / 2 + 0.26, 0);
      assert(r.maxPen < 0.05 && Math.abs(r.e.r1.y - (144 - 9 * Math.cos(0.26) - 9 * Math.sin(0.26))) < 0.05, `15° face: ball squeezes out, robot reaches wall (robot y=${r.e.r1.y.toFixed(2)})`);
      // 공을 벽에 누른 채 옆으로 미끄러짐: 접선 속도 보존, 공은 모서리를 돌아 빠져나옴
      {
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(70, 110, -Math.PI / 2), r2Spawn: pose(30, 30) });
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x: 70, y: 121 });
        for (let i = 0; i < 100; i++) e.step(inp('IDLE', 0, 30));
        const x0 = e.r1.x;
        let maxPen = 0;
        // -x 방향으로 미끄러짐 (+x 쪽에는 FLOWER 4 (96, 142)가 있어 막힘)
        for (let i = 0; i < 75; i++) { e.step(inp('IDLE', -25, 30)); maxPen = Math.max(maxPen, pen(e, ball.id)); }
        assert(x0 - e.r1.x > 20 && maxPen < 0.05 && e.r1.y > 134.99, `slides along wall past the ball, then reaches wall (dx ${(e.r1.x - x0).toFixed(1)}in, robot y ${e.r1.y.toFixed(2)})`);
      }
      // HIVE 왼쪽 기둥에 밀어붙임 (기둥 x 47.27 ~ 53.18, 하단 y=91.475, 로봇이 위로 전진, 12-1)
      {
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(50.2, 125, -Math.PI / 2), r2Spawn: pose(30, 30) });
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x: 50.2, y: 112 });
        let maxPen = 0;
        for (let i = 0; i < 150; i++) { e.step(inp('IDLE', 0, -30)); maxPen = Math.max(maxPen, pen(e, ball.id)); }
        assert(maxPen < 0.05 && Math.abs(e.r1.y - (91.475 + 2.8 + 9)) < 0.1, `pinned against HIVE pillar: robot stops (y=${e.r1.y.toFixed(2)})`);
      }
      // 인테이크 면으로 밀어붙이면 겹침 없이 멈췄다가 흡입
      {
        // 흡입 딜레이 1.5초: 공이 벽에 먼저 끼인 뒤 흡입되는 순서를 확인
        const slowIntake = cfg('robot1', { intakeDelay: 1500 });
        const early = pinRun(Math.PI / 2, 0, 60, inp('INTAKING', 0, 30), slowIntake);
        assert(early.maxPen < 0.05 && early.e.r1.controlledPieces.length === 0 && Math.abs(early.e.r1.y - 132.2) < 0.1, 'intake face: ball pinned at wall without overlap before intakeDelay');
        const late = pinRun(Math.PI / 2, 0, 150, inp('INTAKING', 0, 30), slowIntake);
        assert(late.maxPen < 0.05 && late.e.r1.controlledPieces.length === 1, 'intake face: pinned ball intaken after intakeDelay');
      }
      // 막힘 없는 공은 기존대로 로봇 감속 없이 밀려남
      {
        // 열린 공간 (x=120 세로 통로, HIVE는 x ≤ 96.73)
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(120, 90, Math.PI / 2), r2Spawn: pose(30, 30) });
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x: 120, y: 102 });
        for (let i = 0; i < 40; i++) e.step(inp('IDLE', 0, 30));
        const b = e.pieces.find(p => p.id === ball.id)!;
        assert(Math.abs(e.r1.vy - 30) < 1e-9 && b.y > e.r1.y + 9, 'free ball: robot keeps full speed, ball pushed ahead');
      }
      // 두 로봇 사이에 낀 공 (열린 공간 y=120 통로)
      const twoRobots = (p1: RobotPose, p2: RobotPose, ballX: number, v1: number, v2: number) => {
        const e = eng({ ...EMPTY_R1, r1Spawn: p1, r2Spawn: p2 });
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x: ballX, y: 120 });
        let maxPen = 0;
        for (let i = 0; i < 120; i++) {
          e.step(inp('IDLE', v1), inp('IDLE', v2));
          const b = e.pieces.find(p => p.id === ball.id)!;
          if (b.state !== 'ON_FIELD') continue;
          for (const [rs, rc] of [[e.r1, C1], [e.r2, C2]] as const) {
            const h = testOBBvsCircle(getRobotOBB(rs, rc), { center: { x: b.x, y: b.y }, radius: 1.4 });
            if (h.colliding) maxPen = Math.max(maxPen, h.depth);
          }
        }
        return { e, maxPen };
      };
      {
        const { e, maxPen } = twoRobots(pose(40, 120, 0), pose(70, 120, Math.PI), 55, 20, -20);
        assert(maxPen < 0.05 && Math.abs((e.r2.x - e.r1.x) - (18 + 2.8)) < 0.1, `ball squeezed by two converging robots: both stop at ball (gap ${(e.r2.x - e.r1.x - 18).toFixed(2)}in, max pen ${maxPen.toFixed(3)}in)`);
      }
      {
        // R1은 벽(x=0)에 붙어 정지, R2가 공을 R1 쪽으로 밀고 들어옴 → 밀고 들어온 R2가 정지해야 함
        const { e, maxPen } = twoRobots(pose(9, 120, 0), pose(45, 120, Math.PI), 24, 0, -20);
        assert(maxPen < 0.05 && Math.abs(e.r1.x - 9) < 0.01 && Math.abs(e.r2.x - (9 + 18 + 2.8)) < 0.1,
          `ball pushed into a walled robot: pushing robot (R2) stops (R2 x=${e.r2.x.toFixed(2)}, max pen ${maxPen.toFixed(3)}in)`);
      }
    }
  }, TEST_TIMEOUT_MS);

  it('M. HIVE 팁 임계 테이블 / 팁 중 빗맞음 / RP 오토 팁 합산', () => {
    {
      // 시작 {N, P-1}에서 POLLEN 1발 명중 → {N, P} 도달 즉시 팁 (NECTAR 0~3)
      for (const [n, p] of [[0, 8], [1, 7], [2, 5], [3, 4]]) {
        const e = eng({ flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: n, pollenCount: p - 1 } });
        for (let i = 0; i < 15; i++) e.step(SHOOT);
        settle(e);
        const arrive = arrivalOf(e, 15);
        const f = e.getFrame(arrive)!;
        assert(f.field.hive.tipCount === 1 && f.field.hive.isTipping && e.getFrame(arrive - 1)!.field.hive.tipCount === 0,
          `{N${n},P${p - 1}} + 1 POLLEN hit -> tip on the arrival tick (${arrive})`);
      }
      // NECTAR 4, 5개 구간: 런타임 상태를 직접 설정해 확인
      {
        const e = eng({ flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: 3, pollenCount: 0 } });
        e.field.hive.nectarInUpwardCell = 4;
        e.field.hive.pollenInUpwardCell = 1;
        for (let i = 0; i < 15; i++) e.step(SHOOT);
        settle(e);
        assert(e.field.hive.tipCount === 1, '{N4,P1} + 1 POLLEN -> {4,2} tips');
        const e5 = eng({ r1Loadout: ['NECTAR', 'POLLEN'], flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: 2, pollenCount: 0 } });
        e5.field.hive.nectarInUpwardCell = 4;
        for (let i = 0; i < 15; i++) e5.step(SHOOT);
        settle(e5);
        assert(e5.field.hive.tipCount === 1 && e5.timeline[arrivalOf(e5, 15)].field.hive.tipCount === 1, '{N4,P0} + 1 NECTAR -> {5,0} tips with zero POLLEN');
      }
      // 상향 셀 개수는 종류별로 집계, 임계 미도달이면 팁 없음
      {
        const e = eng({ r1Loadout: ['NECTAR', 'POLLEN'], hiveInitialPieces: { nectarCount: 0, pollenCount: 0 }, flowerPiecesCount: [0, 0, 0, 0] });
        for (let i = 0; i < 30; i++) e.step(SHOOT);
        settle(e);
        assert(e.field.hive.nectarInUpwardCell === 1 && e.field.hive.pollenInUpwardCell === 1 && e.field.hive.tipCount === 0, 'counts tracked per type: {N1,P1}, no tip');
      }
      // 팁 진행 중 발사 / 도착은 명중률 100%여도 전부 빗맞음
      // (1발째 15틱 발사 → 도착 틱에 팁, 2~4발째는 팁 전에 발사됐어도 전복 중에 도착하면 반사 방출, 팁 후 발사는 발사 시점에 빗맞음)
      {
        const e = eng({ flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: 3, pollenCount: 3 } });
        for (let i = 0; i < 60; i++) e.step(SHOOT);
        settle(e);
        const f = e.getFrame(e.currentTick)!;
        const rebounds = f.pieces.filter(p => p.type === 'POLLEN' && p.state === 'ON_FIELD' && p.id.startsWith('pollen-')).length;
        assert(f.field.hive.isTipping && f.field.hive.tipCount === 1 && f.field.hive.pollenInUpwardCell === 0 && e.r1.controlledPieces.length === 0 && rebounds >= 3,
          `shots during tipping all miss (accuracy 1.0, ${rebounds} rebounds, new cell still empty)`);
      }
      // RP: 오토 팁 + 텔레옵 팁 합산, 점수는 텔레옵 팁만
      {
        const fin = (autoTipCount: number) => {
          const e = eng({ autoTipCount, r1Spawn: pose(60, 20), flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: 3, pollenCount: 3 } });
          for (let i = 0; i < 20; i++) e.step(SHOOT);
          while (e.currentTick < 6000) e.step();
          return e.getFrame(6000)!;
        };
        const f3 = fin(3), f0 = fin(0), f5 = fin(5);
        assert(f3.field.hive.tipCount === 1 && f3.field.hive.autoTipCount === 3 && f3.rpAchieved.pollinator1 && !f3.rpAchieved.pollinator2, 'auto 3 + teleop 1 = 4 tips -> POLLINATOR 1');
        assert(!f0.rpAchieved.pollinator1, 'auto 0 + teleop 1 -> no POLLINATOR');
        assert(f5.rpAchieved.pollinator1 && !f5.rpAchieved.pollinator2, 'auto 5 + teleop 1 = 6 -> POLLINATOR 1 only');
        const teleopTipPoints = (f: typeof f3) => f.field.hive.tipCount * 20;
        assert(teleopTipPoints(f3) === 20 && f3.totalScore - teleopTipPoints(f3) === f0.totalScore - teleopTipPoints(f0), 'score counts teleop tips only (auto tips add no points)');
      }
    }
  }, TEST_TIMEOUT_MS);

  it('N. FLOWER 투입 요청 시점 거부', () => {
    {
      const everLifted = (e: SimulationEngine, from = 0) => e.timeline.slice(from).some(fr => fr.r2.actionState !== 'IDLE' && fr.r2.actionState !== 'INTAKING');
      // ② 도달 거리 내 FLOWER 없음
      {
        const e = eng({ r2Spawn: pose(60, 120) });
        stepDrop(e, 40);
        assert(!everLifted(e) && e.r2.controlledPieces.length === 4, 'no FLOWER in reach -> lift request refused, stays IDLE');
      }
      // ③ 용량 초과: FLOWER1을 8개로 채운 뒤 1개 투입 → 9개(테이블 최대) → 추가 투입 요청 무시, 리프트는 올린 채 대기
      {
        const e = eng({ r2Spawn: pose(9, 107.9) });
        fillFlower1(e, 8);
        stepDrop(e, 35);                                                  // 35틱: 1개 투입 (8 → 9)
        assert(e.field.flowers[0].pieces.length === 9 && e.r2.actionState === 'FLOWER_READY', 'first drop OK (8 -> 9), then no rearm because next POLLEN would exceed capacity');
        stepDrop(e, 100);
        assert(e.timeline.slice(36).every(fr => fr.r2.actionState === 'FLOWER_READY') && e.r2.controlledPieces.length === 3,
          'holding drop button at full FLOWER: request ignored, lift waits (no repeated cycles)');
      }
      // 연속 투입: 가능할 때는 재장전 (FLOWER2가 비어 있으면 5개까지 연속 투입)
      {
        const e = eng({ flowerPiecesCount: [0, 4, 4, 4], r2Spawn: pose(9, 107.9) });
        stepDrop(e, 25 + 10 * 4);                                         // 올림 25틱 + 투입 10틱 × 4
        assert(e.field.flowers[0].pieces.length === 4 && e.r2.controlledPieces.length === 0, 'continuous drops while allowed (4 POLLEN into empty FLOWER)');
      }
      // ① NECTAR: TELEOP 거부, ENDGAME 수락
      {
        const e = eng({ r2Loadout: ['NECTAR', 'POLLEN'], r2Spawn: pose(9, 107.9), hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } });
        while (e.currentTick < 2990) e.step(undefined, liftDrop(e));
        assert(!everLifted(e), 'NECTAR at front refused for the whole TELEOP phase');
        while (e.currentTick < 3040) e.step(undefined, liftDrop(e));
        const f = e.field.flowers[0];
        assert(f.pieces.some(p => p?.type === 'NECTAR') && e.r2.controlledPieces.length <= 1, 'ENDGAME: NECTAR lift / drop accepted and dropped');
      }
      // 투입 요청 시점 검사: 대기 중에 FLOWER가 가득 차면 투입 요청 무시, 기물 그대로
      {
        const e = eng({ r2Spawn: pose(9, 107.9) });
        e.step(undefined, LIFT);
        assert(e.r2.actionState === 'FLOWER_SETUP', 'lift request accepted (FLOWER1 has room)');
        fillFlower1(e, 9);                                                // 올리는 중 다른 요인으로 9개(가득)가 됨
        stepDrop(e, 40);
        assert(e.field.flowers[0].pieces.length === 9 && e.r2.controlledPieces.length === 4 && e.r2.actionState === 'FLOWER_READY'
          && !e.timeline.some(fr => fr.r2.actionState === 'FLOWER_DROPPING'), 'READY: drop request refused when FLOWER became full, loadout untouched');
      }
      // 안전장치: 투입 중에 FLOWER가 가득 차면 완료 시점에 거부, 기물 그대로 두고 대기 복귀
      {
        const e = eng({ r2Spawn: pose(9, 107.9) });
        while (e.r2.actionState !== 'FLOWER_DROPPING' && e.currentTick < 40) e.step(undefined, liftDrop(e));
        assert(e.r2.actionState === 'FLOWER_DROPPING', 'drop accepted');
        fillFlower1(e, 9);
        for (let i = 0; i < 12; i++) e.step(undefined, LIFT);
        assert(e.field.flowers[0].pieces.length === 9 && e.r2.controlledPieces.length === 4 && e.r2.actionState === 'FLOWER_READY', 'completion-time safety check rejects, loadout untouched, back to READY');
      }
    }
  }, TEST_TIMEOUT_MS);

  it('O. FLOWER 용량 테이블 (21.5in 원통)', () => {
    {
      // 엔진 판정을 직접 확인: 투입 후 {P, N}이 테이블 이내면 투입, 초과면 요청 거부
      // FLOWER는 slot[0] 불변식을 지켜 구성: NECTAR가 있으면 slot[0]은 실제 POLLEN(normal) 또는 빈칸(jam)
      // e = 계산상 POLLEN 수 (jam이면 빈 slot[0] 1개 포함)
      // 21-1 실측 (득점 볼륨 안 최대, 회수구 제외) + slot[0] 1개 = 판정 테이블
      const table: [number, number][] = [[9, 0], [8, 1], [7, 2], [5, 3], [4, 4], [2, 5], [1, 6]];
      const tryDrop = (e: number, nectarInFlower: number, type: 'POLLEN' | 'NECTAR', jam: boolean) => {
        const en = eng({ r2Loadout: [type], r2Spawn: pose(9, 107.9), flowerPiecesCount: [0, 4, 4, 4], hiveInitialPieces: { pollenCount: 0, nectarCount: 0 } });
        while (en.currentTick < 3000) en.step();                           // ENDGAME (NECTAR 투입 허용)
        const f = en.field.flowers[0];
        const pollen = () => { const p = en.pieces.find(q => q.type === 'POLLEN' && (q.state === 'ON_FIELD' || q.state === 'IN_GARDEN'))!; p.state = 'IN_FLOWER'; return p; };
        const nectar = () => { const p = en.pieces.find(q => q.type === 'NECTAR' && q.state !== 'IN_FLOWER' && q.state !== 'CONTROLLED')!; p.state = 'IN_FLOWER'; return p; };
        if (nectarInFlower === 0) f.pieces = Array.from({ length: e }, pollen);
        else if (jam) f.pieces = [null, ...Array.from({ length: nectarInFlower }, nectar), ...Array.from({ length: e - 1 }, pollen)];
        else f.pieces = [pollen(), ...Array.from({ length: nectarInFlower }, nectar), ...Array.from({ length: e - 1 }, pollen)];
        const before = f.pieces.length;
        stepDrop(en, 40);
        assert(f.pieces[0]?.type !== 'NECTAR', 'slot[0] never NECTAR');
        return f.pieces.length - before;
      };
      for (const [p, n] of table) {
        for (const jam of n > 0 ? [false, true] : [false]) {
          const label = `N${n} ${n === 0 ? '' : jam ? '(jam) ' : '(normal) '}`;
          if (p - 1 >= (n > 0 ? 1 : 0)) assert(tryDrop(p - 1, n, 'POLLEN', jam) === 1, `${label}POLLEN ${p - 1} -> ${p} accepted`);
          assert(tryDrop(p, n, 'POLLEN', jam) === 0, `${label}POLLEN ${p} -> ${p + 1} refused`);
        }
      }
      assert(tryDrop(1, 5, 'NECTAR', true) === 1 && tryDrop(1, 6, 'NECTAR', true) === 0, 'NECTAR: {P1,N5} -> {1,6} accepted, {P1,N6} -> N7 refused (max NECTAR 6)');
      assert(tryDrop(2, 5, 'NECTAR', false) === 0, 'NECTAR into {P2,N5}: -> {2,6} exceeds (max P1) refused');
      // slot[0] 불변식: 빈 원통 NECTAR 투입 → [null, N], 하단 추출 후 NECTAR 노출 → [null, N, ...]
      {
        const en = eng({ r2Loadout: ['NECTAR'], r2Spawn: pose(9, 107.9), flowerPiecesCount: [0, 4, 4, 4], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } });
        while (en.currentTick < 3000) en.step();
        stepDrop(en, 40);
        const f = en.field.flowers[0];
        assert(f.pieces.length === 2 && f.pieces[0] === null && f.pieces[1]?.type === 'NECTAR', 'NECTAR into empty FLOWER -> [null, NECTAR] (slot[0] never NECTAR)');
      }
      // NECTAR 잼 상태: 빈 slot[0]을 POLLEN 1개로 계산 (A안)
      const jamDrop = (jammed: boolean, pollenAbove: number) => {
        const e = eng({ r2Spawn: pose(9, 107.9), flowerPiecesCount: [0, 4, 4, 4], hiveInitialPieces: { pollenCount: 0, nectarCount: 1 } });
        const f = e.field.flowers[0];
        const nectar = e.pieces.find(q => q.type === 'NECTAR' && q.state === 'ON_FIELD')!;   // 바닥 산포된 필드 NECTAR 1개
        nectar.state = 'IN_FLOWER';
        const pollen = () => { const p = e.pieces.find(q => q.type === 'POLLEN' && (q.state === 'ON_FIELD' || q.state === 'IN_GARDEN'))!; p.state = 'IN_FLOWER'; return p; };
        f.pieces = jammed ? [null, nectar] : [pollen(), nectar];
        for (let i = 0; i < pollenAbove; i++) f.pieces.push(pollen());
        const before = f.pieces.length;
        stepDrop(e, 35);
        return { added: f.pieces.length - before, e };
      };
      // 잼 [null, N, P×6] = {P6(+가상1)=7, N1} → +1 → 8 ≤ 8 수락 / [null, N, P×7] → 9 > 8 거부
      assert(jamDrop(true, 6).added === 1 && jamDrop(true, 7).added === 0, 'jammed [null, N, P×k]: empty slot[0] counted as POLLEN (k=6 accepted, k=7 refused)');
      // 비잼 [P, N, P×6] = {P7, N1} → +1 → 8 수락 / [P, N, P×7] → 9 거부 → 잼과 같은 한도 (기하 동일)
      assert(jamDrop(false, 6).added === 1 && jamDrop(false, 7).added === 0, 'non-jammed [P, N, P×k]: same limits as jammed (equivalent geometry)');
      // 가상 POLLEN은 득점에 포함되지 않음: [null, N, P×7] (8 슬롯, 실제 기물 8개) → slot[1..] 8개 × 2 + 5 = 21
      {
        const { e } = jamDrop(true, 7);
        while (e.currentTick < 6000) e.step();
        const f = e.field.flowers[0];
        const volume = f.pieces.slice(1).filter(p => p !== null).length;
        assert(f.pieces[0] === null && volume === 8 && f.owner === e.field.allianceColor, `jammed FLOWER scored by real pieces only (slot[1..] = ${volume})`);
      }
    }
  }, TEST_TIMEOUT_MS);

  it('P. 코드 리뷰 반영 (읽기 전용 기록 / 로봇 id / 로딩 존 대칭 / 산포 제외 구역)', () => {
    {
      // 로봇 id는 슬롯으로 강제: 두 설정 id가 같아도 판정 함수에는 슬롯 id 전달
      {
        const shots: string[] = [];
        const same1 = cfg('robot1'), same2 = cfg('robot1');   // 둘 다 'robot1'
        const e = new SimulationEngine(same1, same2, fixedRateShotJudge(({ robotId }) => { shots.push(robotId); return robotId === 'robot1' ? 1 : 0; }), 'RED', { allianceColor: 'RED', r2Spawn: pose(100, 20) });
        assert(e.r1Config.id === 'robot1' && e.r2Config.id === 'robot2', 'config ids forced by slot (r1 = robot1, r2 = robot2)');
        for (let i = 0; i < 15; i++) e.step(SHOOT, SHOOT);
        assert(shots.join() === 'robot1,robot2', `judge receives slot ids (${shots.join()})`);
      }
      // 로딩 존 휴먼 NECTAR 슬롯: RED/BLUE 점대칭
      {
        const pos = (alliance: 'RED' | 'BLUE') => {
          const e = eng({ allianceColor: alliance, autoTipCount: 5, r1Spawn: pose(72, 20), r2Spawn: pose(72, 124) });
          return e.pieces.filter(p => p.type === 'NECTAR' && p.state === 'ON_FIELD').map(p => [p.x, p.y]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        };
        const red = pos('RED'), blue = pos('BLUE').map(([x, y]) => [144 - x, 144 - y]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        assert(red.length === 5 && blue.length === 5 && red.every(([x, y], i) => Math.abs(x - blue[i][0]) < 1e-9 && Math.abs(y - blue[i][1]) < 1e-9), 'human NECTAR slots point-symmetric between RED and BLUE');
        const blueRaw = pos('BLUE');
        assert(Math.abs(Math.max(...blueRaw.map(([x]) => x)) - (144 - 1.8)) < 1e-9, 'BLUE first column flush to wall (x = 142.2)');
      }
      // 산포: GARDEN / 로딩 존(양 진영)과 겹치지 않음 (시드 40개 × POLLEN 24 + NECTAR 3)
      {
        let checked = 0, bad = 0;
        for (let seed = 0; seed < 40; seed++) {
          const e = eng({ rngSeed: seed, flowerPiecesCount: [0, 0, 0, 0], gardenPiecesCount: { ally: 0, opponent: 0 }, hiveInitialPieces: { pollenCount: 0, nectarCount: 0 } });
          for (const p of e.pieces.filter(q => q.state === 'ON_FIELD')) {
            checked++;
            const c = { center: { x: p.x, y: p.y }, radius: p.type === 'POLLEN' ? 1.4 : 1.8 };
            if ([GARDEN_AABB.RED, GARDEN_AABB.BLUE, LOADING_ZONE_AABB.RED, LOADING_ZONE_AABB.BLUE].some(z => testCircleVsAABB(c, z).colliding)) bad++;
          }
        }
        assert(bad === 0 && checked === 40 * 27, `scattered pieces avoid GARDEN / loading zones (${checked} pieces, ${bad} violations)`);
      }
    }
  }, TEST_TIMEOUT_MS);

  it('Q. 탄도 준비 (HIVE 셀 투입구 기하 / 기물별 판정 함수 / 조준점 배치)', () => {
    const near = (a: number, b: number, tol = 1e-3) => Math.abs(a - b) < tol;
    {
      // 투입구 기하: 지면과 60°, 오각형 면적 중심 표면 거리 5.560, 꼭짓점 z = HIVE 직육면체 높이 65.62
      assert(near(HIVE_OPENING_CENTROID_S, 5.5599) && near(HIVE_HEIGHT, 65.6244), `centroid ${HIVE_OPENING_CENTROID_S}, hive height ${HIVE_HEIGHT}`);
      const ro = hiveCellAimPoint('RED', 'OPPOSITE_CELL');
      assert(near(ro.x, 59.25) && near(ro.y, 55.520) && near(ro.z, 58.315), `RED_OPPOSITE aim (${ro.x}, ${ro.y}, ${ro.z})`);
      // 4셀 대칭: RED_AUDIENCE = (x, 144 - y), BLUE_OPPOSITE = (144 - x, y), BLUE_AUDIENCE = (144 - x, 144 - y)
      const ra = hiveCellAimPoint('RED', 'AUDIENCE_CELL'), bo = hiveCellAimPoint('BLUE', 'OPPOSITE_CELL'), ba = hiveCellAimPoint('BLUE', 'AUDIENCE_CELL');
      assert(near(ra.x, ro.x, 1e-9) && near(ra.y, 144 - ro.y, 1e-9) && near(bo.x, 144 - ro.x, 1e-9) && near(bo.y, ro.y, 1e-9)
        && near(ba.x, 144 - ro.x, 1e-9) && near(ba.y, 144 - ro.y, 1e-9) && [ra, bo, ba].every(a => near(a.z, ro.z, 1e-9)), 'aim points symmetric across 4 cells');
      assert(HIVE_RIM_Y.OPPOSITE_CELL > HIVE_AABB.minY && HIVE_RIM_Y.AUDIENCE_CELL < HIVE_AABB.maxY, 'rims lie inside HIVE AABB');
      assert(near(GRAVITY, 386.09, 0.01), `gravity ${GRAVITY} in/s^2`);
      assert((['POLLEN', 'NECTAR'] as const).every(t => PIECE_PHYSICS[t].landingSpeedRetention > 0 && PIECE_PHYSICS[t].landingSpeedRetention <= 1), 'landing speed retention in (0, 1]');
    }
    {
      // 판정 함수는 발사 기물 종류를 받음 (FIFO 순서): 종류별 확률 (POLLEN 1, NECTAR 0)
      const types: string[] = [];
      const byType = fixedRateShotJudge(({ pieceType }) => { types.push(pieceType); return pieceType === 'POLLEN' ? 1 : 0; });
      const e = eng({ r1Loadout: ['NECTAR', 'POLLEN'], hiveInitialPieces: { pollenCount: 0, nectarCount: 2 } }, C1, C2, byType);
      for (let i = 0; i < 40; i++) e.step(SHOOT);
      settle(e);
      assert(types.join() === 'NECTAR,POLLEN', `judge receives piece types in FIFO order (${types.join()})`);
      assert(e.field.hive.nectarInUpwardCell === 2 && e.field.hive.pollenInUpwardCell === 1, 'NECTAR missed (p = 0), POLLEN hit (p = 1)');
      // HIVE 내부 기물은 상향 셀 조준점 바닥 정사영에 배치
      const aim = hiveCellAimPoint('RED', e.field.hive.upwardCell);
      const inHive = e.pieces.filter(p => p.state === 'IN_HIVE');
      assert(inHive.length === 3 && inHive.every(p => near(p.x, aim.x, 1e-9) && near(p.y, aim.y, 1e-9)), 'IN_HIVE pieces placed at aim point projection');
    }
  }, TEST_TIMEOUT_MS);

  it('R. 실제 궤적 명중 판정 (12-11): 편차 궤적 1개 → 투입구 판정, 명중은 투입구 통과점 도착, 조준 범위 컷 없음', () => {
    const near = (x: number, y: number, tol: number) => Math.abs(x - y) < tol;
    // 고각 슈터 (발사구 14 in, 발사각 70°), 스윗스팟 (60.5, 134.5). 샘플 수를 줄여 v0만 빠르게 탐색
    const ballistics = { dz: 39.5, shooterPitch: (70 * Math.PI) / 180, sweetSpot: { x: 60.5, y: 134.5 }, shooterOffset: 6 };
    const robotLUTs = generateRobotLUTs(ballistics, { length: 18, width: 18 }, { samples: 20, searchSamples: 300 });
    assert(robotLUTs.issues.length === 0, 'LUT generated');
    // 비행 / 판정은 같은 슈터 탄도(발사구 / 발사각 / 탐색한 v0 / 발사 편차)를 사용
    const shooter = shooterBallisticsFrom(ballistics, robotLUTs);
    assert(shooter.POLLEN.headingNoiseRad === 0.02 && shooter.POLLEN.v0NoisePercent === 0.02 && shooter.POLLEN.pitchNoiseRad === 0.006, 'shooter ballistics carry the default shot noise');
    const aim = hiveCellAimPoint('RED', 'AUDIENCE_CELL');
    // 사격 결과: 판정 결과 기록 + HIVE 적재 / 팁 (시작 HIVE {N3, P3}: POLLEN 1발 명중으로 팁)
    const shoot = (x: number, y: number, heading: number, config = C1) => {
      const judged: ShotJudgement[] = [];
      const spy: ShotJudge = (input) => { const j = judgeShotTrajectory(input); judged.push(j); return j; };
      const e = new SimulationEngine(config, C2, spy, 'RED',
        { allianceColor: 'RED', r1Spawn: pose(x, y, heading), r2Spawn: pose(20, 20), hiveInitialPieces: { nectarCount: 3, pollenCount: 2 } }, // 한 발이면 팁 (21-1 정정 임계 {3,3})
        { robot1: shooter, robot2: shooter });
      for (let i = 0; i < 80; i++) e.step(SHOOT);
      settle(e);
      return { e, judged, tips: e.field.hive.tipCount, scoredNothing: e.field.hive.tipCount === 0 && e.field.hive.pollenInUpwardCell === 2, upward: e.field.hive.upwardCell };
    };
    const onTarget = bearingTo(60.5, 134.5, aim.x, aim.y);
    const sweet = shoot(60.5, 134.5, onTarget);
    const first = sweet.e.getFrame(15)!.field.pendingShots[0];
    assert(sweet.judged.length === 4 && sweet.judged[0].hit && first.result === 'HIT', `sweet spot: first shot hits (${sweet.judged.map(j => j.hit)})`);
    // 명중 도착점 = 그 편차 궤적의 투입구 통과점 (조준점이 아님), 발사 기록 = 실제 궤적
    const c = sweet.judged[0].crossing!;
    assert(near(first.toX, c.x, 1e-9) && near(first.toY, c.y, 1e-9) && near(first.toZ, c.z, 1e-9) && near(first.contactTime, c.t, 1e-12), 'hit arrives at the crossing point');
    assert(first.heading === sweet.judged[0].trajectory.heading && first.v0 === sweet.judged[0].trajectory.v0 && first.pitch === sweet.judged[0].trajectory.pitch, 'flight record = judged trajectory');
    assert(!near(first.toX, aim.x, 1e-6) || !near(first.toZ, aim.z, 1e-6), 'perturbed crossing differs from the aim point');
    assert(first.arriveTick === 15 + Math.max(1, Math.round(c.t / DT)), 'arrival tick from the crossing time');
    // 1발째 명중 도착 → 팁 → 상향 셀 OPPOSITE (팁 중 도착 / 팁 뒤 발사는 득점 없음)
    assert(sweet.tips === 1 && sweet.upward === 'OPPOSITE_CELL' && sweet.e.field.hive.pollenInUpwardCell === 0, 'one tip; shots arriving during the tip are rejected');
    // 판정 함수 입력: 명목 궤적 = 비행 계획의 명목 궤적, 편차 = 슈터 탄도 값, 난수 6개
    {
      let seen: Parameters<ShotJudge>[0] | null = null;
      const e = new SimulationEngine(C1, C2, (input) => { seen ??= input; return judgeShotTrajectory(input); }, 'RED',
        { allianceColor: 'RED', r1Spawn: pose(60.5, 134.5, onTarget), r1Loadout: ['POLLEN'] }, { robot1: shooter });
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const plan = planShotFlight({ robotX: e.r1.x, robotY: e.r1.y, robotHeading: e.r1.heading, shooter: C1, ballistics: shooter.POLLEN, pieceType: 'POLLEN', alliance: 'RED', upwardCell: 'AUDIENCE_CELL', hit: false });
      const input = seen!;
      assert(input.rolls.length === 6 && input.rolls.every(u => u >= 0 && u < 1) && input.noise.headingNoiseRad === 0.02, 'judge receives 6 uniform rolls and the shooter noise');
      assert(input.nominal.heading === plan.heading && input.nominal.v0 === plan.v0 && input.nominal.x === plan.from.x, 'nominal trajectory = planShotFlight nominal');
    }
    // 고정형: 이전 허용 오차(3°) 밖이어도 궤적이 입구로 들어가면 명중 (조준 범위 컷 없음)
    const offAim = shoot(60.5, 134.5, onTarget + (5 * Math.PI) / 180);
    assert(offAim.judged[0].hit && offAim.tips === 1, `FIXED 5° off the aim point still hits (${offAim.judged.map(j => j.hit)})`);
    // 크게 빗나간 방향 / 명중 띠 밖은 득점 없음
    const wide = shoot(60.5, 134.5, onTarget + 0.6);
    assert(wide.judged.every(j => !j.hit) && wide.scoredNothing, 'FIXED 34° off -> no hit');
    const far = shoot(20.5, 20.5, bearingTo(20.5, 20.5, aim.x, aim.y));
    assert(far.judged.length >= 3 && far.judged.every(j => !j.hit) && far.scoredNothing, 'outside the hit band -> no hit');
    // 터렛형: 범위 밖이면 가까운 한계각으로 쏘고, 그 궤적이 들어가면 명중 (범위 밖 = 확률 0 아님)
    const turret = cfg('robot1', { turretType: 'TURRET', turretRange: [0.05, 0.5] }); // 조준 방향(Δψ = 0)이 범위 밖 → 한계각 0.05 rad (≈ 2.9°)
    const turretShot = shoot(60.5, 134.5, onTarget, turret);
    const tf = turretShot.e.getFrame(15)!.field.pendingShots[0];
    assert(near(tf.heading, onTarget + 0.05, 0.1) && turretShot.judged[0].hit, `TURRET out of range fires at the limit and can hit (${turretShot.judged.map(j => j.hit)})`);
    // TIP 진행 중 발사: 궤적이 입구로 들어가도 빗맞음 → HIVE 직육면체 충돌로 튕김
    {
      const judged: ShotJudgement[] = [];
      const e = new SimulationEngine(C1, C2, (input) => { const j = judgeShotTrajectory(input); judged.push(j); return j; }, 'RED',
        { allianceColor: 'RED', r1Spawn: pose(60.5, 134.5, onTarget), r1Loadout: ['POLLEN'] }, { robot1: shooter });
      // TIP 진행 중으로 고정 (방출되지 않는 낙하 1개)
      e.field.hive.isTipping = true;
      e.field.hive.pendingDrops = [{ pieceId: 'none', type: 'POLLEN', targetX: 0, targetY: 0, settleTime: 99 }];
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const shot = e.field.pendingShots[0];
      const t = { x: shot.fromX, y: shot.fromY, z: shot.fromZ, heading: shot.heading, v0: shot.v0, pitch: shot.pitch };
      assert(judged[0].hit && hiveCellCrossing(t, 'RED', 'AUDIENCE_CELL', PIECE_PHYSICS.POLLEN.radius) !== null, 'the judged trajectory enters the opening');
      assert(shot.result === 'MISS_HIVE' && shot.segments.length > 0, `shot during a tip bounces off the HIVE box (${shot.result})`);
    }
  }, TEST_TIMEOUT_MS);

  it('S. 발사 비행 처리 (발사 / 도착 분리, IN_FLIGHT, 비행 대기열)', () => {
    const near = (a: number, b: number, tol: number) => Math.abs(a - b) < tol;
    const aim = hiveCellAimPoint('RED', 'AUDIENCE_CELL');
    const front = pose(60.5, 130.5, bearingTo(60.5, 130.5, aim.x, aim.y));
    // 명중 (P = 1): 발사 틱에 IN_FLIGHT + 대기열 등록, 도착 틱에 HIVE 적재
    {
      const e = eng({ r1Spawn: front, r1Loadout: ['POLLEN'] });
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const shot = e.field.pendingShots[0];
      const piece = e.pieces.find(p => p.id === shot?.pieceId)!;
      assert(shot !== undefined && shot.result === 'HIT' && shot.launchTick === 15 && shot.targetCell === 'AUDIENCE_CELL', 'hit shot queued at launch');
      assert(piece.state === 'IN_FLIGHT' && near(piece.x, shot.fromX, 1e-9) && near(piece.y, shot.fromY, 1e-9) && piece.vx === 0, 'piece IN_FLIGHT at the launch point');
      assert(near(shot.toX, aim.x, 1e-9) && near(shot.toY, aim.y, 1e-9) && near(shot.toZ, aim.z, 1e-9), 'hit arrives at the aim point');
      const T = Math.hypot(aim.x - shot.fromX, aim.y - shot.fromY) / (shot.v0 * Math.cos(shot.pitch));
      assert(shot.arriveTick === 15 + Math.max(1, Math.round(T / DT)), `arrive tick = launch + round(T / dt) (T ${T.toFixed(3)} s)`);
      settle(e);
      const before = e.getFrame(shot.arriveTick - 1)!, at = e.getFrame(shot.arriveTick)!;
      assert(before.pieces.find(p => p.id === shot.pieceId)!.state === 'IN_FLIGHT' && before.field.hive.pollenInUpwardCell === 0, 'still in flight one tick before arrival');
      assert(at.pieces.find(p => p.id === shot.pieceId)!.state === 'IN_HIVE' && at.field.hive.pollenInUpwardCell === 1 && at.field.pendingShots.length === 0, 'scored on the arrival tick');
      // 기록 보호: 발사 틱 프레임의 대기열은 이후 변경과 분리 (스냅샷 복제)
      assert(e.getFrame(14)!.field.pendingShots.length === 0 && e.getFrame(15)!.field.pendingShots.length === 1 && e.getFrame(15)!.pieces.find(p => p.id === shot.pieceId)!.state === 'IN_FLIGHT',
        'past frames keep their own flight queue snapshot (before launch empty, launch tick 1)');
      {
        // 기록 보호: 프레임의 대기열 / 항목은 엔진 작업본과 별개 객체
        const live = eng({ r1Spawn: front, r1Loadout: ['POLLEN'] });
        for (let i = 0; i < 15; i++) live.step(SHOOT);
        const frameShots = live.getFrame(15)!.field.pendingShots;
        assert(frameShots !== live.field.pendingShots && frameShots[0] !== live.field.pendingShots[0] && frameShots[0].segments !== live.field.pendingShots[0].segments,
          'recorded flight queue (and its segments) is a copy of the live queue');
      }
    }
    // 빗맞음 + HIVE 충돌 (P = 0, 정면): 첫 접촉점에서 바깥으로 반사, 바닥에 닿을 때까지 비행 유지 (08-2)
    // (시드 11: 반사 산포가 쏜 로봇 범퍼 쪽으로 떨어지는 경우 — 아래 착지 겹침 보정 확인용)
    {
      const e = eng({ r1Spawn: front, r1Loadout: ['POLLEN'], rngSeed: 11 }, C1, C2, fixedP(0));
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const shot = e.field.pendingShots[0];
      assert(shot.result === 'MISS_HIVE' && near(shot.toY, HIVE_AABB.maxY + PIECE_PHYSICS.POLLEN.radius, 1e-6), `miss hits the HIVE front face (y ${shot.toY.toFixed(3)})`);
      const contactTick = 15 + Math.round(shot.contactTime / DT);
      const landTime = shot.segments[shot.segments.length - 1].t1;
      assert(shot.segments.length > 0 && shot.segments[0].vy > 0 && shot.arriveTick === 15 + Math.round(landTime / DT) && shot.arriveTick > contactTick + 5,
        `falls after the contact (contact tick ${contactTick}, landing tick ${shot.arriveTick})`);
      settle(e);
      assert(e.getFrame(shot.arriveTick - 1)!.pieces.find(p => p.id === shot.pieceId)!.state === 'IN_FLIGHT', 'still in flight (falling) one tick before landing');
      const piece = e.getFrame(shot.arriveTick)!.pieces.find(p => p.id === shot.pieceId)!;
      assert(piece.state === 'ON_FIELD' && piece.y > HIVE_AABB.maxY && piece.vy > 0 && near(piece.vy, shot.landingVy, 1e-9), 'lands in front of the HIVE face, moving outward');
      // 반사된 공이 쏜 로봇 앞 범퍼에 걸쳐 떨어짐 → 착지 겹침 보정으로 바로 옆 빈 자리 (12-10, 상세는 AD)
      const robot = e.getFrame(shot.arriveTick)!.r1;
      assert(testOBBvsCircle(getRobotOBB(robot, C1), { center: { x: shot.landX, y: shot.landY }, radius: PIECE_PHYSICS.POLLEN.radius }).colliding, 'planned landing touches the shooting robot');
      assert(!testOBBvsCircle(getRobotOBB(robot, C1), { center: { x: piece.x, y: piece.y }, radius: PIECE_PHYSICS.POLLEN.radius }).colliding && near(Math.hypot(piece.x - shot.landX, piece.y - shot.landY), LANDING_SEARCH_STEP, 1e-9),
        'moved to the nearest free spot (first search ring)');
    }
    // 무효 명중: 명중으로 발사됐지만 도착 시점에 HIVE 전복 중 → 조준점에서 셀 앞면 바깥으로 반사 낙하 (08-2)
    {
      // 상향 셀 {NECTAR 3, POLLEN 3}: 첫 발 명중 도착으로 팁, 둘째 발(팁 전 발사)은 전복 중 도착
      const e = eng({ r1Spawn: front, r1Loadout: ['POLLEN', 'POLLEN'], hiveInitialPieces: { nectarCount: 3, pollenCount: 3 } }, C1, C2, fixedP(1));
      for (let i = 0; i < 30; i++) e.step(SHOOT);
      const launched = e.field.pendingShots.find(sh => sh.launchTick === 30)!;
      const hitArrive = launched.arriveTick;
      assert(launched.result === 'HIT', 'second shot launched as a hit (before the tip)');
      while (e.currentTick < hitArrive) e.step();
      const voided = e.field.pendingShots.find(sh => sh.launchTick === 30)!;
      assert(e.field.hive.tipCount === 1 && e.field.hive.isTipping, 'first shot tipped the HIVE, still tipping at the second arrival');
      assert(voided.result === 'MISS_HIVE' && voided.segments.length > 0 && voided.arriveTick > hitArrive && voided.segments[0].t0 === voided.contactTime,
        `voided hit falls from the aim point (aim tick ${hitArrive} -> landing tick ${voided.arriveTick})`);
      assert(e.pieces.find(p => p.id === voided.pieceId)!.state === 'IN_FLIGHT' && e.getFrame(hitArrive)!.field.pendingShots.some(sh => sh.launchTick === 30 && sh.result === 'MISS_HIVE'),
        'piece stays IN_FLIGHT; the aim-tick frame records the voided flight');
      settle(e);
      const piece = e.getFrame(voided.arriveTick)!.pieces.find(p => p.id === voided.pieceId)!;
      assert(piece.state === 'ON_FIELD' && near(piece.y, voided.landY, 1e-9) && piece.y > HIVE_AABB.maxY + PIECE_PHYSICS.POLLEN.radius && e.field.hive.pollenInUpwardCell === 0,
        'lands in front of the AUDIENCE cell, not scored');
    }
    // 빗맞음 + 바닥 착지 (HIVE 반대쪽을 향한 고정형): 사거리 지점에 착지, 수평 속도 × landingSpeedRetention
    {
      const e = eng({ r1Spawn: pose(72, 110, 0), r1Loadout: ['POLLEN'] }, C1, C2, fixedP(0));
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const shot = e.field.pendingShots[0];
      const plan = planShotFlight({ robotX: e.r1.x, robotY: e.r1.y, robotHeading: e.r1.heading, shooter: C1, ballistics: DEFAULT_SHOOTER_BALLISTICS, pieceType: 'POLLEN', alliance: 'RED', upwardCell: 'AUDIENCE_CELL', hit: false });
      assert(shot.result === 'MISS_FLOOR' && plan.result === 'MISS_FLOOR' && near(shot.toX, plan.to.x, 1e-9) && near(shot.landingVx, plan.landingVx, 1e-9), 'engine uses planShotFlight');
      settle(e);
      const piece = e.getFrame(shot.arriveTick)!.pieces.find(p => p.id === shot.pieceId)!;
      // 착지 틱에 물리가 한 번 더 돌기 전 상태로 배치되므로 도착 프레임의 속도는 착지 속도
      assert(piece.state === 'ON_FIELD' && near(piece.x, shot.toX, 1e-9) && shot.landX === shot.toX && shot.segments.length === 0 && near(piece.vx, shot.landingVx, 1e-9) && shot.landingVx > 0,
        'lands on the floor with retained horizontal speed');
    }
    // 난수는 발사마다 8개 (12-11: 편차 6 + 반사 산포 2): 첫 발의 명중 여부와 무관하게 둘째 발의 반사 난수가 같음
    {
      const second = (p1: number) => {
        let n = 0;
        const e = eng({ r1Spawn: front, r1Loadout: ['POLLEN', 'POLLEN'] }, C1, C2, fixedRateShotJudge(() => (n++ === 0 ? p1 : 0)));
        for (let i = 0; i < 30; i++) e.step(SHOOT);
        return { shot: e.field.pendingShots.find(s => s.launchTick === 30)!, rng: e.currentTimeline.rngStates };
      };
      const a = second(1), b = second(0);
      assert(a.shot.bounceRestitutionRoll === b.shot.bounceRestitutionRoll && a.shot.bounceAngleRoll === b.shot.bounceAngleRoll, 'RNG consumption per shot is outcome independent');
      // Mulberry32 상태는 난수 1개마다 0x6d2b79f5씩 증가 → 발사 틱의 상태 차이 = 8개
      const draws = (rng: readonly number[], t: number) => Math.round((((rng[t] - rng[t - 1]) >>> 0) * 1) / 0x6d2b79f5);
      const eight = (Math.imul(8, 0x6d2b79f5) >>> 0);
      assert(((a.rng[15] - a.rng[14]) >>> 0) === eight && ((a.rng[30] - a.rng[29]) >>> 0) === eight && ((b.rng[30] - b.rng[29]) >>> 0) === eight,
        `8 random numbers per shot (tick 15: ${draws(a.rng, 15)})`);
    }
    // 스크러빙: 비행 중 틱으로 되감아 같은 입력으로 재시뮬레이션하면 동일
    {
      const e = eng({ r1Spawn: front });
      for (let i = 0; i < 70; i++) e.step(SHOOT);
      settle(e);
      const original = JSON.stringify(e.timeline);
      const mid = e.timeline.findIndex(f => f.field.pendingShots.length > 0) + 3;
      e.scrubTo(mid);
      while (e.currentTick < 70) e.step(SHOOT);
      settle(e);
      assert(JSON.stringify(e.timeline) === original, `re-simulation from a mid-flight tick (${mid}) is identical`);
    }
    // 0:00에 비행 중인 공은 정착 구간에서 도착해 판정에 반영 (12-15, 이전: 반영 안 됨)
    {
      const e = eng({ r1Spawn: front, r1Loadout: ['POLLEN'], hiveInitialPieces: { nectarCount: 3, pollenCount: 1 } }); // 도착해도 팁 미달
      while (e.currentTick < 5975) e.step(); // 발사는 0:00 전 (6000틱에 딜레이가 끝나는 발사는 나가지 않음 — AG)
      while (e.currentTick < 6000) e.step(SHOOT);
      const at0 = e.getFrame(6000)!;
      const end = e.endFrame!;
      assert(at0.field.pendingShots.length === 1 && at0.field.pendingShots[0].arriveTick > 6000 && at0.field.hive.pollenInUpwardCell === 1, 'flight still pending at 0:00');
      assert(end.tick >= at0.field.pendingShots[0].arriveTick && end.field.pendingShots.length === 0 && end.field.hive.pollenInUpwardCell === 2, `landed in the CELL in the settle frames (judged at ${end.tick})`);
    }
  }, TEST_TIMEOUT_MS);

  it('T. FLOWER 리프트 FSM (올림 / 대기 / 투입 / 내림)', () => {
    // 기준: flowerSetupDelay 500 ms = 25틱, flowerDropDelay 200 ms = 10틱, R2는 FLOWER1 옆(도달 거리 안)에 정지
    const near = () => eng({ r2Spawn: pose(9, 107.9) });
    const states = (e: SimulationEngine) => e.timeline.map(fr => fr.r2.actionState);
    const firstTick = (e: SimulationEngine, s: string, from = 0) => states(e).indexOf(s as never, from);
    const flowerCount = (e: SimulationEngine, tick: number) => e.getFrame(tick)!.field.flowers[0].pieces.length;
    const lowerDuration = (e: SimulationEngine, from: number) => {   // 내림 시작 틱 ~ IDLE 복귀 틱 (타이머 차감 횟수)
      const start = firstTick(e, 'FLOWER_LOWERING', from);
      return firstTick(e, 'IDLE', start) - start + 1;
    };
    const raiseToReady = (e: SimulationEngine) => { while (e.r2.actionState !== 'FLOWER_READY' && e.currentTick < 60) e.step(undefined, LIFT); };

    // IDLE에서 투입 요청은 무효 (리프트가 올라가 있지 않음)
    {
      const e = near();
      for (let i = 0; i < 40; i++) e.step(undefined, DROP);
      assert(states(e).every(s => s === 'IDLE') && e.field.flowers[0].pieces.length === 4 && e.r2.controlledPieces.length === 4, 'IDLE + FLOWER_DROPPING request -> ignored (no lift, no drop)');
    }
    // 올림 요청 유지: 25틱 올린 뒤 대기, 투입 없이 계속 대기
    {
      const e = near();
      for (let i = 0; i < 60; i++) e.step(undefined, LIFT);
      assert(firstTick(e, 'FLOWER_SETUP') === 1 && firstTick(e, 'FLOWER_READY') === 25, `raise takes flowerSetupDelay (READY at tick 25, got ${firstTick(e, 'FLOWER_READY')})`);
      assert(states(e).slice(25).every(s => s === 'FLOWER_READY') && e.field.flowers[0].pieces.length === 4 && e.r2.controlledPieces.length === 4, 'holding lift -> waits in READY, never drops by itself');
    }
    // 대기 중 투입 탭 1틱: 투입은 커밋되어 정확히 1개, 이후 대기 복귀
    {
      const e = near();
      raiseToReady(e);
      const t0 = e.currentTick;
      e.step(undefined, DROP);
      for (let i = 0; i < 20; i++) e.step(undefined, LIFT);
      assert(e.field.flowers[0].pieces.length === 5 && e.r2.controlledPieces.length === 3 && e.r2.actionState === 'FLOWER_READY', 'READY + 1-tick drop tap -> exactly one drop, back to READY');
      assert(flowerCount(e, t0 + 9) === 4 && flowerCount(e, t0 + 10) === 5, 'drop completes after flowerDropDelay (10 ticks)');
    }
    // 대기 중 내림: flowerSetupDelay(25틱) 동안 내린 뒤 IDLE
    {
      const e = near();
      raiseToReady(e);
      const t0 = e.currentTick;
      for (let i = 0; i < 40; i++) e.step(undefined, inp('IDLE'));
      assert(lowerDuration(e, t0) === 25 && e.r2.actionState === 'IDLE', `lower from READY takes flowerSetupDelay (25 ticks, got ${lowerDuration(e, t0)})`);
    }
    // 올리는 중 내림: 올린 시간(10틱)만큼만 내림
    {
      const e = near();
      for (let i = 0; i < 10; i++) e.step(undefined, LIFT);
      for (let i = 0; i < 30; i++) e.step(undefined, inp('IDLE'));
      assert(firstTick(e, 'FLOWER_LOWERING') === 11 && lowerDuration(e, 0) === 10, `cancel while raising -> lower for the raised time (10 ticks, got ${lowerDuration(e, 0)})`);
      assert(firstTick(e, 'FLOWER_READY') < 0 && e.r2.controlledPieces.length === 4, 'cancelled lift never reaches READY, nothing dropped');
    }
    // 제동 중(아직 올리지 않음) 내림: 즉시 IDLE
    {
      const e = near();
      for (let i = 0; i < 3; i++) e.step(undefined, inp('IDLE', 0, -30));   // 천천히 FLOWER 쪽으로 이동 (도달 거리 유지)
      e.step(undefined, LIFT);
      const f4 = e.getFrame(4)!.r2;
      assert(f4.actionState === 'FLOWER_SETUP' && f4.isBraking, 'lift accepted while moving -> braking, timer not started');
      e.step(undefined, inp('IDLE'));
      assert(e.r2.actionState === 'IDLE' && firstTick(e, 'FLOWER_LOWERING') < 0, 'cancel before any raise -> IDLE immediately (no lowering)');
    }
    // 투입 중 내림 요청은 무시: 투입 완료 → 대기 복귀 후에 내림
    {
      const e = near();
      raiseToReady(e);
      const t0 = e.currentTick;
      e.step(undefined, DROP);
      for (let i = 0; i < 40; i++) e.step(undefined, inp('IDLE'));
      const dropTick = t0 + 10;
      assert(flowerCount(e, dropTick) === 5 && e.getFrame(dropTick)!.r2.actionState === 'FLOWER_READY', 'lower request during DROPPING ignored: drop completes, back to READY');
      assert(firstTick(e, 'FLOWER_LOWERING', t0) === dropTick + 1 && lowerDuration(e, t0) === 25 && e.r2.actionState === 'IDLE', 'then lowers from READY (25 ticks) to IDLE');
    }
    // 내림 중 올림 요청은 무시, IDLE 복귀 후 다시 올림 가능
    {
      const e = near();
      raiseToReady(e);
      const t0 = e.currentTick;
      e.step(undefined, inp('IDLE'));
      for (let i = 0; i < 30; i++) e.step(undefined, LIFT);
      const idleTick = firstTick(e, 'IDLE', t0);
      assert(lowerDuration(e, t0) === 25 && states(e).slice(t0 + 1, idleTick).every(s => s === 'FLOWER_LOWERING'), 'lift request during LOWERING ignored (lowering completes)');
      assert(e.getFrame(idleTick + 1)!.r2.actionState === 'FLOWER_SETUP', 'after IDLE, lift request accepted again');
    }
    // 리프트 상태에서 슈팅 / 흡입 불가: 슈팅 요청은 내림 요청으로 해석, 내린 뒤 IDLE에서 발사
    {
      const e = near();
      raiseToReady(e);
      const t0 = e.currentTick;
      for (let i = 0; i < 40; i++) e.step(undefined, SHOOT);
      const idleTick = firstTick(e, 'IDLE', t0);
      assert(firstTick(e, 'FLOWER_LOWERING', t0) === t0 + 1 && idleTick > t0 && firstTick(e, 'SHOOTING', t0) === idleTick + 1, 'SHOOT in READY -> lower first, shooting only after IDLE');
      assert(e.timeline.slice(0, idleTick + 1).every(fr => fr.field.pendingShots.length === 0), 'no shot fired while lift is up');
      const g = near();
      raiseToReady(g);
      for (let i = 0; i < 5; i++) g.step(undefined, INTAKE);
      assert(g.r2.actionState === 'FLOWER_LOWERING', 'INTAKE in READY -> lowering (no intake while lifted)');
    }
    // 리프트 상태는 Stationary Lock: 주행 입력이 있어도 정지 유지
    {
      const e = near();
      for (let i = 0; i < 40; i++) e.step(undefined, inp('FLOWER_SETUP', 40, 0, 2));
      assert(e.r2.actionState === 'FLOWER_READY' && e.r2.x === 9 && e.r2.y === 107.9 && e.r2.heading === 0, 'drive input ignored while raising / waiting');
    }
  }, TEST_TIMEOUT_MS);

  it('U. 경기 종료 득점 내역 (scoreBreakdown, 08-3)', () => {
    // 기본 경기 (입력 없음): 두 진영 모두 R1이 로딩 존 스폰(주차, BLUE 기본 = RED 기본의 점대칭 — 14-1a) / 아군 GARDEN 4개, 팁 / FLOWER 없음
    // 상향 셀에는 오토 기본 배치 NECTAR 3개가 남음 (CELL 3 × 2 = 6, 12-13)
    for (const alliance of ['RED', 'BLUE'] as const) {
      const e = eng({ allianceColor: alliance });
      e.runFullMatch();
      const last = e.getFrame(6000)!;
      const b = last.scoreBreakdown!;
      const allyGarden = e.pieces.filter(p => p.state === 'IN_GARDEN' && testCircleVsAABB({ center: { x: p.x, y: p.y }, radius: PIECE_PHYSICS[p.type].radius }, GARDEN_AABB[alliance]).colliding).map(p => p.id);
      assert(e.timeline.slice(0, 6000).every(f => f.scoreBreakdown === null), `${alliance}: no breakdown before the final tick`);
      assert(b !== null && b.hive === 0 && b.flower === 0 && b.garden === 4 && b.park === 5 && b.cell === 6 && last.totalScore === 15, `${alliance}: garden 4 + park 5 + cell 6 = 15`);
      assert(b.cellPieces.nectar === 3 && b.cellPieces.pollen === 0, `${alliance}: 3 staged NECTAR left in the upward CELL`);
      assert(b.gardenPieces.nectar === 0 && b.gardenPieces.pollen === 4, `${alliance}: GARDEN pieces by type (4 staged POLLEN)`);
      assert(b.parkedRobots.join() === 'robot1' && b.gardenPieceIds.slice().sort().join() === allyGarden.sort().join(), `${alliance}: parked robot / counted garden pieces identified`);
      assert(b.flowers.map(f => f.id).join() === e.field.flowers.map(f => f.id).join() && b.flowers.every(f => !f.owned && f.points === 0 && f.scoringPieces === 3), `${alliance}: 4 FLOWERs (POLLEN only, slot[1..] 3) not owned`);
    }
    // 전 항목: 팁 1회(20) + FLOWER 1개 소유(slot[1..] 2개 × 2 + 5 = 9) + GARDEN 4 + 주차 1대(5) = 38, 팁 후 새 상향 셀은 비어 CELL 0
    const build = () => {
      const aim = hiveCellAimPoint('RED', 'AUDIENCE_CELL');
      const e = eng({
        r1Spawn: pose(60.5, 130.5, bearingTo(60.5, 130.5, aim.x, aim.y)), r2Spawn: pose(9, 36), r1Loadout: ['POLLEN'],
        hiveInitialPieces: { nectarCount: 2, pollenCount: 4 }, flowerPiecesCount: [0, 4, 4, 4],
      });
      // FLOWER 1 = [POLLEN, NECTAR, POLLEN] (바닥 산포 기물을 옮겨 담음 — slot[0] 제외 2개, 아군 NECTAR 포함)
      const take = (type: 'POLLEN' | 'NECTAR') => { const p = e.pieces.find(q => q.type === type && q.state === 'ON_FIELD')!; p.state = 'IN_FLOWER'; return p; };
      e.field.flowers[0].pieces = [take('POLLEN'), take('NECTAR'), take('POLLEN')];
      // runFullMatch()는 reset()으로 위 배치를 지우므로 직접 진행: R1 1발 발사 후 입력 없음
      while (e.currentTick < 6000) e.step(e.currentTick < 15 ? SHOOT : undefined);
      return e;
    };
    const e = build();
    const last = e.getFrame(6000)!;
    const b = last.scoreBreakdown!;
    assert(b.hive === 20 && last.field.hive.tipCount === 1, `one tip -> hive 20 (${b.hive})`);
    assert(b.flowers[0].owned && b.flowers[0].scoringPieces === 2 && b.flowers[0].points === 9 && b.flower === 9 && b.flowers.slice(1).every(f => !f.owned && f.points === 0),
      `FLOWER 1 owned: 2 × 2 + 5 = 9, others 0 (${b.flowers.map(f => f.points)})`);
    assert(b.garden === 4 && b.park === 5 && b.parkedRobots.join() === 'robot2', `garden ${b.garden}, park ${b.park} (${b.parkedRobots})`);
    assert(b.cell === 0 && b.cellPieces.nectar === 0 && b.cellPieces.pollen === 0, `tip resets the new upward CELL -> cell 0 (${b.cell})`);
    assert(b.hive + b.cell + b.flower + b.garden + b.park === last.totalScore && last.totalScore === 38, `items sum to totalScore (${last.totalScore})`);
    assert(last.field.flowers[0].owner === 'RED' && last.field.flowers[1].owner === 'NONE', 'FLOWER owner set only for the scored FLOWER');
    // 스크러빙: 종료 전으로 되감으면 내역 없음, 같은 입력으로 재시뮬레이션하면 종료 프레임 동일, 종료 프레임으로 되감으면 복원
    {
      const original = JSON.stringify(last);
      e.scrubTo(5990);
      assert(e.getFrame(5990)!.scoreBreakdown === null, 'scrubbed before the end -> no breakdown');
      while (e.currentTick < 6000) e.step();
      assert(JSON.stringify(e.getFrame(6000)) === original, 're-simulated final frame (breakdown included) identical');
      e.scrubTo(6000);
      assert(JSON.stringify(e.getFrame(6000)) === original, 'scrubbing to the final frame keeps its breakdown');
    }
    // 결정론: 같은 설정 / 입력의 다른 경기도 같은 내역
    assert(JSON.stringify(build().getFrame(6000)!.scoreBreakdown) === JSON.stringify(b), 'deterministic breakdown');
  }, TEST_TIMEOUT_MS);

  it('V. 시작 자세 배치 검증 / reset() 사전 보정 (09-5)', () => {
    const place = (sc: Partial<ScenarioConfig>, c1 = C1, c2 = C2) => validateRobotPlacement({ allianceColor: 'RED', ...sc }, c1, c2);
    const codes = (sc: Partial<ScenarioConfig>, c1 = C1, c2 = C2) => place(sc, c1, c2).map(i => `${i.code}:${i.robots.join('+')}`).sort().join(',');
    const hiveLeft = HIVE_AABB.minX - 9; // 18 in 로봇이 HIVE 왼쪽 면에 닿는 중심 x
    // 기본 스폰 (벽에 붙음) / 닿음(회전 헤딩의 부동소수점 잔차 포함) → 문제 없음
    for (const alliance of ['RED', 'BLUE'] as const) {
      assert(place({ allianceColor: alliance }).length === 0, `${alliance} default spawns are valid`);
    }
    const touching: [string, Partial<ScenarioConfig>][] = [
      ['HIVE face', { r1Spawn: pose(hiveLeft, 72, 0) }],
      ['HIVE face, heading π/2', { r1Spawn: pose(hiveLeft, 72, Math.PI / 2) }],
      ['HIVE face, heading π', { r1Spawn: pose(hiveLeft, 72, Math.PI) }],
      ['walls, heading -π/2 / π', { r1Spawn: pose(9, 9, -Math.PI / 2), r2Spawn: pose(135, 60, Math.PI) }],
      ['robots side by side', { r1Spawn: pose(40, 40, Math.PI / 2), r2Spawn: pose(58, 40, -Math.PI / 2) }],
      ['FLOWER 1 edge', { r1Spawn: pose(FLOWER_CIRCLES[0].center.x + 2 + 9, FLOWER_CIRCLES[0].center.y, Math.PI), r2Spawn: pose(9, 128) }],
    ];
    for (const [name, sc] of touching) assert(place(sc).length === 0, `touching (${name}) is allowed: ${codes(sc)}`);
    assert(PLACEMENT_TOLERANCE === 1e-6, 'tolerance 1e-6 in');
    // 각 오류 코드 + 문제 로봇
    assert(codes({ r1Spawn: pose(hiveLeft + 0.01, 72) }) === 'PLACEMENT_IN_HIVE:robot1', `0.01 in into the HIVE (${codes({ r1Spawn: pose(hiveLeft + 0.01, 72) })})`);
    assert(codes({ r2Spawn: pose(8.9, 108) }) === 'PLACEMENT_OUT_OF_FIELD:robot2', 'slightly past the wall');
    assert(codes({ r1Spawn: pose(9, 36, Math.PI / 4) }) === 'PLACEMENT_OUT_OF_FIELD:robot1', 'rotated corners cross the wall');
    assert(codes({ r2Spawn: pose(-30, 72) }) === 'PLACEMENT_OUT_OF_FIELD:robot2', 'fully outside the field');
    const inFlower = place({ r1Spawn: pose(FLOWER_CIRCLES[0].center.x + 2 + 9 - 0.01, FLOWER_CIRCLES[0].center.y, Math.PI), r2Spawn: pose(9, 128) });
    assert(inFlower.length === 1 && inFlower[0].code === 'PLACEMENT_IN_FLOWER' && /FLOWER 1/.test(inFlower[0].message), `FLOWER overlap names the flower (${inFlower[0]?.message})`);
    const both = place({ r1Spawn: pose(40, 40), r2Spawn: pose(57.99, 40) });
    assert(both.length === 1 && both[0].code === 'PLACEMENT_ROBOT_OVERLAP' && both[0].robots.join() === 'robot1,robot2', 'robot overlap lists both robots');
    assert(codes({ r1Spawn: pose(hiveLeft + 1, 72), r2Spawn: pose(hiveLeft - 10, 72) }) === 'PLACEMENT_IN_HIVE:robot1,PLACEMENT_ROBOT_OVERLAP:robot1+robot2', 'issues accumulate');
    assert(codes({ r1Spawn: pose(40, 40), r2Spawn: pose(52, 40) }, C1, cfg('robot2', { length: 6, width: 6 })) === '', 'uses each robot size (6 in robot fits)');
    assert(place({ r1Spawn: pose(NaN, 40) }).length === 0, 'non-finite pose -> default spawn (as the engine)');
    // GARDEN 기물: 시나리오 수량 / 진영(아군 · 상대)을 엔진 배치와 같은 좌표로 검사
    {
      const nearRedGarden = pose(12, 144 - 9);
      assert(codes({ r1Spawn: nearRedGarden }) === 'PLACEMENT_PIECE_OVERLAP:robot1', 'RED ally GARDEN pieces under the robot');
      assert(place({ r1Spawn: nearRedGarden, gardenPiecesCount: { ally: 0, opponent: 4 } }).length === 0, 'empty GARDEN -> no piece overlap');
      assert(codes({ allianceColor: 'BLUE', r1Spawn: nearRedGarden, gardenPiecesCount: { ally: 0, opponent: 4 } }) === 'PLACEMENT_PIECE_OVERLAP:robot1', 'BLUE: RED GARDEN is the opponent GARDEN');
      assert(codes({ r2Spawn: pose(132, 9) }) === 'PLACEMENT_PIECE_OVERLAP:robot2', 'opponent GARDEN pieces also fixed');
      // 엔진이 실제 놓은 GARDEN 기물 위치와 일치: 바깥쪽 기물 가장자리에 닿음 = 허용, 0.01 in 파고듦 = 겹침
      for (const n of [1, 3, 8]) {
        const e = eng({ gardenPiecesCount: { ally: n, opponent: 0 } });
        const garden = e.pieces.filter(p => p.state === 'IN_GARDEN');
        const r = PIECE_PHYSICS.POLLEN.radius;
        const top = Math.min(...garden.map(p => p.y)) - r;      // 기물 윗가장자리 (y)
        const right = Math.max(...garden.map(p => p.x)) + r;    // 마지막 기물 오른쪽 가장자리 (x)
        const sc = (x: number, y: number): Partial<ScenarioConfig> => ({ gardenPiecesCount: { ally: n, opponent: 0 }, r1Spawn: pose(x, y) });
        assert(garden.length === n && place(sc(11.5, top - 9)).length === 0 && codes(sc(11.5, top - 9 + 0.01)) === 'PLACEMENT_PIECE_OVERLAP:robot1', `GARDEN ${n}: piece top edge (y) matches the engine`);
        assert(place(sc(right + 9, 135)).length === 0 && codes(sc(right + 9 - 0.01, 135)) === 'PLACEMENT_PIECE_OVERLAP:robot1', `GARDEN ${n}: last piece right edge (x) matches the engine`);
      }
    }
    // reset() 사전 보정: 겹친 시작 자세를 0번 프레임 전에 해소
    {
      const cases: [string, Partial<ScenarioConfig>][] = [
        ['into HIVE', { r1Spawn: pose(hiveLeft + 6, 72, 0.3) }],
        ['robots overlapping', { r1Spawn: pose(40, 40), r2Spawn: pose(46, 42, 0.5) }],
        ['outside field', { r2Spawn: pose(-30, 72) }],
        ['FLOWER + wall corner', { r1Spawn: pose(5, 94, Math.PI / 4) }],
        ['robot pushed into HIVE by the other', { r1Spawn: pose(hiveLeft - 1, 72), r2Spawn: pose(hiveLeft - 12, 72) }],
        ['identical poses next to the HIVE (18 in overlap)', { r1Spawn: pose(hiveLeft - 0.5, 72), r2Spawn: pose(hiveLeft - 0.5, 72) }],
      ];
      for (const [name, sc] of cases) {
        assert(place(sc).some(i => i.code !== 'PLACEMENT_PIECE_OVERLAP'), `${name}: overlapping before correction`);
        const e = eng({ ...sc, r1Loadout: [] });
        const f0 = e.getFrame(0)!;
        const after = place({ r1Spawn: pose(f0.r1.x, f0.r1.y, f0.r1.heading), r2Spawn: pose(f0.r2.x, f0.r2.y, f0.r2.heading), gardenPiecesCount: { ally: 0, opponent: 0 } });
        assert(after.length === 0, `${name}: frame 0 has no overlap (${after.map(i => i.code).join()})`);
        assert(f0.tick === 0 && f0.r1.vx === 0 && f0.r2.vy === 0 && f0.r1.heading === (sc.r1Spawn?.heading ?? 0), `${name}: no time passes, heading kept`);
        // 바닥 산포는 보정된 로봇 위치를 피함
        const floor = e.pieces.filter(p => p.state === 'ON_FIELD');
        assert(floor.length === 4 && floor.every(p => [e.r1, e.r2].every((r, k) => !testOBBvsCircle(getRobotOBB(r, k === 0 ? C1 : C2), { center: { x: p.x, y: p.y }, radius: PIECE_PHYSICS[p.type].radius }).colliding)),
          `${name}: scattered pieces avoid the corrected robots`);
        const again = eng({ ...sc, r1Loadout: [] });
        assert(JSON.stringify(again.getFrame(0)) === JSON.stringify(f0), `${name}: deterministic`);
      }
      // 보정은 기물 배치 전: 산포 기물이 많아도 보정된 로봇 자리를 피함 (필드 밖 로봇이 벽 안으로 들어온 자리)
      for (const rngSeed of [1, 2, 3, 4, 5, 6]) {
        const e = eng({ r1Spawn: pose(-40, 72), r2Spawn: pose(184, 30), r1Loadout: [], r2Loadout: [], flowerPiecesCount: [0, 0, 0, 0], gardenPiecesCount: { ally: 0, opponent: 0 }, rngSeed });
        const floor = e.pieces.filter(p => p.state === 'ON_FIELD');
        const hits = floor.filter(p => [e.r1, e.r2].some((r, k) => testOBBvsCircle(getRobotOBB(r, k === 0 ? C1 : C2), { center: { x: p.x, y: p.y }, radius: PIECE_PHYSICS[p.type].radius }).colliding));
        assert(floor.length === 32 && e.r1.x === 9 && hits.length === 0, `seed ${rngSeed}: 32 scattered pieces avoid the corrected robots (${hits.length} overlapping)`);
      }
      // 겹침이 없으면 그대로 (기본 스폰 / 닿은 자세)
      const d = eng({ r1Spawn: pose(hiveLeft, 72, Math.PI / 2) }).getFrame(0)!;
      assert(d.r1.x === hiveLeft && d.r1.y === 72 && d.r2.x === 9 && d.r2.y === 108, 'no overlap -> spawn untouched');
      // GARDEN 기물 겹침은 보정 대상이 아님 (로봇은 그대로, 다음 틱 충돌 처리에서 기물이 밀림)
      const g = eng({ r1Spawn: pose(12, 135) }).getFrame(0)!;
      assert(g.r1.x === 12 && g.r1.y === 135, 'piece overlap does not move the robot');
    }
  }, TEST_TIMEOUT_MS);

  it('W. HIVE 터널 (12-1): 기둥 2개만 막고 로봇 / 바닥 공은 y 방향으로 HIVE 아래를 지나감', () => {
    // 기하: 사다리꼴(아랫변 49.46, 윗변 25.5, 높이 43.95)의 높이 18 in 폭 − 양쪽 여유 1 in
    expect(HIVE_TUNNEL.minX).toBeCloseTo(53.176, 3);
    expect(HIVE_TUNNEL.maxX).toBeCloseTo(90.824, 3);
    expect(HIVE_TUNNEL.maxX - HIVE_TUNNEL.minX).toBeCloseTo(37.647, 3);
    expect(HIVE_TUNNEL.maxX - HIVE_TUNNEL.minX).toBeGreaterThan(2 * 18); // 18 in 로봇 2대가 나란히
    expect([HIVE_TUNNEL.minY, HIVE_TUNNEL.maxY]).toEqual([HIVE_AABB.minY, HIVE_AABB.maxY]);
    expect(HIVE_PILLARS).toHaveLength(2);
    expect([HIVE_PILLARS[0].minX, HIVE_PILLARS[0].maxX, HIVE_PILLARS[1].minX, HIVE_PILLARS[1].maxX]).toEqual([HIVE_AABB.minX, HIVE_TUNNEL.minX, HIVE_TUNNEL.maxX, HIVE_AABB.maxX]);
    expect(HIVE_PILLARS[0].maxX - HIVE_PILLARS[0].minX).toBeCloseTo(5.906, 3);
    expect(HIVE_PILLARS[1].maxX - HIVE_PILLARS[1].minX).toBeCloseTo(5.906, 3);
    const inPillar = (e: SimulationEngine, r: 'r1' | 'r2', c = C1) =>
      HIVE_PILLARS.reduce((d, pillar) => Math.max(d, testOBBvsAABB(getRobotOBB(e[r], c), pillar).depth), 0);

    // 로봇: y 방향 통과 (관중석 쪽 → 반대쪽 벽까지)
    {
      const e = eng({ ...EMPTY_R1, r1Spawn: pose(72, 125, -Math.PI / 2), r2Spawn: pose(30, 30) });
      let maxPen = 0;
      for (let i = 0; i < 250; i++) { e.step(inp('IDLE', 0, -40)); maxPen = Math.max(maxPen, inPillar(e, 'r1')); }
      assert(Math.abs(e.r1.y - 9) < 0.01 && Math.abs(e.r1.x - 72) < 1e-6 && maxPen === 0, `drives through the tunnel to the far wall (x ${e.r1.x.toFixed(3)}, y ${e.r1.y.toFixed(3)})`);
    }
    // 18 in 로봇 2대가 나란히 통과
    {
      const e = eng({ ...EMPTY_R1, ...EMPTY_R2, gardenPiecesCount: { ally: 8, opponent: 8 }, r1Spawn: pose(63, 125, -Math.PI / 2), r2Spawn: pose(81.5, 125, -Math.PI / 2) });
      for (let i = 0; i < 150; i++) e.step(inp('IDLE', 0, -40), inp('IDLE', 0, -40));
      assert(e.r1.y < HIVE_AABB.minY - 9 && e.r2.y < HIVE_AABB.minY - 9 && Math.abs(e.r1.x - 63) < 1e-6 && Math.abs(e.r2.x - 81.5) < 1e-6, `two robots side by side pass (r1 ${e.r1.x.toFixed(2)}, ${e.r1.y.toFixed(2)} / r2 ${e.r2.x.toFixed(2)}, ${e.r2.y.toFixed(2)})`);
    }
    // x 방향: 바깥에서 기둥 옆면에 막힘 / 터널 안에서 기둥 안쪽 면에 막힘
    {
      const outside = eng({ ...EMPTY_R1, r1Spawn: pose(25, 72), r2Spawn: pose(30, 30) });
      for (let i = 0; i < 100; i++) outside.step(inp('IDLE', 40, 0));
      assert(Math.abs(outside.r1.x - (HIVE_AABB.minX - 9)) < 0.01 && Math.abs(outside.r1.y - 72) < 1e-6, `blocked by the left pillar from outside (x ${outside.r1.x.toFixed(3)})`);
      const inside = eng({ ...EMPTY_R1, r1Spawn: pose(72, 72), r2Spawn: pose(30, 30) });
      for (let i = 0; i < 100; i++) inside.step(inp('IDLE', -40, 0));
      assert(Math.abs(inside.r1.x - (HIVE_TUNNEL.minX + 9)) < 0.01, `blocked by the pillar's inner face from inside the tunnel (x ${inside.r1.x.toFixed(3)})`);
    }
    // 기둥 앞면 밀착 (y 방향으로 기둥 위치를 지나려 하면 기둥 앞면에서 멈춤)
    {
      const e = eng({ ...EMPTY_R1, r1Spawn: pose(50.2, 125, -Math.PI / 2), r2Spawn: pose(30, 30) });
      for (let i = 0; i < 150; i++) e.step(inp('IDLE', 0, -40));
      assert(Math.abs(e.r1.y - (HIVE_AABB.maxY + 9)) < 0.01 && inPillar(e, 'r1') < 0.01, `stops flush against the pillar face (y ${e.r1.y.toFixed(3)})`);
    }
    // 바닥 공: 터널로 굴러 지나감 / 기둥 앞면에서 튕김
    {
      const roll = (x: number) => {
        const e = eng({ ...EMPTY_R1, r1Spawn: pose(9, 36), r2Spawn: pose(9, 108) });
        const ball = e.pieces.find(p => p.state === 'IN_GARDEN')!;
        Object.assign(ball, { state: 'ON_FIELD', x, y: 110, vx: 0, vy: -100 });
        for (let i = 0; i < 150; i++) e.step();
        return e.pieces.find(p => p.id === ball.id)!;
      };
      const through = roll(72);
      assert(through.y < HIVE_AABB.minY && Math.abs(through.x - 72) < 1e-6, `ball rolls through the tunnel (y ${through.y.toFixed(2)})`);
      const blocked = roll(50.2);
      assert(blocked.y >= HIVE_AABB.maxY + PIECE_PHYSICS.POLLEN.radius - 1e-6, `ball bounces off the pillar face (y ${blocked.y.toFixed(2)})`);
    }
    // 비행 공은 HIVE 직육면체 그대로: 터널 자리(x = 72)로 낮게 날아온 공도 HIVE 옆면에 부딪힘
    {
      const r = PIECE_PHYSICS.POLLEN.radius;
      const hit = intersectHiveBox({ x: 72, y: 130, z: 12, heading: -Math.PI / 2, v0: 200, pitch: 0.3 }, r);
      assert(hit !== null && hit.face === 'SIDE' && Math.abs(hit.y - (HIVE_AABB.maxY + r)) < 1e-6 && hit.z < HIVE_HEIGHT, `flight still hits the HIVE box over the tunnel (${hit?.face}, y ${hit?.y.toFixed(3)})`);
    }
    // 배치 검증: 터널 안 시작 자세 허용, 기둥 겹침 거부, 기둥 안쪽 면 닿음 허용
    {
      const codes = (sc: Partial<ScenarioConfig>) => validateRobotPlacement({ allianceColor: 'RED', ...sc }, C1, C2).map(i => `${i.code}:${i.robots.join('+')}`).join(',');
      assert(codes({ r1Spawn: pose(72, 72) }) === '', 'start pose inside the tunnel is allowed');
      assert(codes({ r1Spawn: pose(72, 72, Math.PI / 4) }) === '', 'diagonal start pose inside the tunnel is allowed');
      assert(codes({ r1Spawn: pose(HIVE_TUNNEL.minX + 9, 72) }) === '', 'touching the inner pillar face is allowed');
      assert(codes({ r1Spawn: pose(HIVE_TUNNEL.minX + 8.99, 72) }) === 'PLACEMENT_IN_HIVE:robot1', 'into the left pillar from the tunnel');
      assert(codes({ r2Spawn: pose(HIVE_TUNNEL.maxX + 3, 72) }) === 'PLACEMENT_IN_HIVE:robot2', 'over the right pillar');
      const issue = validateRobotPlacement({ allianceColor: 'RED', r1Spawn: pose(50, 72) }, C1, C2)[0];
      assert(issue?.code === 'PLACEMENT_IN_HIVE' && /기둥/.test(issue.message), `pillar overlap message (${issue?.message})`);
    }
    // reset() 사전 보정: 기둥과 겹친 시작 자세는 밀려나고, 터널 안 시작 자세는 그대로
    {
      const pushed = eng({ ...EMPTY_R1, r1Spawn: pose(50, 72), r2Spawn: pose(30, 30) });
      assert(inPillar(pushed, 'r1') < 1e-6, `overlapping start pose is pushed out of the pillar (x ${pushed.r1.x.toFixed(3)})`);
      const kept = eng({ ...EMPTY_R1, r1Spawn: pose(72, 72), r2Spawn: pose(30, 30) });
      assert(kept.r1.x === 72 && kept.r1.y === 72, 'tunnel start pose is kept');
    }
  }, TEST_TIMEOUT_MS);

  it('X. HIVE 터널 안 발사 금지 (12-2): 요청 무시 / 제동 중 진입하면 취소(기물 유지, IDLE) / 난수 미사용 / 기둥 앞 밀착은 허용', () => {
    const P = fixedP(0.5); // 명중 판정에 난수가 실제로 쓰이도록
    const rng = (e: SimulationEngine) => e.currentTimeline.rngStates;
    const r1Loaded = (e: SimulationEngine) => e.r1.controlledPieces.length;

    // 판정 함수: HIVE 전체 면적과 0.01 in 넘게 겹치면 터널 안 (닿음 / 잔차는 허용)
    assert(HIVE_SHOOT_TOLERANCE === 0.01, 'tolerance 0.01 in');
    assert(isRobotUnderHive(pose(72, 72), C1), 'tunnel center');
    assert(isRobotUnderHive(pose(72, HIVE_AABB.maxY + 9 - 0.02), C1), '0.02 in under the HIVE edge');
    assert(!isRobotUnderHive(pose(72, HIVE_AABB.maxY + 9 - 0.005), C1), '0.005 in (within tolerance) is outside');
    assert(!isRobotUnderHive(pose(72, HIVE_AABB.maxY + 9), C1) && !isRobotUnderHive(pose(HIVE_AABB.minX - 9, 72), C1), 'touching the HIVE is outside');

    // 터널 안 SHOOTING 요청: 조용히 무시 (IDLE 유지, 적재 / 비행 / 난수 불변), INTAKING 중이면 IDLE로 (LT + RT = 흡입 정지)
    {
      const e = eng({ r1Spawn: pose(72, 72, Math.PI / 2) }, C1, C2, P);
      const rng0 = rng(e)[0];
      for (let i = 0; i < 60; i++) e.step(SHOOT);
      assert(e.r1.actionState === 'IDLE' && r1Loaded(e) === 4 && e.field.pendingShots.length === 0 && count(e, 'IN_FLIGHT') === 0, `request ignored in the tunnel (${e.r1.actionState}, loaded ${r1Loaded(e)})`);
      assert(rng(e).every(v => v === rng0), 'ignored request uses no random numbers');
      e.step(INTAKE);
      assert(e.r1.actionState === 'INTAKING', 'intake request accepted in the tunnel');
      e.step(SHOOT);
      assert(e.r1.actionState === 'IDLE', 'ignored SHOOTING request falls through to IDLE (intake stops, same as an empty loadout)');
    }

    // 제동 중 미끄러져 터널에 들어감: 발사 완료 틱에 다시 판정 → 쏘지 않고 기물을 둔 채 IDLE, 난수 미사용
    {
      const e = eng({ r1Spawn: pose(72, 135, -Math.PI / 2) }, C1, C2, P);
      const rng0 = rng(e)[0];
      while (e.r1.y - 9 > HIVE_AABB.maxY + 3) e.step(inp('IDLE', 0, -60)); // 앞 변이 HIVE 3 in 앞일 때 60 in/s로 접근 중
      assert(e.r1.vy < -59 && !isRobotUnderHive(e.r1, C1), `approaching outside the HIVE (vy ${e.r1.vy.toFixed(1)})`);
      e.step(SHOOT);
      assert(e.r1.actionState === 'SHOOTING' && e.r1.isBraking, 'request accepted outside, then brakes (Stationary Lock)');
      let guard = 0;
      while (e.r1.actionState === 'SHOOTING' && guard++ < 200) e.step(SHOOT);
      assert(isRobotUnderHive(e.r1, C1), `slid into the tunnel while braking (front edge y ${(e.r1.y - 9).toFixed(2)})`);
      assert(e.r1.actionState === 'IDLE' && r1Loaded(e) === 4 && e.field.pendingShots.length === 0, `shot cancelled at completion, piece kept (${e.r1.actionState}, loaded ${r1Loaded(e)})`);
      assert(rng(e).every(v => v === rng0), 'cancelled shot uses no random numbers');
      for (let i = 0; i < 30; i++) e.step(SHOOT);
      assert(e.r1.actionState === 'IDLE' && r1Loaded(e) === 4, 'further requests in the tunnel are ignored');
    }

    // 기둥 앞면 밀착 / 터널 입구 바로 앞(닿음)은 발사 허용
    // (기둥 앞면 = 주행으로 밀어붙여 충돌 보정 잔차가 있는 자세, 터널 입구 = 앞 변이 HIVE 가장자리에 정확히 닿은 시작 자세)
    for (const [name, start, drive] of [['pillar face', pose(50.2, 125, -Math.PI / 2), true], ['tunnel mouth', pose(72, HIVE_AABB.maxY + 9, -Math.PI / 2), false]] as const) {
      const e = eng({ r1Spawn: start }, C1, C2, P);
      if (drive) for (let i = 0; i < 150; i++) e.step(inp('IDLE', 0, -40));
      for (let i = 0; i < 30; i++) e.step(); // 정지
      assert(!isRobotUnderHive(e.r1, C1) && Math.abs(e.r1.y - (HIVE_AABB.maxY + 9)) < 0.01, `${name}: flush in front of the HIVE (y ${e.r1.y.toFixed(4)})`);
      const rng0 = rng(e)[e.currentTick];
      let guard = 0;
      while (r1Loaded(e) === 4 && guard++ < 100) e.step(SHOOT);
      assert(r1Loaded(e) === 3 && e.field.pendingShots.length === 1, `${name}: shot fired (loaded ${r1Loaded(e)})`);
      assert(rng(e)[e.currentTick] !== rng0, `${name}: fired shot uses random numbers`);
    }
  }, TEST_TIMEOUT_MS);

  it('Y. 슈터 구성 (12-3): 발사 대기열 = 첫 발사 가능 기물, 발사 딜레이 / 비행은 그 기물 슈터, 발사 불가면 요청 무시', () => {
    const rng = (e: SimulationEngine) => e.currentTimeline.rngStates;
    const loaded = (e: SimulationEngine) => e.r1.controlledPieces.map(p => p.type).join(',');
    const shots = (e: SimulationEngine) => e.field.pendingShots.map(s => s.pieceType).join(',');
    // 발사 요청을 받은 틱부터 첫 발사까지 틱 수 (정지 상태라 제동 없음)
    const fireTicks = (e: SimulationEngine) => {
      const start = e.currentTick;
      let guard = 0;
      const before = e.field.pendingShots.length;
      while (e.field.pendingShots.length === before && guard++ < 200) e.step(SHOOT);
      return e.currentTick - start;
    };
    const ALL: Partial<ScenarioConfig> = { r1Loadout: ['NECTAR', 'POLLEN', 'NECTAR', 'POLLEN'], gardenPiecesCount: { ally: 4, opponent: 4 } };

    // SHARED (= v1): 맨 앞 기물부터
    {
      const e = eng(ALL);
      fireTicks(e);
      assert(shots(e) === 'NECTAR' && loaded(e) === 'POLLEN,NECTAR,POLLEN', `SHARED fires the front piece (${shots(e)} / ${loaded(e)})`);
    }
    // POLLEN_ONLY: NECTAR는 건너뛰고 첫 POLLEN, 나머지 순서 유지. 연속 발사는 남은 POLLEN까지만, NECTAR만 남으면 요청 무시
    {
      const c1 = cfg('robot1', { shooterSetup: 'POLLEN_ONLY' });
      const e = eng(ALL, c1);
      fireTicks(e);
      assert(shots(e) === 'POLLEN' && loaded(e) === 'NECTAR,NECTAR,POLLEN', `POLLEN_ONLY skips NECTAR (${loaded(e)})`);
      fireTicks(e);
      assert(shots(e) === 'POLLEN,POLLEN' && loaded(e) === 'NECTAR,NECTAR', `continuous fire takes the next POLLEN (${loaded(e)})`);
      for (let i = 0; i < 30; i++) e.step(SHOOT);
      const rng0 = rng(e)[e.currentTick];
      for (let i = 0; i < 30; i++) e.step(SHOOT);
      assert(e.r1.actionState === 'IDLE' && loaded(e) === 'NECTAR,NECTAR' && e.field.pendingShots.length <= 2 && rng(e)[e.currentTick] === rng0, 'only NECTAR left -> request ignored (no random numbers)');
    }
    // NONE: 아무것도 쏘지 않음 (적재함이 차 있어도 요청 무시)
    {
      const e = eng({ r1Spawn: pose(30, 72) }, cfg('robot1', { shooterSetup: 'NONE' }));
      const rng0 = rng(e)[0];
      for (let i = 0; i < 60; i++) e.step(SHOOT);
      assert(e.r1.actionState === 'IDLE' && e.r1.controlledPieces.length === 4 && e.field.pendingShots.length === 0 && rng(e).every(v => v === rng0), 'NONE never shoots');
    }
    // PER_PIECE: 발사 딜레이 = 다음에 쏠 기물의 슈터, 비행 = 그 기물의 슈터 탄도
    {
      const c1 = cfg('robot1', { shooterSetup: 'PER_PIECE', shooterDelay: 200, nectarShooter: { shooterDelay: 500, turretType: 'FIXED', turretRange: [0, 0] } });
      const shooters = {
        robot1: { POLLEN: { ...DEFAULT_SHOOTER_BALLISTICS, dz: HIVE_RIM_Z - 10 }, NECTAR: { ...DEFAULT_SHOOTER_BALLISTICS, dz: HIVE_RIM_Z - 20 } },
      };
      const e = new SimulationEngine(c1, C2, ALWAYS_HIT, 'RED', { allianceColor: 'RED', ...ALL }, shooters);
      const t1 = fireTicks(e); // NECTAR (500 ms)
      const t2 = fireTicks(e); // POLLEN (200 ms, 연속 발사 재장전)
      const [s1, s2] = e.field.pendingShots;
      assert(s1.pieceType === 'NECTAR' && s2.pieceType === 'POLLEN', `PER_PIECE fires in FIFO order (${shots(e)})`);
      assert(t1 === 500 / 1000 / DT && t2 === 200 / 1000 / DT, `shooter delay per piece (NECTAR ${t1} ticks, POLLEN ${t2} ticks)`);
      assert(Math.abs(s1.fromZ - 20) < 1e-9 && Math.abs(s2.fromZ - 10) < 1e-9, `flight uses the piece's shooter (z ${s1.fromZ.toFixed(2)} / ${s2.fromZ.toFixed(2)})`);
    }
    // 판정 함수에는 실제로 발사한 기물 종류가 간다
    {
      const seen: string[] = [];
      const spy = fixedRateShotJudge(({ pieceType }) => { seen.push(pieceType); return 0.5; });
      const e = eng(ALL, cfg('robot1', { shooterSetup: 'POLLEN_ONLY' }), C2, spy);
      fireTicks(e);
      assert(seen.join() === 'POLLEN', `judge receives the fired piece type (${seen.join()})`);
    }
  }, TEST_TIMEOUT_MS);

  it('Z. RP 기준값 + 오토 이동 (12-5): SWARM = 오토 이동 점수 + TELEOP PARK ≥ 기준, POLLINATOR = TIP 합 ≥ 기준, 검증 / 안전장치', () => {
    // 상수 / 해석
    expect(DEFAULT_RP_THRESHOLDS).toEqual({ swarmPoints: 16, pollinator1Tips: 4, pollinator2Tips: 7 });
    expect(AUTO_MOVEMENT_POINTS).toEqual({ NONE: 0, LEAVE: 3, PARK: 5, LEAVE_PARK: 8 });
    expect([resolveAutoMovement(undefined), resolveAutoMovement('FLY'), resolveAutoMovement('PARK')]).toEqual(['LEAVE', 'LEAVE', 'PARK']);
    expect([autoMovementPoints(undefined), autoMovementPoints({ r1AutoMovement: 'PARK' }), autoMovementPoints({ r1AutoMovement: 'NONE', r2AutoMovement: 'PARK' })]).toEqual([6, 8, 5]);
    expect(resolveRPThresholds({ rpThresholds: { swarmPoints: 0, pollinator1Tips: 4, pollinator2Tips: 7 } })).toEqual(DEFAULT_RP_THRESHOLDS); // 틀린 값 → 기본값
    expect(resolveRPThresholds({ rpThresholds: { swarmPoints: 12, pollinator1Tips: 3, pollinator2Tips: 3 } })).toEqual({ swarmPoints: 12, pollinator1Tips: 3, pollinator2Tips: 3 });

    // 경기 끝까지 (입력 없음): 두 로봇 모두 / R1만 LOADING ZONE에 주차
    const BOTH: Partial<ScenarioConfig> = { r1Spawn: pose(9, 27), r2Spawn: pose(9, 46) };
    const ONE: Partial<ScenarioConfig> = {};
    const end = (sc: Partial<ScenarioConfig>) => {
      const e = eng(sc);
      e.runFullMatch();
      const f = e.getFrame(6000)!;
      return { rp: f.rpAchieved, total: f.totalScore, park: f.scoreBreakdown!.park };
    };
    const both = end(BOTH);
    const one = end(ONE);
    assert(both.park === 10 && one.park === 5, `parked robots (${both.park} / ${one.park})`);
    assert(both.rp.swarm && !one.rp.swarm, 'default LEAVE · LEAVE (6): 6 + 10 ≥ 16, 6 + 5 < 16 (= v1 judgment)');
    const parkPark = end({ ...ONE, r2Spawn: pose(9, 46), r1AutoMovement: 'PARK', r2AutoMovement: 'PARK', r1Spawn: pose(9, 27) });
    assert(parkPark.rp.swarm && parkPark.total === both.total, 'auto PARK · PARK (10) + TELEOP 10: RP only, total score unchanged');
    const noneNone = end({ ...BOTH, r1AutoMovement: 'NONE', r2AutoMovement: 'NONE' });
    assert(!noneNone.rp.swarm && noneNone.total === both.total, 'auto NONE · NONE: 0 + 10 < 16');
    const oneParked = end({ ...ONE, r1AutoMovement: 'PARK' }); // 5 + 3 + 5 = 13
    assert(!oneParked.rp.swarm && end({ ...ONE, r1AutoMovement: 'PARK', rpThresholds: { swarmPoints: 13, pollinator1Tips: 4, pollinator2Tips: 7 } }).rp.swarm, 'custom SWARM threshold (13 / 13)');
    // POLLINATOR: 오토 TIP 3 + TELEOP 0
    const tips = (rpThresholds?: ScenarioConfig['rpThresholds']) => end({ autoTipCount: 3, ...(rpThresholds ? { rpThresholds } : {}) }).rp;
    const def = tips();
    const custom = tips({ swarmPoints: 16, pollinator1Tips: 3, pollinator2Tips: 4 });
    assert(!def.pollinator1 && custom.pollinator1 && !custom.pollinator2, 'POLLINATOR thresholds from the scenario');
    const invalid = tips({ swarmPoints: 16, pollinator1Tips: 3, pollinator2Tips: 2 });
    assert(!invalid.pollinator1, 'invalid thresholds -> engine falls back to defaults');

    // 검증
    const codes = (sc: Partial<ScenarioConfig>) => validateScenario({ allianceColor: 'RED', ...sc }, C1, C2).map(i => `${i.code}${i.robots ? ':' + i.robots.join('+') : ''}`).join(',');
    assert(codes({ rpThresholds: { swarmPoints: 20, pollinator1Tips: 1, pollinator2Tips: 99 } }) === '', 'valid thresholds');
    for (const bad of [{ swarmPoints: 0, pollinator1Tips: 4, pollinator2Tips: 7 }, { swarmPoints: 16, pollinator1Tips: 4.5, pollinator2Tips: 7 }, { swarmPoints: 16, pollinator1Tips: 4, pollinator2Tips: 100 }, { swarmPoints: 16, pollinator1Tips: 8, pollinator2Tips: 7 }]) {
      assert(codes({ rpThresholds: bad }) === 'RP_THRESHOLDS', `invalid thresholds ${JSON.stringify(bad)}`);
    }
    assert(codes({ r1AutoMovement: 'PARK' }) === '', 'RED R1 default start pose touches the LOADING ZONE -> PARK allowed');
    assert(codes({ r2AutoMovement: 'PARK' }) === 'AUTO_PARK_NOT_IN_ZONE:robot2', 'RED R2 default start pose is outside the LOADING ZONE');
    assert(codes({ allianceColor: 'BLUE', r1AutoMovement: 'PARK', r2AutoMovement: 'PARK' }) === 'AUTO_PARK_NOT_IN_ZONE:robot2', 'BLUE: zone is the BLUE LOADING ZONE (R1 default touches it, 14-1a)');
    assert(codes({ r2AutoMovement: 'PARK', r2Spawn: pose(9, 46) }) === '', 'start pose partly in the zone is enough');
    assert(codes({ r2AutoMovement: 'LEAVE' }) === '' && codes({ r2AutoMovement: 'NONE' }) === '', 'LEAVE / NONE need no zone');
    // 경고: 로봇 2대로 도달할 수 없는 SWARM 기준 (최대 26점 — 경계는 AE, 12-12)
    expect(scenarioWarnings({ rpThresholds: { swarmPoints: 27, pollinator1Tips: 4, pollinator2Tips: 7 } })).toEqual(['SWARM_UNREACHABLE']);
    expect(scenarioWarnings({ rpThresholds: { swarmPoints: 20, pollinator1Tips: 4, pollinator2Tips: 7 } })).toEqual([]);
    expect(scenarioWarnings({})).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('AA. 바닥 기물 직접 배치 (12-6): 지정 기물은 그 자리, 나머지는 무작위 산포, 빈 목록 = v1, 검증 / 안전장치', () => {
    // 바닥 POLLEN 4개 (R1 적재 없음), 바닥 NECTAR 2개 (HIVE NECTAR 1개)
    const FREE: Partial<ScenarioConfig> = { r1Loadout: [], hiveInitialPieces: { pollenCount: 0, nectarCount: 1 } };
    const onField = (e: SimulationEngine) => e.pieces.filter(p => p.state === 'ON_FIELD');
    const at = (e: SimulationEngine, x: number, y: number) => e.pieces.find(p => p.state === 'ON_FIELD' && p.x === x && p.y === y);

    // 지정 기물: 그 자리에 정지, 나머지는 산포 (지정 기물을 피함)
    {
      const spec = [{ type: 'POLLEN' as const, x: 70, y: 120 }, { type: 'NECTAR' as const, x: 30, y: 60 }, { type: 'POLLEN' as const, x: 72, y: 72 }];
      const e = eng({ ...FREE, floorPieces: spec });
      const placed = spec.map(p => at(e, p.x, p.y));
      assert(placed.every((p, i) => p && p.type === spec[i].type && p.vx === 0 && p.vy === 0), 'placed exactly (incl. the tunnel floor)');
      assert(placed[1]!.alliance === 'RED', 'NECTAR = our alliance');
      const field = onField(e);
      assert(field.length === 6 && field.filter(p => p.type === 'POLLEN').length === 4 && field.filter(p => p.type === 'NECTAR').length === 2, `total floor pieces kept (${field.length})`);
      const others = field.filter(p => !placed.includes(p));
      assert(others.every(o => spec.every(p => Math.hypot(o.x - p.x, o.y - p.y) >= PIECE_PHYSICS[o.type].radius + PIECE_PHYSICS[p.type].radius - 1e-9)), 'scatter avoids placed pieces');
    }
    // 바닥 기물을 모두 지정하면 무작위 산포가 없어 난수를 쓰지 않음
    {
      const all = [
        ...[20, 40, 60, 80].map(x => ({ type: 'POLLEN' as const, x, y: 120 })),
        { type: 'NECTAR' as const, x: 30, y: 60 }, { type: 'NECTAR' as const, x: 110, y: 20 },
      ];
      const e = eng({ ...FREE, floorPieces: all, rngSeed: 1234 });
      assert(e.currentTimeline.rngStates[0] === 1234 && onField(e).length === 6 && all.every(p => at(e, p.x, p.y)), 'all placed -> no scatter, no random numbers');
    }
    // 빈 목록 = 지정 없음 = v1 (같은 산포 / 난수)
    {
      const a = eng(FREE).getFrame(0)!;
      const b = eng({ ...FREE, floorPieces: [] }).getFrame(0)!;
      expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    }
    // 위치 판정: 필드 안(반지름), HIVE 기둥 / FLOWER / GARDEN 금지, 터널 바닥 / LOADING ZONE 허용, 닿음 허용
    const ok = (x: number, y: number, type: 'POLLEN' | 'NECTAR' = 'POLLEN') => isFloorPiecePositionValid({ type, x, y });
    assert(ok(72, 72) && ok(5, 30) && ok(1.4, 1.4) && ok(FLOWER_CIRCLES[0].center.x + 2 + 1.4, FLOWER_CIRCLES[0].center.y), 'tunnel / LOADING ZONE / corner touch / FLOWER touch allowed');
    assert(!ok(1.3, 70) && !ok(50, 72) && !ok(FLOWER_CIRCLES[0].center.x + 3, FLOWER_CIRCLES[0].center.y) && !ok(10, 142) && !ok(130, 1), 'outside / pillar / FLOWER / GARDEN rejected');
    assert(!ok(1.6, 70, 'NECTAR') && ok(1.6, 70), 'radius per piece type');
    assert(!isFloorPiecePositionValid({ type: 'POLLEN', x: Number.NaN, y: 10 }) && !isFloorPiecePositionValid({ type: 'ROCK' as 'POLLEN', x: 10, y: 10 }), 'malformed rejected');

    // 엔진 안전장치: 틀린 위치 / 앞 기물과 겹침 / 수 초과는 빼고 산포로 (총량 유지)
    {
      const bad = [
        { type: 'POLLEN' as const, x: 50, y: 72 },   // 기둥 → 뺌
        { type: 'POLLEN' as const, x: 70, y: 120 },
        { type: 'POLLEN' as const, x: 71, y: 120 },  // 앞 기물과 겹침 → 뺌
        ...[20, 40, 60, 100].map(x => ({ type: 'POLLEN' as const, x, y: 125 })), // 4개 중 마지막은 수 초과 (바닥 POLLEN 4개)
      ];
      expect(acceptedFloorPieces(bad, { POLLEN: 4, NECTAR: 0 }).map(p => `${p.x},${p.y}`)).toEqual(['70,120', '20,125', '40,125', '60,125']);
      const e = eng({ ...FREE, floorPieces: bad });
      assert(!!at(e, 70, 120) && !!at(e, 60, 125) && !at(e, 100, 125) && !at(e, 50, 72) && !at(e, 71, 120), 'engine keeps only accepted placements');
      assert(onField(e).length === 6, 'dropped placements go to the scatter');
    }

    // 검증 (번호 = floorPieces 순서)
    const issues = (sc: Partial<ScenarioConfig>) => validateScenario({ allianceColor: 'RED', ...FREE, ...sc }, C1, C2).map(i => `${i.code}${i.floorPieces ? ':' + i.floorPieces.join('+') : ''}`).join(',');
    assert(issues({ floorPieces: [{ type: 'POLLEN', x: 70, y: 120 }, { type: 'NECTAR', x: 5, y: 30 }] }) === '', 'valid placements');
    const fiveP = [20, 40, 60, 80, 100].map(x => ({ type: 'POLLEN' as const, x, y: 120 }));
    assert(issues({ floorPieces: fiveP }) === 'FLOOR_PIECE_COUNT:0+1+2+3+4', `more POLLEN than the floor holds (${issues({ floorPieces: fiveP })})`);
    assert(issues({ floorPieces: [{ type: 'NECTAR', x: 30, y: 60 }], hiveInitialPieces: { pollenCount: 0, nectarCount: 3 } }) === 'FLOOR_PIECE_COUNT:0', 'no floor NECTAR left (all 3 in the HIVE)');
    assert(issues({ floorPieces: [{ type: 'POLLEN', x: 70, y: 120 }, { type: 'POLLEN', x: 50, y: 72 }, { type: 'POLLEN', x: 10, y: 142 }] }) === 'FLOOR_PIECE_POSITION:1+2', 'pillar / GARDEN positions');
    assert(issues({ floorPieces: [{ type: 'POLLEN', x: 70, y: 120 }, { type: 'POLLEN', x: 72, y: 120 }, { type: 'POLLEN', x: 90, y: 120 }] }) === 'FLOOR_PIECE_OVERLAP:0+1', 'overlapping placements');
    // 로봇 시작 자세와 겹침 = 배치 검증 PLACEMENT_PIECE_OVERLAP (기본 R1 (9, 36))
    const placement = validateRobotPlacement({ allianceColor: 'RED', ...FREE, floorPieces: [{ type: 'POLLEN', x: 12, y: 36 }] }, C1, C2);
    assert(placement.length === 1 && placement[0].code === 'PLACEMENT_PIECE_OVERLAP' && placement[0].robots.join() === 'robot1', 'placed piece under a start pose');
  }, TEST_TIMEOUT_MS);

  it('AB. FLOWER 투입 방향 구역 (12-7): 구역이 있으면 FLOWER 원과 구역 겹침으로 대상 판정, 빈 목록 = v1 (방향 무관 1 in)', () => {
    const F = FLOWER_CIRCLES[0]; // (2, 96)
    const zone = (side: BumperZone['side'], depth: number): BumperZone => ({ side, offset: 0, width: 18, depth });
    // R1을 FLOWER 1 오른쪽에 두고 리프트 올림 요청 → 받아지면 FLOWER_SETUP
    const lift = (x: number, heading: number, flowerDropZones: BumperZone[]) => {
      const e = eng({ r1Spawn: pose(x, F.center.y, heading), r2Spawn: pose(30, 30) }, cfg('robot1', { flowerDropZones }));
      e.step(LIFT);
      return { e, accepted: e.r1.actionState === 'FLOWER_SETUP' };
    };
    const touchX = F.center.x + F.radius + 9; // 몸체 변이 FLOWER에 닿는 중심 x (= 13)
    // v1 (빈 목록): 방향 무관, 1 in 이내
    assert(lift(touchX, 0, []).accepted && lift(touchX, Math.PI, []).accepted && lift(touchX + 0.9, 0, []).accepted && !lift(touchX + 1.1, 0, []).accepted, 'empty list = v1 reach (any side, 1 in)');
    // 앞 구역만: 앞이 FLOWER를 향할 때만
    const front = [zone('FRONT', 3)];
    assert(lift(touchX, Math.PI, front).accepted, 'front zone facing the FLOWER -> accepted');
    assert(!lift(touchX, 0, front).accepted, 'back face at the FLOWER, no back zone -> rejected');
    assert(!lift(touchX, Math.PI / 2, front).accepted, 'side face at the FLOWER -> rejected');
    // 구역 깊이만큼 멀리서도 (v1의 1 in보다 멀리)
    assert(lift(touchX + 2.5, Math.PI, front).accepted && !lift(touchX + 3.5, Math.PI, front).accepted, 'zone depth sets the reach (3 in)');
    // 뒤 구역 / 여러 구역
    assert(lift(touchX, 0, [zone('BACK', 1)]).accepted && lift(touchX, 0, [zone('FRONT', 3), zone('BACK', 1)]).accepted, 'back zone / any of several zones');
    // 구역 방향이 맞으면 실제 투입까지 (완료 시점 재확인도 같은 판정)
    {
      const { e } = lift(touchX, Math.PI, front);
      const before = e.field.flowers[0].pieces.length;
      for (let i = 0; i < 80; i++) e.step(isLifted(e.r1.actionState) ? DROP : LIFT);
      assert(e.field.flowers[0].pieces.length > before && e.r1.controlledPieces.length < 4, `drops into FLOWER 1 (${before} -> ${e.field.flowers[0].pieces.length})`);
    }
  }, TEST_TIMEOUT_MS);

  it('AC. 리프트 상태 주행 (12-8): 비율 r = min(liftMaxSpeed, maxSpeed) / maxSpeed, 정지 대기 없이 타이머, 투입 완료 시점 재확인', () => {
    // 비율 / 기구학 (maxSpeed 60, maxTurnRate 4)
    expect([0, 30, 60, 90, -5, Number.NaN].map(v => liftDriveRatio({ maxSpeed: 60, liftMaxSpeed: v }))).toEqual([0, 0.5, 1, 1, 0, 0]);
    const C = cfg('robot1', { liftMaxSpeed: 30 });
    const run = (state: RobotState['actionState'], config: RobotConfig, vx: number, w: number, ticks = 100) => {
      let r: RobotState = { x: 72, y: 120, vx: 0, vy: 0, omega: 0, heading: 0, actionState: state, stateTimer: 1, isBraking: false, intakeContactTimer: 0, intakeTargetPieceId: null, controlledPieces: [] };
      for (let i = 0; i < ticks; i++) r = stepRobotKinematics(r, vx, 0, w, config, DT);
      return r;
    };
    const ready = run('FLOWER_READY', C, 60, 4);
    assert(Math.abs(ready.vx - 30) < 1e-9 && Math.abs(ready.omega - 2) < 1e-9, `full input in a lift state -> maxSpeed × r, maxTurnRate × r (${ready.vx}, ${ready.omega})`);
    assert(Math.abs(run('FLOWER_READY', C, 200, 40).vx - 30) < 1e-9 && Math.abs(run('FLOWER_READY', C, 200, 40).omega - 2) < 1e-9, 'over-range targets clamped to the lift limits');
    assert(run('FLOWER_READY', cfg('robot1'), 60, 4).vx === 0, 'liftMaxSpeed 0 -> Stationary Lock (v1)');
    assert(run('SHOOTING', C, 60, 4).vx === 0, 'shooting stays a Stationary Lock');
    assert(Math.abs(run('IDLE', C, 60, 4).vx - 60) < 1e-9, 'outside the lift states: normal speed');
    // 빠르게 달리다 리프트 상태가 되면 가속도 한도로 줄어듦 (순간 감속 없음)
    {
      let r = run('IDLE', C, 60, 0);
      r = { ...r, actionState: 'FLOWER_SETUP' };
      r = stepRobotKinematics(r, 60, 0, 0, C, DT);
      assert(Math.abs(r.vx - (60 - 120 * DT)) < 1e-9, `decelerates at maxLinearAccel (${r.vx})`);
    }

    // 엔진: FLOWER 1 (2, 96) 옆에서 리프트 올림 → 움직이면서 올라가고 (타이머 바로 차감), 대기 중에도 주행
    const F = FLOWER_CIRCLES[0];
    const atFlower = pose(F.center.x + F.radius + 9, F.center.y, Math.PI); // 앞면이 FLOWER에 닿음 (13, 96)
    const liftInput = (vy: number, action: RobotDriveInput['actionState']) => inp(action, 0, vy);
    {
      const e = eng({ r1Spawn: atFlower, r2Spawn: pose(30, 30) }, C);
      e.step(LIFT);
      assert(e.r1.actionState === 'FLOWER_SETUP', 'lift accepted at the FLOWER');
      let moved = 0;
      for (let i = 0; i < 25; i++) { e.step(liftInput(20, 'FLOWER_SETUP')); moved = e.r1.y - atFlower.y; }
      assert(e.r1.actionState === 'FLOWER_READY' && !e.r1.isBraking && moved > 1, `raised while driving in 500 ms (${e.r1.actionState}, moved ${moved.toFixed(2)} in)`);
      // FLOWER에서 멀어진 채 투입 요청 → 대상 없음 → 대기 유지, 돌아오면 투입
      for (let i = 0; i < 75; i++) e.step(liftInput(20, 'FLOWER_SETUP'));
      for (let i = 0; i < 20; i++) e.step(liftInput(0, 'FLOWER_SETUP'));
      e.step(DROP);
      assert(e.r1.actionState === 'FLOWER_READY', `drop request away from the FLOWER is ignored (y ${e.r1.y.toFixed(1)})`);
      for (let i = 0; i < 200 && Math.abs(e.r1.y - atFlower.y) > 0.05; i++) e.step(liftInput(Math.max(-20, Math.min(20, (atFlower.y - e.r1.y) / DT / 4)), 'FLOWER_SETUP'));
      for (let i = 0; i < 20; i++) e.step(liftInput(0, 'FLOWER_SETUP'));
      const before = e.field.flowers[0].pieces.length;
      for (let i = 0; i < 12; i++) e.step(DROP);
      assert(e.field.flowers[0].pieces.length === before + 1, 'back at the FLOWER -> drops');
    }
    // 투입 중 이동: 투입 간격(200 ms) 동안 FLOWER에서 벗어나면 완료 시점 재확인으로 투입 안 함 (기물 유지, 대기)
    {
      const e = eng({ r1Spawn: atFlower, r2Spawn: pose(30, 30) }, C);
      e.step(LIFT);
      for (let i = 0; i < 30; i++) e.step(liftInput(0, 'FLOWER_SETUP'));
      assert(e.r1.actionState === 'FLOWER_READY', 'ready');
      e.step(DROP);
      assert(e.r1.actionState === 'FLOWER_DROPPING', 'dropping');
      const before = e.field.flowers[0].pieces.length;
      for (let i = 0; i < 10; i++) e.step(inp('FLOWER_DROPPING', 30, 0)); // FLOWER 반대쪽(+x)으로
      assert(e.field.flowers[0].pieces.length === before && e.r1.controlledPieces.length === 4 && e.r1.actionState === 'FLOWER_READY', `moved away during the drop -> not dropped (x ${e.r1.x.toFixed(2)})`);
    }
    // liftMaxSpeed 0 = v1: 리프트 중 주행 입력이 있어도 움직이지 않음
    {
      const e = eng({ r1Spawn: atFlower, r2Spawn: pose(30, 30) });
      e.step(LIFT);
      for (let i = 0; i < 25; i++) e.step(liftInput(20, 'FLOWER_SETUP'));
      assert(e.r1.y === atFlower.y && e.r1.x === atFlower.x, 'locked in the lift states (v1)');
    }
  }, TEST_TIMEOUT_MS);

  it('AD. 착지 겹침 보정 (12-10): 착지 자리가 로봇 / 바닥 기물 / FLOWER와 겹치면 가까운 빈 자리로, 결정론적 링 탐색, 같은 틱 먼저 내려앉은 기물도 피함', () => {
    const near = (a: number, b: number, tol: number) => Math.abs(a - b) < tol;
    // 탐색 함수: 비어 있으면 그대로, 링을 안쪽부터 넓히며 시작 방향 → +1칸 → −1칸 … 순서, 최대 반경 안에 없으면 null
    {
      assert(JSON.stringify(findLandingSpot(10, 20, 0, () => true)) === JSON.stringify({ x: 10, y: 20 }), 'free spot stays');
      const outside = (r: number) => (x: number, y: number) => Math.hypot(x - 10, y - 20) > r;
      const a = findLandingSpot(10, 20, Math.PI / 2, outside(1.2))!;
      assert(near(a.x, 10, 1e-9) && near(a.y, 20 + 1.5, 1e-9), 'first free ring (1.5 in), at the start angle');
      // 시작 방향이 막히면 +1칸(반시계) 먼저, 그다음 −1칸
      const first = findLandingSpot(10, 20, 0, (x, y) => outside(0.4)(x, y) && !(y === 20 && x > 10))!;
      assert(first.y > 20 && near(Math.hypot(first.x - 10, first.y - 20), LANDING_SEARCH_STEP, 1e-9), 'start blocked -> next candidate counter-clockwise');
      const second = findLandingSpot(10, 20, 0, (x, y) => outside(0.4)(x, y) && !(y >= 20 && x > 10))!;
      assert(second.y < 20 && near(Math.hypot(second.x - 10, second.y - 20), LANDING_SEARCH_STEP, 1e-9), 'then clockwise');
      assert(findLandingSpot(10, 20, 0, () => false) === null, 'nothing free -> null (engine keeps the original spot)');
      const far = findLandingSpot(10, 20, 0, outside(LANDING_SEARCH_MAX_RADIUS - 0.1))!;
      assert(far !== null && near(Math.hypot(far.x - 10, far.y - 20), LANDING_SEARCH_MAX_RADIUS, 1e-9), 'searches up to the max radius');
    }
    // 발사 비행 착지점에 바닥 기물이 있음 → 착지 속도 방향(+x)의 가장 가까운 빈 자리, 착지 속도 유지
    {
      const robot = pose(72, 110, 0);
      const plan = planShotFlight({ robotX: robot.x, robotY: robot.y, robotHeading: robot.heading, shooter: C1, ballistics: DEFAULT_SHOOTER_BALLISTICS, pieceType: 'POLLEN', alliance: 'RED', upwardCell: 'AUDIENCE_CELL', hit: false });
      const blocker = { type: 'POLLEN' as const, x: plan.landing.x, y: plan.landing.y };
      const e = eng({ r1Spawn: robot, r1Loadout: ['POLLEN'], floorPieces: [blocker] }, C1, C2, fixedP(0));
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      const shot = e.field.pendingShots[0];
      assert(shot.result === 'MISS_FLOOR' && near(shot.landX, blocker.x, 1e-9) && shot.landingVx > 0, 'shot planned to land on the floor piece');
      settle(e);
      const f = e.getFrame(shot.arriveTick)!;
      const piece = f.pieces.find(p => p.id === shot.pieceId)!;
      const other = f.pieces.find(p => p.state === 'ON_FIELD' && p.id !== shot.pieceId && near(p.x, blocker.x, 1e-9) && near(p.y, blocker.y, 1e-9));
      // 두 POLLEN 반지름 합 2.8 in → 겹치지 않는 첫 링은 3.0 in, 시작 방향 = 착지 속도 방향 (+x)
      assert(other !== undefined && piece.state === 'ON_FIELD' && near(piece.x, blocker.x + 3.0, 1e-9) && near(piece.y, blocker.y, 1e-9), `moved ahead of the floor piece (${piece.x.toFixed(2)}, ${piece.y.toFixed(2)})`);
      assert(piece.vx === shot.landingVx && piece.vy === shot.landingVy, 'landing speed kept');
      // 바닥 기물이 없으면 v1과 같이 계획된 착지점 그대로
      const open = eng({ r1Spawn: robot, r1Loadout: ['POLLEN'], floorPieces: [{ ...blocker, x: 30, y: 130 }] }, C1, C2, fixedP(0));
      for (let i = 0; i < 15; i++) open.step(SHOOT);
      const openShot = open.field.pendingShots[0];
      settle(open);
      const landed = open.getFrame(openShot.arriveTick)!.pieces.find(p => p.id === openShot.pieceId)!;
      assert(landed.x === openShot.landX && landed.y === openShot.landY, 'free landing spot -> unchanged');
    }
    // HIVE TIP 낙하: 착지 자리에 로봇이 있음 → 로봇 밖 빈 자리 (속도 0). 같은 틱 같은 자리 두 기물 → 뒤 기물이 앞 기물을 피함
    {
      const e = eng({ flowerPiecesCount: [0, 0, 0, 0], hiveInitialPieces: { nectarCount: 3, pollenCount: 3 } });
      for (let i = 0; i < 15; i++) e.step(SHOOT);
      while (!e.field.hive.isTipping && e.currentTick < 200) e.step();
      const drops = e.field.hive.pendingDrops;
      assert(e.field.hive.isTipping && drops.length >= 3, `tipping with ${drops.length} drops`);
      const onRobot = drops[0];
      onRobot.targetX = e.r2.x;
      onRobot.targetY = e.r2.y;
      const spot = { x: 40, y: 125 };
      for (const d of [drops[1], drops[2]]) {
        d.targetX = spot.x;
        d.targetY = spot.y;
        d.settleTime = drops[1].settleTime;
      }
      while (e.field.hive.isTipping) e.step();
      const at = (id: string) => e.pieces.find(p => p.id === id)!;
      const a = at(onRobot.pieceId);
      const r = PIECE_PHYSICS[a.type].radius;
      assert(a.state === 'ON_FIELD' && !testOBBvsCircle(getRobotOBB(e.r2, C2), { center: { x: a.x, y: a.y }, radius: r }).colliding && a.vx === 0 && a.vy === 0,
        `drop on the robot -> moved off the robot (${a.x.toFixed(2)}, ${a.y.toFixed(2)})`);
      assert(Math.hypot(a.x - e.r2.x, a.y - e.r2.y) < 9 + r + 2 * LANDING_SEARCH_STEP + 2, 'nearest free spot just outside the robot');
      const b = at(drops[1].pieceId), c = at(drops[2].pieceId);
      const gap = PIECE_PHYSICS[b.type].radius + PIECE_PHYSICS[c.type].radius;
      assert(b.x === spot.x && b.y === spot.y, 'first drop lands on its spot');
      assert(Math.hypot(c.x - b.x, c.y - b.y) >= gap && Math.hypot(c.x - b.x, c.y - b.y) < gap + LANDING_SEARCH_STEP, 'second drop on the same tick avoids the first');
    }
  }, TEST_TIMEOUT_MS);

  it('AE. 오토 LEAVE_PARK (12-12): 한 로봇이 LEAVE 3 + PARK 5 = 8점을 함께 받음, PARK처럼 LOADING ZONE 검사, SWARM 최대 26점', () => {
    // 상수 / 해석
    expect(resolveAutoMovement('LEAVE_PARK')).toBe('LEAVE_PARK');
    expect((['NONE', 'LEAVE', 'PARK', 'LEAVE_PARK'] as const).map(autoMovementParks)).toEqual([false, false, true, true]);
    expect(autoMovementPoints({ r1AutoMovement: 'LEAVE_PARK', r2AutoMovement: 'LEAVE_PARK' })).toBe(16); // 오토만으로 기본 기준 16
    expect(autoMovementPoints({ r1AutoMovement: 'LEAVE_PARK', r2AutoMovement: 'NONE' })).toBe(8);
    expect(SWARM_MAX_POINTS).toBe(2 * AUTO_MOVEMENT_POINTS.LEAVE_PARK + 2 * 5);

    // 경기 끝까지 (입력 없음): R1만 LOADING ZONE에 주차 = TELEOP 5점
    const end = (sc: Partial<ScenarioConfig>) => {
      const e = eng(sc);
      e.runFullMatch();
      const f = e.getFrame(6000)!;
      return { rp: f.rpAchieved, total: f.totalScore, park: f.scoreBreakdown!.park };
    };
    const park = end({ r1AutoMovement: 'PARK' });          // 5 + 3 + 5 = 13
    const leavePark = end({ r1AutoMovement: 'LEAVE_PARK' }); // 8 + 3 + 5 = 16
    assert(leavePark.park === 5 && !park.rp.swarm && leavePark.rp.swarm, 'R1 LEAVE_PARK reaches the default 16 where PARK alone (13) does not');
    assert(leavePark.total === park.total, 'auto movement counts for RP only, total score unchanged');
    const th = (swarmPoints: number) => ({ swarmPoints, pollinator1Tips: 4, pollinator2Tips: 7 });
    const BOTH: Partial<ScenarioConfig> = { r1Spawn: pose(9, 27), r2Spawn: pose(9, 46), r1AutoMovement: 'LEAVE_PARK', r2AutoMovement: 'LEAVE_PARK' };
    assert(end({ ...BOTH, rpThresholds: th(26) }).rp.swarm && !end({ ...BOTH, rpThresholds: th(26), r2AutoMovement: 'PARK' }).rp.swarm, 'max 16 + 10 = 26 reaches 26, 13 + 10 does not');

    // 검증: PARK와 같은 LOADING ZONE 겹침 검사
    const codes = (sc: Partial<ScenarioConfig>) => validateScenario({ allianceColor: 'RED', ...sc }, C1, C2).map(i => `${i.code}${i.robots ? ':' + i.robots.join('+') : ''}`).join(',');
    assert(codes({ r1AutoMovement: 'LEAVE_PARK' }) === '', 'RED R1 default start pose touches the LOADING ZONE -> LEAVE_PARK allowed');
    assert(codes({ r1AutoMovement: 'LEAVE_PARK', r2AutoMovement: 'LEAVE_PARK' }) === 'AUTO_PARK_NOT_IN_ZONE:robot2', 'RED R2 default start pose is outside the LOADING ZONE');
    assert(codes({ r2AutoMovement: 'LEAVE_PARK', r2Spawn: pose(9, 46) }) === '', 'start pose partly in the zone is enough');

    // 경고 경계: 26점까지는 도달 가능
    expect(scenarioWarnings({ rpThresholds: th(26) })).toEqual([]);
    expect(scenarioWarnings({ rpThresholds: th(27) })).toEqual(['SWARM_UNREACHABLE']);
  }, TEST_TIMEOUT_MS);

  it('AF. CELL 잔여 기물 (12-13): 종료 시 상향 셀의 NECTAR · POLLEN 1개당 2점, 경기 중 점수 미반영, 팁 후 새 상향 셀부터 다시 셈', () => {
    // 로봇은 HIVE와 먼 곳 (R1 주차 없음), 입력 없음 → 점수 = GARDEN 4 + CELL
    const end = (hive: { nectarCount: number; pollenCount: number }) => {
      const e = eng({ r1Spawn: pose(60, 30), r2Spawn: pose(100, 30), hiveInitialPieces: hive });
      e.runFullMatch();
      return e;
    };
    for (const [nectar, pollen] of [[0, 0], [3, 0], [1, 2], [0, 4]] as [number, number][]) {
      const e = end({ nectarCount: nectar, pollenCount: pollen });
      const f = e.getFrame(6000)!;
      const b = f.scoreBreakdown!;
      assert(b.cell === (nectar + pollen) * 2 && b.cellPieces.nectar === nectar && b.cellPieces.pollen === pollen, `NECTAR ${nectar} + POLLEN ${pollen} -> cell ${b.cell}`);
      assert(f.totalScore === b.hive + b.cell + b.flower + b.garden + b.park && f.totalScore === 4 + (nectar + pollen) * 2, `total includes cell (${f.totalScore})`);
      // 경기 중 (종료 전) 점수는 팁 점수만 — 셀 잔여는 종료 판정에서만
      assert(e.getFrame(5999)!.totalScore === 0 && e.getFrame(5999)!.scoreBreakdown === null, 'mid-match score excludes the CELL');
    }
    // 텔레옵 중 상향 셀로 발사한 기물도 종료 시 남아 있으면 득점 (팁 미달)
    const aim = hiveCellAimPoint('RED', 'AUDIENCE_CELL');
    const e = eng({
      r1Spawn: pose(60.5, 130.5, bearingTo(60.5, 130.5, aim.x, aim.y)), r2Spawn: pose(100, 30), r1Loadout: ['POLLEN'],
      hiveInitialPieces: { nectarCount: 1, pollenCount: 0 },
    });
    while (e.currentTick < 6000) e.step(e.currentTick < 15 ? SHOOT : undefined);
    const b = e.getFrame(6000)!.scoreBreakdown!;
    assert(e.field.hive.tipCount === 0 && b.cellPieces.nectar === 1 && b.cellPieces.pollen === 1 && b.cell === 4, `launched POLLEN stays in the upward CELL -> cell 4 (${b.cell})`);
  }, TEST_TIMEOUT_MS);

  it('AG. 종료 정착 구간 (12-14 / 12-15): 0:00 뒤 모두 멈출 때까지 프레임을 이어 기록, 마지막 프레임에서 판정, 0:00 전에 나간 공만 비행', () => {
    expect(SETTLE_MAX_TICKS).toBe(500); // 최대 10초
    const at0 = (e: SimulationEngine) => e.getFrame(6000)!;
    const judged = (e: SimulationEngine) => e.endFrame!;
    // 정착 구간 프레임 공통 규칙: 6000틱 ~ 판정 직전은 득점 내역 없음 + 실시간 TIP 점수, 판정 프레임 = 마지막, 엔진 현재 틱 = 판정 틱
    const checkTail = (e: SimulationEngine, label: string) => {
      const end = judged(e);
      assert(e.timeline.length === end.tick + 1 && e.currentTick === end.tick && end.tick - 6000 <= SETTLE_MAX_TICKS, `${label}: judged frame is the last (tick ${end.tick})`);
      assert(e.timeline.slice(6000, end.tick).every(f => f.scoreBreakdown === null && f.totalScore === f.field.hive.tipCount * 20), `${label}: settle frames carry live TIP score only`);
      // 판정 때 더해지는 것은 CELL / FLOWER / GARDEN / PARK뿐 — HIVE는 직전 프레임 점수에 이미 들어 있음 (종료 점수 집계 출발점, 13-7 수정)
      const { cell, flower, garden, park } = end.scoreBreakdown!;
      const before = end.tick > 6000 ? e.timeline[end.tick - 1].totalScore : end.field.hive.tipCount * 20;
      assert(end.totalScore - cell - flower - garden - park === before, `${label}: judged total = previous frame score + judged items`);
    };

    // 0:00에 모두 멈춰 있으면 정착 구간 없음: 6000틱 프레임이 곧 판정 프레임
    {
      const e = eng();
      e.runFullMatch();
      assert(judged(e).tick === 6000 && e.timeline.length === 6001 && at0(e).scoreBreakdown !== null, 'at rest at 0:00 -> judged at tick 6000');
      e.step();
      assert(e.timeline.length === 6001, 'step() after the end changes nothing');
    }

    // PARK: 0:00에 LOADING ZONE 안에서 움직이던 로봇 → 정착 구간에서 제동, 멈춘 자리로 판정 (12-14 이전: 움직이는 중이라 불인정)
    {
      const e = eng({ r2Spawn: pose(100, 30) });
      while (e.currentTick < 6000) e.step(e.currentTick >= 5980 ? inp('IDLE', 0, 20) : undefined);
      const f0 = at0(e);
      const end = judged(e);
      checkTail(e, 'PARK');
      assert(Math.hypot(f0.r1.vx, f0.r1.vy) > 1 && f0.scoreBreakdown === null, `R1 still moving at 0:00 (${Math.hypot(f0.r1.vx, f0.r1.vy).toFixed(2)} in/s)`);
      assert(end.tick > 6000 && end.r1.y > f0.r1.y && Math.hypot(end.r1.vx, end.r1.vy) < 0.5, `R1 brakes in the settle frames (${f0.r1.y.toFixed(2)} -> ${end.r1.y.toFixed(2)})`);
      assert(end.scoreBreakdown!.parkedRobots.join() === 'robot1' && end.scoreBreakdown!.park === 5, `R1 parked where it stops (${end.scoreBreakdown!.parkedRobots})`);
    }

    // 발사: 발사 틱 / 비행 틱 측정 (요청 시작 → 발사)
    const aim = hiveCellAimPoint('RED', 'AUDIENCE_CELL');
    const shooter = (hive: { nectarCount: number; pollenCount: number }) => eng({
      r1Spawn: pose(60.5, 130.5, bearingTo(60.5, 130.5, aim.x, aim.y)), r2Spawn: pose(100, 30), r1Loadout: ['POLLEN'], hiveInitialPieces: hive,
    });
    const probe = shooter({ nectarCount: 1, pollenCount: 0 });
    while (probe.field.pendingShots.length === 0 && probe.currentTick < 300) probe.step(SHOOT);
    const launchAfter = probe.currentTick; // 요청 첫 틱부터 발사 틱까지 (요청을 start틱부터 주면 start + launchAfter틱에 발사)
    const flight = arrivalOf(probe, launchAfter) - launchAfter;
    assert(launchAfter > 2 && flight > 4, `probe: launch ${launchAfter} ticks after the request, flight ${flight} ticks`);
    const shootAt = (e: SimulationEngine, start: number, r2?: RobotDriveInput) => {
      while (e.currentTick < 6000) e.step(e.currentTick >= start && e.currentTick < start + 15 ? SHOOT : undefined, e.currentTick >= 5980 ? r2 : undefined);
    };
    const midFlightStart = 6000 - launchAfter - Math.floor(flight / 2);

    // 0:00에 날고 있던 공은 정착 구간에서 도착해 CELL에 남음 → CELL 점수, 판정 프레임의 HIVE에도 보임
    {
      const e = shooter({ nectarCount: 1, pollenCount: 0 });
      shootAt(e, midFlightStart);
      const end = judged(e);
      checkTail(e, 'in flight');
      assert(at0(e).field.pendingShots.length === 1 && at0(e).field.hive.pollenInUpwardCell === 0, 'POLLEN in flight at 0:00');
      assert(end.field.hive.pollenInUpwardCell === 1 && end.scoreBreakdown!.cellPieces.pollen === 1 && end.scoreBreakdown!.cell === 4, `landed in the CELL during settling (cell ${end.scoreBreakdown!.cell})`);
    }
    // 발사 경계: 5999틱에 나간 공은 비행, 정확히 0:00(6000틱)에 딜레이가 끝나는 발사는 나가지 않음 (0:00 전에 끝난 것만 인정)
    {
      const before = shooter({ nectarCount: 1, pollenCount: 0 });
      shootAt(before, 6000 - launchAfter - 1);
      assert(before.getFrame(5999)!.field.pendingShots.length === 1 && judged(before).scoreBreakdown!.cellPieces.pollen === 1, 'launched at tick 5999 -> flies and counts');
      const atEnd = shooter({ nectarCount: 1, pollenCount: 0 });
      shootAt(atEnd, 6000 - launchAfter);
      const f0 = at0(atEnd);
      assert(atEnd.getFrame(5999)!.r1.actionState === 'SHOOTING' && f0.field.pendingShots.length === 0, 'launch due at tick 6000 is not fired');
      assert(f0.r1.actionState === 'IDLE' && f0.r1.controlledPieces.length === 1 && judged(atEnd).scoreBreakdown!.cell === 2, '0:00 frame: robot IDLE, piece kept, CELL unchanged');
    }
    // 0:00에 아직 발사 딜레이 중이면 정착 구간에서도 나가지 않음 (R2가 움직여 정착 구간이 생김)
    {
      const e = shooter({ nectarCount: 1, pollenCount: 0 });
      shootAt(e, 6000 - launchAfter + 2, inp('IDLE', 20, 0));
      const end = judged(e);
      checkTail(e, 'delayed');
      assert(end.tick > 6000 && e.timeline.slice(6000).every(f => f.field.pendingShots.length === 0), `no launch during ${end.tick - 6000} settle ticks`);
      assert(end.r1.controlledPieces.length === 1 && end.scoreBreakdown!.cell === 2, 'delayed POLLEN stays in the robot');
    }
    // 0:00 뒤 도착한 공으로 TIP → 정착 구간 프레임에 TIP / 낙하가 보이고 판정 프레임 점수 / RP TIP 수에 포함, 휴먼 플레이어 NECTAR 없음
    {
      const build = () => shooter({ nectarCount: 3, pollenCount: 3 });
      const e = build();
      shootAt(e, midFlightStart);
      const f0 = at0(e);
      const end = judged(e);
      const b = end.scoreBreakdown!;
      checkTail(e, 'TIP');
      assert(f0.field.hive.tipCount === 0 && !f0.field.hive.isTipping && f0.field.pendingShots.length === 1, 'no TIP yet at 0:00');
      assert(e.timeline.slice(6001, end.tick).some(f => f.field.hive.isTipping), 'TIP drop visible in the settle frames');
      assert(end.field.hive.tipCount === 1 && !end.field.hive.isTipping && b.hive === 20 && b.cell === 0, `TIP after 0:00 counted, new upward CELL empty (hive ${b.hive}, cell ${b.cell})`);
      assert(end.field.nectarStock === f0.field.nectarStock && end.field.pendingHumanNectar === f0.field.pendingHumanNectar, 'no human NECTAR for a TIP after 0:00');
      assert(end.totalScore === b.hive + b.cell + b.flower + b.garden + b.park, 'total = judged items');
      // 결정론: 스크러빙 후 같은 입력으로 다시 계산 / 다른 엔진 → 같은 정착 구간
      const original = JSON.stringify(e.timeline.slice(6000));
      e.scrubTo(5990);
      while (e.currentTick < 6000) e.step();
      assert(JSON.stringify(e.timeline.slice(6000)) === original, 're-simulated settle frames identical');
      const again = build();
      shootAt(again, midFlightStart);
      assert(JSON.stringify(again.timeline.slice(6000)) === original, 'deterministic across engines');
      // 정착 구간으로 스크러빙: 프레임 그대로 복원, step()은 아무것도 하지 않음. 분기는 5999틱까지 (0:00 뒤 입력 없음)
      e.scrubTo(6003);
      assert(e.currentTick === 6003 && e.r1.x === e.getFrame(6003)!.r1.x, 'scrub into the settle frames');
      e.step();
      assert(JSON.stringify(e.timeline.slice(6000)) === original, 'step() inside the settle frames changes nothing');
      e.forkTimeline(6003);
      assert(e.currentTick === 5999 && e.timeline.length === 6000, 'fork inside the settle frames clamps to tick 5999');
    }

    // GARDEN: 0:00에 굴러가던 기물이 정착 구간에서 멈춘 자리로 판정
    {
      const e = eng({ r1Spawn: pose(60, 30), r2Spawn: pose(100, 30) });
      while (e.currentTick < 5999) e.step();
      const garden = e.pieces.filter(p => p.state === 'IN_GARDEN' && p.y > 100);
      garden.slice(1).forEach(p => { p.state = 'OUT_OF_BOUNDS'; p.x = -10; p.y = -10; });
      // y 132에서 GARDEN(y 142 ~ 144) 쪽으로: 멈출 때까지 v² / 2a = 9 in → 중심 y ≈ 141 (걸침)
      const roll = garden[0];
      Object.assign(roll, { state: 'ON_FIELD', x: 11.5, y: 132, vx: 0, vy: Math.sqrt(2 * PIECE_PHYSICS.POLLEN.frictionDecel * 9) });
      e.step();
      const end = judged(e);
      checkTail(e, 'GARDEN');
      const at = at0(e).pieces.find(p => p.id === roll.id)!;
      const stop = end.pieces.find(p => p.id === roll.id)!;
      assert(at.state === 'ON_FIELD' && at.y < 140, `rolling POLLEN outside the GARDEN at 0:00 (y ${at.y.toFixed(2)})`);
      assert(stop.state === 'IN_GARDEN' && stop.y > 140.6 && end.scoreBreakdown!.gardenPieceIds.join() === roll.id && end.scoreBreakdown!.garden === 1, `counted where it stops (y ${stop.y.toFixed(2)})`);
    }
  }, TEST_TIMEOUT_MS);

  describe('AH. 쐐기 (24-2): 토글 / 펴는 시간, FLOWER는 다 편 쐐기로만, 편 쐐기에 걸친 바닥 공은 못 주움', () => {
    // 18 × 18 in 정지 로봇, intakeDelay 100, 인테이크 앞면 18 × 1 in, 쐐기 앞면 가운데 폭 6 · 깊이 4 in, 펴는 시간 500 ms (명세서 2.6.3 / 3.3 기대 틱)
    const ZONE: BumperZone = { side: 'FRONT', offset: 0, width: 6, depth: 4 };
    const WEDGE: Partial<RobotConfig> = { wedgeZones: [ZONE] };
    const wedgeCfg = (over: Partial<RobotConfig> = {}) => cfg('robot1', { intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }, 1), ...over });
    const wedgeEng = (over: Partial<RobotConfig>, r1Spawn: RobotPose, sc: Partial<ScenarioConfig> = {}) =>
      eng({ r1Spawn, r2Spawn: pose(110, 100), ...EMPTY_R1, ...sc }, wedgeCfg(over));
    // 누른 틱(step 뒤의 틱 번호)마다 토글하며 n틱 진행 → 적재가 는 틱
    const play = (e: SimulationEngine, press: number[], n: number, intakeFrom = 1) => {
      const got: number[] = [];
      for (let t = 1; t <= n; t++) {
        const before = e.r1.controlledPieces.length;
        e.step({ ...(t >= intakeFrom ? INTAKE : inp('IDLE')), wedgeToggle: press.includes(t) });
        if (e.r1.controlledPieces.length > before) got.push(t);
      }
      return got;
    };
    // FLOWER 2 (48, 2)를 앞면으로 보고 gap 만큼 떨어진 자세
    const F2 = FLOWER_CIRCLES[1];
    const atFlower = (gap = 0.5) => pose(F2.center.x, F2.center.y + F2.radius + gap + 9, -Math.PI / 2);
    const flowerTicks = (over: Partial<RobotConfig>, press: number[], gap = 0.5, intakeFrom = 1) => play(wedgeEng(over, atFlower(gap)), press, 90, intakeFrom);

    it('FLOWER 추출 틱', () => {
      expect(flowerTicks({}, [])).toEqual([6, 12, 18, 24]);
      expect(flowerTicks({}, [1])).toEqual([6, 12, 18, 24]); // 쐐기 없는 로봇은 버튼을 무시
      expect(flowerTicks(WEDGE, [])).toEqual([]);
      expect(flowerTicks(WEDGE, [1])).toEqual([30, 36, 42, 48]);
      expect(flowerTicks(WEDGE, [1], 0.5, 51)).toEqual([56, 62, 68, 74]);
      expect(flowerTicks(WEDGE, [1], 0.5, 1000)).toEqual([]); // 펴기만 해서는 빼오지 않음
      expect(flowerTicks(WEDGE, [1, 38])).toEqual([30, 36]);
      expect(flowerTicks(WEDGE, [1, 10, 11])).toEqual([40, 46, 52, 58]); // 다시 펴면 처음부터
      expect(flowerTicks(WEDGE, [1], 3)).toEqual([30, 36, 42, 48]);
      expect(flowerTicks(WEDGE, [1], 4)).toEqual([]); // 닿기만 함
      expect(flowerTicks({ wedgeZones: [{ ...ZONE, side: 'BACK' }] }, [1])).toEqual([]);
      expect(flowerTicks({ ...WEDGE, wedgeDeployDelay: 0 }, [1])).toEqual([6, 12, 18, 24]);
    });

    // (30, 110)에서 +x를 보는 로봇의 앞면에서 0.1 in 떨어진 POLLEN, 앞면 가운데에서 dy만큼 옆
    const floorEng = (over: Partial<RobotConfig>, dy = 0) =>
      wedgeEng(over, pose(30, 110), { gardenPiecesCount: { ally: 7, opponent: 4 }, floorPieces: [{ type: 'POLLEN', x: 40.5, y: 110 + dy }] });
    it('바닥 공: 편 쐐기 / 펴는 중인 쐐기에 걸치면 못 줍고, 접힘 / 벗어남 / 다른 면이면 줍는다', () => {
      const ticks = (over: Partial<RobotConfig>, press: number[], dy = 0) => play(floorEng(over, dy), press, 60);
      expect(ticks({}, [1])).toEqual([5]);
      expect(ticks(WEDGE, [])).toEqual([5]);
      expect(ticks(WEDGE, [1])).toEqual([]);
      expect(ticks(WEDGE, [4])).toEqual([]); // 줍던 중에 펴면 접촉 시간을 버림
      expect(ticks(WEDGE, [1, 20])).toEqual([24]);
      expect(ticks(WEDGE, [1], 4.3)).toEqual([]);
      expect(ticks(WEDGE, [1], 4.5)).toEqual([5]);
      expect(ticks({ wedgeZones: [{ ...ZONE, side: 'BACK' }] }, [1])).toEqual([5]);
      expect(ticks({ wedgeZones: [{ ...ZONE, width: 18 }] }, [1], 8)).toEqual([]);

      const e = floorEng(WEDGE);
      play(e, [4], 3);
      expect(e.r1.intakeTargetPieceId).not.toBeNull();
      e.step({ ...INTAKE, wedgeToggle: true });
      expect([e.r1.intakeTargetPieceId, e.r1.intakeContactTimer]).toEqual([null, 0]);
    });

    it('막힌 바닥 공은 차체에 밀리고, FLOWER 추출을 가로막지 않는다', () => {
      // 쐐기에 걸친 공 + 앞의 FLOWER: 쐐기 없는 로봇은 바닥 공 먼저(5틱), 편 쐐기 로봇은 FLOWER에서
      const both = (over: Partial<RobotConfig>, press: number[]) => {
        const e = wedgeEng(over, atFlower(), { gardenPiecesCount: { ally: 7, opponent: 4 }, floorPieces: [{ type: 'POLLEN', x: F2.center.x + 4, y: 3 }] });
        const ball = e.pieces.find(p => p.state === 'ON_FIELD' && p.y === 3)!.id;
        return { ticks: play(e, press, 60), ballState: e.pieces.find(p => p.id === ball)!.state };
      };
      expect(both({}, [])).toMatchObject({ ticks: [5, 11, 17, 23], ballState: 'CONTROLLED' });
      expect(both(WEDGE, [1])).toEqual({ ticks: [30, 36, 42, 48], ballState: 'ON_FIELD' });

      const push = floorEng(WEDGE);
      for (let t = 1; t <= 50; t++) push.step({ ...inp('INTAKING', 40), wedgeToggle: t === 1 });
      const ball = push.pieces.find(p => p.state === 'ON_FIELD' && Math.abs(p.y - 110) < 1)!;
      expect(push.r1.controlledPieces).toHaveLength(0);
      expect(ball.x).toBeGreaterThanOrEqual(push.r1.x + 9 + 1.4 - 0.01);
      expect(ball.x).toBeGreaterThan(50);
    });

    it('상태: 접힘 null → 남은 시간 → 0, 바로 접힘. 주행 / 발사 / 행동 상태와 별개', () => {
      const e = wedgeEng(WEDGE, pose(40, 110), { r1Loadout: undefined, gardenPiecesCount: undefined });
      const plain = wedgeEng({}, pose(40, 110), { r1Loadout: undefined, gardenPiecesCount: undefined });
      expect(e.getFrame(0)!.r1.wedgeTimer).toBeNull();
      const timers: (number | null | undefined)[] = [];
      for (let t = 1; t <= 120; t++) {
        const drive = t <= 30 ? inp('IDLE', 50, 10, 1) : SHOOT;
        e.step({ ...drive, wedgeToggle: t === 1 || t === 60 || t === 65 });
        plain.step(drive);
        timers.push(e.r1.wedgeTimer);
        // 쐐기를 빼면 쐐기 없는 로봇과 같은 상태 (속도 / 발사 딜레이 / 적재)
        const rest: Partial<RobotState> = { ...e.getFrame(t)!.r1 as RobotState };
        delete rest.wedgeTimer;
        expect(rest).toEqual(plain.getFrame(t)!.r1);
      }
      expect(timers[0]).toBeCloseTo(0.48, 9);
      expect(timers[23]).toBeCloseTo(0.02, 9);
      expect([timers[24], timers[58], timers[59], timers[63]]).toEqual([0, 0, null, null]);
      expect(timers[64]).toBeCloseTo(0.48, 9);
      expect(e.r1.controlledPieces.length).toBeLessThan(4); // 펴진 채 실제로 발사함
    });

    it('쐐기 없는 로봇의 프레임에는 항목이 없고, 버튼을 눌러도 프레임이 같다', () => {
      const pressed = wedgeEng({}, atFlower());
      const plain = wedgeEng({}, atFlower());
      play(pressed, [1, 7, 20], 40);
      play(plain, [], 40);
      expect(JSON.stringify(pressed.timeline)).toBe(JSON.stringify(plain.timeline));
      expect(JSON.stringify(pressed.timeline)).not.toContain('wedgeTimer');
      // 쐐기 로봇과 함께 뛰는 쐐기 없는 로봇도
      expect(wedgeEng(WEDGE, atFlower()).getFrame(0)!.r2).not.toHaveProperty('wedgeTimer');
    });

    it('되감아 이으면 펴던 시간이 이어지고, 정착 구간에서는 갱신하지 않는다', () => {
      const straight = wedgeEng(WEDGE, atFlower());
      play(straight, [1], 60);
      const resumed = wedgeEng(WEDGE, atFlower());
      play(resumed, [1, 15], 40);
      resumed.scrubTo(10); // 펴는 중 (15틱에 접기 전)
      expect(resumed.r1.wedgeTimer).toBeCloseTo(0.3, 9);
      for (let t = 11; t <= 60; t++) resumed.step(INTAKE);
      expect(JSON.stringify(resumed.timeline)).toBe(JSON.stringify(straight.timeline));

      const end = wedgeEng(WEDGE, pose(40, 110));
      end.inputProvider = tick => ({ r1: { ...inp('IDLE', 50 * Math.sin(tick / 40)), wedgeToggle: tick === 5990 } }); // 5991틱에 폄
      end.runFullMatch();
      const at = end.getFrame(6000)!.r1.wedgeTimer;
      expect(at).toBeCloseTo(0.3, 9);
      expect(end.endFrame!.tick).toBeGreaterThan(6000);
      expect(end.endFrame!.r1.wedgeTimer).toBe(at);
    }, TEST_TIMEOUT_MS);
  });
});
