// 동선 파일 (EXPORT PATH, 명세서 3.9 동선 파일, 23-2): React / DOM 비의존 순수 함수
// - 경기 파일(조작값)과 달리 계산이 끝난 틱별 로봇 위치 / 행동 구간 / 기물 사건을 담아, 엔진이 없는 바깥 변환기가 읽는다.
// - 기록된 프레임을 읽기만 한다 (재계산 없음). 다시 불러오는 파일이 아니다 (IMPORT MATCH는 NOT_RECIPE로 거부).
// - 좌표는 시뮬레이터 값 그대로: 인치 / 라디안, 0 ~ 144, y는 화면 아래쪽 +, 방향은 시계 방향 +. Pedro 좌표 변환은 바깥 변환기가 한다.

import { DT, ENGINE_VERSION, MATCH_TICKS } from '../core/simulationEngine';
import type { DeepReadonly, GamePiece, RobotConfig, RobotState, TimelineFrame } from '../core/types';
import type { RobotId } from '../input/inputConfig';
import { isoLocal } from './matchRecipe';

export const PATH_FORMAT = 'ftc-tactic-sim/path';
export const PATH_VERSION = 1;

/** 틱 1개의 로봇 자세 [x, y, heading] (위치 소수 3자리, 방향 4자리) */
export type PathSample = [number, number, number];

/** actionState가 같은 구간 (from / to 모두 포함, 구간끼리 빈틈없이 이어짐) */
export interface PathAction {
  state: RobotState['actionState'];
  from: number;
  to: number;
}

/** 앞뒤 프레임 비교로 만든 사건. tick = 바뀐 뒤의 프레임 틱 */
export type PathEvent =
  | { tick: number; type: 'PICKUP'; piece: GamePiece['type']; from: 'FLOOR' | 'FLOWER' }
  | { tick: number; type: 'SHOT' | 'FLOWER_DROP'; piece: GamePiece['type'] }
  | { tick: number; type: 'WEDGE_OPEN' | 'WEDGE_READY' | 'WEDGE_CLOSE' }; // 쐐기 (24-2): 펴기 시작 / 다 펴짐 / 접음

export interface PathRobot {
  teamNumber: string;
  width: number;
  length: number;
  samples: PathSample[]; // 배열 번호 = 틱, 길이 = headTick + 1
  actions: PathAction[];
  events: PathEvent[];
}

export interface PathFile {
  format: typeof PATH_FORMAT;
  pathVersion: number;
  engineVersion: number;
  createdAt: string; // 로컬 시각 + 시간대
  alliance: 'RED' | 'BLUE';
  dt: number;
  headTick: number;
  robots: Record<RobotId, PathRobot>;
}

export interface PathFileInput {
  frames: readonly DeepReadonly<TimelineFrame>[]; // 지금 가지의 0틱 ~ (정착 구간이 있어도 0:00까지만 씀)
  alliance: 'RED' | 'BLUE';
  createdAt: Date;
  robots: Readonly<Record<RobotId, { teamNumber: string; config: Pick<RobotConfig, 'width' | 'length'> }>>;
}

type Frame = DeepReadonly<TimelineFrame>;
type Slot = 'r1' | 'r2';

const round = (v: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(v * scale) / scale || 0; // −0 → 0
};

function pathActions(frames: readonly Frame[], slot: Slot): PathAction[] {
  const out: PathAction[] = [];
  frames.forEach((frame, tick) => {
    const state = frame[slot].actionState;
    const last = out[out.length - 1];
    if (last?.state === state) last.to = tick;
    else out.push({ state, from: tick, to: tick });
  });
  return out;
}

/**
 * 적재함에서 나감 = 발사 또는 FLOWER 투입, 새로 들어옴 = 줍기 (0틱에 이미 실린 기물은 사건이 아님).
 * 쐐기 = wedgeTimer의 변화 (엔진이 틱에서 쐐기를 먼저 처리하므로 같은 틱의 줍기보다 앞에 적음)
 */
function pathEvents(frames: readonly Frame[], slot: Slot): PathEvent[] {
  const out: PathEvent[] = [];
  const stateOf = (frame: Frame, id: string) => frame.pieces.find(p => p.id === id)?.state;
  for (let tick = 1; tick < frames.length; tick++) {
    const [before, after] = [frames[tick - 1], frames[tick]];
    const [wedgeWas, wedge] = [before[slot].wedgeTimer ?? null, after[slot].wedgeTimer ?? null];
    if (wedgeWas === null && wedge !== null) out.push({ tick, type: 'WEDGE_OPEN' });
    if (wedgeWas !== 0 && wedge === 0) out.push({ tick, type: 'WEDGE_READY' });
    if (wedgeWas !== null && wedge === null) out.push({ tick, type: 'WEDGE_CLOSE' });
    const [had, has] = [before[slot].controlledPieces, after[slot].controlledPieces];
    for (const p of had) {
      if (has.some(q => q.id === p.id)) continue;
      out.push({ tick, type: stateOf(after, p.id) === 'IN_FLOWER' ? 'FLOWER_DROP' : 'SHOT', piece: p.type });
    }
    for (const p of has) {
      if (had.some(q => q.id === p.id)) continue;
      out.push({ tick, type: 'PICKUP', piece: p.type, from: stateOf(before, p.id) === 'IN_FLOWER' ? 'FLOWER' : 'FLOOR' });
    }
  }
  return out;
}

/** 기록된 프레임 → 동선 파일 (0틱 ~ 머리 틱, 0:00 뒤 정착 구간 제외). 프레임을 바꾸지 않는다 */
export function buildPathFile(input: PathFileInput): PathFile {
  const frames = input.frames.slice(0, MATCH_TICKS + 1);
  const robot = (id: RobotId, slot: Slot): PathRobot => {
    const { teamNumber, config } = input.robots[id];
    return {
      teamNumber,
      width: config.width,
      length: config.length,
      samples: frames.map(f => [round(f[slot].x, 3), round(f[slot].y, 3), round(f[slot].heading, 4)]),
      actions: pathActions(frames, slot),
      events: pathEvents(frames, slot),
    };
  };
  return {
    format: PATH_FORMAT,
    pathVersion: PATH_VERSION,
    engineVersion: ENGINE_VERSION,
    createdAt: isoLocal(input.createdAt),
    alliance: input.alliance,
    dt: DT,
    headTick: frames.length - 1,
    robots: { robot1: robot('robot1', 'r1'), robot2: robot('robot2', 'r2') },
  };
}

/** 파일 문자열: 시료가 많으므로(2분 = 로봇마다 6001개) 들여쓰기 없이 */
export function serializePathFile(file: PathFile): string {
  return `${JSON.stringify(file)}\n`;
}
