// 쐐기 그리기 브라우저 테스트 (명세서 3.7 로봇, 24-5): 실제 Chromium 캔버스에서 접힘 / 펴는 중 / 다 펴짐이 서로 다르게 보이고,
// 쐐기 없는 로봇은 그림이 그대로인지, 벽을 넘은 부분에만 흰 빗금이 있는지 픽셀로 확인한다.
import { describe, expect, it } from 'vitest';
import { createIntakeZonePreset } from '../../core/collision';
import { SimulationEngine } from '../../core/simulationEngine';
import { fixedRateShotJudge } from '../../core/ballistics';
import type { BumperZone, RobotConfig, RobotPose } from '../../core/types';
import { renderScene } from '../sceneRenderer';
import { SCENE_HEIGHT_PX, SCENE_WIDTH_PX, fieldToCanvas, restingView } from '../viewTransform';

const cfg = (id: 'robot1' | 'robot2', wedgeZones: BumperZone[] = []): RobotConfig => ({
  id, name: id, width: 18, length: 18, maxSpeed: 60, maxTurnRate: 4, maxLinearAccel: 120, maxAngularAccel: 10,
  intakeDelay: 100, canIntakeNectar: true, intakeZones: createIntakeZonePreset('FRONT', { length: 18, width: 18 }, 1),
  shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0], flowerSetupDelay: 500, flowerDropDelay: 200,
  shooterSetup: 'SHARED', nectarShooter: { shooterDelay: 300, turretType: 'FIXED', turretRange: [0, 0] }, flowerDropZones: [], wedgeZones, wedgeDeployDelay: 500, liftMaxSpeed: 0, maxControlledPieces: 4,
});
const ZONE: BumperZone = { side: 'FRONT', offset: 0, width: 6, depth: 4 };
const VIEW = restingView('AUDIENCE', 'RED');
const MID: RobotPose = { x: 40, y: 100, heading: 0 };   // 앞면 x = 49
const WALL: RobotPose = { x: 135, y: 100, heading: 0 }; // 앞면 = 벽

function render(zones: BumperZone[], r1: RobotPose, wedgeTimer?: number | null): CanvasRenderingContext2D {
  const c1 = cfg('robot1', zones);
  const c2 = cfg('robot2');
  const f = new SimulationEngine(c1, c2, fixedRateShotJudge(0.5), 'RED', { allianceColor: 'RED', r1Spawn: r1 }).getFrame(0)!;
  const c = document.createElement('canvas');
  c.width = SCENE_WIDTH_PX;
  c.height = SCENE_HEIGHT_PX;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  const frame = { ...f, pieces: f.pieces.filter(p => p.state !== 'ON_FIELD'), r1: wedgeTimer === undefined ? f.r1 : { ...f.r1, wedgeTimer } };
  renderScene(ctx, { frame, r1Config: c1, r2Config: c2, view: VIEW }, 1);
  return ctx;
}
function rgb(ctx: CanvasRenderingContext2D, x: number, y: number): number[] {
  const p = fieldToCanvas(VIEW, x, y);
  return [...ctx.getImageData(Math.floor(p.x), Math.floor(p.y), 1, 1).data.slice(0, 3)];
}
const diff = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0);
// 필드 상자 [x0, x1] × [y0, y1] 안의 거의 흰 픽셀 수
function whites(ctx: CanvasRenderingContext2D, x0: number, x1: number): number {
  const a = fieldToCanvas(VIEW, x0, 97.5);
  const b = fieldToCanvas(VIEW, x1, 102.5);
  const d = ctx.getImageData(Math.round(Math.min(a.x, b.x)), Math.round(Math.min(a.y, b.y)), Math.round(Math.abs(b.x - a.x)), Math.round(Math.abs(b.y - a.y))).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] > 225 && d[i + 1] > 225 && d[i + 2] > 225) n++;
  return n;
}

describe('쐐기 그리기 (24-5)', () => {
  it('접힘 = 앞면 띠만, 펴는 중 = 자란 길이까지만, 다 펴짐 = 전체 깊이 (펴는 중보다 진함)', () => {
    const none = render([], MID);
    const closed = render([ZONE], MID);
    const opening = render([ZONE], MID, 0.25); // 절반 = 2 in
    const open = render([ZONE], MID, 0);
    const at = (x: number) => [closed, opening, open].map(c => diff(rgb(c, x, 100.4), rgb(none, x, 100.4)));
    const [c1, o1, f1] = at(49.5); // 앞면 바로 앞
    expect(c1).toBeGreaterThan(60);
    expect(Math.min(o1, f1)).toBeGreaterThan(0);
    const [c2, o2, f2] = at(50.5); // 1.5 in 앞
    expect(c2).toBe(0);
    expect(o2).toBeGreaterThan(20);
    expect(f2).toBeGreaterThan(o2 + 40);
    const [c3, o3, f3] = at(52); // 3 in 앞
    expect([c3, o3]).toEqual([0, 0]);
    expect(f3).toBeGreaterThan(60);
  });

  it('벽을 넘은 부분에만 흰 빗금 (접힌 띠에는 없음)', () => {
    expect(whites(render([ZONE], WALL, 0), 144.8, 147.5)).toBeGreaterThan(20);
    expect(whites(render([ZONE], WALL, null), 144.8, 147.5)).toBe(0);
    expect(whites(render([ZONE], MID, 0), 49.8, 52.5)).toBe(0);
  });
});
