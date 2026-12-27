// 50Hz 결정론적 메인 루프 엔진 (React/DOM 비의존 순수 TS)
// 좌표계 (명세서 2.1): 좌상단 (0,0) ~ 우하단 (144,144), +x 오른쪽, +y 아래쪽, Y=144 방향이 AUDIENCE

import {
  FIELD_SIZE,
  FLOWER_CIRCLES,
  FLOWER_IDS,
  FLOWER_RADIUS,
  GARDEN_AABB,
  HIVE_AABB,
  HIVE_PILLARS,
  LOADING_ZONE_AABB,
  PIECE_PHYSICS,
  STOP_SPEED_THRESHOLD,
  generateTippedPiecePlan,
  getBumperZoneOBB,
  getRobotOBB,
  hiveCellAimPoint,
  resolvePiecesCollisions,
  resolveRobotEnvironmentCollisions,
  resolvePinnedPieces,
  resolveRobotRobotCollision,
  stepPieceDynamics,
  testCircleVsAABB,
  testOBBvsAABB,
  testOBBvsCircle,
  testOBBvsFieldBounds,
  testOBBvsOBB,
} from './collision';
import type { AABB, Circle, OBB, RobotBody, Vector2D } from './collision';
import { DEFAULT_SHOOTER_BALLISTICS, nextFireablePieceIndex, nominalShot, planShotFlight, planVoidedHitBounce, shooterFor, shotNoiseOf } from './ballistics';
import { isLiftState, liftDriveRatio, stepRobotKinematics } from './kinematics';
import {
  FLOWER_DEQ_GRAVITY_COOLDOWN,
  FLOWER_MAX_NECTAR_CAPACITY,
  FLOWER_MAX_POLLEN_BY_NECTAR,
  hiveTipPollenThreshold,
  isHiveTipReached,
} from './types';
import type {
  ActionRequest,
  AutoMovement,
  DeepReadonly,
  FieldState,
  FloorPiecePlacement,
  FlowerState,
  GamePiece,
  MatchShooterBallistics,
  PendingDrop,
  PendingShot,
  RobotConfig,
  RobotPose,
  RobotState,
  RPState,
  RPThresholds,
  ScenarioConfig,
  ScoreBreakdown,
  ShotJudge,
  TimelineFrame,
} from './types';

// ============================================================
// 1. 엔진 상수 (명세서 2.1 ~ 2.6)
// ============================================================

// 엔진 결과 버전 (명세서 3.9, 10-3): 같은 시나리오 / 시드 / 입력에 대해 프레임 결과가 달라지는 커밋마다 +1
// (엔진 규칙, 충돌 / 동역학 상수, 시나리오 초기화, 난수 사용 순서, 프레임 형식). 저장 레시피에 기록되며,
// 고정 입력 경기의 체크포인트 기대값 테스트(__tests__/engineVersion.test.ts)가 올림 누락을 잡는다
// 2 = v2.0.0 개발 (12-1 HIVE 터널부터 13-7까지 기대값만 갱신), 3 = 21-1 정정 TIP 임계 (개발판 실사용 뒤 첫 결과 변경, CLAUDE.md)
export const ENGINE_VERSION = 3;

export const DT = 0.02;               // 고정 틱 간격 (초)
export const MATCH_TICKS = 6000;      // 120초 × 50Hz
export const ENDGAME_START_TICK = 3000; // 남은 시간 60초 시점

// 부동소수점 오차 허용 범위 (타이머 만료 판정 등)
const EPSILON = 1e-9;

// Stationary Lock 완전 정지 각속도 임계치 (rad/s)
const ANGULAR_STOP_THRESHOLD = 0.05;

// 경기 종료 정착 구간 (12-14 / 12-15, 룰북 10.5): 0:00(6000틱) 뒤 모든 기물 / 로봇이 멈출 때까지(최대 10초) 프레임을 이어 기록하고
// 마지막 프레임(판정 프레임)에서 득점을 판정. 타임라인 최대 길이 = MATCH_TICKS + SETTLE_MAX_TICKS + 1
export const SETTLE_MAX_TICKS = 500;

// 기물 총량 및 시작 상황 룰 (명세서 2.4)
export const TOTAL_POLLEN = 32;
export const TOTAL_NECTAR = 8;
export const RULE_MAX_CONTROLLED_PIECES = 4;         // 룰상 로봇 적재 상한
export const INITIAL_HUMAN_NECTAR_STOCK = 5;         // 경기 시작 시 휴먼 플레이어 NECTAR 재고
export const NECTAR_IN_PLAY = TOTAL_NECTAR - INITIAL_HUMAN_NECTAR_STOCK; // 필드에 풀린 NECTAR (HIVE/로봇/바닥)
export const FLOWER_MAX_START_PIECES = 4;            // 텔레옵 시작 시 FLOWER당 최대 POLLEN (오토 중 투입 불가)
export const GARDEN_MAX_PIECES = 8;                  // GARDEN 물리적 수용 한도 (23in / POLLEN 직경 2.8in)
export const DEFAULT_FLOWER_PIECES = 4;
export const DEFAULT_GARDEN_PIECES = 4;
export const DEFAULT_HIVE_NECTAR = 3;

// FLOWER 상단 투입 도달 거리: 로봇 OBB 외곽 ↔ FLOWER 원통 최단 거리 (inch)
// (하단 추출은 인테이크 구역 겹침으로 판정하므로 이 값을 쓰지 않음)
const FLOWER_DROP_REACH = 1.0;

// 공 충돌 완화 루프 호출 횟수 (Step 4)
const PIECE_COLLISION_PASSES = 2;

const HIVE_TIP_POINTS = 20;
const PARK_POINTS = 5;

// ------------------------------------------------------------
// RP 기준값 / 오토 이동 (12-5, 명세서 2.6.5): 대회마다 바뀔 수 있는 기준 숫자는 시나리오 값(ScenarioConfig.rpThresholds),
// SWARM = 오토 이동 점수(LEAVE / PARK / 둘 다) + TELEOP PARK 점수 ≥ swarmPoints. 오토 이동 점수는 RP에만 쓰고 totalScore에는 넣지 않는다
// ------------------------------------------------------------

/** RP 기준 기본값 (v1 판정과 같은 결과: 기본 오토 이동 LEAVE · LEAVE 6점 + TELEOP 두 로봇 PARK 10점 = 16) */
export const DEFAULT_RP_THRESHOLDS: Readonly<RPThresholds> = { swarmPoints: 16, pollinator1Tips: 4, pollinator2Tips: 7 };
/** RP 기준값 입력 범위 (정수) */
export const RP_THRESHOLD_MAX = 99;
/** 로봇 2대가 얻을 수 있는 SWARM 최대 점수 (오토 LEAVE + PARK 8 × 2 + TELEOP PARK 5 × 2): 넘는 기준은 경고 */
export const SWARM_MAX_POINTS = 26;
/** 오토 이동 점수 (룰북: LEAVE 3 / PARK 5, 한 로봇이 둘 다 받을 수 있음 — 12-12) */
export const AUTO_MOVEMENT_POINTS: Readonly<Record<AutoMovement, number>> = { NONE: 0, LEAVE: 3, PARK: 5, LEAVE_PARK: 8 };
/** 오토 이동 기본값 (v1 판정과 같은 결과) */
export const DEFAULT_AUTO_MOVEMENT: AutoMovement = 'LEAVE';

const isThreshold = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= RP_THRESHOLD_MAX;

/** 기준값이 올바른지: 세 값이 정수 1 ~ 99, POLLINATOR 1 ≤ POLLINATOR 2 */
export function isValidRPThresholds(t: RPThresholds): boolean {
  return isThreshold(t.swarmPoints) && isThreshold(t.pollinator1Tips) && isThreshold(t.pollinator2Tips) && t.pollinator1Tips <= t.pollinator2Tips;
}

/** 시나리오의 RP 기준값 (없거나 틀리면 기본값 — 엔진 안전장치, 화면은 검증으로 막음) */
export function resolveRPThresholds(scenario: Pick<ScenarioConfig, 'rpThresholds'> | undefined): RPThresholds {
  const t = scenario?.rpThresholds;
  return t && isValidRPThresholds(t) ? { ...t } : { ...DEFAULT_RP_THRESHOLDS };
}

/** 로봇별 오토 이동 (없거나 모르는 값이면 LEAVE) */
export function resolveAutoMovement(value: unknown): AutoMovement {
  return value === 'NONE' || value === 'LEAVE' || value === 'PARK' || value === 'LEAVE_PARK' ? value : DEFAULT_AUTO_MOVEMENT;
}

/** 오토 PARK를 포함하는 이동인지 (PARK / LEAVE_PARK: 시작 자세가 우리 LOADING ZONE과 겹쳐야 함) */
export function autoMovementParks(movement: AutoMovement): boolean {
  return movement === 'PARK' || movement === 'LEAVE_PARK';
}

/** 오토 이동 점수 = 두 로봇의 LEAVE 3 / PARK 5 / LEAVE_PARK 8 / NONE 0 합 (RP 판정에만 사용) */
export function autoMovementPoints(scenario: Pick<ScenarioConfig, 'r1AutoMovement' | 'r2AutoMovement'> | undefined): number {
  return AUTO_MOVEMENT_POINTS[resolveAutoMovement(scenario?.r1AutoMovement)] + AUTO_MOVEMENT_POINTS[resolveAutoMovement(scenario?.r2AutoMovement)];
}
const FLOWER_POINTS_PER_PIECE = 2;
const FLOWER_BOTTOM_BONUS = 5;
const CELL_POINTS_PER_PIECE = 2; // 종료 시 상향 셀에 남은 NECTAR · POLLEN 1개당 (12-13, 룰북 10.5.1 / 표 10-2)

// 자율주행 잔여 공 산포 최대 시도 횟수
const MAX_SCATTER_ATTEMPTS = 200;
// 시작 자세 사전 보정 최대 반복 (겹침이 없어질 때까지 로봇 충돌 해결을 반복, 명세서 3.8).
// 한 로봇이 장애물에 막히면 로봇끼리 겹침이 반복마다 절반씩 줄어들므로, 최대 겹침 18 in도 허용 오차 안으로 줄도록 50회
const SPAWN_CORRECTION_ITERATIONS = 50;
// 산포 실패 시 기준점 주변 링 탐색 간격 (inch) / 최대 링 수 (반경 = 링 × 간격)
const SCATTER_FALLBACK_STEP = 3;
const SCATTER_FALLBACK_RINGS = 40;

// 필드 밖 대기 좌표 (OUT_OF_BOUNDS 기물)
const OFF_FIELD = -10;

// ScenarioConfig.rngSeed 미지정 시 사용하는 기본 시드 (UI 기본값 표시용으로 공개)
export const DEFAULT_RNG_SEED = 0x5eed2026;

// 진영별 기본 스폰 (명세서 2.3): ScenarioConfig.r1Spawn / r2Spawn 미지정 시 적용
// 14-1a: BLUE = RED 기본의 필드 중심 점대칭 (지정 자세의 진영 전환과 같은 대칭 — 두 진영 모두 R1이 LOADING ZONE에 걸침)
export const DEFAULT_SPAWN_POSES: Readonly<Record<'RED' | 'BLUE', Record<'robot1' | 'robot2', RobotPose>>> = {
  RED: {
    robot1: { x: 9.0, y: 36.0, heading: 0 },
    robot2: { x: 9.0, y: 108.0, heading: 0 },
  },
  BLUE: {
    robot1: { x: 135.0, y: 108.0, heading: Math.PI },
    robot2: { x: 135.0, y: 36.0, heading: Math.PI },
  },
};

// v1 BLUE 기본 스폰 (14-1a 이전): 엔진 버전 1 경기 파일 / 프리셋 버전 1 파일의 BLUE 시나리오에 시작 자세가 없으면 이 값으로 채워 로봇 위치 유지
export const LEGACY_BLUE_SPAWN_POSES: Readonly<Record<'robot1' | 'robot2', RobotPose>> = {
  robot1: { x: 135.0, y: 36.0, heading: Math.PI },
  robot2: { x: 135.0, y: 108.0, heading: Math.PI },
};

// ============================================================
// 2. 외부 입력 타입
// ============================================================

export interface RobotDriveInput {
  targetVx: number;     // 필드 좌표계 목표 속도 (inch/s)
  targetVy: number;
  targetOmega: number;  // 목표 각속도 (rad/s)
  // 요청 행동. SHOOTING / FLOWER_DROPPING / FLOWER_LOWERING은 진입 후 완료까지 커밋되며(Stationary Lock),
  // 완료 시점에 같은 요청이 유지되고 있으면 다음 발사/투입을 연속 수행.
  // 리프트(FLOWER_SETUP → READY → DROPPING → LOWERING, 명세서 2.6.3): FLOWER_SETUP / FLOWER_DROPPING 요청은
  // 리프트 유지, 그 외 요청은 리프트 상태에서 내림 요청으로 해석
  actionState: ActionRequest;
  wedgeToggle?: boolean; // 이 틱에 쐐기 버튼을 누름: 접힘 → 펴기 시작, 펴는 중 / 펴짐 → 접힘 (24-2). 쐐기 없는 로봇은 무시
}

// runFullMatch()용 틱별 입력 스케줄 (tick = 이번 step 직전의 currentTick)
export type DriveInputProvider = (
  tick: number,
  engine: SimulationEngine,
) => { r1?: RobotDriveInput; r2?: RobotDriveInput } | undefined;

const DEFAULT_INPUT: RobotDriveInput = { targetVx: 0, targetVy: 0, targetOmega: 0, actionState: 'IDLE' };

type RobotSlot = 'r1' | 'r2';

// ============================================================
// 3. 순수 헬퍼
// ============================================================

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampCount(value: number | undefined, fallback: number, max: number): number {
  const v = value === undefined || !Number.isFinite(value) ? fallback : Math.floor(value);
  return clamp(v, 0, max);
}

