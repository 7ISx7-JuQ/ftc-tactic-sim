// 로봇 표시 배치 (명세서 3.7 로봇, 08-4). DOM 비의존 순수 함수
// 로봇 기준 좌표: forward = 로봇 앞쪽(+) 거리, right = 로봇 오른쪽(+) 거리 (inch)

import { nextFireablePieceIndex } from '../core/ballistics';
import type { BumperZone, DeepReadonly, GamePiece, RobotConfig, RobotState } from '../core/types';
import { fieldToCanvas } from './viewTransform';
import type { Point2, ViewTransform } from './viewTransform';

// 1. 행동 상태 배지
// 이미지 자산 키 (src/assets/badges/{key}.svg | .png, 사용자 제공). IDLE은 배지 없음.
// INTAKING은 인테이크 구역 강조와 배지를 함께 표시 (09-6b)
export type BadgeKey = 'intaking' | 'shooting' | 'lift-up' | 'lift-ready' | 'lift-drop' | 'lift-down';

const BADGE_BY_STATE: Partial<Record<RobotState['actionState'], BadgeKey>> = {
  INTAKING: 'intaking',
  SHOOTING: 'shooting',
  FLOWER_SETUP: 'lift-up',
  FLOWER_READY: 'lift-ready',
  FLOWER_DROPPING: 'lift-drop',
  FLOWER_LOWERING: 'lift-down',
};

// 이미지 자산이 없을 때 대신 그리는 글자 배지
export const BADGE_FALLBACK_TEXT: Readonly<Record<BadgeKey, string>> = {
  intaking: 'INTAKE',
  shooting: 'SHOOT',
  'lift-up': 'LIFT ▲',
  'lift-ready': 'READY',
  'lift-drop': 'DROP',
  'lift-down': 'LIFT ▼',
};

// 배지는 필드 위 물체가 아니라 표시이므로 반투명 (09-6b 85% → 09-7 전 60%: 흰 원판이 뒤의 기물 / 로봇을 가리지 않도록).
// 제동 중(정지 대기, 타이머 미차감)은 그 절반
export const BADGE_OPACITY = 0.6;

// 쐐기 (24-5): 접힘 = 쐐기가 있는 면에 얇은 띠, 펴는 중 = 지난 시간 비율만큼, 다 펴짐 = 전체 깊이
export const WEDGE_MIN_DEPTH = 0.75; // inch (구역 깊이가 더 작으면 그 깊이)
export interface WedgeView {
  phase: 'CLOSED' | 'OPENING' | 'OPEN';
  zones: BumperZone[]; // 지금 그릴 구역 (깊이만 바꿈)
}

/** 지금 그릴 쐐기. 쐐기 없는 로봇(프레임에 wedgeTimer 항목이 없음)은 null */
export function wedgeView(robot: Pick<DeepReadonly<RobotState>, 'wedgeTimer'>, config: Pick<RobotConfig, 'wedgeZones' | 'wedgeDeployDelay'>): WedgeView | null {
  const timer = robot.wedgeTimer;
  if (timer === undefined || !config.wedgeZones?.length) return null;
  const phase = timer === null ? 'CLOSED' : timer > 0 ? 'OPENING' : 'OPEN';
  const total = config.wedgeDeployDelay / 1000;
  const fraction = timer === null ? 0 : timer > 0 && total > 0 ? Math.max(0, 1 - timer / total) : 1;
  return { phase, zones: config.wedgeZones.map((z) => ({ ...z, depth: Math.min(z.depth, Math.max(WEDGE_MIN_DEPTH, z.depth * fraction)) })) };
}

export interface RobotBadge {
  key: BadgeKey;
  alpha: number; // 평소 BADGE_OPACITY, 제동 중 BADGE_OPACITY × 0.5
}

export function robotBadge(robot: Pick<RobotState, 'actionState' | 'isBraking'>): RobotBadge | null {
  const key = BADGE_BY_STATE[robot.actionState];
  if (!key) return null;
  return { key, alpha: robot.isBraking ? BADGE_OPACITY * 0.5 : BADGE_OPACITY };
}

export const BADGE_SIZE_INCH = 6; // 필드 표시 크기 (배율 1에서 30 논리 px)
export const BADGE_GAP_PX = 2;    // 몸체 윗꼭짓점과 배지 사이 (논리 px)

/**
 * 배지 중심 (논리 px, 09-6b): 로봇 중심과 같은 화면 x, 화면에서 회전된 몸체의 가장 위 꼭짓점 바로 위(gap).
 * 로봇이 어떻게 회전해도 몸체와 겹치지 않으면서 가장 가깝게 붙는다. heightPx = 배지 높이 (이미지 / 글자 배지)
 * attachments = 몸체에 붙은 다각형(필드 좌표, 쐐기 24-5): 배지 자리와 가로로 겹치면 그 위로 올려 가리지 않는다
 */
