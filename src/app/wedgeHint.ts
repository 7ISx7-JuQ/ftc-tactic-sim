// 쐐기 안내 (명세서 3.8 안내 토스트, 24-5): 줍기를 이어 누르는데 쐐기 상태 때문에 아무것도 줍지 못하는지 기록된 프레임에서 판정. DOM / React 비의존 순수 함수.
// 엔진 줍기 규칙(2.6.3항 쐐기)과 같은 구역 / 겹침 판정 함수를 쓰고, 엔진 상태는 바꾸지 않는다.
import { FLOWER_CIRCLES, PIECE_PHYSICS, getRobotOBB } from '../core/collision';
import { bumperZoneOBBs, circleOverlapsAnyZone, getCarryCapacity } from '../core/simulationEngine';
import type { DeepReadonly, RobotConfig, TimelineFrame } from '../core/types';

/** 줍기를 이만큼(0.5초) 이어 눌러도 줍는 대상이 없을 때 안내 */
export const WEDGE_HINT_TICKS = 25;
/** OPEN_WEDGE = 쐐기를 펴야 FLOWER에서 빼옴, CLOSE_WEDGE = 쐐기를 접어야 바닥 기물을 주움 */
export type WedgeHint = 'OPEN_WEDGE' | 'CLOSE_WEDGE';

/**
 * 틱 end의 안내. 마지막 WEDGE_HINT_TICKS틱(진행을 시작한 틱 start 이후만) 내내 줍는 중 · 대상 없음 · 적재 여유 · 적재 수 그대로 ·
 * 쐐기가 접힘 또는 다 펴짐 그대로일 때만 (펴는 중이거나 방금 바뀌었으면 null)
 */
export function wedgeHint(
  frameAt: (tick: number) => DeepReadonly<TimelineFrame> | null | undefined,
  end: number,
  start: number,
  slot: 'r1' | 'r2',
  config: RobotConfig,
): WedgeHint | null {
  if (end - WEDGE_HINT_TICKS < start) return null;
  const frame = frameAt(end);
  const robot = frame?.[slot];
  if (!frame || !robot || (robot.wedgeTimer !== null && robot.wedgeTimer !== 0)) return null; // 쐐기 없음(항목 없음) / 펴는 중
  if (robot.controlledPieces.length >= getCarryCapacity(config)) return null;
  for (let tick = end; tick > end - WEDGE_HINT_TICKS; tick--) {
    const r = frameAt(tick)?.[slot];
    if (!r || r.actionState !== 'INTAKING' || r.intakeTargetPieceId !== null) return null;
    if (r.wedgeTimer !== robot.wedgeTimer || r.controlledPieces.length !== robot.controlledPieces.length) return null;
  }

  const body = getRobotOBB(robot, config);
  const intake = bumperZoneOBBs(body, config.intakeZones);
  const wedge = bumperZoneOBBs(body, config.wedgeZones);
  if (robot.wedgeTimer === null) {
    const reach = [...intake, ...wedge];
    const atFlower = FLOWER_CIRCLES.some((c, i) => frame.field.flowers[i].pieces[0]?.type === 'POLLEN' && circleOverlapsAnyZone(reach, c.center, c.radius));
    return atFlower ? 'OPEN_WEDGE' : null;
  }
  const blocked = frame.pieces.some((p) => {
    if (p.state !== 'ON_FIELD' || (p.type === 'NECTAR' && !config.canIntakeNectar)) return false;
    const radius = PIECE_PHYSICS[p.type].radius;
    return circleOverlapsAnyZone(intake, p, radius) && circleOverlapsAnyZone(wedge, p, radius);
  });
  return blocked ? 'CLOSE_WEDGE' : null;
}