// 로봇 적재 한도 = min(maxControlledPieces, 룰 상한 4), 0 이상 정수
export function getCarryCapacity(config: RobotConfig): number {
  return clampCount(config.maxControlledPieces, RULE_MAX_CONTROLLED_PIECES, RULE_MAX_CONTROLLED_PIECES);
}

// 시나리오 적재물 정규화: 미지정 시 한도만큼 POLLEN, NECTAR는 canIntakeNectar 로봇만, 길이는 한도 이내
function resolveLoadout(loadout: readonly GamePiece['type'][] | undefined, config: RobotConfig): GamePiece['type'][] {
  const capacity = getCarryCapacity(config);
  if (!loadout) return Array.from({ length: capacity }, () => 'POLLEN' as const);
  return loadout
    .filter((type) => type === 'POLLEN' || (type === 'NECTAR' && config.canIntakeNectar))
    .slice(0, capacity);
}

// ------------------------------------------------------------
// 시나리오 검증 (GUI는 결과가 비어 있지 않으면 설정 확정을 비활성화, 명세서 2.4)
// ------------------------------------------------------------

export interface ScenarioIssue {
  code:
    | 'FLOWER_COUNT'
    | 'GARDEN_COUNT'
    | 'HIVE_COUNT'
    | 'HIVE_OVER_THRESHOLD'
    | 'LOADOUT_OVER_CAPACITY'
    | 'LOADOUT_NECTAR_NOT_ALLOWED'
    | 'NECTAR_IN_PLAY_EXCEEDED'
    | 'POLLEN_TOTAL_EXCEEDED'
    | 'AUTO_TIP_COUNT'
    | 'RP_THRESHOLDS'
    | 'AUTO_PARK_NOT_IN_ZONE'
    | 'FLOOR_PIECE_COUNT'
    | 'FLOOR_PIECE_POSITION'
    | 'FLOOR_PIECE_OVERLAP';
  message: string;
  robots?: ('robot1' | 'robot2')[]; // 로봇별 문제의 대상 (AUTO_PARK_NOT_IN_ZONE)
  floorPieces?: number[];           // 문제가 있는 지정 바닥 기물 번호 (floorPieces 순서, FLOOR_PIECE_*)
}

// ------------------------------------------------------------
// 바닥 기물 직접 배치 (12-6, 명세서 2.4): 지정한 기물은 그 자리에 정지 상태로, 바닥 기물 수 중 나머지는 무작위 산포
// ------------------------------------------------------------

/** 지정 바닥 기물 1개의 위치 문제: 필드 밖 / HIVE 기둥 / FLOWER / GARDEN과 겹침 (터널 바닥 · LOADING ZONE은 허용, 닿음 허용) */
export function isFloorPiecePositionValid(piece: FloorPiecePlacement): boolean {
  if (piece.type !== 'POLLEN' && piece.type !== 'NECTAR') return false;
  if (!Number.isFinite(piece.x) || !Number.isFinite(piece.y)) return false;
  const r = PIECE_PHYSICS[piece.type].radius;
  if (piece.x < r || piece.x > FIELD_SIZE - r || piece.y < r || piece.y > FIELD_SIZE - r) return false;
  const circle: Circle = { center: { x: piece.x, y: piece.y }, radius: r };
  if (HIVE_PILLARS.some(pillar => testCircleVsAABB(circle, pillar).colliding)) return false;
  if (FLOWER_CIRCLES.some(f => Math.hypot(f.center.x - piece.x, f.center.y - piece.y) < f.radius + r)) return false;
  return !testCircleVsAABB(circle, GARDEN_AABB.RED).colliding && !testCircleVsAABB(circle, GARDEN_AABB.BLUE).colliding;
}

/** 두 지정 바닥 기물이 겹치는지 (닿음 허용) */
function floorPiecesOverlap(a: FloorPiecePlacement, b: FloorPiecePlacement): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) < PIECE_PHYSICS[a.type].radius + PIECE_PHYSICS[b.type].radius;
}

/**
 * 엔진이 실제로 놓는 지정 바닥 기물 (안전장치): 위치가 틀렸거나 앞서 받은 지정 기물과 겹치는 것은 빼고, 종류별로 바닥 기물 수까지만
 * (넘는 것은 뒤에서부터 뺌). 빠진 수는 무작위 산포로 간다
 */
export function acceptedFloorPieces(placements: readonly FloorPiecePlacement[] | undefined, capacity: Record<GamePiece['type'], number>): FloorPiecePlacement[] {
  const out: FloorPiecePlacement[] = [];
  const left = { ...capacity };
  for (const p of placements ?? []) {
    if (!isFloorPiecePositionValid(p) || out.some(q => floorPiecesOverlap(p, q)) || left[p.type] <= 0) continue;
    left[p.type]--;
    out.push(p);
  }
  return out;
}

/** 시나리오 경고 (적용은 허용): SWARM_UNREACHABLE = 로봇 2대로 도달할 수 없는 SWARM 기준 (> 26점) */
export type ScenarioWarning = 'SWARM_UNREACHABLE';
export function scenarioWarnings(scenario: Pick<ScenarioConfig, 'rpThresholds'>): ScenarioWarning[] {
  const t = scenario.rpThresholds;
  return t && isValidRPThresholds(t) && t.swarmPoints > SWARM_MAX_POINTS ? ['SWARM_UNREACHABLE'] : [];
}

function isCount(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

export function validateScenario(
  scenario: ScenarioConfig,
  r1Config: RobotConfig,
  r2Config: RobotConfig,
): ScenarioIssue[] {
  const issues: ScenarioIssue[] = [];
  const add = (code: ScenarioIssue['code'], message: string): void => {
    issues.push({ code, message });
  };

  const flowers = scenario.flowerPiecesCount ?? [4, 4, 4, 4];
  flowers.forEach((n, i) => {
    if (!isCount(n, FLOWER_MAX_START_PIECES)) {
      add('FLOWER_COUNT', `FLOWER ${i + 1} POLLEN 수는 0 ~ ${FLOWER_MAX_START_PIECES} 정수여야 함 (입력 ${n})`);
    }
  });

  const garden = scenario.gardenPiecesCount ?? { ally: DEFAULT_GARDEN_PIECES, opponent: DEFAULT_GARDEN_PIECES };
  for (const [side, n] of [['아군', garden.ally], ['상대', garden.opponent]] as const) {
    if (!isCount(n, GARDEN_MAX_PIECES)) {
      add('GARDEN_COUNT', `${side} GARDEN POLLEN 수는 0 ~ ${GARDEN_MAX_PIECES} 정수여야 함 (입력 ${n})`);
    }
  }

  const hivePollen = scenario.hiveInitialPieces?.pollenCount ?? 0;
  const hiveNectar = scenario.hiveInitialPieces?.nectarCount ?? DEFAULT_HIVE_NECTAR;
  if (!isCount(hivePollen, TOTAL_POLLEN) || !isCount(hiveNectar, NECTAR_IN_PLAY)) {
    add('HIVE_COUNT', `HIVE POLLEN은 0 이상, NECTAR는 0 ~ ${NECTAR_IN_PLAY} 정수여야 함 (POLLEN ${hivePollen}, NECTAR ${hiveNectar})`);
  } else if (isHiveTipReached(hiveNectar, hivePollen)) {
    add('HIVE_OVER_THRESHOLD', `HIVE 상향 셀 {NECTAR ${hiveNectar}, POLLEN ${hivePollen}}이 팁 임계(NECTAR ${hiveNectar}개일 때 POLLEN ${hiveTipPollenThreshold(hiveNectar)}개)에 도달 (시작 전에 이미 전복된 상태)`);
  }

  let loadoutPollen = 0;
  let loadoutNectar = 0;
  const robots = [['R1', scenario.r1Loadout, r1Config], ['R2', scenario.r2Loadout, r2Config]] as const;
  for (const [name, loadout, config] of robots) {
    const resolved = loadout ?? resolveLoadout(undefined, config);
    const capacity = getCarryCapacity(config);
    if (resolved.length > capacity) {
      add('LOADOUT_OVER_CAPACITY', `${name} 적재물 ${resolved.length}개가 적재 한도 ${capacity}개를 초과`);
    }
    if (!config.canIntakeNectar && resolved.includes('NECTAR')) {
      add('LOADOUT_NECTAR_NOT_ALLOWED', `${name}는 NECTAR 흡입 불가 로봇이라 NECTAR를 적재할 수 없음`);
    }
    loadoutPollen += resolved.filter((t) => t === 'POLLEN').length;
    loadoutNectar += resolved.filter((t) => t === 'NECTAR').length;
  }

  if (hiveNectar + loadoutNectar > NECTAR_IN_PLAY) {
    add('NECTAR_IN_PLAY_EXCEEDED', `HIVE(${hiveNectar}) + 로봇(${loadoutNectar}) NECTAR가 필드에 풀린 NECTAR ${NECTAR_IN_PLAY}개를 초과`);
  }

  const flowerTotal = flowers.reduce((a, b) => a + b, 0);
  const pollenTotal = loadoutPollen + flowerTotal + hivePollen + garden.ally + garden.opponent;
  if (pollenTotal > TOTAL_POLLEN) {
    add('POLLEN_TOTAL_EXCEEDED', `지정된 POLLEN 합계 ${pollenTotal}개가 총량 ${TOTAL_POLLEN}개를 초과`);
  }

  // 지정 바닥 기물 (12-6): 종류별 수 ≤ 바닥 기물 수 (2.4항 자동 계산), 위치, 서로 겹침
  const floor = scenario.floorPieces ?? [];
  if (floor.length > 0) {
    const capacity = { POLLEN: Math.max(0, TOTAL_POLLEN - pollenTotal), NECTAR: Math.max(0, NECTAR_IN_PLAY - hiveNectar - loadoutNectar) };
    const over = (['POLLEN', 'NECTAR'] as const).filter(type => floor.filter(p => p.type === type).length > capacity[type]);
    if (over.length > 0) {
      issues.push({
        code: 'FLOOR_PIECE_COUNT',
        message: `지정 바닥 기물이 바닥 기물 수를 초과 (${over.map(t => `${t} ${floor.filter(p => p.type === t).length} / ${capacity[t]}`).join(', ')})`,
        floorPieces: floor.flatMap((p, i) => (over.includes(p.type as 'POLLEN' | 'NECTAR') ? [i] : [])),
      });
    }
    const badPosition = floor.flatMap((p, i) => (isFloorPiecePositionValid(p) ? [] : [i]));
    if (badPosition.length > 0) {
      issues.push({ code: 'FLOOR_PIECE_POSITION', message: `지정 바닥 기물 ${badPosition.map(i => i + 1).join(', ')}번이 필드 밖 / HIVE 기둥 / FLOWER / GARDEN과 겹침`, floorPieces: badPosition });
    }
    const overlapping = floor.flatMap((p, i) => (floor.some((q, j) => j !== i && isFloorPiecePositionValid(p) && isFloorPiecePositionValid(q) && floorPiecesOverlap(p, q)) ? [i] : []));
    if (overlapping.length > 0) {
      issues.push({ code: 'FLOOR_PIECE_OVERLAP', message: `지정 바닥 기물 ${overlapping.map(i => i + 1).join(', ')}번이 서로 겹침`, floorPieces: overlapping });
    }
  }

  const autoTips = scenario.autoTipCount ?? 0;
  if (!isCount(autoTips, INITIAL_HUMAN_NECTAR_STOCK)) {
    add('AUTO_TIP_COUNT', `오토 팁 횟수는 0 ~ ${INITIAL_HUMAN_NECTAR_STOCK} 정수여야 함 (입력 ${autoTips})`);
  }

  // RP 기준값 (12-5): 지정했으면 정수 1 ~ 99, POLLINATOR 1 ≤ POLLINATOR 2
  if (scenario.rpThresholds !== undefined && !isValidRPThresholds(scenario.rpThresholds)) {
    add('RP_THRESHOLDS', `RP 기준값은 정수 1 ~ ${RP_THRESHOLD_MAX}, POLLINATOR 1 ≤ POLLINATOR 2여야 함`);
  }

  // 오토 PARK (12-5, 룰북: LOADING ZONE에 일부라도 들어가 있으면 PARK): 오토 종료 위치 = TELEOP 시작 자세가 우리 LOADING ZONE과 겹쳐야 함 (LEAVE_PARK 포함, 12-12)
  const alliance = scenario.allianceColor === 'BLUE' ? 'BLUE' : 'RED';
  const zone = LOADING_ZONE_AABB[alliance];
  const parkers = ([['robot1', scenario.r1AutoMovement, scenario.r1Spawn, r1Config], ['robot2', scenario.r2AutoMovement, scenario.r2Spawn, r2Config]] as const)
    .filter(([id, movement, spawn, config]) => autoMovementParks(resolveAutoMovement(movement))
      && !testOBBvsAABB(getRobotOBB(resolveSpawnPose(spawn, DEFAULT_SPAWN_POSES[alliance][id]), config), zone).colliding)
    .map(([id]) => id);
  if (parkers.length > 0) {
    issues.push({ code: 'AUTO_PARK_NOT_IN_ZONE', message: `오토 PARK 로봇(${parkers.join(', ')})의 시작 자세가 LOADING ZONE과 겹치지 않음`, robots: parkers });
  }

  return issues;
}

// ------------------------------------------------------------
// 시작 자세 배치 검증 (GUI는 결과가 비어 있지 않으면 시나리오 확정을 비활성화, 명세서 3.8)
// ------------------------------------------------------------

// 닿음은 허용하고 이 깊이(inch)보다 깊이 파고들 때만 겹침 (벽에 붙은 기본 스폰 / 부동소수점 잔차 허용)
export const PLACEMENT_TOLERANCE = 1e-6;

/**
 * 터널 안 발사 금지 판정 허용 오차 (명세서 2.6.2, 12-2): 로봇 몸체 OBB(현재 헤딩)가 HIVE 전체 바닥 면적과
 * 이 깊이를 넘게 겹치면 "터널 안"(기둥이 막고 있으므로 HIVE 면적과 겹침 = 터널 안). 기둥 앞면에 밀착해 멈춘 로봇의
 * 부동소수점 잔차로 HIVE 바로 앞 발사가 막히지 않게 하기 위한 여유
 */
export const HIVE_SHOOT_TOLERANCE = 0.01;

/** 로봇이 HIVE 터널 안(발사 금지)인지 */
export function isRobotUnderHive(pose: Pick<RobotState, 'x' | 'y' | 'heading'>, config: Pick<RobotConfig, 'width' | 'length'>): boolean {
  const hit = testOBBvsAABB(getRobotOBB(pose, config), HIVE_AABB);
  return hit.colliding && hit.depth > HIVE_SHOOT_TOLERANCE;
}

// ------------------------------------------------------------
// 착지 겹침 보정 (명세서 2.6.1 / 2.6.2, 12-10)
// ------------------------------------------------------------

/** 착지 자리 탐색 링 간격 / 링 위 후보 간격 (inch) */
export const LANDING_SEARCH_STEP = 0.5;
/** 착지 자리 탐색 최대 반경 (inch). 이 안에 빈 자리가 없으면 원래 자리에 둔다 (v1과 같이 다음 틱 충돌 처리) */
export const LANDING_SEARCH_MAX_RADIUS = 24;

/**
 * (x, y)에서 가장 가까운 빈 자리 (난수 없음, 결정론적). (x, y)가 비어 있으면 그대로.
 * 반경 LANDING_SEARCH_STEP 간격의 링을 안쪽부터 넓혀 가며, 각 링은 원주 간격 약 LANDING_SEARCH_STEP의 후보를
 * startAngle 방향부터 좌우 번갈아(0, +1, −1, +2, −2, … 칸) 검사해 첫 빈 자리를 고른다. 최대 반경 안에 없으면 null
 */
export function findLandingSpot(x: number, y: number, startAngle: number, isFree: (x: number, y: number) => boolean): Vector2D | null {
  if (isFree(x, y)) return { x, y };
  const rings = Math.round(LANDING_SEARCH_MAX_RADIUS / LANDING_SEARCH_STEP);
  for (let ring = 1; ring <= rings; ring++) {
    const dist = ring * LANDING_SEARCH_STEP;
    const samples = Math.max(8, Math.ceil((2 * Math.PI * dist) / LANDING_SEARCH_STEP));
    for (let k = 0; k < samples; k++) {
      const j = k % 2 === 1 ? (k + 1) / 2 : -k / 2;
      const angle = startAngle + (2 * Math.PI * j) / samples;
      const px = x + dist * Math.cos(angle);
      const py = y + dist * Math.sin(angle);
      if (isFree(px, py)) return { x: px, y: py };
    }
  }
  return null;
}

export interface PlacementIssue {
  code:
    | 'PLACEMENT_OUT_OF_FIELD'
    | 'PLACEMENT_IN_HIVE'
    | 'PLACEMENT_IN_FLOWER'
    | 'PLACEMENT_ROBOT_OVERLAP'
    | 'PLACEMENT_PIECE_OVERLAP';
  robots: ('robot1' | 'robot2')[]; // 문제가 된 로봇 (GUI가 해당 로봇을 빨간색으로 표시)
  message: string;
}

/**
 * 휴먼 플레이어 NECTAR 투입 슬롯 (투입 순서대로): RED 로딩 존(좌측 벽)에서 벽쪽 열부터 만들고, BLUE는 필드 중심 (72, 72) 점대칭으로 변환
 * → 두 진영의 슬롯 배치와 투입 순서가 완전히 대칭 (BLUE 로딩 존 = RED 로딩 존의 점대칭).
 * 엔진 투입(placePendingHumanNectar)과 시나리오 필드 편집 화면의 오토 TIP NECTAR 표시(14-1b)가 공유
 */
export function humanNectarSlots(alliance: 'RED' | 'BLUE'): Vector2D[] {
  const box = LOADING_ZONE_AABB.RED;
  const r = PIECE_PHYSICS.NECTAR.radius;
  const redSlots: Vector2D[] = [];
  for (let x = box.minX + r; x <= box.maxX - r + EPSILON; x += 2 * r + 0.4) {
    for (let y = box.minY + r; y <= box.maxY - r + EPSILON; y += 2 * r + 0.4) redSlots.push({ x, y });
  }
  return alliance === 'RED' ? redSlots : redSlots.map((p) => ({ x: FIELD_SIZE - p.x, y: FIELD_SIZE - p.y }));
}

// GARDEN 기물 배치 좌표 (reset과 배치 검증이 공유, GUI 시작 자세 편집 모드 표시도 같은 함수 — 09-11b): 지정 수를 구역 길이에 균등 배치, 벽 밀착
export function gardenPiecePositions(side: 'RED' | 'BLUE', count: number): Vector2D[] {
  const box = GARDEN_AABB[side];
  const r = PIECE_PHYSICS.POLLEN.radius;
  const spacing = (box.maxX - box.minX) / Math.max(1, count);
  const y = box.minY < FIELD_SIZE / 2 ? r : FIELD_SIZE - r;
  return Array.from({ length: Math.max(0, count) }, (_, i) => ({ x: box.minX + spacing * (i + 0.5), y }));
}

type RobotPlacement = { id: 'robot1' | 'robot2'; name: string; pose: RobotPose; config: RobotConfig };

// 로봇 자세별 배치 문제: 필드 경계 / HIVE 기둥 / FLOWER / 로봇끼리 / 고정 배치 기물 (침투 깊이 > PLACEMENT_TOLERANCE)
function placementIssues(robots: readonly RobotPlacement[], fixedPieces: readonly Circle[]): PlacementIssue[] {
  const issues: PlacementIssue[] = [];
  const deep = (hit: { colliding: boolean; depth: number }) => hit.colliding && hit.depth > PLACEMENT_TOLERANCE;
  const bodies = robots.map(r => getRobotOBB(r.pose, r.config));
  robots.forEach((robot, i) => {
    const body = bodies[i];
    const add = (code: PlacementIssue['code'], message: string) => issues.push({ code, robots: [robot.id], message });
    if (deep(testOBBvsFieldBounds(body))) add('PLACEMENT_OUT_OF_FIELD', `${robot.name} 몸체가 필드 밖으로 나감`);
    // HIVE 기둥만 금지 (터널 안 시작 자세 허용, 12-1)
    if (HIVE_PILLARS.some(pillar => deep(testOBBvsAABB(body, pillar)))) add('PLACEMENT_IN_HIVE', `${robot.name} 몸체가 HIVE 기둥과 겹침`);
    const flowers = FLOWER_CIRCLES.flatMap((circle, k) => (deep(testOBBvsCircle(body, circle)) ? [k + 1] : []));
    if (flowers.length > 0) add('PLACEMENT_IN_FLOWER', `${robot.name} 몸체가 FLOWER ${flowers.join(', ')}와 겹침`);
    if (fixedPieces.some(piece => deep(testOBBvsCircle(body, piece)))) add('PLACEMENT_PIECE_OVERLAP', `${robot.name} 몸체가 GARDEN 기물과 겹침`);
  });
  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      if (deep(testOBBvsOBB(bodies[i], bodies[j]))) {
        issues.push({ code: 'PLACEMENT_ROBOT_OVERLAP', robots: [robots[i].id, robots[j].id], message: `${robots[i].name}와 ${robots[j].name} 몸체가 겹침` });
      }
    }
  }
  return issues;
}