export function badgeCenter(
  robot: Pick<RobotState, 'x' | 'y' | 'heading'>,
  config: Pick<RobotConfig, 'length' | 'width'>,
  view: ViewTransform,
  heightPx: number,
  attachments: readonly (readonly Point2[])[] = [],
  gapPx = BADGE_GAP_PX,
): Point2 {
  const hl = config.length / 2;
  const hw = config.width / 2;
  const corners = [[hl, hw], [hl, -hw], [-hl, hw], [-hl, -hw]].map(([forward, right]) => {
    const p = localToField(robot, { forward, right });
    return fieldToCanvas(view, p.x, p.y);
  });
  const { x } = fieldToCanvas(view, robot.x, robot.y);
  let top = Math.min(...corners.map((c) => c.y));
  for (const polygon of attachments) {
    const pts = polygon.map((p) => fieldToCanvas(view, p.x, p.y));
    const over = Math.min(...pts.map((p) => p.x)) < x + heightPx / 2 && Math.max(...pts.map((p) => p.x)) > x - heightPx / 2;
    if (over) top = Math.min(top, ...pts.map((p) => p.y));
  }
  return { x, y: top - gapPx - heightPx / 2 };
}

// 2. 몸체 안 배치: 앞에서부터 헤딩 화살표 → 적재물 받침(FIFO 줄) → 번호 라벨. 모두 몸체 길이 L의 비율이라 크기와 무관하게 겹치지 않음
// 로봇 기준 좌표: forward = 로봇 앞쪽(+) 거리, right = 로봇 오른쪽(+) 거리 (inch)
export interface LocalPoint {
  forward: number;
  right: number;
}

const ARROW_TIP = 0.45;          // 화살표 끝 (× L, 앞 범퍼 0.5L 안쪽)
const ARROW_BASE = 0.32;         // 화살표 밑변
const ARROW_HALF_WIDTH = 0.1;
const TRAY_FRONT = 0.29;         // 적재물 받침 앞 끝 (화살표 밑변 뒤)
const TRAY_BACK = -0.21;         // 적재물 받침 뒤 끝
const LABEL_FORWARD = -0.34;     // 번호 라벨 중심 (받침 뒤)
const TRAY_SLOTS = 4;            // 룰상 적재 상한
const PIECE_RADIUS_MAX = 1.2;    // 적재물 원 반지름 상한 (inch)
const PIECE_FILL_RATIO = 0.42;   // 원 반지름 / 칸 간격
const TRAY_SIDE_MARGIN = 0.4;    // 받침 좌우 여백 (inch)

const len = (length: number) => Math.max(0, length);

/** 헤딩 화살표 삼각형 [끝, 오른쪽 밑, 왼쪽 밑] */
export function headingArrow(length: number): LocalPoint[] {
  const L = len(length);
  return [
    { forward: ARROW_TIP * L, right: 0 },
    { forward: ARROW_BASE * L, right: ARROW_HALF_WIDTH * L },
    { forward: ARROW_BASE * L, right: -ARROW_HALF_WIDTH * L },
  ];
}

// 칸 간격: 받침 길이를 4칸으로
function carriedPiecePitch(length: number): number {
  return ((TRAY_FRONT - TRAY_BACK) * len(length)) / TRAY_SLOTS;
}

/** 적재물 원 반지름 (크기 통일, 칸 간격에 맞춰 겹치지 않음) */
export function carriedPieceRadius(length: number): number {
  return Math.min(PIECE_RADIUS_MAX, carriedPiecePitch(length) * PIECE_FILL_RATIO);
}

/** 적재물 i번(0 = 적재함 맨 앞, FIFO)의 로봇 기준 위치: 받침 앞쪽 칸부터 */
export function carriedPieceSlots(length: number, count: number): LocalPoint[] {
  const pitch = carriedPiecePitch(length);
  const first = TRAY_FRONT * len(length) - pitch / 2;
  return Array.from({ length: Math.min(TRAY_SLOTS, Math.max(0, count)) }, (_, i) => ({ forward: first - i * pitch, right: 0 }));
}

/**
 * 굵은 테두리로 강조할 적재물 번호 = 다음에 발사할 기물 (13-2): 엔진 발사 대기열과 같은 첫 발사 가능 기물
 * (SHARED / PER_PIECE는 0번 = v1, POLLEN_ONLY는 첫 POLLEN). 발사 가능 기물이 없으면(NONE 등) −1 = 강조 없음
 */
export function carriedHighlightIndex(config: Partial<Pick<RobotConfig, 'shooterSetup'>>, pieces: readonly Pick<GamePiece, 'type'>[]): number {
  return nextFireablePieceIndex(config, pieces);
}

/** 적재물 받침 (밝은 바탕: 몸체와 같은 진영색 NECTAR도 보이게) — 앞 / 뒤 끝과 반폭 */
export function carriedTray(length: number): { front: number; back: number; halfWidth: number } {
  return { front: TRAY_FRONT * len(length), back: TRAY_BACK * len(length), halfWidth: carriedPieceRadius(length) + TRAY_SIDE_MARGIN };
}

/** 번호 라벨 위치: 몸체 뒤쪽 (받침 뒤) */
export function robotLabelOffset(length: number): LocalPoint {
  return { forward: LABEL_FORWARD * len(length), right: 0 };
}

/** 로봇 기준 위치 → 필드 좌표 */
export function localToField(
  robot: Pick<RobotState, 'x' | 'y' | 'heading'>,
  p: LocalPoint,
): { x: number; y: number } {
  const c = Math.cos(robot.heading);
  const s = Math.sin(robot.heading);
  // 앞 = (cos, sin), 오른쪽 = (−sin, cos) (캔버스 y-down)
  return { x: robot.x + p.forward * c - p.right * s, y: robot.y + p.forward * s + p.right * c };
}

/** 차체 외접원 반지름 (배지를 몸체 밖에 두기 위한 거리) */
export function robotCircumradius(length: number, width: number): number {
  return Math.hypot(Math.max(0, length), Math.max(0, width)) / 2;
}