/**
 * 시작 자세 배치 검증: 시작 자세 미지정 로봇은 진영별 기본 스폰으로 검사.
 * 고정 배치 기물 = 시나리오가 정하는 GARDEN 기물 + 지정 바닥 기물(12-6, 위치가 올바른 것)
 * (바닥 산포 기물 / 오토 팁 NECTAR 슬롯은 이미 로봇을 피해 배치되므로 제외)
 */
export function validateRobotPlacement(scenario: ScenarioConfig, r1Config: RobotConfig, r2Config: RobotConfig): PlacementIssue[] {
  const alliance = scenario.allianceColor;
  const opponent = alliance === 'RED' ? 'BLUE' : 'RED';
  const robots: RobotPlacement[] = [
    { id: 'robot1', name: 'R1', pose: resolveSpawnPose(scenario.r1Spawn, DEFAULT_SPAWN_POSES[alliance].robot1), config: r1Config },
    { id: 'robot2', name: 'R2', pose: resolveSpawnPose(scenario.r2Spawn, DEFAULT_SPAWN_POSES[alliance].robot2), config: r2Config },
  ];
  const r = PIECE_PHYSICS.POLLEN.radius;
  const gardenPieces = [
    ...gardenPiecePositions(alliance, clampCount(scenario.gardenPiecesCount?.ally, DEFAULT_GARDEN_PIECES, GARDEN_MAX_PIECES)),
    ...gardenPiecePositions(opponent, clampCount(scenario.gardenPiecesCount?.opponent, DEFAULT_GARDEN_PIECES, GARDEN_MAX_PIECES)),
  ].map(center => ({ center, radius: r }));
  const floorPieces = (scenario.floorPieces ?? []).filter(isFloorPiecePositionValid).map(p => ({ center: { x: p.x, y: p.y }, radius: PIECE_PHYSICS[p.type].radius }));
  return placementIssues(robots, [...gardenPieces, ...floorPieces]);
}

// FLOWER 용량 테이블 판정: 기물 1개를 더 넣은 뒤에도 NECTAR/POLLEN 한도 이내인지 (slot[0] 포함 전체 개수 기준)
// NECTAR 잼 상태(slot[0] = null, slot[1] = NECTAR)는 빈 slot[0]을 POLLEN 1개로 계산 (명세서 2.6.3):
//   출구 턱 높이 = POLLEN 직경(2.8in)이므로 턱에 걸린 NECTAR는 slot[0] POLLEN 위에 놓인 것과 같은 높이에서 적층이 시작됨.
//   턱(링) 위 받침과 공 위 받침의 지그재그 적층 미세 차이는 단순화를 위해 의도적으로 무시함.
// (렌더러의 FLOWER 게이지 "가득 참" 표시도 이 판정을 재사용: POLLEN / NECTAR 둘 다 불가 = 최대 조합, 명세서 3.7)
export function canFlowerAccept(
  flower: { readonly pieces: readonly (Pick<GamePiece, 'type'> | null)[] },
  type: GamePiece['type'],
): boolean {
  let nectar = type === 'NECTAR' ? 1 : 0;
  let pollen = type === 'POLLEN' ? 1 : 0;
  for (const p of flower.pieces) {
    if (p?.type === 'NECTAR') nectar++;
    else if (p?.type === 'POLLEN') pollen++;
  }
  // 이미 잼 상태이거나, 빈 원통에 NECTAR를 넣어 잼 상태가 되는 경우 빈 slot[0]을 POLLEN으로 계산
  const jammed = flower.pieces.length > 0 ? flower.pieces[0] === null : type === 'NECTAR';
  if (jammed) pollen++;
  return nectar <= FLOWER_MAX_NECTAR_CAPACITY && pollen <= (FLOWER_MAX_POLLEN_BY_NECTAR[nectar] ?? 0);
}

// Stationary Lock 상태: 주행 입력 차단 + 정지 후 타이머 차감 (IDLE / INTAKING 외 전부)
function isLockAction(state: RobotState['actionState']): boolean {
  return state !== 'IDLE' && state !== 'INTAKING';
}

// 리프트 유지 요청: 리프트 상태에서 이 외의 요청은 내림 요청으로 해석
function isLiftHoldRequest(request: ActionRequest): boolean {
  return request === 'FLOWER_SETUP' || request === 'FLOWER_DROPPING';
}

// GARDEN 판정: 기물을 바닥(xy 평면)에 수직 정사영한 원이 구역 사각형과 겹치면 인정 (걸침 포함)
function pieceOverlapsAABB(piece: GamePiece, box: AABB): boolean {
  const circle = { center: { x: piece.x, y: piece.y }, radius: PIECE_PHYSICS[piece.type].radius };
  return testCircleVsAABB(circle, box).colliding;
}

// OBB 위에서 점 p에 가장 가까운 점 (p가 내부면 p 자신)
function closestPointOnOBB(obb: OBB, p: Vector2D): Vector2D {
  const [u, v] = obb.axes;
  const dx = p.x - obb.center.x;
  const dy = p.y - obb.center.y;
  const lu = clamp(dx * u.x + dy * u.y, -obb.halfExtents[0], obb.halfExtents[0]);
  const lv = clamp(dx * v.x + dy * v.y, -obb.halfExtents[1], obb.halfExtents[1]);
  return {
    x: obb.center.x + lu * u.x + lv * v.x,
    y: obb.center.y + lu * u.y + lv * v.y,
  };
}

function distancePointToOBB(obb: OBB, p: Vector2D): number {
  const c = closestPointOnOBB(obb, p);
  return Math.hypot(p.x - c.x, p.y - c.y);
}

// 가상 Intake Zone (명세서 3.3): RobotConfig.intakeZones를 필드 좌표 OBB 목록으로 변환
function getIntakeZoneOBBs(body: OBB, config: RobotConfig): OBB[] {
  return bumperZoneOBBs(body, config.intakeZones);
}

// 쐐기가 있는 로봇인지 (24-2, 명세서 2.6.3): 쐐기 구역이 하나라도 있음
function hasWedge(config: RobotConfig): boolean {
  return (config.wedgeZones?.length ?? 0) > 0;
}

// 범퍼 구역 목록 → 필드 좌표 OBB (흡입 구역 / FLOWER 투입 방향 구역 / 쐐기 구역 공용, 앱의 쐐기 안내도 같은 판정을 씀 24-5)
export function bumperZoneOBBs(body: OBB, list: readonly RobotConfig['intakeZones'][number][] | undefined): OBB[] {
  const zones: OBB[] = [];
  for (const zone of list ?? []) {
    const obb = getBumperZoneOBB(body, zone);
    if (obb) zones.push(obb);
  }
  return zones;
}

// z축 정사영 판정: 기물/구조물의 바닥 투영 원이 구역 중 하나와 겹치면 true (접하기만 하면 false)
export function circleOverlapsAnyZone(zones: readonly OBB[], center: Vector2D, radius: number): boolean {
  const circle = { center, radius };
  return zones.some((zone) => testOBBvsCircle(zone, circle).colliding);
}

function isRobotStationary(robot: RobotState): boolean {
  return (
    Math.hypot(robot.vx, robot.vy) < STOP_SPEED_THRESHOLD &&
    Math.abs(robot.omega) < ANGULAR_STOP_THRESHOLD
  );
}

// 시나리오 지정 자세가 유효(모든 성분 유한값)하면 사용, 아니면 진영별 기본 자세
function resolveSpawnPose(pose: RobotPose | undefined, fallback: RobotPose): RobotPose {
  if (pose && Number.isFinite(pose.x) && Number.isFinite(pose.y) && Number.isFinite(pose.heading)) return pose;
  return fallback;
}

function createRobotState(pose: RobotPose, config: RobotConfig): RobotState {
  return {
    x: pose.x,
    y: pose.y,
    vx: 0,
    vy: 0,
    omega: 0,
    heading: pose.heading,
    actionState: 'IDLE',
    stateTimer: 0,
    isBraking: false,
    intakeContactTimer: 0,
    intakeTargetPieceId: null,
    controlledPieces: [],
    ...(hasWedge(config) ? { wedgeTimer: null } : {}), // 쐐기 없는 로봇에는 항목을 만들지 않음 (체크섬 불변)
  };
}

// HIVE 내부 기물의 표시 위치: 상향 셀 조준점(투입구 오각형 면적 중심)의 바닥 정사영
function hiveCellCenter(alliance: 'RED' | 'BLUE', cell: 'AUDIENCE_CELL' | 'OPPOSITE_CELL'): Vector2D {
  const aim = hiveCellAimPoint(alliance, cell);
  return { x: aim.x, y: aim.y };
}

// 타임라인 스냅샷용 깊은 복사: 기물은 1회만 복제하고, 로봇 적재함/FLOWER 슬롯은
// 동일 프레임 내 복제본을 참조하도록 재구성 (JSON 직렬화 없이 GC 부하 최소화)
interface SimSnapshot {
  r1: RobotState;
  r2: RobotState;
  field: FieldState;
  pieces: GamePiece[];
}

// 득점 내역 복제 (프레임 기록 / 스크러빙 복원 시 엔진 작업본과 분리)
function cloneScoreBreakdown(src: ScoreBreakdown | null): ScoreBreakdown | null {
  if (!src) return null;
  return {
    ...src,
    flowers: src.flowers.map((f) => ({ ...f })),
    gardenPieceIds: [...src.gardenPieceIds],
    gardenPieces: { ...src.gardenPieces },
    parkedRobots: [...src.parkedRobots],
    cellPieces: { ...src.cellPieces },
  };
}

function cloneSnapshot(src: SimSnapshot, pieceIndex: ReadonlyMap<string, number>): SimSnapshot {
  const pieces = src.pieces.map((p) => ({ ...p }));
  const relink = (p: GamePiece): GamePiece => {
    const idx = pieceIndex.get(p.id);
    return idx === undefined ? { ...p } : pieces[idx];
  };
  const cloneRobot = (r: RobotState): RobotState => ({
    ...r,
    controlledPieces: r.controlledPieces.map(relink),
  });

  const { field } = src;
  return {
    r1: cloneRobot(src.r1),
    r2: cloneRobot(src.r2),
    field: {
      ...field,
      hive: { ...field.hive, pendingDrops: field.hive.pendingDrops.map((d) => ({ ...d })) },
      pendingShots: field.pendingShots.map((shot) => ({ ...shot, segments: shot.segments.map((seg) => ({ ...seg })) })),
      flowers: field.flowers.map((f) => ({ ...f, pieces: f.pieces.map((p) => (p ? relink(p) : null)) })),
    },
    pieces,
  };
}

// ============================================================
// 4. 시뮬레이션 엔진
// ============================================================

/**
 * 가지 타임라인 (명세서 3.9 분기 트리, 10-5): 프레임 배열 + 틱별 난수 상태.
 * 프레임은 기록 후 바뀌지 않으므로(DeepReadonly) 가지 사이에 0 ~ 분기 틱을 참조로 공유한다.
 * 엔진 밖에서는 보관 / 되돌려 주기만 하고 배열을 고치지 말 것 (엔진이 설치된 타임라인만 자르고 이어 쓴다).
 */
export interface EngineTimeline {
  readonly frames: TimelineFrame[];
  readonly rngStates: number[];
}

export class SimulationEngine {
  // 타임라인 프레임 배열 (0번 프레임부터 6000번(0:00) 프레임, 이어서 정착 구간 프레임까지 순차 축적, 12-15)
  // 외부에는 읽기 전용으로만 공개 (기록 오염 방지). reset() 시 새 배열로 교체되므로
  // UI는 참조를 보관하지 말고 매번 engine.timeline / getFrame()으로 새로 읽을 것
  private frames: TimelineFrame[] = [];

  public get timeline(): readonly DeepReadonly<TimelineFrame>[] {
    return this.frames;
  }

  /** 지금 설치된 가지 타임라인 (보관용 핸들, 10-5) */
  public get currentTimeline(): EngineTimeline {
    return { frames: this.frames, rngStates: this.rngStates };
  }

  /**
   * 분기 (10-5): 지금 타임라인의 0 ~ tick 프레임 / 난수 상태를 참조로 공유하는 새 타임라인을 설치하고 tick으로 되감는다.
   * 원래 타임라인 배열은 건드리지 않으므로 그대로 보존된다 (분기 틱 이후 프레임 포함). 반환 = 새 타임라인
   */
  public forkTimeline(tick: number): EngineTimeline {
    // 0:00(6000틱) 이후에는 입력이 없으므로 분기는 5999틱까지 (12-15: 6000틱 = 입력 끝, 정착 구간은 그 뒤 파생 프레임)
    const target = clamp(Math.floor(Number.isFinite(tick) ? tick : 0), 0, Math.min(this.frames.length - 1, MATCH_TICKS - 1));
    this.frames = this.frames.slice(0, target + 1);
    this.rngStates = this.rngStates.slice(0, target + 1);
    this.scrubTo(target);
    return this.currentTimeline;
  }

  /**
   * 판정 프레임 (12-15): 정착 구간 마지막 프레임 = 득점 내역이 있는 유일한 프레임. 경기가 0:00에 닿지 않았으면 undefined.
   * 0:00 프레임은 getFrame(MATCH_TICKS), 판정 틱은 endFrame.tick (= MATCH_TICKS + 정착 틱 수)
   */
  public get endFrame(): DeepReadonly<TimelineFrame> | undefined {
    const last = this.frames[this.frames.length - 1];
    return last?.scoreBreakdown ? last : undefined;
  }

  /** 가지 전환 (10-5): 보관해 둔 타임라인을 설치하고 그 머리(마지막 기록 틱) 상태로 복원 */
  public adoptTimeline(timeline: EngineTimeline): void {
    if (timeline.frames.length === 0) return;
    this.frames = timeline.frames;
    this.rngStates = timeline.rngStates;
    this.scrubTo(this.frames.length - 1);
  }

  // 현재 시뮬레이션 내부 런타임 상태 (가변 작업본, 프레임에는 복제본만 기록)
  public currentTick: number = 0;
  public r1!: RobotState;
  public r2!: RobotState;
  public field!: FieldState;
  public pieces: GamePiece[] = [];
  public r1Config: RobotConfig;
  public r2Config: RobotConfig;

  // 외부 주입 발사 판정 함수 (필수, 12-11: 실제 경기는 편차 궤적 1개 판정 judgeShotTrajectory, 테스트는 고정 결과 판정)
  public shotJudge: ShotJudge;

  // 발사 비행 처리용 슈터 탄도 (로봇별 · 기물별, 미주입 시 기본 자동 슈터: 발사마다 조준점 닫힌 해 v0)
  public shooters: MatchShooterBallistics;

  // runFullMatch()가 사용하는 틱별 입력 스케줄 (없으면 정지 + IDLE)
  public inputProvider: DriveInputProvider | null = null;

  private defaultAlliance: 'RED' | 'BLUE';
  private scenario: ScenarioConfig | undefined;
  private rngState = 0;
  private rngStates: number[] = []; // 틱별 난수 상태 (스크러빙 후 재시뮬레이션 결정론 보장)
  private pieceIndex = new Map<string, number>();
  private totalScore = 0;
  private rpAchieved: RPState = { swarm: false, pollinator1: false, pollinator2: false };
  private scoreBreakdown: ScoreBreakdown | null = null; // 종료 틱에만 기록 (그 외 null)
  private settling = false; // 0:00 틱 / 정착 구간 진행 중 (완료 동작 · 휴먼 플레이어 NECTAR 투입 없음)

  constructor(
    r1Config: RobotConfig,
    r2Config: RobotConfig,
    shotJudge: ShotJudge,
    allianceColor: 'RED' | 'BLUE' = 'RED',
    scenario?: ScenarioConfig,
    shooters?: Partial<Record<'robot1' | 'robot2', Partial<MatchShooterBallistics['robot1']>>>,
  ) {
    // 로봇 식별자는 슬롯으로 고정 (사용자 입력 id와 무관하게 r1 = 'robot1', r2 = 'robot2')
    this.r1Config = { ...r1Config, id: 'robot1' };
    this.r2Config = { ...r2Config, id: 'robot2' };
    this.defaultAlliance = allianceColor;
    this.scenario = scenario;
    this.shotJudge = shotJudge;
    // 생성 시점 복사 (경기 중 원본 변경이 판정에 새지 않도록). 기물별 (12-3), 없는 기물은 기본 자동 슈터
    const copyShooter = (b: Partial<MatchShooterBallistics['robot1']> | undefined): MatchShooterBallistics['robot1'] => ({
      POLLEN: { ...(b?.POLLEN ?? DEFAULT_SHOOTER_BALLISTICS) },
      NECTAR: { ...(b?.NECTAR ?? DEFAULT_SHOOTER_BALLISTICS) },
    });
    this.shooters = { robot1: copyShooter(shooters?.robot1), robot2: copyShooter(shooters?.robot2) };
    this.reset();
  }

  // ------------------------------------------------------------
  // 공개 API
  // ------------------------------------------------------------

  /** 시뮬레이터를 0틱 상태로 초기화하고 0번 프레임을 기록 */
  public reset(scenario?: ScenarioConfig): void {
    if (scenario) this.scenario = scenario;
    const sc = this.scenario;
    const alliance = sc?.allianceColor ?? this.defaultAlliance;
    const opponent = alliance === 'RED' ? 'BLUE' : 'RED';

    // 시나리오 시드 우선, 미지정/비유한값이면 기본 시드. 32비트 부호 없는 정수로 정규화
    const seed = sc?.rngSeed;
    this.rngState = (typeof seed === 'number' && Number.isFinite(seed) ? Math.trunc(seed) : DEFAULT_RNG_SEED) >>> 0;
    this.currentTick = 0;
    this.totalScore = 0;
    this.rpAchieved = { swarm: false, pollinator1: false, pollinator2: false };
    this.scoreBreakdown = null;

    this.r1 = createRobotState(resolveSpawnPose(sc?.r1Spawn, DEFAULT_SPAWN_POSES[alliance].robot1), this.r1Config);
    this.r2 = createRobotState(resolveSpawnPose(sc?.r2Spawn, DEFAULT_SPAWN_POSES[alliance].robot2), this.r2Config);

    // (0) 시작 자세 사전 보정 (명세서 3.8): GUI 검증을 거치지 않은 겹친 시작 자세에 대비해, 기물을 놓기 전에
    //     로봇–환경 / 로봇–로봇 겹침을 틱마다 쓰는 로봇 충돌 해결로 해소 (시간 진행 없음). 겹침이 없으면 아무것도 바꾸지 않음.
    const robotsOverlap = () => placementIssues([
      { id: 'robot1', name: 'R1', pose: this.r1, config: this.r1Config },
      { id: 'robot2', name: 'R2', pose: this.r2, config: this.r2Config },
    ], []).length > 0;
    for (let i = 0; i < SPAWN_CORRECTION_ITERATIONS && robotsOverlap(); i++) this.resolveRobotCollisions();

    // --- 기물 생성 (POLLEN 32, 아군 NECTAR 8) ---
    // 배분 순서 (명세서 2.4): 로봇 적재물 → FLOWER → HIVE → GARDEN → 지정 바닥 기물(12-6) → 오토 팁 NECTAR(로딩 존) → 나머지 바닥 무작위 산포
    // 엔진은 validateScenario를 통과하지 못한 값도 아래 규칙으로 잘라서 수용 (GUI 검증의 안전장치)
    const pollen: GamePiece[] = [];
    for (let i = 0; i < TOTAL_POLLEN; i++) pollen.push(this.makePiece(`pollen-${i + 1}`, 'POLLEN', 'NONE'));
    const nectar: GamePiece[] = [];
    for (let i = 0; i < TOTAL_NECTAR; i++) nectar.push(this.makePiece(`nectar-${i + 1}`, 'NECTAR', alliance));
    this.pieces = [...pollen, ...nectar];
    this.pieceIndex = new Map(this.pieces.map((p, i) => [p.id, i]));

    let pollenCursor = 0;
    const takePollen = (count: number): GamePiece[] => {
      const taken = pollen.slice(pollenCursor, pollenCursor + Math.max(0, count));
      pollenCursor += taken.length;
      return taken;
    };
    // 필드에 풀린 NECTAR(배열 앞쪽 NECTAR_IN_PLAY개)만 배분 대상, 뒤쪽은 휴먼 플레이어 재고
    let nectarCursor = 0;
    const takeNectar = (count: number): GamePiece[] => {
      const taken = nectar.slice(nectarCursor, Math.min(NECTAR_IN_PLAY, nectarCursor + Math.max(0, count)));
      nectarCursor += taken.length;
      return taken;
    };

    // (1) 로봇 적재물 (CONTROLLED, FIFO 순서: 0번이 가장 먼저 나감)
    const load = (robot: RobotState, loadout: readonly GamePiece['type'][] | undefined, config: RobotConfig): void => {
      for (const type of resolveLoadout(loadout, config)) {
        const [piece] = type === 'POLLEN' ? takePollen(1) : takeNectar(1);
        if (!piece) continue; // 총량 소진 시 해당 항목 생략
        piece.state = 'CONTROLLED';
        piece.x = robot.x;
        piece.y = robot.y;
        robot.controlledPieces.push(piece);
      }
    };
    load(this.r1, sc?.r1Loadout, this.r1Config);
    load(this.r2, sc?.r2Loadout, this.r2Config);

    // (2) FLOWER 내부 (IN_FLOWER): pieces[0]은 지면 슬롯, [1..]은 내부 볼륨
    const flowerCounts = sc?.flowerPiecesCount ?? [4, 4, 4, 4];
    const flowers: FlowerState[] = FLOWER_CIRCLES.map((circle, i) => {
      const stack = takePollen(clampCount(flowerCounts[i], DEFAULT_FLOWER_PIECES, FLOWER_MAX_START_PIECES));
      for (const piece of stack) {
        piece.state = 'IN_FLOWER';
        piece.x = circle.center.x;
        piece.y = circle.center.y;
      }
      return { id: FLOWER_IDS[i], pieces: stack, owner: 'NONE', bottomBonus: 'NONE' };
    });

    // (3) HIVE 상향 셀 (IN_HIVE): {NECTAR, POLLEN}이 팁 임계 미만이 되도록 제한 (NECTAR 먼저 확정)
    const upwardCell = sc?.hiveUpwardCell ?? (alliance === 'RED' ? 'AUDIENCE_CELL' : 'OPPOSITE_CELL');
    const cellCenter = hiveCellCenter(alliance, upwardCell);
    const hiveNectar = takeNectar(clampCount(sc?.hiveInitialPieces?.nectarCount, DEFAULT_HIVE_NECTAR, NECTAR_IN_PLAY));
    const hivePollenMax = Math.max(0, hiveTipPollenThreshold(hiveNectar.length) - 1);
    const hivePollen = takePollen(clampCount(sc?.hiveInitialPieces?.pollenCount, 0, hivePollenMax));
    const hivePieces = [...hivePollen, ...hiveNectar];
    for (const piece of hivePieces) {
      piece.state = 'IN_HIVE';
      piece.x = cellCenter.x;
      piece.y = cellCenter.y;
    }

    // (4) GARDEN (IN_GARDEN): 지정 수를 구역 길이에 균등 배치, 벽 밀착
    const gardenCounts: Record<'RED' | 'BLUE', number> = {
      RED: 0,
      BLUE: 0,
      [alliance]: clampCount(sc?.gardenPiecesCount?.ally, DEFAULT_GARDEN_PIECES, GARDEN_MAX_PIECES),
      [opponent]: clampCount(sc?.gardenPiecesCount?.opponent, DEFAULT_GARDEN_PIECES, GARDEN_MAX_PIECES),
    };
    for (const side of [alliance, opponent] as const) {
      const stack = takePollen(gardenCounts[side]);
      const spots = gardenPiecePositions(side, stack.length);
      stack.forEach((piece, i) => {
        piece.state = 'IN_GARDEN';
        piece.x = spots[i].x;
        piece.y = spots[i].y;
      });
    }

    // (4-2) 지정 바닥 기물 (ON_FIELD 정지, 12-6): 남은 바닥 기물에서 종류별로 지정 순서대로 꺼내 놓는다 (난수 미사용).
    //       위치가 틀렸거나 서로 겹치거나 바닥 기물 수를 넘는 지정은 빼고 무작위 산포로 (엔진 안전장치, 화면은 검증으로 막음)
    const floorCapacity = { POLLEN: TOTAL_POLLEN - pollenCursor, NECTAR: NECTAR_IN_PLAY - nectarCursor };
    for (const spot of acceptedFloorPieces(sc?.floorPieces, floorCapacity)) {
      const [piece] = spot.type === 'POLLEN' ? takePollen(1) : takeNectar(1);
      piece.state = 'ON_FIELD';
      piece.x = spot.x;
      piece.y = spot.y;
    }

    this.field = {
      allianceColor: alliance,
      matchPhase: 'TELEOP',
      hive: {
        upwardCell,
        nectarInUpwardCell: hiveNectar.length,
        pollenInUpwardCell: hivePollen.length,
        isTipping: false,
        tipCount: 0,
        autoTipCount: clampCount(sc?.autoTipCount, 0, INITIAL_HUMAN_NECTAR_STOCK),
        tipProgressTimer: 0,
        pendingDrops: [],
      },
      flowers,
      nectarStock: INITIAL_HUMAN_NECTAR_STOCK, // 휴먼 플레이어 재고 (OUT_OF_BOUNDS 대기)
      pendingHumanNectar: 0,
      pendingShots: [],
    };

    // (5) 오토 팁 보상: 텔레옵 직전 휴먼 플레이어가 로딩 존에 NECTAR 투입 (결정론적 슬롯 배치, 산포보다 먼저)
    this.releaseHumanNectar(this.field.hive.autoTipCount);

    // (6) 지정되지 않은 나머지 POLLEN / 필드 NECTAR는 바닥에 무작위 산포 (ON_FIELD 정지)
    for (const piece of takePollen(TOTAL_POLLEN)) this.scatterPiece(piece);
    for (const piece of takeNectar(NECTAR_IN_PLAY)) this.scatterPiece(piece);

    this.frames = [];
    this.rngStates = [];
    this.recordFrame();
  }

  /**
   * 외부 조작 입력을 주입받아 다음 1틱(0.02초)을 계산하고 새 프레임을 타임라인에 추가.
   * 6000틱(0:00)을 만드는 호출은 이어서 정착 구간 프레임까지 한 번에 기록하고 판정 프레임을 반환한다 (12-15).
   * 경기 종료 이후(currentTick ≥ 6000)에는 마지막 프레임을 그대로 반환.
   */
  public step(r1Input?: RobotDriveInput, r2Input?: RobotDriveInput): DeepReadonly<TimelineFrame> {
    if (this.currentTick >= MATCH_TICKS) return this.frames[this.frames.length - 1];

    // 스크러빙으로 과거 틱에서 재개한 경우 미래 프레임을 폐기하고 분기
    if (this.frames.length > this.currentTick + 1) {
      this.frames.length = this.currentTick + 1;
      this.rngStates.length = this.currentTick + 1;
    }

    const in1 = r1Input ?? DEFAULT_INPUT;
    const in2 = r2Input ?? DEFAULT_INPUT;
    this.currentTick++;
    // 0:00 틱: 이 틱에 끝나는 발사 / 흡입 / FLOWER 투입과 휴먼 플레이어 NECTAR 투입은 하지 않음 (0:00 전에 끝난 것만 인정, 12-15)
    this.settling = this.currentTick >= MATCH_TICKS;

    this.activateGardenPieces();

    // Step 0: 쐐기 펴기 / 접기 (24-2). 행동 요청과 별개라 먼저, 로봇마다 한 번. 0:00 뒤 정착 구간에서는 갱신하지 않음
    this.r1 = this.stepWedge(this.r1, in1, this.r1Config);
    this.r2 = this.stepWedge(this.r2, in2, this.r2Config);

    // Step 1: 행동 요청 반영 + 기구학 적분 + Stationary Lock 제동/타이머
    this.r1 = this.stepRobotMotion(this.applyActionRequest(this.r1, in1, this.r1Config), in1, this.r1Config);
    this.r2 = this.stepRobotMotion(this.applyActionRequest(this.r2, in2, this.r2Config), in2, this.r2Config);

    // Step 2 ~ 5-2: 충돌 / 기물 동역학 / TIP 낙하 / 발사 비행 도착
    this.stepWorld();

    // --- 게임 룰 인터랙션 ---
    if (!this.settling) {
      this.processIntake('r1');
      this.processIntake('r2');
      this.processActionCompletion('r1', in1);
      this.processActionCompletion('r2', in2);

      if (this.currentTick >= ENDGAME_START_TICK && this.field.matchPhase === 'TELEOP') {
        this.field.matchPhase = 'ENDGAME';
        this.releaseHumanNectar(this.field.nectarStock);
      }
      // 로딩 존이 막혀 대기 중인 휴먼 플레이어 NECTAR는 빈 자리가 생기는 즉시 투입
      this.placePendingHumanNectar();
    }

    this.finishTick();

    // 점수: 진행 중에는 HIVE Tip만 실시간 (득점 내역 없음). 0:00에 닿으면 정착 구간을 이어 기록하고 마지막 프레임에서 판정
    if (this.currentTick >= MATCH_TICKS) return this.settleAndFinalize();
    return this.recordLiveFrame();
  }

  // 판정 전 프레임 기록 (경기 틱 / 정착 구간 공용): 점수는 HIVE Tip만 실시간, 득점 내역 없음 (판정 프레임만 finalizeScore)
  private recordLiveFrame(): TimelineFrame {
    this.totalScore = this.field.hive.tipCount * HIVE_TIP_POINTS;
    this.scoreBreakdown = null;
    return this.recordFrame();
  }

  // 틱 앞처리 (경기 틱 / 정착 구간 공용): 가든에 안착한 공도 물리 연산(밀림 / 흡입) 대상이 되도록 ON_FIELD로 활성화
  private activateGardenPieces(): void {
    for (const piece of this.pieces) {
      if (piece.state === 'IN_GARDEN') piece.state = 'ON_FIELD';
    }
  }

  // 틱 뒤처리 (경기 틱 / 정착 구간 공용): 적재 기물 좌표 동기화 → GARDEN 안착 분류
  private finishTick(): void {
    this.syncCarriedPieces();
    this.classifyGardenPieces();
  }

  // 로봇 기구학 뒤의 물리 단계 (경기 틱 / 종료 정착 구간 공용)
  private stepWorld(): void {
    // Step 2: 로봇 충돌 (1차 환경 → 로봇 상호 → 2차 환경)
    this.resolveRobotCollisions();

    // Step 3: 바닥 기물 마찰 감속 및 위치 적분
    this.pieces = stepPieceDynamics(this.pieces, DT);

    // Step 4: 공 충돌 완화 (환경 반사 / Kinematic Pusher / 공-공 PBD)
    const bodies = this.robotBodies();
    for (let pass = 0; pass < PIECE_COLLISION_PASSES; pass++) {
      this.pieces = resolvePiecesCollisions(this.pieces, bodies, 1);
    }

    // Step 4-2: 끼인 공 역보정 (명세서 3.3): 밀려날 곳 없는 공에 막힌 로봇을 되밀어 정지
    const pinned = resolvePinnedPieces(this.robotBodies(), this.pieces);
    [this.r1, this.r2] = pinned.robots;
    this.pieces = pinned.pieces;

    // Step 5: HIVE 시차 낙하 스폰
    this.stepHiveDrops();

    // Step 5-2: 발사 비행 도착 (명중 반영 / HIVE 반사 방출 / 바닥 착지)
    this.stepShotArrivals();
  }

  /** 0틱부터 6000틱까지 기본/스케줄된 입력(inputProvider)으로 일괄 시뮬레이션 실행 */
  public runFullMatch(): void {
    this.reset();
    while (this.currentTick < MATCH_TICKS) {
      const inputs = this.inputProvider?.(this.currentTick, this);
      this.step(inputs?.r1, inputs?.r2);
    }
  }

  /** 특정 틱의 스냅샷 조회 (O(1)) */
  public getFrame(tick: number): DeepReadonly<TimelineFrame> | undefined {
    if (!Number.isInteger(tick) || tick < 0) return undefined;
    return this.frames[tick];
  }

  /**
   * 타임라인 스크러빙 및 상태 롤백: 내부 런타임 상태를 해당 틱의 상태로 복원.
   * 미래 프레임은 다음 step() 호출 전까지 보존되어 앞으로 다시 스크러빙 가능.
   */
  public scrubTo(tick: number): void {
    if (this.frames.length === 0) return;
    const target = clamp(Math.floor(Number.isFinite(tick) ? tick : 0), 0, this.frames.length - 1);
    const frame = this.frames[target];

    const restored = cloneSnapshot(frame, this.pieceIndex);
    this.r1 = restored.r1;
    this.r2 = restored.r2;
    this.field = restored.field;
    this.pieces = restored.pieces;
    this.currentTick = frame.tick;
    this.totalScore = frame.totalScore;
    this.rpAchieved = { ...frame.rpAchieved };
    this.scoreBreakdown = cloneScoreBreakdown(frame.scoreBreakdown);
    this.rngState = this.rngStates[target];
  }

  // ------------------------------------------------------------
  // 난수 / 기물 헬퍼
  // ------------------------------------------------------------

  // Mulberry32 시드 기반 PRNG: 동일 시드 + 동일 입력이면 틱 단위로 완전 재현
  private random = (): number => {
    this.rngState = (this.rngState + 0x6d2b79f5) | 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  private uniform(min: number, max: number): number {
    return min + (max - min) * this.random();
  }

  private makePiece(id: string, type: GamePiece['type'], alliance: GamePiece['alliance']): GamePiece {
    return { id, type, alliance, x: OFF_FIELD, y: OFF_FIELD, vx: 0, vy: 0, state: 'OUT_OF_BOUNDS' };
  }

  private getPiece(id: string): GamePiece | undefined {
    const idx = this.pieceIndex.get(id);
    return idx === undefined ? undefined : this.pieces[idx];
  }

  private robotBodies(): RobotBody[] {
    return [
      { state: this.r1, config: this.r1Config },
      { state: this.r2, config: this.r2Config },
    ];
  }

  private overlapsFieldPiece(x: number, y: number, radius: number): boolean {
    return this.pieces.some(
      (p) =>
        (p.state === 'ON_FIELD' || p.state === 'IN_GARDEN') &&
        Math.hypot(p.x - x, p.y - y) < radius + PIECE_PHYSICS[p.type].radius,
    );
  }

  private overlapsRobot(x: number, y: number, radius: number): boolean {
    const circle = { center: { x, y }, radius };
    return this.robotBodies().some(({ state, config }) =>
      testOBBvsCircle(getRobotOBB(state, config), circle).colliding,
    );
  }

  // HIVE AABB, FLOWER 원통, GARDEN, 로딩 존, 로봇 스폰 OBB, 기존 기물을 회피하는 안전 난수 좌표에 정지 스폰
  // (GARDEN: 시나리오 지정 수량 보존 / 로딩 존: 휴먼 NECTAR 슬롯·주차 구역 보호, 양 진영 모두 제외)
  private scatterPiece(piece: GamePiece): void {
    const r = PIECE_PHYSICS[piece.type].radius;
    const noScatterZones = [GARDEN_AABB.RED, GARDEN_AABB.BLUE, LOADING_ZONE_AABB.RED, LOADING_ZONE_AABB.BLUE];
    const isSafe = (x: number, y: number): boolean => {
      if (x < r || x > FIELD_SIZE - r || y < r || y > FIELD_SIZE - r) return false;
      if (
        x > HIVE_AABB.minX - r &&
        x < HIVE_AABB.maxX + r &&
        y > HIVE_AABB.minY - r &&
        y < HIVE_AABB.maxY + r
      ) {
        return false;
      }
      if (FLOWER_CIRCLES.some((f) => Math.hypot(f.center.x - x, f.center.y - y) < f.radius + r)) return false;
      const circle = { center: { x, y }, radius: r };
      if (noScatterZones.some((zone) => testCircleVsAABB(circle, zone).colliding)) return false;
      return !this.overlapsRobot(x, y, r) && !this.overlapsFieldPiece(x, y, r);
    };

    let x = 0;
    let y = 0;
    let found = false;
    for (let attempt = 0; attempt < MAX_SCATTER_ATTEMPTS && !found; attempt++) {
      x = this.uniform(r, FIELD_SIZE - r);
      y = this.uniform(r, FIELD_SIZE - r);
      found = isSafe(x, y);
    }
    // 시도 한도 초과: HIVE 아래 필드 중앙 하단 기준점에서 바깥으로 링을 넓혀가며 첫 안전 좌표 탐색 (결정론적)
    if (!found) {
      const cx = FIELD_SIZE / 2;
      const cy = HIVE_AABB.maxY + (FIELD_SIZE - HIVE_AABB.maxY) / 2;
      x = cx;
      y = cy;
      for (let ring = 0; ring <= SCATTER_FALLBACK_RINGS && !found; ring++) {
        const dist = ring * SCATTER_FALLBACK_STEP;
        const samples = ring === 0 ? 1 : ring * 8;
        for (let k = 0; k < samples && !found; k++) {
          const angle = (2 * Math.PI * k) / samples;
          const px = cx + dist * Math.cos(angle);
          const py = cy + dist * Math.sin(angle);
          if (isSafe(px, py)) {
            x = px;
            y = py;
            found = true;
          }
        }
      }
    }

    piece.state = 'ON_FIELD';
    piece.x = x;
    piece.y = y;
    piece.vx = 0;
    piece.vy = 0;
  }

  // 휴먼 플레이어 NECTAR 투입 결정: 재고 → 투입 대기 (실제 배치는 placePendingHumanNectar)
  private releaseHumanNectar(count: number): void {
    const released = Math.min(Math.max(0, count), this.field.nectarStock);
    this.field.nectarStock -= released;
    this.field.pendingHumanNectar += released;
    this.placePendingHumanNectar();
  }

  // 투입 대기 NECTAR를 아군 로딩 존의 빈 슬롯(기물/로봇과 겹치지 않는 자리)에 벽쪽부터 정지 상태로 배치.
  // 빈 슬롯이 없으면 남은 수량은 다음 틱까지 대기 (로봇이 로딩 존을 막고 있으면 비켜줄 때 투입)
  private placePendingHumanNectar(): void {
    if (this.field.pendingHumanNectar <= 0) return;

    const r = PIECE_PHYSICS.NECTAR.radius;
    const slots = humanNectarSlots(this.field.allianceColor);

    while (this.field.pendingHumanNectar > 0) {
      const spot = slots.find((s) => !this.overlapsFieldPiece(s.x, s.y, r) && !this.overlapsRobot(s.x, s.y, r));
      if (!spot) return;
      // 재고 NECTAR는 배열 뒤쪽에서 꺼냄 (앞쪽 NECTAR_IN_PLAY개는 시작 배분 대상)
      const piece = this.pieces.findLast((p) => p.type === 'NECTAR' && p.state === 'OUT_OF_BOUNDS');
      if (!piece) {
        this.field.pendingHumanNectar = 0;
        return;
      }
      piece.state = 'ON_FIELD';
      piece.x = spot.x;
      piece.y = spot.y;
      piece.vx = 0;
      piece.vy = 0;
      this.field.pendingHumanNectar--;
    }
  }

  // ------------------------------------------------------------
  // Step 1: FSM 행동 요청 + 기구학 / Stationary Lock
  // ------------------------------------------------------------

  // IDLE / INTAKING에서는 새 행동 요청을 수락하고, 리프트 올림 / 대기 중에는 투입 / 내림 요청만 반영.
  // 발사 / 투입 / 내림은 완료 시까지 커밋 (요청 무시).
  private applyActionRequest(robot: RobotState, input: RobotDriveInput, config: RobotConfig): RobotState {
    const request = input.actionState;

    switch (robot.actionState) {
      case 'SHOOTING':
      case 'FLOWER_DROPPING':
      case 'FLOWER_LOWERING':
        return robot;

      case 'FLOWER_SETUP': {
        if (isLiftHoldRequest(request)) return robot;
        // 올리는 중 내림: 지금까지 올린 시간만큼 내림 (올림 시간 = 내림 시간). 제동 중이라 아직 안 올렸으면 즉시 IDLE
        const raised = Math.max(0, config.flowerSetupDelay) / 1000 - robot.stateTimer;
        if (raised <= EPSILON) return this.toIdleState(robot);
        return this.enterLock(robot, 'FLOWER_LOWERING', raised * 1000);
      }

      case 'FLOWER_READY':
        // 투입은 리프트가 올라가 있고 지금 투입 가능할 때만 (불가능하면 요청 무시, 대기 유지)
        if (request === 'FLOWER_DROPPING') {
          return this.findDropTarget(robot, config) >= 0 ? this.enterLock(robot, 'FLOWER_DROPPING', config.flowerDropDelay) : robot;
        }
        if (request === 'FLOWER_SETUP') return robot;
        return this.enterLock(robot, 'FLOWER_LOWERING', config.flowerSetupDelay);

      default:
        break;
    }

    // 발사는 발사 가능 기물(슈터 구성, 12-3)이 있을 때만, HIVE 터널 안에서는 받지 않는다 (빈 적재함처럼 조용히 무시 →
    // 아래 IDLE / INTAKING 판정, 12-2). 딜레이 = 다음에 발사할 기물을 쏘는 슈터의 발사 딜레이
    const next = nextFireablePieceIndex(config, robot.controlledPieces);
    if (request === 'SHOOTING' && next >= 0 && !isRobotUnderHive(robot, config)) {
      return this.enterLock(robot, 'SHOOTING', shooterFor(config, robot.controlledPieces[next].type).shooterDelay);
    }
    // 리프트 올림은 지금 당장 투입 가능한 경우에만 수락 (불가능하면 요청 거부 → IDLE / INTAKING).
    // FLOWER_DROPPING 요청은 리프트가 올라가 있지 않으므로 무효
    if (request === 'FLOWER_SETUP' && this.findDropTarget(robot, config) >= 0) {
      return this.enterLock(robot, 'FLOWER_SETUP', config.flowerSetupDelay);
    }

    const nextState: RobotState['actionState'] = request === 'INTAKING' ? 'INTAKING' : 'IDLE';
    if (nextState === robot.actionState) return robot;
    return { ...robot, actionState: nextState, stateTimer: 0, isBraking: false, intakeContactTimer: 0, intakeTargetPieceId: null };
  }

  // 쐐기 토글 (24-2): 접힘에서 누르면 누른 틱부터 펴는 시간을 세고, 펴는 중 / 펴짐에서 누르면 바로 접힘 (다시 펴면 처음부터)
  private stepWedge(robot: RobotState, input: RobotDriveInput, config: RobotConfig): RobotState {
    if (!hasWedge(config)) return robot;
    const before = robot.wedgeTimer ?? null;
    let timer = before;
    if (input.wedgeToggle) timer = before === null ? Math.max(0, config.wedgeDeployDelay) / 1000 : null;
    if (timer !== null) timer = timer - DT > EPSILON ? timer - DT : 0;
    return timer === before ? robot : { ...robot, wedgeTimer: timer };
  }

  private toIdleState(robot: RobotState): RobotState {
    return { ...robot, actionState: 'IDLE', stateTimer: 0, isBraking: false, intakeContactTimer: 0, intakeTargetPieceId: null };
  }

  private enterLock(robot: RobotState, state: RobotState['actionState'], delayMs: number): RobotState {
    return {
      ...robot,
      actionState: state,
      stateTimer: Math.max(0, delayMs) / 1000,
      isBraking: true,
      intakeContactTimer: 0,
      intakeTargetPieceId: null,
    };
  }

  private stepRobotMotion(robot: RobotState, input: RobotDriveInput, config: RobotConfig): RobotState {
    // stepRobotKinematics는 락 액션일 때 목표 속도를 (0, 0, 0)으로 강제 (Slew Rate 감속), 리프트 주행이 켜져 있으면 리프트 상태는 × r
    const next = stepRobotKinematics(robot, input.targetVx, input.targetVy, input.targetOmega, config, DT);
    if (!isLockAction(next.actionState)) return next;

    // 리프트 상태 주행 (12-8): 움직이면서 리프트를 올리고 / 투입하고 / 내리므로 정지를 기다리지 않고 바로 타이머 차감 (제동 대기 없음).
    // 투입 대상은 지금처럼 요청 / 완료 시점에 다시 판정한다
    if (isLiftState(next.actionState) && liftDriveRatio(config) > 0) {
      return { ...next, isBraking: false, stateTimer: Math.max(0, next.stateTimer - DT) };
    }

    // 완전 정지 전까지는 제동 대기, 정지 도달 틱부터 액션 타이머 차감
    if (!isRobotStationary(next)) return { ...next, isBraking: true };
    return { ...next, isBraking: false, stateTimer: Math.max(0, next.stateTimer - DT) };
  }

  // ------------------------------------------------------------
  // Step 2: 로봇 충돌
  // ------------------------------------------------------------

  private resolveRobotCollisions(): void {
    let r1 = resolveRobotEnvironmentCollisions(this.r1, this.r1Config);
    let r2 = resolveRobotEnvironmentCollisions(this.r2, this.r2Config);
    ({ r1, r2 } = resolveRobotRobotCollision(r1, this.r1Config, r2, this.r2Config));
    // 상호 밀림으로 인한 장애물 재침투 방지용 2차 환경 보정
    this.r1 = resolveRobotEnvironmentCollisions(r1, this.r1Config);
    this.r2 = resolveRobotEnvironmentCollisions(r2, this.r2Config);
  }

  // ------------------------------------------------------------
  // Step 5: HIVE 시차 낙하
  // ------------------------------------------------------------

  private stepHiveDrops(): void {
    const hive = this.field.hive;
    if (!hive.isTipping) return;

    hive.tipProgressTimer += DT;
    const remaining: PendingDrop[] = [];
    for (const drop of hive.pendingDrops) {
      if (drop.settleTime > hive.tipProgressTimer + EPSILON) {
        remaining.push(drop);
        continue;
      }
      const piece = this.getPiece(drop.pieceId);
      if (!piece) continue;
      this.landPiece(piece, drop.targetX, drop.targetY, 0, 0);
    }
    hive.pendingDrops = remaining;
    if (remaining.length === 0) hive.isTipping = false;
  }

  // ------------------------------------------------------------
  // 룰 1/2: 바닥 Intake Zone 흡입 + FLOWER 하단 추출(deQ)
  // ------------------------------------------------------------

  private processIntake(slot: RobotSlot): void {
    const robot = this[slot];
    const config = slot === 'r1' ? this.r1Config : this.r2Config;

    if (robot.actionState !== 'INTAKING' || robot.controlledPieces.length >= getCarryCapacity(config)) {
      if (robot.intakeContactTimer !== 0 || robot.intakeTargetPieceId !== null) {
        this[slot] = { ...robot, intakeContactTimer: 0, intakeTargetPieceId: null };
      }
      return;
    }

    const body = getRobotOBB(robot, config);
    const zones = getIntakeZoneOBBs(body, config);
    // 쐐기 (24-2): 펴는 중 / 펴짐이면 쐐기에 걸친 바닥 기물을 막고, FLOWER는 다 편 쐐기 구역으로만. 쐐기 없는 로봇은 인테이크 구역 그대로
    const wedge = hasWedge(config);
    const wedgeTimer = robot.wedgeTimer ?? null;
    const openWedgeZones = wedge && wedgeTimer !== null ? bumperZoneOBBs(body, config.wedgeZones) : [];
    const flowerZones = !wedge ? zones : wedgeTimer === 0 ? openWedgeZones : [];

    // (a) 바닥 기물: 정사영 원이 인테이크 구역 중 하나와 겹치는 ON_FIELD 기물 (쐐기에 걸친 기물 제외)
    const floorCandidates: GamePiece[] = [];
    for (const piece of this.pieces) {
      if (piece.state !== 'ON_FIELD') continue;
      if (piece.type === 'NECTAR' && !config.canIntakeNectar) continue;
      if (!circleOverlapsAnyZone(zones, piece, PIECE_PHYSICS[piece.type].radius)) continue;
      if (circleOverlapsAnyZone(openWedgeZones, piece, PIECE_PHYSICS[piece.type].radius)) continue; // 쐐기 턱을 넘지 못함
      this.trapPiece(piece, robot, body);
      floorCandidates.push(piece);
    }

    // (b) FLOWER: 원통 정사영 원이 추출 구역(인테이크, 쐐기 로봇은 다 편 쐐기) 중 하나와 겹침 + slot[0] POLLEN
    let flowerTarget: { flower: FlowerState; distance: number } | null = null;
    for (let i = 0; i < FLOWER_CIRCLES.length; i++) {
      const flower = this.field.flowers[i];
      const bottom = flower.pieces[0];
      if (!bottom || bottom.type !== 'POLLEN') continue; // slot[0] 비었으면 잼 (추출 차단)
      const circle = FLOWER_CIRCLES[i];
      if (!circleOverlapsAnyZone(flowerZones, circle.center, circle.radius)) continue;
      // 여러 FLOWER가 동시에 걸리면 차체에 가장 가까운 것을 우선
      const distance = distancePointToOBB(body, circle.center) - FLOWER_RADIUS;
      if (!flowerTarget || distance < flowerTarget.distance) flowerTarget = { flower, distance };
    }

    // 타깃 선정: 기존 타깃 유지 우선 → 가장 가까운 바닥 기물 → FLOWER
    const currentId = robot.intakeTargetPieceId;
    let floorTarget = floorCandidates.find((p) => p.id === currentId) ?? null;
    let flowerPick: FlowerState | null =
      currentId !== null && flowerTarget?.flower.pieces[0]?.id === currentId ? flowerTarget.flower : null;
    if (!floorTarget && !flowerPick) {
      let best = Infinity;
      for (const piece of floorCandidates) {
        const d = Math.hypot(piece.x - robot.x, piece.y - robot.y);
        if (d < best) {
          best = d;
          floorTarget = piece;
        }
      }
      if (!floorTarget) flowerPick = flowerTarget?.flower ?? null;
    }

    const targetId = floorTarget?.id ?? flowerPick?.pieces[0]?.id ?? null;
    if (targetId === null) {
      this[slot] = { ...robot, intakeContactTimer: 0, intakeTargetPieceId: null };
      return;
    }

    const timer = (targetId === currentId ? robot.intakeContactTimer : 0) + DT;
    const intakeDelay = Math.max(0, config.intakeDelay) / 1000;
    const required = flowerPick ? Math.max(intakeDelay, FLOWER_DEQ_GRAVITY_COOLDOWN) : intakeDelay;

    if (timer + EPSILON < required) {
      this[slot] = { ...robot, intakeContactTimer: timer, intakeTargetPieceId: targetId };
      return;
    }

    const captured = floorTarget ?? (flowerPick ? this.extractFromFlower(flowerPick) : null);
    if (captured) {
      captured.state = 'CONTROLLED';
      captured.x = robot.x;
      captured.y = robot.y;
      captured.vx = 0;
      captured.vy = 0;
      robot.controlledPieces.push(captured);
    }
    this[slot] = { ...robot, intakeContactTimer: 0, intakeTargetPieceId: null };
  }

  // Kinematic Pusher 흡착 트랩: 로봇 기준 이탈 법선 상대속도를 제거 (반발 계수 e = 0 효과)
  private trapPiece(piece: GamePiece, robot: RobotState, body: OBB): void {
    const closest = closestPointOnOBB(body, piece);
    const dx = piece.x - closest.x;
    const dy = piece.y - closest.y;
    const dist = Math.hypot(dx, dy);
    if (dist < EPSILON) return;
    const nx = dx / dist;
    const ny = dy / dist;

    const ox = piece.x - robot.x;
    const oy = piece.y - robot.y;
    const vEffX = robot.vx - robot.omega * oy;
    const vEffY = robot.vy + robot.omega * ox;
    const vn = (piece.vx - vEffX) * nx + (piece.vy - vEffY) * ny;
    if (vn > 0) {
      piece.vx -= vn * nx;
      piece.vy -= vn * ny;
    }
  }

  // slot[0] 추출 후 중력 침하: 위가 POLLEN이면 한 칸씩 하강, NECTAR면 slot[1]에 걸려 slot[0] = null
  private extractFromFlower(flower: FlowerState): GamePiece | null {
    const bottom = flower.pieces[0];
    if (!bottom || bottom.type !== 'POLLEN') return null;
    const rest = flower.pieces.slice(1);
    flower.pieces = rest[0]?.type === 'NECTAR' ? [null, ...rest] : rest;
    return bottom;
  }

  // ------------------------------------------------------------
  // 룰 3/4: 락 액션 완료 처리 (FLOWER 투입 / HIVE 슈팅)
  // ------------------------------------------------------------

  private processActionCompletion(slot: RobotSlot, input: RobotDriveInput): void {
    const robot = this[slot];
    if (!isLockAction(robot.actionState) || robot.isBraking || robot.stateTimer > EPSILON) return;

    const config = slot === 'r1' ? this.r1Config : this.r2Config;
    const toIdle = (): void => {
      this[slot] = { ...robot, actionState: 'IDLE', stateTimer: 0, isBraking: false };
    };
    // 완료 시점에 동일 요청이 유지되고 적재 기물이 남아 있으면 다음 사이클 재장전
    const rearm = (state: RobotState['actionState'], delayMs: number): void => {
      this[slot] = { ...robot, actionState: state, stateTimer: Math.max(0, delayMs) / 1000 };
    };

    switch (robot.actionState) {
      case 'SHOOTING': {
        // 발사 직전 재확인 (12-2): 제동 중 미끄러져 터널에 들어갔으면 쏘지 않고 기물을 적재함에 둔 채 IDLE (난수 미사용).
        // 연속 발사도 발사마다 같은 판정
        if (isRobotUnderHive(robot, config)) {
          toIdle();
          return;
        }
        this.fireShot(robot, slot === 'r1' ? 'robot1' : 'robot2');
        // 연속 발사는 남은 발사 가능 기물이 있을 때만 (딜레이 = 그 기물을 쏘는 슈터의 값)
        const next = nextFireablePieceIndex(config, robot.controlledPieces);
        if (input.actionState === 'SHOOTING' && next >= 0) {
          rearm('SHOOTING', shooterFor(config, robot.controlledPieces[next].type).shooterDelay);
        } else {
          toIdle();
        }
        return;
      }
      case 'FLOWER_SETUP':
        // 올림 완료 → 올린 채 대기 (투입은 대기 상태에서 FLOWER_DROPPING 요청으로만)
        rearm('FLOWER_READY', 0);
        return;
      case 'FLOWER_DROPPING': {
        const dropped = this.dropIntoFlower(robot, config);
        // 연속 투입은 투입 요청이 유지되고 다음 기물이 투입 가능할 때만, 그 외에는 리프트를 올린 채 대기로 복귀
        if (dropped && input.actionState === 'FLOWER_DROPPING' && this.findDropTarget(robot, config) >= 0) {
          rearm('FLOWER_DROPPING', config.flowerDropDelay);
        } else {
          rearm('FLOWER_READY', 0);
        }
        return;
      }
      case 'FLOWER_LOWERING':
        toIdle();
        return;
      default:
        return;
    }
  }

  // FLOWER 상단 투입 대상 선정 (없으면 -1). 여러 FLOWER가 걸리면 차체에 가장 가까운 것
  //   - 투입 방향 구역이 없으면 (v1): 차체 외곽에서 FLOWER_DROP_REACH 이내 (방향 무관)
  //   - 투입 방향 구역이 있으면 (12-7): FLOWER 원통 정사영 원이 구역 중 하나와 겹침 (흡입 구역 / 하단 추출과 같은 판정)
  private findDropTargetFlower(robot: RobotState, config: RobotConfig): number {
    const body = getRobotOBB(robot, config);
    const dropZones = config.flowerDropZones?.length ? bumperZoneOBBs(body, config.flowerDropZones) : null;
    let targetIndex = -1;
    let best = Infinity;
    for (let i = 0; i < FLOWER_CIRCLES.length; i++) {
      const circle = FLOWER_CIRCLES[i];
      const distance = distancePointToOBB(body, circle.center) - FLOWER_RADIUS;
      const reachable = dropZones ? circleOverlapsAnyZone(dropZones, circle.center, circle.radius) : distance <= FLOWER_DROP_REACH;
      if (reachable && distance < best) {
        best = distance;
        targetIndex = i;
      }
    }
    return targetIndex;
  }

  // FLOWER 상단 투입 가능 판정: 적재함 맨 앞 기물(FIFO)을 지금 투입할 수 있는 FLOWER 인덱스 (불가능하면 -1)
  //   ① 도달 거리 내 FLOWER 존재  ② NECTAR는 ENDGAME에만  ③ FLOWER 용량 테이블 이내
  // 투입 요청 수락 시점과 투입 완료 시점(준비 중 상황 변화 대비 안전장치)에 모두 사용
  private findDropTarget(robot: RobotState, config: RobotConfig): number {
    const piece = robot.controlledPieces[0];
    if (!piece) return -1;
    if (piece.type === 'NECTAR' && this.field.matchPhase !== 'ENDGAME') return -1;
    const targetIndex = this.findDropTargetFlower(robot, config);
    if (targetIndex < 0) return -1;
    return canFlowerAccept(this.field.flowers[targetIndex], piece.type) ? targetIndex : -1;
  }

  // FLOWER 상단 투입: 대상 FLOWER 최상단에 적재. 투입 불가 시 아무 변화 없이 false
  private dropIntoFlower(robot: RobotState, config: RobotConfig): boolean {
    const targetIndex = this.findDropTarget(robot, config);
    if (targetIndex < 0) return false;

    const piece = robot.controlledPieces.shift(); // FIFO: 가장 먼저 적재된 기물부터 투입
    if (!piece) return false;

    const flower = this.field.flowers[targetIndex];
    piece.state = 'IN_FLOWER';
    piece.x = FLOWER_CIRCLES[targetIndex].center.x;
    piece.y = FLOWER_CIRCLES[targetIndex].center.y;
    piece.vx = 0;
    piece.vy = 0;
    // 빈 원통에 투입된 NECTAR는 하단 배출구(2.8in)를 통과하지 못해 slot[1]에 걸림
    if (flower.pieces.length === 0 && piece.type === 'NECTAR') flower.pieces.push(null);
    flower.pieces.push(piece);
    return true;
  }

  // 발사: 명중 여부와 비행 궤적을 발사 시점에 확정하고 비행 대기열에 등록 (도착은 stepShotArrivals)
  private fireShot(robot: RobotState, robotId: 'robot1' | 'robot2'): void {
    const config = robotId === 'robot1' ? this.r1Config : this.r2Config;
    // 발사 대기열 = 발사 가능 기물만의 FIFO (12-3): 적재함의 첫 번째 발사 가능 기물을 꺼내고 나머지 순서는 유지.
    // SHARED / PER_PIECE는 모든 기물이 발사 가능이라 0번 (v1과 같음)
    const index = nextFireablePieceIndex(config, robot.controlledPieces);
    if (index < 0) return;
    const [piece] = robot.controlledPieces.splice(index, 1);

    const hive = this.field.hive;
    const alliance = this.field.allianceColor;
    const ballistics = this.shooters[robotId][piece.type];
    const shot = {
      robotX: robot.x,
      robotY: robot.y,
      robotHeading: robot.heading,
      shooter: shooterFor(config, piece.type),
      ballistics,
      pieceType: piece.type,
      alliance,
      upwardCell: hive.upwardCell,
    };
    // 난수는 발사마다 항상 8개 소비 (12-11): 편차 6개(방위 2 → 속도 2 → 발사각 2) + 반사 세기 / 방향 산포 2개.
    // 결과 / 판정 함수와 무관하게 RNG 시퀀스를 일정하게 유지하고, 도착 시점에는 난수를 쓰지 않음 (결과론 불변)
    const noiseRolls = [this.random(), this.random(), this.random(), this.random(), this.random(), this.random()];
    const bounceRestitutionRoll = this.random();
    const bounceAngleRoll = this.random();
    // 실제 궤적 명중 판정 (12-11): 명목 궤적 + 편차 1회 → 투입구 판정. 슬롯 기반 식별자 전달 (config.id에 의존하지 않음)
    const judged = this.shotJudge({
      robotId,
      pieceType: piece.type,
      alliance,
      upwardCell: hive.upwardCell,
      nominal: nominalShot(shot).trajectory,
      noise: shotNoiseOf(ballistics),
      rolls: noiseRolls,
    });
    // 전복 진행 중(낙하 대기열 방출 전)에는 새 득점을 수용하지 않음 (입구로 들어가는 궤적은 HIVE 직육면체 충돌로 튕김)
    const hit = !hive.isTipping && judged.hit;

    const plan = planShotFlight({
      ...shot,
      hit,
      trajectory: judged.trajectory,
      crossing: judged.crossing,
      bounceRolls: { restitution: bounceRestitutionRoll, angle: bounceAngleRoll },
    });
    const flightTicks = Number.isFinite(plan.flightTime) ? Math.max(1, Math.round(plan.flightTime / DT)) : 1;

    piece.state = 'IN_FLIGHT';
    piece.x = plan.from.x;
    piece.y = plan.from.y;
    piece.vx = 0;
    piece.vy = 0;
    this.field.pendingShots.push({
      pieceId: piece.id,
      pieceType: piece.type,
      robotId,
      result: plan.result,
      targetCell: hive.upwardCell,
      launchTick: this.currentTick,
      arriveTick: this.currentTick + flightTicks,
      contactTime: plan.contactTime,
      fromX: plan.from.x,
      fromY: plan.from.y,
      fromZ: plan.from.z,
      toX: plan.to.x,
      toY: plan.to.y,
      toZ: plan.to.z,
      heading: plan.heading,
      v0: plan.v0,
      pitch: plan.pitch,
      segments: plan.segments,
      landX: plan.landing.x,
      landY: plan.landing.y,
      landingVx: plan.landingVx,
      landingVy: plan.landingVy,
      bounceRestitutionRoll,
      bounceAngleRoll,
    });
  }

  // 비행 도착: 도착 틱이 된 발사를 발사 순서대로 반영
  // - 명중: 도착 틱(투입구 통과점, 12-11)에 HIVE가 전복 중이 아니고 상향 셀이 발사 시점과 같으면 적재 (같은 틱 앞 발의 팁이 뒤 발을 무효화).
  //   무효면 도착점에서 반사 낙하 구간을 붙이고 MISS_HIVE로 바꿔 착지 틱까지 비행 유지
  // - 그 외: 발사 시점에 확정된 최종 착지점 / 착지 속도로 ON_FIELD
  private stepShotArrivals(): void {
    const hive = this.field.hive;
    const remaining: PendingShot[] = [];
    for (const shot of this.field.pendingShots) {
      if (shot.arriveTick > this.currentTick) {
        remaining.push(shot);
        continue;
      }
      const piece = this.getPiece(shot.pieceId);
      if (!piece) continue;
      if (shot.result === 'HIT') {
        if (!hive.isTipping && hive.upwardCell === shot.targetCell) {
          this.scoreInHive(piece);
          continue;
        }
        this.voidHit(shot);
        if (shot.arriveTick > this.currentTick) {
          remaining.push(shot);
          continue;
        }
      }
      this.landPiece(piece, shot.landX, shot.landY, shot.landingVx, shot.landingVy);
    }
    this.field.pendingShots = remaining;
  }

  // 착지 (TIP 낙하 / 발사 비행, 12-10): 착지 자리가 로봇 / 바닥 기물 / FLOWER와 겹치면 가까운 빈 자리로 옮겨 ON_FIELD.
  // 빈 자리 = 필드 안(반지름 여유) · HIVE 면적 밖(반지름 여유, 위에서 떨어진 공은 터널 바닥에 갈 수 없음) · FLOWER / 로봇 / 바닥 기물과
  // 겹치지 않음 (닿음 허용). 탐색 시작 방향 = 착지 속도 방향, 정지 착지면 HIVE 중심에서 바깥 방향. 착지 속도는 유지.
  // 같은 틱에 먼저 내려앉은 기물도 장애물이다 (처리 순서 = 낙하 대기열 / 발사 순서)
  private landPiece(piece: GamePiece, x: number, y: number, vx: number, vy: number): void {
    const r = PIECE_PHYSICS[piece.type].radius;
    const isFree = (px: number, py: number): boolean => {
      if (px < r || px > FIELD_SIZE - r || py < r || py > FIELD_SIZE - r) return false;
      if (px > HIVE_AABB.minX - r && px < HIVE_AABB.maxX + r && py > HIVE_AABB.minY - r && py < HIVE_AABB.maxY + r) return false;
      if (FLOWER_CIRCLES.some((f) => Math.hypot(f.center.x - px, f.center.y - py) < f.radius + r)) return false;
      return !this.overlapsRobot(px, py, r) && !this.overlapsFieldPiece(px, py, r);
    };
    const hiveY = (HIVE_AABB.minY + HIVE_AABB.maxY) / 2;
    const startAngle = vx !== 0 || vy !== 0 ? Math.atan2(vy, vx) : Math.atan2(y - hiveY, x - (HIVE_AABB.minX + HIVE_AABB.maxX) / 2);
    const spot = findLandingSpot(x, y, startAngle, isFree) ?? { x, y };
    piece.state = 'ON_FIELD';
    piece.x = spot.x;
    piece.y = spot.y;
    piece.vx = vx;
    piece.vy = vy;
  }

  // 무효 명중: 도착점(투입구 통과점)에서 셀 쪽 HIVE 앞면으로 반사 낙하 (발사 시점에 뽑아 둔 산포 난수 사용), 착지 틱은 현재 틱 이후
  private voidHit(shot: PendingShot): void {
    const after = planVoidedHitBounce({
      from: { x: shot.fromX, y: shot.fromY },
      aim: { x: shot.toX, y: shot.toY, z: shot.toZ },
      v0: shot.v0,
      pitch: shot.pitch,
      contactTime: shot.contactTime,
      targetCell: shot.targetCell,
      pieceType: shot.pieceType,
      rolls: { restitution: shot.bounceRestitutionRoll, angle: shot.bounceAngleRoll },
    });
    shot.result = 'MISS_HIVE';
    shot.segments = after.segments;
    shot.landX = after.landing.x;
    shot.landY = after.landing.y;
    shot.landingVx = after.landingVx;
    shot.landingVy = after.landingVy;
    const landTick = Number.isFinite(after.landingTime) ? shot.launchTick + Math.round(after.landingTime / DT) : this.currentTick + 1;
    shot.arriveTick = Math.max(this.currentTick + 1, landTick);
  }

  // 명중 기물을 상향 셀에 적재하고, 임계 테이블 도달 시 같은 틱에 즉시 전복 시작 (전복 중 발사 / 도착은 모두 빗맞음)
  private scoreInHive(piece: GamePiece): void {
    const hive = this.field.hive;
    const cellCenter = hiveCellCenter(this.field.allianceColor, hive.upwardCell);
    piece.state = 'IN_HIVE';
    piece.x = cellCenter.x;
    piece.y = cellCenter.y;
    piece.vx = 0;
    piece.vy = 0;
    if (piece.type === 'NECTAR') hive.nectarInUpwardCell++;
    else hive.pollenInUpwardCell++;
    if (isHiveTipReached(hive.nectarInUpwardCell, hive.pollenInUpwardCell)) this.tipHive();
  }

  private tipHive(): void {
    const hive = this.field.hive;
    const spilledCell = hive.upwardCell;

    hive.tipCount++;
    hive.isTipping = true;
    hive.tipProgressTimer = 0;
    // 셀 내부 기물 전체를 현재 로봇 OBB 데드존 기준으로 낙하 계획 (시드 PRNG 주입)
    hive.pendingDrops = generateTippedPiecePlan(
      this.field.allianceColor,
      spilledCell,
      this.pieces.filter((p) => p.state === 'IN_HIVE'),
      this.robotBodies(),
      this.random,
    );
    hive.upwardCell = spilledCell === 'AUDIENCE_CELL' ? 'OPPOSITE_CELL' : 'AUDIENCE_CELL';
    hive.nectarInUpwardCell = 0;
    hive.pollenInUpwardCell = 0;
    if (hive.pendingDrops.length === 0) hive.isTipping = false;

    // 경기가 끝난 뒤(정착 중) TIP은 점수만 — 휴먼 플레이어는 더 넣지 않음
    if (!this.settling) this.releaseHumanNectar(1);
  }

  // ------------------------------------------------------------
  // 틱 후처리 / 점수 / 프레임 기록
  // ------------------------------------------------------------

  // 적재 기물 좌표를 로봇 중심에 동기화 (렌더링 및 스크러빙 일관성)
  private syncCarriedPieces(): void {
    for (const robot of [this.r1, this.r2]) {
      for (const piece of robot.controlledPieces) {
        piece.x = robot.x;
        piece.y = robot.y;
      }
    }
  }

  // 정사영이 GARDEN AABB에 걸친 채 완전히 정지한 바닥 기물은 IN_GARDEN으로 안착 처리
  private classifyGardenPieces(): void {
    for (const piece of this.pieces) {
      if (piece.state !== 'ON_FIELD' || piece.vx !== 0 || piece.vy !== 0) continue;
      if (pieceOverlapsAABB(piece, GARDEN_AABB.RED) || pieceOverlapsAABB(piece, GARDEN_AABB.BLUE)) {
        piece.state = 'IN_GARDEN';
      }
    }
  }

  // 종료 정착 구간 (12-14 / 12-15, 룰북 10.5 — TIP / CELL / FLOWER / GARDEN은 모두 멈춘 뒤 판정, G404 — 0:00 뒤 동력 동작 없음):
  // 0:00(6000틱) 프레임부터 모두 멈출 때까지 틱마다 프레임을 기록하고, 마지막 프레임(판정 프레임)에만 득점 내역을 둔다.
  // - 0:00에 끝나지 않은 행동은 버림: 두 로봇 IDLE (발사 딜레이 중인 공은 나가지 않고 로봇에 남음, 흡입 / FLOWER 투입 / 리프트도 멈춤),
  //   중립 입력으로 자기 가감속 한계대로 제동. 휴먼 플레이어 NECTAR 투입 없음 (정착 중 TIP에도)
  // - 이미 날아간 공은 도착(명중이면 CELL에 담겨 TIP 가능), 굴러가는 기물은 멈출 때까지, TIP 낙하는 끝까지
  // - 모두 멈추거나 SETTLE_MAX_TICKS(10초)에 닿은 프레임에서 finalizeScore
  private settleAndFinalize(): DeepReadonly<TimelineFrame> {
    this.r1 = this.toIdleState(this.r1);
    this.r2 = this.toIdleState(this.r2);
    for (let ticks = 0; ticks < SETTLE_MAX_TICKS && !this.isSettled(); ticks++) {
      this.recordLiveFrame();
      this.currentTick++;
      this.activateGardenPieces();
      this.r1 = this.stepRobotMotion(this.r1, DEFAULT_INPUT, this.r1Config);
      this.r2 = this.stepRobotMotion(this.r2, DEFAULT_INPUT, this.r2Config);
      this.stepWorld();
      this.finishTick();
    }
    this.finalizeScore();
    const frame = this.recordFrame();
    this.settling = false;
    return frame;
  }

  // 정착: 두 로봇 정지, 비행 / TIP 낙하 없음, 바닥 기물 모두 속도 0
  private isSettled(): boolean {
    return (
      isRobotStationary(this.r1) &&
      isRobotStationary(this.r2) &&
      this.field.pendingShots.length === 0 &&
      !this.field.hive.isTipping &&
      this.pieces.every((p) => (p.state !== 'ON_FIELD' && p.state !== 'IN_GARDEN') || (p.vx === 0 && p.vy === 0))
    );
  }

  // 판정 프레임(12-15): HIVE + CELL + FLOWER + GARDEN + PARK 일괄 합산 및 RP 판정, 항목별 득점 내역과 인정 근거 기록
  private finalizeScore(): void {
    const alliance = this.field.allianceColor;
    const hiveScore = this.field.hive.tipCount * HIVE_TIP_POINTS;
    // CELL: 상향 셀에 남은 기물 (팁 직후 새 상향 셀은 0부터 다시 셈 — tipHive)
    const cellPieces = { nectar: this.field.hive.nectarInUpwardCell, pollen: this.field.hive.pollenInUpwardCell };
    const cellScore = (cellPieces.nectar + cellPieces.pollen) * CELL_POINTS_PER_PIECE;

    const flowers = this.field.flowers.map((flower) => {
      const volume = flower.pieces.slice(1).filter((p): p is GamePiece => p !== null);
      const owned = volume.some((p) => p.type === 'NECTAR' && p.alliance === alliance);
      if (owned) {
        flower.owner = alliance;
        flower.bottomBonus = alliance;
      }
      const points = owned ? volume.length * FLOWER_POINTS_PER_PIECE + FLOWER_BOTTOM_BONUS : 0;
      return { id: flower.id, scoringPieces: volume.length, owned, points };
    });
    const flowerScore = flowers.reduce((sum, f) => sum + f.points, 0);

    const garden = GARDEN_AABB[alliance];
    const gardenScored = this.pieces.filter((p) => p.state === 'IN_GARDEN' && p.vx === 0 && p.vy === 0 && pieceOverlapsAABB(p, garden));
    const gardenPieceIds = gardenScored.map((p) => p.id);
    // 종류별 개수 (결과 근거 — POLLEN · NECTAR 모두 1점, 룰북 10.5.3)
    const gardenPieces = {
      nectar: gardenScored.filter((p) => p.type === 'NECTAR').length,
      pollen: gardenScored.filter((p) => p.type === 'POLLEN').length,
    };
    const gardenScore = gardenPieceIds.length;

    // PARK: 차체 일부라도 아군 LOADING ZONE과 겹친 채 정지한 로봇 (FTC 룰: 부분 진입 인정)
    const zone = LOADING_ZONE_AABB[alliance];
    const parkedRobots = this.robotBodies()
      .filter(({ state, config }) => isRobotStationary(state) && testOBBvsAABB(getRobotOBB(state, config), zone).colliding)
      .map(({ config }) => config.id);
    const parked = parkedRobots.length;
    const parkScore = parked * PARK_POINTS;

    this.totalScore = hiveScore + cellScore + flowerScore + gardenScore + parkScore;
    this.scoreBreakdown = {
      hive: hiveScore,
      cell: cellScore,
      flower: flowerScore,
      garden: gardenScore,
      park: parkScore,
      flowers,
      gardenPieceIds,
      gardenPieces,
      parkedRobots,
      cellPieces,
    };
    // RP (12-5): 기준값은 시나리오 값. SWARM = 오토 이동 점수 + TELEOP PARK 점수, POLLINATOR = 오토 + 텔레옵 팁 합산 (점수는 텔레옵 팁만)
    const rp = resolveRPThresholds(this.scenario);
    const tips = this.field.hive.autoTipCount + this.field.hive.tipCount;
    this.rpAchieved = {
      swarm: autoMovementPoints(this.scenario) + parkScore >= rp.swarmPoints,
      pollinator1: tips >= rp.pollinator1Tips,
      pollinator2: tips >= rp.pollinator2Tips,
    };
  }

  private recordFrame(): TimelineFrame {
    const snapshot = cloneSnapshot(
      { r1: this.r1, r2: this.r2, field: this.field, pieces: this.pieces },
      this.pieceIndex,
    );
    const frame: TimelineFrame = {
      tick: this.currentTick,
      timestamp: this.currentTick * DT,
      ...snapshot,
      totalScore: this.totalScore,
      rpAchieved: { ...this.rpAchieved },
      scoreBreakdown: cloneScoreBreakdown(this.scoreBreakdown),
    };
    this.frames[this.currentTick] = frame;
    this.rngStates[this.currentTick] = this.rngState;
    return frame;
  }
}
