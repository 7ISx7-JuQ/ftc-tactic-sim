// 메인 화면 브라우저 테스트 (명세서 3.7 테스트, 3.8 웹 화면): 실제 Chromium에서 앱 화면을 띄워 주요 상호작용 흐름을 확인한다.
// 명중 확률표는 바로 준비되는 캐시를 주입해 Worker 생성 시간(PC에 따라 10 ~ 90초)을 건너뛴다 (실제 Worker / IndexedDB는 lutWorker.browser.test.ts).
// 스크린샷 비교는 하지 않는다 (글꼴 / 안티앨리어싱 차이로 불안정). 화면 문구는 영어 기본값 기준.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import MainScreen from '../MainScreen';
import type { MainScreenServices } from '../MainScreen';
import type { LUTCacheEntry } from '../../workers/lutCache';
import type { LUTWorkerLike } from '../../workers/lutManager';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY, serializeStoredConfig } from '../../ui/settings';
import { DEFAULT_DRAFT_VALUES, setupFromDrafts } from '../../app/defaultSetup';
import { buildMatchRecipe, serializeMatchRecipe, timelineRecord } from '../../app/matchRecipe';
import { createMemoryAutosave } from '../../app/matchAutosave';
import { createMemoryLibrary } from '../../app/libraryStore';
import { MATCH_TICKS, SimulationEngine } from '../../core/simulationEngine';
import { createInputRecordProvider } from '../../input/inputLog';
import '../../index.css';

// 바로 준비되는 명중 확률표: 어떤 요청이든 캐시 적중 (기준 LUT = 전 격자 0.5)
const READY_ENTRY: LUTCacheEntry = {
  v0: { POLLEN: 270, NECTAR: 280 },
  sweetSpotHitRate: { POLLEN: 0.5, NECTAR: 0.5 },
  reference: { POLLEN: new Float32Array(144 * 144).fill(0.5), NECTAR: new Float32Array(144 * 144).fill(0.5) },
};
const idleWorker = (): LUTWorkerLike => ({ onmessage: null, onerror: null, postMessage() {}, terminate() {} });
const SERVICES: MainScreenServices = {
  createLUTWorker: idleWorker,
  createLUTCache: () => ({ get: async () => READY_ENTRY, put: async () => {} }),
  createAutosave: () => null, // 다른 테스트끼리 자동 저장이 이어지지 않게 (19-1 테스트만 메모리 저장소)
  createLibrary: () => null, // 저장된 시나리오 목록도 테스트마다 따로 (19-2a 테스트만 메모리 저장소)
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(services: MainScreenServices = SERVICES): void {
  container = document.createElement('div');
  container.id = 'root';
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() => root!.render(<MainScreen services={services} />));
}

function unmount(): void {
  root?.unmount();
  container?.remove();
  root = null;
  container = null;
}

const timerText = () => document.querySelector('.timer-value')?.textContent; // 좌측 패널 타이머 (보는 틱 기준)
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

// 버튼 줄이 칸 안에 들어가는지 (오른쪽 정렬이라 넘치면 첫 버튼이 왼쪽으로 밀려 잘림)
function expectRowsFit(selector: string): void {
  const rows = [...document.querySelectorAll(selector)];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row.firstElementChild!.getBoundingClientRect().left).toBeGreaterThanOrEqual(row.getBoundingClientRect().left);
}

beforeEach(() => {
  localStorage.clear(); // 설정 자동 보관 (3.8항) — 테스트마다 기본값에서 시작
  mount();
});
afterEach(unmount);

describe('앱 시작', () => {
  it('경기 전 화면: 2:00 / 확률표가 준비되면 START 활성', async () => {
    await expect.poll(timerText).toBe('2:00');
    await expect.element(button('START')).toBeEnabled();
    await expect.element(button('VIEW')).toBeDisabled(); // 경기 전에는 보기 전환 없음
  });
});

describe('config 창', () => {
  it('펼치기 → 탭 4개 → Esc로 접기', async () => {
    await userEvent.click(button('Open settings'));
    for (const tab of ['R1', 'R2', 'SCENARIO', 'SETTINGS']) await expect.element(page.getByRole('tab', { name: tab })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('tab', { name: 'R1' })).not.toBeInTheDocument();
  });

  it('로봇 탭: 범위 밖 입력은 빨간 오류 + APPLY 막힘, 올바른 값은 APPLY로 적용', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'R1' }));
    const width = page.getByLabelText('Width', { exact: true }).first(); // 제원 가로 칸 (흡입 구역 폭 칸보다 앞)
    await userEvent.fill(width, '30');
    await expect.element(page.getByRole('alert').filter({ hasText: '18.00' })).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();

    await userEvent.fill(width, '16');
    await expect.element(page.getByRole('alert').filter({ hasText: '18.00' })).not.toBeInTheDocument();
    await expect.element(button('APPLY')).toBeEnabled();
    await userEvent.click(button('APPLY'));
    await expect.element(button('APPLY')).toBeDisabled(); // 적용 값 = 초안
  });

  it('로봇 탭 슈터 구성 (13-3): 기물별 2개 → NECTAR 슈터 카드, NECTAR 흡입을 끄면 오류 / 구성 제한, 없음 → 슈터 · 스윗스팟 숨김, 투입 방향 구역 추가', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'R1' }));
    const setup = page.getByRole('radiogroup', { name: 'Setup' });
    await userEvent.click(setup.getByRole('radio', { name: 'Per piece' }));
    await expect.element(page.getByRole('heading', { name: 'NECTAR shooter' })).toBeVisible();
    await expect.element(page.getByRole('heading', { name: 'POLLEN sweet spot → hit map' })).toBeVisible();

    // 고정형 슈터 카드에는 허용 조준 오차 칸이 없음 (11-3): NECTAR 카드를 터렛으로 바꾸면 한계 칸, 고정형으로 되돌리면 숨김
    await expect.element(page.getByText('Aim tolerance', { exact: false })).not.toBeInTheDocument();
    // 미리보기 (13-5): 고정형 슈터 = 사출구에서 앞으로 발사 방향 선, 터렛 = 회전 범위 부채꼴
    const previewAims = () => [...document.querySelectorAll('.robot-preview .preview-aim')].map(e => `${e.tagName}${e.classList.contains('is-nectar') ? ':NECTAR' : ''}`).sort();
    expect(previewAims()).toEqual(['line', 'line:NECTAR']);
    const nectarType = page.getByRole('radiogroup', { name: 'NECTAR shooter Type' });
    await userEvent.click(nectarType.getByRole('radio', { name: 'Turret' }));
    await expect.element(page.getByLabelText('Left limit')).toBeVisible();
    expect(previewAims()).toEqual(['line', 'path:NECTAR']);
    await userEvent.click(nectarType.getByRole('radio', { name: 'Fixed' }));
    await expect.element(page.getByLabelText('Left limit')).not.toBeInTheDocument();
    expect(previewAims()).toEqual(['line', 'line:NECTAR']);

    // NECTAR 카드 좌우 오프셋 (두 번째 칸): 범위 밖이면 오류 + APPLY 막힘
    const lateral = page.getByLabelText('Launcher offset (+ right)').nth(1);
    await userEvent.fill(lateral, '25');
    await expect.element(page.getByRole('alert').filter({ hasText: '18.00' })).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.fill(lateral, '-3');
    await expect.element(button('APPLY')).toBeEnabled();

    // NECTAR 흡입 끄기: 기물별 2개는 그대로 두고 오류로 알림, 다른 NECTAR 구성은 고를 수 없음
    await userEvent.click(page.getByText('Can intake NECTAR', { exact: true })); // 토글 줄(label)을 누름 — 체크박스는 스위치 그림 아래
    await expect.element(page.getByRole('checkbox', { name: 'Can intake NECTAR' })).not.toBeChecked();
    await expect.element(page.getByText('This shooter setup needs NECTAR intake')).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();
    await expect.element(setup.getByRole('radio', { name: 'POLLEN only' })).toBeDisabled();
    await userEvent.click(setup.getByRole('radio', { name: 'Shared' }));
    await expect.element(page.getByText('This shooter setup needs NECTAR intake')).not.toBeInTheDocument();
    await expect.element(page.getByRole('heading', { name: 'NECTAR shooter' })).not.toBeInTheDocument();
    await expect.element(button('APPLY')).toBeEnabled();

    // 없음: 슈터 칸 / 스윗스팟 구역 숨김
    await userEvent.click(setup.getByRole('radio', { name: 'None' }));
    await expect.element(page.getByLabelText('Launch angle')).not.toBeInTheDocument();
    await expect.element(page.getByRole('heading', { name: 'Sweet spot → hit map' })).not.toBeInTheDocument();

    // 리프트: 주행 속도 칸 + 투입 방향 구역 추가
    await expect.element(page.getByLabelText('Drive speed with lift up')).toBeVisible();
    await userEvent.click(button('Add drop zone'));
    await expect.element(page.getByText('Drop zone 1', { exact: true })).toBeVisible();
    await expect.element(button('APPLY')).toBeEnabled();
    await userEvent.click(button('APPLY'));
    await expect.element(button('APPLY')).toBeDisabled();
  });

  it('로봇 탭 쐐기 (24-4): 없음 안내 → 추가(폭 6 · 깊이 4, 프리셋 없음, 미리보기 · 범례) → 틀린 깊이는 APPLY 막힘 → 삭제하면 오류도 지움, 펴는 시간 적용', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'R1' }));
    const wedges = () => document.querySelectorAll('.robot-preview .preview-wedge').length;
    const legend = () => document.querySelectorAll('.preview-legend .is-wedge').length;
    await expect.element(page.getByText('No wedge: the intake pulls POLLEN straight out of a FLOWER')).toBeVisible();
    expect([wedges(), legend()]).toEqual([0, 0]);

    await userEvent.click(button('Add wedge'));
    await expect.element(page.getByText('Wedge 1', { exact: true })).toBeVisible();
    await expect.element(page.getByText('No wedge: the intake pulls POLLEN straight out of a FLOWER')).not.toBeInTheDocument();
    expect([wedges(), legend()]).toEqual([1, 1]);
    const value = (field: string) => document.querySelector<HTMLInputElement>(`#robot1-wedgeZone-0-${field}`)!;
    expect(['offset', 'width', 'depth'].map(f => Number(value(f).value))).toEqual([0, 6, 4]);
    // 프리셋은 흡입 구역 / 투입 방향 구역에만
    expect([...document.querySelectorAll('.robot-tab .preset-buttons button')].map(b => b.getAttribute('aria-label')).filter(l => l?.includes('FRONT'))).toEqual(['Intake zones FRONT', 'FLOWER drop zones FRONT']);
    await expect.element(button('APPLY')).toBeEnabled();

    await userEvent.fill(value('depth'), '13');
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.click(button('Remove wedge 1'));
    expect([wedges(), legend()]).toEqual([0, 0]);

    await userEvent.click(button('Add wedge'));
    await userEvent.fill(page.getByLabelText('Wedge open time'), '5001');
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.fill(page.getByLabelText('Wedge open time'), '700');
    await userEvent.click(button('APPLY'));
    await expect.element(button('APPLY')).toBeDisabled();
    const applied = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).applied.robot1.config;
    expect([applied.wedgeZones, applied.wedgeDeployDelay]).toEqual([[{ side: 'FRONT', offset: 0, width: 6, depth: 4 }], 700]);
  });

  it('쐐기 안내 토스트 (24-5): 쐐기를 접은 채 FLOWER 앞에서 줍기를 누르고 있으면 펴라는 안내 (R2 키보드)', async () => {
    unmount();
    const applied = structuredClone(DEFAULT_DRAFT_VALUES);
    applied.robot2.config.wedgeZones = [{ side: 'LEFT', offset: -7.5, width: 6, depth: 4 }]; // 기본 시작 자리에서 FLOWER에 걸침
    applied.scenario.r2Loadout = [];
    localStorage.setItem(SETTINGS_STORAGE_KEY, serializeStoredConfig({ settings: DEFAULT_SETTINGS, applied }));
    mount();
    await userEvent.click(button('START'));
    await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
    await userEvent.keyboard('{m>}');
    await expect.element(page.getByText('R2 · OPEN THE WEDGE TO PULL FROM A FLOWER'), { timeout: 3000 }).toBeVisible();
    await userEvent.keyboard('{/m}');
  });

  it('기물별 확률표 화면 (13-4): NECTAR 슈터 SET ON FIELD → 그 슈터 스윗스팟 모드, POLLEN 전용 적용 → 히트맵 NECTAR 버튼 비활성 · 상태 상자 "쏘지 않음"', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'R1' }));
    const setup = page.getByRole('radiogroup', { name: 'Setup' });
    await userEvent.click(setup.getByRole('radio', { name: 'Per piece' }));
    await userEvent.click(button('NECTAR shooter SET ON FIELD'));
    const spotBanner = page.getByRole('region', { name: 'SWEET SPOT · R1 · NECTAR shooter' });
    await expect.element(spotBanner).toBeVisible();
    const pieces = spotBanner.getByRole('radiogroup', { name: 'Hit rate' });
    await expect.element(pieces.getByRole('radio', { name: 'NECTAR' })).toBeChecked();
    await expect.element(pieces.getByRole('radio', { name: 'POLLEN' })).toBeDisabled();
    await expect.element(button('NECTAR shooter SETTING ON FIELD')).toBeDisabled();
    await userEvent.keyboard('{Escape}'); // 취소
    await expect.element(spotBanner).not.toBeInTheDocument();

    await userEvent.click(setup.getByRole('radio', { name: 'POLLEN only' }));
    await userEvent.click(button('APPLY'));
    await expect.element(page.getByText('NECTAR: not shot by this robot (shooter setup), no hit map')).toBeVisible();
    await userEvent.click(button('SHOW HIT MAP'));
    const mapBanner = page.getByRole('region', { name: 'HIT MAP · R1' });
    await expect.element(mapBanner).toBeVisible();
    await expect.element(mapBanner.getByRole('radio', { name: 'NECTAR' })).toBeDisabled();
    await expect.element(mapBanner.getByRole('radio', { name: 'POLLEN' })).toBeChecked();
    await userEvent.keyboard('{Escape}');
    await expect.element(mapBanner).not.toBeInTheDocument();
  });

  it('시나리오 필드 편집 (14-1a): EDIT ON FIELD → 탭 변경 되돌리기 / 다시 하기, 겹친 자리에 끌어 놓으면 원래 자리 + 사유 토스트, Ctrl+Z, CANCEL', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await userEvent.click(button('EDIT ON FIELD').first());
    const banner = page.getByRole('region', { name: 'SCENARIO ON FIELD' });
    await expect.element(banner).toBeVisible();
    await expect.element(banner.getByRole('button', { name: 'UNDO' })).toBeDisabled();
    // 탭에서 바꾼 값도 되돌리기 기록에 남음
    const alliance = page.getByRole('radiogroup', { name: 'ALLIANCE' });
    await userEvent.click(alliance.getByRole('radio', { name: 'BLUE' }));
    await expect.element(alliance.getByRole('radio', { name: 'BLUE' })).toBeChecked();
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));
    await expect.element(alliance.getByRole('radio', { name: 'RED' })).toBeChecked();
    await userEvent.click(banner.getByRole('button', { name: 'REDO' }));
    await expect.element(alliance.getByRole('radio', { name: 'BLUE' })).toBeChecked();
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));

    // 필드 좌표 → 캔버스 안 위치 (관중석 시점: 여백 8 in, 160 in = 캔버스 한 변)
    const canvas = document.querySelector('.field-canvas') as HTMLCanvasElement;
    const at = (x: number, y: number) => {
      const k = canvas.getBoundingClientRect().width / 160;
      return { x: (x + 8) * k, y: (y + 8) * k };
    };
    const field = page.elementLocator(canvas);
    const x1 = page.getByLabelText('X').first(); // R1 시작 자세 X 칸
    await expect.element(x1).toHaveValue('9.0');
    // R1을 R2 위로 끌어 놓음 → 놓지 않음 (원래 자리) + 사유 토스트
    await userEvent.dragAndDrop(field, field, { sourcePosition: at(9, 36), targetPosition: at(20, 100) });
    await expect.element(page.getByText(/^Not placed — /)).toBeVisible();
    await expect.element(x1).toHaveValue('9.0');
    await expect.element(banner.getByRole('button', { name: 'UNDO' })).toBeDisabled();
    // 빈 자리로 끌기 → 확정 + 되돌리기 기록, Ctrl+Z로 원래 자리
    await userEvent.dragAndDrop(field, field, { sourcePosition: at(9, 36), targetPosition: at(30, 40) });
    await expect.element(x1).not.toHaveValue('9.0');
    await expect.element(banner.getByRole('button', { name: 'UNDO' })).toBeEnabled();
    await userEvent.keyboard('{Control>}z{/Control}');
    await expect.element(x1).toHaveValue('9.0');
    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    await expect.element(x1).not.toHaveValue('9.0');
    // CANCEL = 들어오기 전으로 + 모드 닫힘
    await userEvent.click(banner.getByRole('button', { name: 'CANCEL' }));
    await expect.element(banner).not.toBeInTheDocument();
    await expect.element(x1).toHaveValue('9.0');
    await expect.element(button('APPLY')).toBeDisabled();
  });

  it('시나리오 필드 편집 바닥 기물 (14-1b): + POLLEN → 놓을 기물 없음 토스트(필드 아래쪽), GARDEN을 줄이면 바닥 클릭으로 추가, 겹치면 거부, Esc = 추가만 끝, 필드 밖으로 끌어 빼기, 클릭 → 빼기 / Delete, 되돌리기', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await userEvent.click(button('EDIT ON FIELD').first());
    const banner = page.getByRole('region', { name: 'SCENARIO ON FIELD' });
    const canvas = document.querySelector('.field-canvas') as HTMLCanvasElement;
    const at = (x: number, y: number) => {
      const k = canvas.getBoundingClientRect().width / 160;
      return { x: (x + 8) * k, y: (y + 8) * k };
    };
    const field = page.elementLocator(canvas);
    const summary = () => [...document.querySelectorAll('.settings-note')].map(e => e.textContent ?? '').find(text => text.startsWith('Floor:'));
    const addPollen = banner.getByRole('button', { name: 'POLLEN' });

    // 기본 시나리오는 바닥 기물 0개 → 놓지 않고 토스트
    await userEvent.click(addPollen);
    await expect.element(addPollen).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(field, { position: at(40, 40) });
    await expect.element(page.getByText(/^No POLLEN left for the floor/)).toBeVisible();
    expect(document.querySelector('.field-notices')!.classList.contains('is-below')).toBe(true); // 편집 안내 띠와 겹치지 않게 필드 아래쪽
    await expect.element(banner.getByText(/^To take a placed ball back, click it and REMOVE/)).toBeVisible();
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 0/);

    // 아군 GARDEN 4 → 3 (바닥 POLLEN 1개) → 바닥 클릭으로 추가
    await userEvent.click(page.getByRole('group', { name: 'Ally GARDEN' }).getByRole('button', { name: 'Decrease' }));
    await expect.element(banner.getByText(/^Not placed: POLLEN 1 /)).toBeVisible();
    await userEvent.click(field, { position: at(40, 40) });
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 1/);
    await expect.element(banner.getByText(/^Not placed: POLLEN 0 /)).toBeVisible();
    // GARDEN을 하나 더 줄이고 같은 자리 → 겹침 거부
    await userEvent.click(page.getByRole('group', { name: 'Ally GARDEN' }).getByRole('button', { name: 'Decrease' }));
    await userEvent.click(field, { position: at(42.6, 40) }); // 기존 기물(잡기 여유 2.4 in) 바로 밖 — 반지름 합 2.8 in 안이라 겹침
    await expect.element(page.getByText('Not placed — overlaps another placed piece')).toBeVisible();
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 1/);
    // Esc = 추가 상태만 끝 (모드는 그대로)
    await userEvent.keyboard('{Escape}');
    await expect.element(addPollen).toHaveAttribute('aria-pressed', 'false');
    await expect.element(banner).toBeVisible();
    // 필드 밖으로 끌어 빼기 → 되돌리기로 다시
    await userEvent.dragAndDrop(field, field, { sourcePosition: at(40, 40), targetPosition: at(-5, 40) });
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 0/);
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 1/);
    // 끌지 않고 클릭 = 그 기물 팝오버(빼기), 다시 클릭 = 닫기, 빼기 / Delete 키 = 빼기 (되돌리기 기록에 남음)
    const piecePopover = page.getByRole('dialog', { name: 'POLLEN' });
    await userEvent.click(field, { position: at(40, 40) });
    await expect.element(piecePopover).toBeVisible();
    await userEvent.click(field, { position: at(40, 40) });
    await expect.element(piecePopover).not.toBeInTheDocument();
    await userEvent.click(field, { position: at(40, 40) });
    await userEvent.click(piecePopover.getByRole('button', { name: 'REMOVE' }));
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 0/);
    await expect.element(piecePopover).not.toBeInTheDocument();
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 1/);
    await userEvent.click(field, { position: at(40, 40) });
    await expect.element(piecePopover).toBeVisible();
    await userEvent.keyboard('{Delete}');
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 0/);
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));
    await expect.poll(summary).toMatch(/POLLEN \d+ \(placed 1/);
    // DONE · APPLY → 적용
    await userEvent.click(banner.getByRole('button', { name: 'DONE · APPLY' }));
    await expect.element(banner).not.toBeInTheDocument();
    await expect.element(button('APPLY')).toBeDisabled();
  });

  it('시나리오 필드 편집 팝오버 (14-1c): HIVE / FLOWER를 누르면 개수 조절 팝오버, 값은 탭과 같은 초안 + 되돌리기, Esc = 팝오버만 닫기, 빈 자리 = 닫기', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await userEvent.click(button('EDIT ON FIELD').first());
    const banner = page.getByRole('region', { name: 'SCENARIO ON FIELD' });
    const canvas = document.querySelector('.field-canvas') as HTMLCanvasElement;
    const at = (x: number, y: number) => {
      const k = canvas.getBoundingClientRect().width / 160;
      return { x: (x + 8) * k, y: (y + 8) * k };
    };
    const field = page.elementLocator(canvas);
    const stepperValue = (scope: ReturnType<typeof page.getByRole>, name: string) => () => scope.getByRole('group', { name }).element().querySelector('.stepper-value')?.textContent;
    const tab = page.getByRole('tabpanel');

    // 우리 HIVE (RED 셀 가운데) → HIVE 팝오버, POLLEN + 1 → 탭에도 반영
    await userEvent.click(field, { position: at(59, 60) });
    const hive = page.getByRole('dialog', { name: 'HIVE' });
    await expect.element(hive).toBeVisible();
    await userEvent.click(hive.getByRole('group', { name: 'POLLEN in upward CELL' }).getByRole('button', { name: 'Increase' }));
    await expect.poll(stepperValue(hive, 'POLLEN in upward CELL')).toBe('1');
    await expect.poll(stepperValue(tab, 'POLLEN in upward CELL')).toBe('1');
    // Esc = 팝오버만 닫기 (모드는 그대로), 되돌리기
    await userEvent.keyboard('{Escape}');
    await expect.element(hive).not.toBeInTheDocument();
    await expect.element(banner).toBeVisible();
    await userEvent.click(banner.getByRole('button', { name: 'UNDO' }));
    await expect.poll(stepperValue(tab, 'POLLEN in upward CELL')).toBe('0');

    // FLOWER 1 (2, 96) → FLOWER 팝오버, 빈 자리를 누르면 닫힘
    await userEvent.click(field, { position: at(3, 95) });
    const flower = page.getByRole('dialog', { name: 'FLOWER 1' });
    await expect.element(flower).toBeVisible();
    await userEvent.click(flower.getByRole('button', { name: 'Decrease' }));
    await expect.poll(stepperValue(tab, 'FLOWER 1')).toBe('3');
    await userEvent.click(field, { position: at(100, 120) });
    await expect.element(flower).not.toBeInTheDocument();
    await expect.element(banner).toBeVisible();
  });

  it('시나리오 필드 편집 로봇 팝오버 (14-1d): 로봇 클릭 → 적재물 칸 / 오토 이동(4칸이 팝오버 안), PARK가 LOADING ZONE 밖이면 빨간 사유, 다시 클릭하면 닫기', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await userEvent.click(button('EDIT ON FIELD').first());
    const canvas = document.querySelector('.field-canvas') as HTMLCanvasElement;
    const at = (x: number, y: number) => {
      const k = canvas.getBoundingClientRect().width / 160;
      return { x: (x + 8) * k, y: (y + 8) * k };
    };
    const field = page.elementLocator(canvas);
    // R2 (9, 108) 몸체를 끌지 않고 클릭
    await userEvent.click(field, { position: at(5, 112) });
    const popover = page.getByRole('dialog', { name: 'R2' });
    await expect.element(popover).toBeVisible();
    const movement = popover.getByRole('radiogroup', { name: 'Auto movement' });
    await expect.element(movement.getByRole('radio', { name: 'LEAVE', exact: true })).toBeChecked();
    // 오토 이동 4칸 (12-12, LEAVE+PARK)이 팝오버 안에 들어감
    const box = (el: Element) => el.getBoundingClientRect();
    const pop = box(popover.element()), row = box(movement.element());
    expect(row.left >= pop.left && row.right <= pop.right, `auto movement row inside the popover (${row.left}–${row.right} / ${pop.left}–${pop.right})`).toBe(true);
    // PARK: R2 기본 자세는 LOADING ZONE 밖 → 빨간 사유 + 탭 무효
    await userEvent.click(movement.getByRole('radio', { name: 'PARK', exact: true }));
    await expect.element(popover.getByText('R2 auto PARK needs a start pose in the LOADING ZONE')).toBeVisible();
    await userEvent.click(movement.getByRole('radio', { name: 'LEAVE', exact: true }));
    await expect.element(popover.getByText('R2 auto PARK needs a start pose in the LOADING ZONE')).not.toBeInTheDocument();
    // 적재물 1번 칸: POLLEN → NECTAR (탭에도 반영)
    await userEvent.click(popover.getByRole('button', { name: 'Slot 1: POLLEN' }));
    await expect.element(popover.getByRole('button', { name: 'Slot 1: NECTAR' })).toBeVisible();
    await expect.element(page.getByRole('tabpanel').getByRole('button', { name: 'Slot 1: NECTAR' })).toBeVisible();
    // 같은 로봇을 다시 클릭 = 닫기 (자세는 그대로)
    await userEvent.click(field, { position: at(5, 112) });
    await expect.element(popover).not.toBeInTheDocument();
  });

  it('시나리오 탭 RP 기준값 / 오토 이동 (14-2): POLLINATOR 1 > 2 = 오류 + APPLY 막힘, SWARM 27 = 경고만, DEFAULT, PARK / LEAVE+PARK가 LOADING ZONE 밖이면 오류 (12-12)', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    const p1 = page.getByLabelText('POLLINATOR 1 TIPs');
    const swarm = page.getByLabelText('SWARM points');
    await expect.element(p1).toHaveValue('4');
    await expect.element(page.getByText('Default thresholds')).toBeVisible();
    // POLLINATOR 1 = 8 > POLLINATOR 2 = 7 → 오류, APPLY 막힘
    await userEvent.fill(p1, '8');
    await expect.element(page.getByText('RP thresholds must be integers from 1 to 99, POLLINATOR 1 ≤ POLLINATOR 2').first()).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.fill(p1, '3');
    // 범위 밖 글자 → 칸 오류 (글자 보관)
    await userEvent.fill(swarm, '0');
    await expect.element(button('APPLY')).toBeDisabled();
    // SWARM 26 = 도달 가능 (오토 LEAVE+PARK 8 × 2 + TELEOP 10), 27 → 경고만, 적용 가능
    await userEvent.fill(swarm, '26');
    await expect.element(button('APPLY')).toBeEnabled();
    await expect.element(page.getByText(/cannot be reached with 2 robots/)).not.toBeInTheDocument();
    await userEvent.fill(swarm, '27');
    await expect.element(page.getByText(/^SWARM 27 points cannot be reached with 2 robots \(max 26\)/)).toBeVisible();
    await expect.element(button('APPLY')).toBeEnabled();
    // DEFAULT = 기본 기준으로 (지정 해제)
    await userEvent.click(page.getByRole('button', { name: 'DEFAULT' }).last());
    await expect.element(swarm).toHaveValue('16');
    await expect.element(p1).toHaveValue('4');
    await expect.element(page.getByText('Default thresholds')).toBeVisible();
    // 오토 이동: R2 PARK (기본 자세는 LOADING ZONE 밖) → 오류, R1 PARK는 통과
    await userEvent.click(page.getByRole('radiogroup', { name: 'R2 Auto movement' }).getByRole('radio', { name: 'PARK', exact: true }));
    await expect.element(page.getByText('R2 auto PARK needs a start pose in the LOADING ZONE').first()).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();
    // R2 LEAVE+PARK도 PARK와 같은 검사 (12-12)
    await userEvent.click(page.getByRole('radiogroup', { name: 'R2 Auto movement' }).getByRole('radio', { name: 'LEAVE+PARK' }));
    await expect.element(page.getByText('R2 auto PARK needs a start pose in the LOADING ZONE').first()).toBeVisible();
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.click(page.getByRole('radiogroup', { name: 'R2 Auto movement' }).getByRole('radio', { name: 'LEAVE', exact: true }));
    await userEvent.click(page.getByRole('radiogroup', { name: 'R1 Auto movement' }).getByRole('radio', { name: 'LEAVE+PARK' }));
    await expect.element(button('APPLY')).toBeEnabled();
    await userEvent.click(button('APPLY'));
    await expect.element(button('APPLY')).toBeDisabled();
  });

  it('저장된 시나리오 (19-2a): 이름 + SAVE = 적용 값(시드 포함), 적용 안 된 수정이면 SAVE 막힘, LOAD = 초안(덮어쓰기 확인) → APPLY, 같은 이름 = 덮어쓰기 확인, 이름 바꾸기 / 삭제, 다시 열어도 유지', async () => {
    const store = createMemoryLibrary();
    const services: MainScreenServices = { ...SERVICES, createLibrary: () => store };
    unmount();
    mount(services);
    const openScenario = async () => {
      await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    };
    await openScenario();
    await expect.element(page.getByText('No saved scenarios yet')).toBeVisible();
    const seed = page.getByLabelText('Seed', { exact: true });
    const nameInput = page.getByLabelText('Name', { exact: true });
    const firstSeed = (seed.element() as HTMLInputElement).value;
    await expect.element(button('SAVE')).toBeDisabled(); // 이름 없음
    await userEvent.fill(nameInput, '  Auto A ');
    await userEvent.click(button('SAVE'));
    await expect.element(page.getByText('Auto A', { exact: true })).toBeVisible();
    await expect.element(page.getByText(`RED · auto TIP 0 · seed ${firstSeed}`, { exact: true })).toBeVisible();
    await expect.element(page.getByText(/^saved \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)).toBeVisible(); // 저장 시각은 둘째 줄
    await expect.element(nameInput).toHaveValue('');

    // 적용 안 된 수정 → SAVE 막힘 + 안내
    await userEvent.fill(seed, '777');
    await userEvent.fill(nameInput, 'Auto B');
    await expect.element(button('SAVE')).toBeDisabled();
    await expect.element(page.getByText('APPLY the scenario first: SAVE keeps the applied values')).toBeVisible();
    await userEvent.click(button('APPLY'));
    await userEvent.fill(nameInput, '');

    // LOAD = 초안 (적용 안 된 수정 없음 → 바로), APPLY로 적용
    await userEvent.click(button('LOAD Auto A'));
    await expect.element(seed).toHaveValue(firstSeed);
    await expect.element(button('APPLY')).toBeEnabled();
    await userEvent.click(button('APPLY'));
    // 적용 안 된 수정이 있으면 덮어쓰기 확인
    await userEvent.fill(seed, '888');
    await userEvent.click(button('LOAD Auto A'));
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.element(seed).toHaveValue(firstSeed);

    // 같은 이름(대소문자 무시) 저장 = 덮어쓰기 확인 (Esc = 그대로)
    await userEvent.fill(nameInput, 'auto a');
    await userEvent.click(button('SAVE'));
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(store.items).toHaveLength(1);

    // 이름 바꾸기 (그 자리에서, Enter)
    await userEvent.click(button('Rename Auto A'));
    await userEvent.fill(page.getByLabelText('Rename', { exact: true }), 'Auto A — 4 shots');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Auto A — 4 shots', { exact: true })).toBeVisible();

    unmount();
    mount(services);
    await openScenario();
    await expect.element(page.getByText('Auto A — 4 shots', { exact: true })).toBeVisible();
    await userEvent.click(button('Delete Auto A — 4 shots'));
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('No saved scenarios yet')).toBeVisible();
    expect(store.items).toHaveLength(0);
  });

  it('저장된 로봇 / 전체 설정 (19-2b): 로봇 목록 = 로봇 탭 맨 위(R1 / R2 공용, LOAD = 지금 로봇 초안), 전체 설정 = SETTINGS 탭(세 탭 적용 값 → 세 탭 초안), 다시 열어도 유지', async () => {
    const store = createMemoryLibrary();
    const services: MainScreenServices = { ...SERVICES, createLibrary: () => store };
    unmount();
    mount(services);
    const openTab = async (tab: string, open = true) => {
      if (open) await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: new RegExp(`^${tab}`) })); // 적용 안 된 수정이 있으면 탭 이름 뒤에 표시가 붙음
    };
    const teamNumber = page.getByLabelText('Team number', { exact: true });
    const nameInput = page.getByLabelText('Name', { exact: true });
    await openTab('R1');
    await expect.element(page.getByText('No saved robots yet')).toBeVisible();
    await userEvent.fill(teamNumber, '12345');
    await userEvent.fill(page.getByLabelText('Team name', { exact: true }), 'Bumblebots');
    await userEvent.fill(nameInput, 'Worlds');
    await expect.element(button('SAVE')).toBeDisabled(); // 적용 안 된 수정
    await expect.element(page.getByText('APPLY this robot first: SAVE keeps the applied values')).toBeVisible();
    await userEvent.click(button('APPLY'));
    await userEvent.click(button('SAVE'));
    await expect.element(page.getByText('Worlds', { exact: true })).toBeVisible();
    await expect.element(page.getByText('#12345 Bumblebots · shooter: Shared', { exact: true })).toBeVisible();
    expect(store.items.map(i => i.kind)).toEqual(['ROBOT']);

    // R2 탭에도 같은 목록 → LOAD = R2 초안 → APPLY
    await openTab('R2', false);
    await expect.element(page.getByText('Worlds', { exact: true })).toBeVisible();
    await userEvent.click(button('LOAD Worlds'));
    await expect.element(teamNumber).toHaveValue('12345');
    await expect.element(page.getByText('Loaded "Worlds" into the R2 draft. APPLY it to use')).toBeVisible();
    await userEvent.click(button('APPLY'));

    // 전체 설정 = SETTINGS 탭: 세 탭 적용 값 저장
    await openTab('SETTINGS', false);
    await expect.element(page.getByText('No saved setups yet')).toBeVisible();
    await userEvent.fill(nameInput, 'Practice');
    await userEvent.click(button('SAVE'));
    await expect.element(page.getByText('R1 #12345 Bumblebots · R2 #12345 Bumblebots · RED', { exact: true })).toBeVisible();
    expect(store.items.map(i => i.kind).sort()).toEqual(['ROBOT', 'SETUP']);

    // R1을 바꿔 적용한 뒤 전체 설정 LOAD → R1 초안이 저장 값으로 (APPLY 필요)
    await openTab('R1', false);
    await userEvent.fill(teamNumber, '999');
    await userEvent.click(button('APPLY'));
    await openTab('SETTINGS', false);
    await userEvent.click(button('LOAD Practice'));
    await expect.element(page.getByText('Loaded "Practice" into the R1 / R2 / SCENARIO draft. APPLY it to use')).toBeVisible();
    await openTab('R1', false);
    await expect.element(teamNumber).toHaveValue('12345');
    await expect.element(button('APPLY')).toBeEnabled();

    unmount();
    mount(services);
    await openTab('R2');
    await expect.element(page.getByText('Worlds', { exact: true })).toBeVisible();
    await openTab('SETTINGS', false);
    await expect.element(page.getByText('Practice', { exact: true })).toBeVisible();
  });

  it('TIP 진행 목표 (14-3): 좌측 패널 TIP 목표 = 적용한 시나리오의 POLLINATOR 1 기준 (기본 4)', async () => {
    const tipTarget = () => document.querySelector('.tip-target')?.textContent?.trim();
    await expect.poll(tipTarget).toBe('/ 4');
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await userEvent.fill(page.getByLabelText('POLLINATOR 1 TIPs'), '3');
    await expect.poll(tipTarget).toBe('/ 4'); // 초안만 바뀜
    await userEvent.click(button('APPLY'));
    await expect.poll(tipTarget).toBe('/ 3');
  });

  it('시나리오 REROLL은 APPLY 없이 바로 적용된다', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    const seed = page.getByLabelText('Seed', { exact: true });
    const seedText = () => (seed.element() as HTMLInputElement).value;
    await expect.poll(seedText).toMatch(/^\d+$/);
    const before = seedText();
    await userEvent.click(button(/REROLL/));
    await expect.poll(seedText).not.toBe(before);
    await expect.element(button('APPLY')).toBeDisabled();
  });

  it('시드 직접 입력 (18-1): 초안에 들어가 APPLY로 적용 (다시 열어도 유지), 틀린 글자는 빨간 오류 + APPLY 막힘, REROLL은 오류를 지우고 바로 적용', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    const seed = page.getByLabelText('Seed', { exact: true });
    await userEvent.fill(seed, '4294967295');
    await expect.element(button('APPLY')).toBeEnabled(); // 적용 안 된 수정
    await userEvent.click(button('APPLY'));
    await expect.element(button('APPLY')).toBeDisabled();
    await expect.element(seed).toHaveValue('4294967295');
    for (const [text, error] of [['4294967296', 'Must be 0 – 4294967295'], ['-1', 'Must be 0 – 4294967295'], ['1.5', 'Whole numbers only'], ['abc', 'Enter a number']]) {
      await userEvent.fill(seed, text);
      await expect.element(page.getByText(error)).toBeVisible();
      await expect.element(seed).toHaveValue(text); // 틀린 글자 보관
      await expect.element(button('APPLY')).toBeDisabled();
    }
    await userEvent.click(button(/REROLL/));
    await expect.element(page.getByText('Enter a number')).not.toBeInTheDocument();
    await expect.element(seed).not.toHaveValue('4294967295');
    await expect.element(button('APPLY')).toBeDisabled();
    await userEvent.fill(seed, '12345');
    await userEvent.click(button('APPLY'));

    unmount();
    mount();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SCENARIO' }));
    await expect.element(page.getByLabelText('Seed', { exact: true })).toHaveValue('12345');
  });

  it('언어를 한국어로 바꾸면 화면 문구가 바뀌고, 다시 열어도 유지된다 (설정 자동 보관)', async () => {
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await userEvent.click(page.getByRole('radiogroup', { name: 'Language' }).getByRole('radio', { name: '한국어' }));
    await expect.element(button('시작')).toBeVisible();

    unmount();
    mount();
    await expect.element(button('시작')).toBeVisible();
  });

  it('표시 옵션 로봇 동선 (16-3): SETTINGS에서 켜면 경기 중 일시정지에도 그대로, 다시 열어도 유지 (설정 자동 보관)', async () => {
    const toggle = () => page.getByRole('checkbox', { name: /Robot paths/ });
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).not.toBeChecked(); // 기본 꺼짐
    await userEvent.click(page.getByText('Robot paths', { exact: true })); // 스위치 라벨 (입력칸은 숨김)
    await expect.element(toggle()).toBeChecked();
    await userEvent.keyboard('{Escape}');

    await expect.element(button('START')).toBeEnabled();
    await userEvent.click(button('START'));
    await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
    await new Promise(r => setTimeout(r, 400));
    await userEvent.keyboard(' ');
    await expect.element(button('RESUME')).toBeVisible();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).toBeChecked();

    unmount();
    mount();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).toBeChecked();
  });

  it('표시 옵션 사출구 (13-6): 조준선과 따로 켜고 끔, 다시 열어도 유지 (설정 자동 보관)', async () => {
    const aim = () => page.getByRole('checkbox', { name: /Aim guide/ });
    const muzzle = () => page.getByRole('checkbox', { name: /Launch point/ });
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(aim()).not.toBeChecked(); // 둘 다 기본 꺼짐
    await expect.element(muzzle()).not.toBeChecked();
    await userEvent.click(page.getByText('Launch point', { exact: true })); // 스위치 라벨 (입력칸은 숨김)
    await expect.element(muzzle()).toBeChecked();
    await expect.element(aim()).not.toBeChecked();

    unmount();
    mount();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(muzzle()).toBeChecked();
    await expect.element(aim()).not.toBeChecked();
  });

  it('장치 배정 (18-2): 기본 = 패드 0 → R1 · 패드 1 / 키보드 → R2, R1 ↔ R2 바꾸기, 장치 없는 로봇 경고, 다시 열어도 유지, 도움말 문구가 배정을 따름', async () => {
    const group = (name: string) => page.getByRole('radiogroup', { name, exact: true });
    const selected = (name: string) => group(name).getByRole('radio', { checked: true });
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(selected('Gamepad slot 0')).toHaveTextContent('R1');
    await expect.element(selected('Gamepad slot 1')).toHaveTextContent('R2');
    await expect.element(selected('Keyboard')).toHaveTextContent('R2');
    await expect.element(page.getByRole('checkbox', { name: /Keyboard driving/ })).not.toBeInTheDocument(); // 키보드 토글은 배정으로 합침
    await userEvent.click(button('SWAP R1 ↔ R2'));
    await expect.element(selected('Gamepad slot 0')).toHaveTextContent('R2');
    await expect.element(selected('Gamepad slot 1')).toHaveTextContent('R1');
    await expect.element(selected('Keyboard')).toHaveTextContent('R1');
    // R2에 장치가 하나도 없으면 경고 (적용은 막지 않음)
    await userEvent.click(group('Gamepad slot 0').getByRole('radio', { name: 'None' }));
    await expect.element(page.getByText('R2 has no device: LIVE input will not move it')).toBeVisible();
    await userEvent.click(group('Gamepad slot 0').getByRole('radio', { name: 'R2' }));
    await expect.element(page.getByText('R2 has no device: LIVE input will not move it')).not.toBeInTheDocument();
    await userEvent.click(group('Keyboard').getByRole('radio', { name: 'None' }));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(button('Help'));
    await expect.element(page.getByText(/gamepad slot 0: R2, slot 1: R1, keyboard: None/)).toBeVisible();
    await userEvent.keyboard('{Escape}');

    unmount();
    mount();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(selected('Gamepad slot 0')).toHaveTextContent('R2');
    await expect.element(selected('Gamepad slot 1')).toHaveTextContent('R1');
    await expect.element(selected('Keyboard')).toHaveTextContent('None');
  });

  it('게임패드 버튼 매핑 (18-3): 슬롯 버튼 펼치기 → 지정 → 패드 버튼을 누르면 지정(겹치면 자리 바꾸기), Esc = 지정만 취소, 스틱 바꾸기 / DEFAULT, 다시 열어도 유지', async () => {
    // 가짜 게임패드 (슬롯 0, 표준 배열) — 이 테스트 동안만 navigator.getGamepads를 덮어씀
    const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
    const pad = { index: 0, id: 'Test Pad', mapping: 'standard', connected: true, axes: [0, 0, 0, 0], buttons };
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [pad, null] });
    try {
      unmount();
      mount();
      const openMapping = async () => {
        await userEvent.click(button('Open settings'));
        await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
        await userEvent.click(button('Gamepad slot 0 buttons'));
      };
      const shown = (action: string) => page.getByRole('group', { name: 'Gamepad slot 0 buttons' }).getByText(action, { exact: true }).element().nextElementSibling?.textContent;
      await openMapping();
      await expect.poll(() => shown('Shoot')).toBe('RT');
      expect(shown('Wedge open / close')).toBe('RB'); // 쐐기 (24-3)
      await userEvent.click(button('Shoot SET'));
      await expect.poll(() => shown('Shoot')).toBe('Press a button…');
      buttons[0] = { pressed: true, value: 1 }; // A
      await expect.poll(() => shown('Shoot')).toBe('A');
      await expect.poll(() => shown('Lift up / down')).toBe('RT'); // 원래 A였던 리프트는 발사의 원래 버튼
      buttons[0] = { pressed: false, value: 0 };
      // Esc = 지정만 취소 (config 창은 그대로)
      await userEvent.click(button('Intake SET'));
      await userEvent.keyboard('{Escape}');
      await expect.poll(() => shown('Intake')).toBe('LT');
      await expect.element(page.getByRole('tab', { name: 'SETTINGS' })).toBeVisible();
      await userEvent.click(page.getByText('Swap sticks', { exact: true }));
      await expect.element(page.getByRole('checkbox', { name: /Swap sticks/ })).toBeChecked();

      unmount();
      mount();
      await openMapping();
      await expect.poll(() => shown('Shoot')).toBe('A');
      await expect.element(page.getByRole('checkbox', { name: /Swap sticks/ })).toBeChecked();
      await userEvent.click(button('DEFAULT'));
      await expect.poll(() => shown('Shoot')).toBe('RT');
      await expect.element(page.getByRole('checkbox', { name: /Swap sticks/ })).not.toBeChecked();
    } finally {
      delete (navigator as { getGamepads?: unknown }).getGamepads;
    }
  });

  it('부드러운 움직임 (17-1a / 17-1b): SETTINGS 화면 구역 토글(기본 켜짐), 끄고 경기를 진행 / 일시정지 / 재생해도 그대로, 다시 열어도 유지', async () => {
    const toggle = () => page.getByRole('checkbox', { name: /Smooth motion/ });
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).toBeChecked(); // 기본 켜짐 (17-1b)
    await userEvent.click(page.getByText('Smooth motion', { exact: true }));
    await expect.element(toggle()).not.toBeChecked();
    await userEvent.keyboard('{Escape}');

    await expect.element(button('START')).toBeEnabled();
    await userEvent.click(button('START'));
    await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
    await new Promise(r => setTimeout(r, 400));
    await userEvent.keyboard(' ');
    await expect.element(button('RESUME')).toBeVisible();
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}'); // 되감아 재생 (재생은 항상 보간)
    await userEvent.keyboard(' ');
    await new Promise(r => setTimeout(r, 300));
    await userEvent.keyboard(' ');
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).not.toBeChecked();

    unmount();
    mount();
    await userEvent.click(button('Open settings'));
    await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
    await expect.element(toggle()).not.toBeChecked();
  });
});

describe('도움말', () => {
  it('? 버튼으로 열고 Esc로 닫는다 (조작표에 쐐기 줄, 24-6)', async () => {
    await userEvent.click(button('Help'));
    await expect.element(page.getByRole('dialog', { name: 'FTC TacticSim help' })).toBeVisible();
    await expect.element(page.getByRole('row', { name: 'Wedge open / close RB E' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('dialog', { name: 'FTC TacticSim help' })).not.toBeInTheDocument();
  });
});

// 경기 파일 글자: 중립 입력(틱마다 정지)으로 진행한 가지들 — 같은 입력이라 모든 가지가 원본 타임라인의 앞부분과 같다
function neutralRecipeText(branches: { number: number; parent: number | null; forkTick: number; name: string | null; headTick: number }[], current: number): string {
  const setup = setupFromDrafts(DEFAULT_DRAFT_VALUES);
  const engine = new SimulationEngine(setup.r1Config, setup.r2Config, setup.shotJudge, 'RED', setup.scenario, setup.shooters);
  engine.runFullMatch();
  const neutral = { robot1: new Int8Array(MATCH_TICKS * 4), robot2: new Int8Array(MATCH_TICKS * 4) };
  return serializeMatchRecipe(
    buildMatchRecipe({
      setup: DEFAULT_DRAFT_VALUES,
      // 끝난 가지는 정착 구간(0:00 뒤)까지 포함한 타임라인 (기록 결과 = 판정 프레임, 12-16)
      branches: branches.map(({ headTick, ...b }) => ({ ...b, inputs: neutral, record: timelineRecord(engine.timeline.slice(0, headTick >= MATCH_TICKS ? undefined : headTick + 1)) })),
      current,
      nextNumber: Math.max(...branches.map(b => b.number)) + 1,
      createdAt: new Date(),
    }),
  );
}

// 끝까지 간 원본 하나: R1이 0:00까지 왕복 주행 → 0:00에 움직이는 중이라 정착 구간(13-7)이 생김
function drivingRecipeText(): string {
  const setup = setupFromDrafts(DEFAULT_DRAFT_VALUES);
  const engine = new SimulationEngine(setup.r1Config, setup.r2Config, setup.shotJudge, 'RED', setup.scenario, setup.shooters);
  const robot1 = new Int8Array(MATCH_TICKS * 4);
  for (let t = 0; t < MATCH_TICKS; t++) robot1.set([t % 200 < 100 ? 100 : -100, 0, 0, 0], t * 4);
  const inputs = { robot1, robot2: new Int8Array(MATCH_TICKS * 4) };
  engine.inputProvider = createInputRecordProvider(inputs);
  engine.runFullMatch();
  return serializeMatchRecipe(
    buildMatchRecipe({
      setup: DEFAULT_DRAFT_VALUES,
      branches: [{ number: 1, parent: null, forkTick: 0, name: null, inputs, record: timelineRecord(engine.timeline) }],
      current: 1,
      nextNumber: 2,
      createdAt: new Date(),
    }),
  );
}

// 파일 선택창 가로채기: 주어진 글자를 고른 것으로. 반환 = 되돌리기
function interceptFilePick(text: string): () => void {
  const inputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
    if (this.type !== 'file') return inputClick.call(this);
    const transfer = new DataTransfer();
    transfer.items.add(new File([text], 'match.json', { type: 'application/json' }));
    this.files = transfer.files;
    this.dispatchEvent(new Event('change'));
  };
  return () => {
    HTMLInputElement.prototype.click = inputClick;
  };
}

// 경기 전 화면 → SETTINGS 탭 경기 줄 IMPORT → 확인창(가지 수) Enter
async function importMatchFile(branchCount: number): Promise<void> {
  await expect.element(button('START')).toBeEnabled();
  await userEvent.click(button('Open settings'));
  await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
  await userEvent.click(page.getByRole('button', { name: 'IMPORT', exact: true }).last());
  await expect.poll(() => document.querySelector('[role="alertdialog"]')?.textContent ?? '').toContain(`Loads ${branchCount} branches.`);
  await userEvent.keyboard('{Enter}');
}

describe('경기 흐름', () => {
  it('START → 진행 → Space 일시정지 → 되감기 → BRANCH 확인창(Esc 취소) → NEW 확인(Enter) → 경기 전', async () => {
    await userEvent.click(button('START'));
    await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible(); // 보기 회전 700 ms 뒤 진행
    await new Promise(r => setTimeout(r, 600)); // 몇 십 틱 진행

    await userEvent.keyboard(' ');
    await expect.element(button('RESUME')).toBeVisible(); // 보는 틱 = 머리

    await userEvent.click(button('Back 1 tick'));
    await expect.element(button('BRANCH')).toBeVisible(); // 보는 틱 < 머리
    await userEvent.click(button('BRANCH'));
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(button('BRANCH')).toBeVisible(); // 취소하면 그대로 일시정지

    await userEvent.click(button('NEW'));
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.element(button('START'), { timeout: 5000 }).toBeEnabled(); // 관중석으로 회전 뒤 경기 전
    await expect.poll(timerText).toBe('2:00');
  });

  it('경기 자동 저장 / 복구 (19-1): 진행 중 / 일시정지에 저장 → 다시 열면 확인창 → RESTORE = 저장한 머리에서 일시정지, NEW = 저장 지움, DISCARD = 지우고 경기 전', async () => {
    const store = createMemoryAutosave();
    const services: MainScreenServices = { ...SERVICES, createAutosave: () => store };
    unmount();
    mount(services);
    await expect.element(button('START')).toBeEnabled();
    expect(store.text).toBeNull(); // 경기 전 = 저장하지 않음
    await userEvent.click(button('START'));
    await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
    await expect.poll(() => store.text !== null, { timeout: 3000 }).toBe(true); // 진행 중에도 저장 (처음은 바로)
    await new Promise(r => setTimeout(r, 500));
    await userEvent.keyboard(' ');
    await expect.element(button('RESUME')).toBeVisible();
    const pausedTimer = timerText();
    const head = () => (store.text ? (JSON.parse(store.text) as { branches: { headTick: number }[] }).branches[0].headTick : -1);
    await expect.poll(head, { timeout: 2000 }).toBeGreaterThan(20); // 일시정지 = 잠시 뒤 저장 (머리까지)
    const savedText = store.text!;

    // 새로고침처럼 다시 마운트 → 복구 확인창 → RESTORE
    unmount();
    mount(services);
    await expect.element(page.getByText(/Restore the last match\?/)).toBeVisible();
    await expect.element(page.getByText(/Saved \d{4}-\d{2}-\d{2} \d{2}:\d{2} · Main \d:\d{2}/)).toBeVisible();
    await userEvent.click(button(/^RESTORE/)); // 이름 = 문구 + 키 힌트(Enter)
    await expect.element(button('RESUME'), { timeout: 10_000 }).toBeVisible();
    await expect.poll(timerText).toBe(pausedTimer);

    // NEW(확인) = 버린 경기 → 자동 저장도 지움
    await userEvent.click(button('NEW'));
    await userEvent.keyboard('{Enter}');
    await expect.element(button('START'), { timeout: 5000 }).toBeEnabled();
    await expect.poll(() => store.text).toBeNull();

    // DISCARD = 지우고 경기 전 그대로
    store.text = savedText;
    unmount();
    mount(services);
    await userEvent.click(button(/^DISCARD/));
    await expect.poll(() => store.text).toBeNull();
    await expect.element(button('START')).toBeEnabled();
    expect(timerText()).toBe('2:00');
  });

  it('경기 파일 (15-3) / 동선 파일 (23-3): 가지 목록 EXPORT MATCH = 트리 전체(미종료 포함), EXPORT PATH = 지금 가지를 머리까지 → NEW → 경기 줄 IMPORT(가지 수 확인) → 재계산 → 보던 가지 머리에서 일시정지', async () => {
    // 다운로드 / 파일 선택창 가로채기: 내려받은 글자를 그대로 불러오기 파일로 돌려준다
    let saved: { name: string; text: Promise<string> } | null = null;
    const createObjectURL = URL.createObjectURL;
    const anchorClick = HTMLAnchorElement.prototype.click;
    const inputClick = HTMLInputElement.prototype.click;
    let lastBlob: Blob | null = null;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      lastBlob = blob as Blob;
      return 'blob:test';
    };
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (lastBlob) saved = { name: this.download, text: lastBlob.text() };
    };
    HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
      if (this.type !== 'file' || !saved) return inputClick.call(this);
      void saved.text.then(text => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([text], saved!.name, { type: 'application/json' }));
        this.files = transfer.files;
        this.dispatchEvent(new Event('change'));
      });
    };
    try {
      // 원본을 조금 진행 → 1틱 되감아 가지 2 → 가지 2를 조금 진행하고 일시정지 (미종료)
      await userEvent.click(button('START'));
      await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
      await new Promise(r => setTimeout(r, 600));
      await userEvent.keyboard(' ');
      await userEvent.click(button('Back 1 tick'));
      await userEvent.click(button('BRANCH'));
      await userEvent.keyboard('{Enter}');
      await expect.element(button('PAUSE'), { timeout: 5000 }).toBeVisible();
      await new Promise(r => setTimeout(r, 300));
      await userEvent.keyboard(' ');
      await expect.element(button('RESUME')).toBeVisible();
      const head = timerText();

      // 가지 목록 아래 EXPORT MATCH → 메뉴가 닫히고 파일 이름 = 머리 남은 시간 + _b2 + _2br
      await userEvent.click(page.getByRole('button', { name: /Branch 2/ }));
      await userEvent.click(button('EXPORT MATCH'));
      await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
      expect(saved).not.toBeNull();
      expect(saved!.name).toMatch(new RegExp(`^tacticsim-match_\\d{8}-\\d{4}_(RED|BLUE)_${head!.replace(':', '-')}_b2_2br\\.json$`));
      const file = JSON.parse(await saved!.text);
      expect(file.branches).toHaveLength(2);
      expect(file.current).toBe(2);

      // EXPORT PATH (23-3): 되감아 보고 있어도 지금 가지의 머리까지, 가지 수 없는 파일 이름, 메뉴가 닫힘
      const headTick = file.branches[1].headTick;
      const matchSaved = saved;
      await userEvent.click(button('Back 1 tick'));
      await userEvent.click(page.getByRole('button', { name: /Branch 2/ }));
      expectRowsFit('.branch-popover-footer');
      await userEvent.click(button('EXPORT PATH'));
      await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
      expect(saved!.name).toMatch(new RegExp(`^tacticsim-path_\\d{8}-\\d{4}_(RED|BLUE)_${head!.replace(':', '-')}_b2\\.json$`));
      const path = JSON.parse(await saved!.text);
      expect(path).toMatchObject({ format: 'ftc-tactic-sim/path', headTick });
      expect(path.robots.robot1.samples).toHaveLength(headTick + 1);
      expect(path.robots.robot2.samples).toHaveLength(headTick + 1);
      saved = matchSaved; // 아래 IMPORT는 경기 파일로

      // NEW → 경기 전 → 경기 줄 IMPORT → 확인창에 가지 수 → Enter
      await userEvent.click(button('NEW'));
      await userEvent.keyboard('{Enter}');
      await expect.element(button('START'), { timeout: 5000 }).toBeEnabled();
      await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
      await userEvent.click(page.getByRole('button', { name: 'IMPORT', exact: true }).last()); // 맨 아래 경기(MATCH) 줄
      await expect.poll(() => document.querySelector('[role="alertdialog"]')?.textContent ?? '').toContain('Loads 2 branches.');
      await userEvent.keyboard('{Enter}');

      // 재계산 → 보던 가지(가지 2)의 머리에서 일시정지, 체크섬 일치(배너 없음), 목록에 가지 2개
      await expect.element(button('RESUME'), { timeout: 10000 }).toBeVisible();
      await expect.poll(timerText).toBe(head);
      await expect.element(page.getByRole('button', { name: /Branch 2/ })).toBeVisible();
      expect(document.body.textContent).not.toContain('Results differ from the file');
      await userEvent.click(page.getByRole('button', { name: /Branch 2/ }));
      await expect.element(page.getByRole('menu')).toBeVisible();
      expect(page.getByRole('menuitemradio').elements()).toHaveLength(2);
    } finally {
      URL.createObjectURL = createObjectURL;
      HTMLAnchorElement.prototype.click = anchorClick;
      HTMLInputElement.prototype.click = inputClick;
    }
  });

  it('결과 팝업 가지 비교 (16-1): 종료한 가지 2개 경기 파일 IMPORT → RESULT → 비교 칩을 누르면 팝업이 열린 채 그 가지로 전환 → REVIEW = 그 가지 복기', async () => {
    // 끝까지 간 원본 + 3000틱에서 갈라 끝까지 간 가지 2 "Plan B" (지금 가지)
    const restore = interceptFilePick(
      neutralRecipeText(
        [
          { number: 1, parent: null, forkTick: 0, name: null, headTick: 6000 },
          { number: 2, parent: 1, forkTick: 3000, name: 'Plan B', headTick: 6000 },
        ],
        2,
      ),
    );
    try {
      await importMatchFile(2);
      await expect.element(button('RESULT'), { timeout: 10000 }).toBeEnabled(); // 종료한 지금 가지 = 복기
      expect(document.body.textContent).not.toContain('Results differ from the file');

      await userEvent.click(button('RESULT'));
      const popup = page.getByRole('dialog');
      await expect.element(popup).toBeVisible();
      const header = () => document.querySelector('.result-branch')?.textContent;
      const currentChip = () => document.querySelector('.result-compare-chip[aria-current="true"] .result-compare-name')?.textContent;
      expect(header()).toBe('Plan B');
      expect(currentChip()).toBe('Plan B');
      // 항목 줄 (12-13): HIVE 다음 CELL 잔여 기물 줄, 근거 = 상향 CELL 기물 수
      expect([...document.querySelectorAll('.result-row-name')].map(e => e.textContent)).toEqual(['HIVE', 'CELL', 'FLOWER', 'GARDEN', 'PARK']);
      expect(document.querySelectorAll('.result-row-basis')[1].textContent).toMatch(/upward CELL|Upward CELL empty/);

      // 원본 칩 → 팝업은 그대로, 헤더 / 강조 칩이 원본으로
      await userEvent.click(popup.getByRole('button', { name: /Main/ }));
      await expect.poll(header).toBe('Main');
      expect(currentChip()).toBe('Main');
      await expect.element(popup).toBeVisible();
      // 지금 가지 칩을 다시 눌러도 그대로
      await userEvent.click(popup.getByRole('button', { name: /Main/ }));
      expect(header()).toBe('Main');

      expectRowsFit('.result-export-row');
      // EXPORT PATH (23-3): 지금 보이는 가지(원본), 0:00까지 (정착 구간 제외), 팝업은 그대로
      const createObjectURL = URL.createObjectURL;
      const anchorClick = HTMLAnchorElement.prototype.click;
      const saved: { name: string; blob: Blob }[] = [];
      let blob: Blob | null = null;
      URL.createObjectURL = (b: Blob | MediaSource) => {
        blob = b as Blob;
        return 'blob:test';
      };
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        saved.push({ name: this.download, blob: blob! });
      };
      try {
        await userEvent.click(popup.getByRole('button', { name: 'EXPORT PATH' }));
      } finally {
        URL.createObjectURL = createObjectURL;
        HTMLAnchorElement.prototype.click = anchorClick;
      }
      expect(saved).toHaveLength(1);
      expect(saved[0].name).toMatch(/^tacticsim-path_\d{8}-\d{4}_(RED|BLUE)_\d+pts\.json$/);
      const path = JSON.parse(await saved[0].blob.text());
      expect(path.headTick).toBe(MATCH_TICKS);
      expect(path.robots.robot1.samples).toHaveLength(MATCH_TICKS + 1);
      await expect.element(popup).toBeVisible();

      // REVIEW → 원본 복기 (가지 목록 버튼 = 원본)
      await userEvent.click(button('REVIEW'));
      await expect.element(popup).not.toBeInTheDocument();
      await expect.element(page.getByRole('button', { name: /Main/ })).toBeVisible();
    } finally {
      restore();
    }
  });

  it('정착 구간 화면 (13-7): 0:00까지 움직인 경기 → 스크러버 끝 정착 꼬리, 꼬리 안 = 시계 SETTLING + BRANCH 비활성, 0:00 전 = BRANCH', async () => {
    const restore = interceptFilePick(drivingRecipeText());
    try {
      await expect.element(button('START')).toBeEnabled();
      await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
      await userEvent.click(page.getByRole('button', { name: 'IMPORT', exact: true }).last());
      await expect.poll(() => document.querySelector('[role="alertdialog"]') !== null).toBe(true);
      await userEvent.keyboard('{Enter}');
      await expect.element(button('RESULT'), { timeout: 10000 }).toBeEnabled(); // 불러온 끝난 경기 = 복기(0틱)

      const slider = document.querySelector<HTMLElement>('.timeline')!;
      const tail = document.querySelector<HTMLElement>('.timeline-settle');
      expect(tail).not.toBeNull();
      expect(tail!.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(Number(slider.getAttribute('aria-valuemax'))).toBeGreaterThan(MATCH_TICKS + 2);
      expect(document.querySelector('.timeline-settle-slot')).not.toBeNull();

      // 0:00 눈금 근처를 누르고 화살표(1틱)로 0:00 + 2틱 → 정착 구간
      const track = document.querySelector<HTMLElement>('.timeline-track')!.getBoundingClientRect();
      const box = slider.getBoundingClientRect();
      await userEvent.click(page.getByRole('slider'), { position: { x: track.left - box.left + track.width * (MATCH_TICKS / 6500), y: box.height / 2 } });
      const now = () => Number(slider.getAttribute('aria-valuenow'));
      const goTo = async (tick: number) => {
        for (let i = 0; i < 40 && now() !== tick; i++) await userEvent.keyboard(now() < tick ? '{ArrowRight}' : '{ArrowLeft}');
        expect(now()).toBe(tick);
      };
      await goTo(MATCH_TICKS + 2);
      await expect.poll(() => document.querySelector('.timer-settling')?.textContent).toBe('SETTLING');
      expect(slider.getAttribute('aria-valuetext')).toBe('0:00.0 SETTLING'); // 마지막 10초는 0.1초 단위 (3.8항 타이머)
      await expect.element(button('BRANCH')).toBeDisabled();
      // 0:00 전(5999틱) = 분기 가능, 시계 표시 없음
      await goTo(MATCH_TICKS - 1);
      await expect.element(button('BRANCH')).toBeEnabled();
      expect(document.querySelector('.timer-settling')).toBeNull();
    } finally {
      restore();
    }
  });

  it('결과 불일치 배너 (12-16): 체크포인트(0 ~ 6000틱)는 같고 파일의 판정 결과만 다르면 같은 배너 + 정착 구간 힌트', async () => {
    const text = neutralRecipeText(
      [
        { number: 1, parent: null, forkTick: 0, name: null, headTick: 6000 },
        { number: 2, parent: 1, forkTick: 3000, name: 'Plan B', headTick: 6000 },
      ],
      2,
    );
    // 원본 가지의 파일 결과만 바꿈 (체크포인트 그대로 = 0:00까지는 같고 정착 구간 / 판정만 어긋난 경우)
    const recipe = JSON.parse(text);
    const now = recipe.branches[0].result.totalScore;
    recipe.branches[0].result.totalScore = now + 5;
    const restore = interceptFilePick(JSON.stringify(recipe));
    try {
      await importMatchFile(2);
      await expect.element(button('RESULT'), { timeout: 10000 }).toBeEnabled();
      await expect.poll(() => document.body.textContent ?? '').toContain('Results differ from the file');
      expect(document.body.textContent).toContain(`Main · After 0:00, while settling (file ${now + 5} pts → now ${now} pts)`);
    } finally {
      restore();
    }
  });

  it('저장된 경기 (19-2b-2): 결과 팝업 / 가지 목록 SAVE MATCH = 트리 전체를 브라우저 안 목록에(자동 이름), SETTINGS 탭 LOAD = 경기 불러오기와 같은 흐름, 경기 중 LOAD 막힘', async () => {
    const store = createMemoryLibrary();
    const services: MainScreenServices = { ...SERVICES, createLibrary: () => store };
    unmount();
    mount(services);
    const restore = interceptFilePick(
      neutralRecipeText(
        [
          { number: 1, parent: null, forkTick: 0, name: null, headTick: 6000 },
          { number: 2, parent: 1, forkTick: 3000, name: 'Plan B', headTick: 6000 },
        ],
        2,
      ),
    );
    try {
      await importMatchFile(2);
      await expect.element(button('RESULT'), { timeout: 10000 }).toBeEnabled();
      // 결과 팝업 SAVE MATCH → 팝업 안 안내, 항목 = 요약 / 본문 = 트리 전체
      await userEvent.click(button('RESULT'));
      await userEvent.click(button('SAVE MATCH'));
      await expect.element(page.getByText(/^Saved ".+" in this browser \(SETTINGS → Saved matches\)$/)).toBeVisible();
      expect(store.items.map(i => i.kind)).toEqual(['MATCH']);
      const [first] = store.items;
      expect(first.name).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} (RED|BLUE) \d+ pts$/);
      const body = JSON.parse(store.bodies.get(first.id)!);
      expect(body.branches).toHaveLength(2);
      expect(body.current).toBe(2);
      await userEvent.click(button('REVIEW'));

      // 경기 중: SETTINGS 탭 목록은 보이지만 LOAD 막힘
      await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
      await expect.element(page.getByText(/· Plan B · \d+ pts · 2 branches$/)).toBeVisible();
      await expect.element(button(`LOAD ${first.name}`)).toBeDisabled();
      await userEvent.click(button('Close settings'));

      // 가지 목록 SAVE MATCH → 메뉴가 닫히고 토스트, 같은 이름이면 (2)
      await userEvent.click(page.getByRole('button', { name: /Plan B/ }));
      await userEvent.click(button('SAVE MATCH'));
      await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
      await expect.element(page.getByText(/^Saved ".+" in this browser/)).toBeVisible();
      await expect.poll(() => store.items.length).toBe(2);

      // NEW → 경기 전 → 저장된 경기 LOAD → 확인창(가지 수) → 재계산 → 복기
      await userEvent.click(button('NEW'));
      await userEvent.keyboard('{Enter}');
      await expect.element(button('START'), { timeout: 5000 }).toBeEnabled();
      await userEvent.click(button('Open settings'));
      await userEvent.click(page.getByRole('tab', { name: 'SETTINGS' }));
      await userEvent.click(button(`LOAD ${first.name}`));
      await expect.poll(() => document.querySelector('[role="alertdialog"]')?.textContent ?? '').toContain('Loads 2 branches.');
      await userEvent.keyboard('{Enter}');
      await expect.element(button('RESULT'), { timeout: 10000 }).toBeEnabled();
      expect(document.body.textContent).not.toContain('Results differ from the file');
      await expect.element(page.getByRole('button', { name: /Plan B/ })).toBeVisible();
    } finally {
      restore();
    }
  });

  it('가지 전환 재계산 (16-2): 다른 가지는 프레임 없이 보관 → 전환 / 지금 가지 삭제 때 "가지 계산 중"을 먼저 보이고 다시 계산해 전환', async () => {
    // 1 (끝) ─(100) 2 (끝, 지금 가지) / ─(50) 3 (3000틱까지)
    const restore = interceptFilePick(
      neutralRecipeText(
        [
          { number: 1, parent: null, forkTick: 0, name: null, headTick: 6000 },
          { number: 2, parent: 1, forkTick: 100, name: null, headTick: 6000 },
          { number: 3, parent: 1, forkTick: 50, name: null, headTick: 3000 },
        ],
        2,
      ),
    );
    // 계산 중 표시는 계산 직전 한 프레임만 보이므로 DOM 변화로 기록
    let busySeen = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector('.branch-busy')) busySeen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const branchButton = (name: RegExp) => page.getByRole('button', { name, expanded: false });
    const pick = async (from: RegExp, to: RegExp) => {
      busySeen = false;
      await userEvent.click(branchButton(from));
      await userEvent.click(page.getByRole('menuitemradio', { name: to }));
      await expect.element(branchButton(to), { timeout: 5000 }).toBeVisible();
      expect(busySeen).toBe(true);
      expect(document.querySelector('.branch-busy')).toBeNull();
    };
    try {
      await importMatchFile(3);
      await expect.element(button('RESULT'), { timeout: 15000 }).toBeEnabled(); // 종료한 지금 가지 = 복기
      await pick(/Branch 2/, /Main/);       // 원본: 100틱부터 다시 계산
      await pick(/Main/, /Branch 3/);       // 미종료 가지: 50틱부터 3000틱까지
      await expect.element(button('RESULT')).toBeDisabled(); // 미종료 가지

      // 지금 가지(3) 삭제 → 부모(원본)로 전환하며 다시 계산
      busySeen = false;
      await userEvent.click(branchButton(/Branch 3/));
      await userEvent.click(page.getByRole('button', { name: 'Delete' }).last()); // 만든 순서 마지막 줄 = 가지 3
      await expect.element(page.getByRole('alertdialog')).toBeVisible();
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByRole('menuitemradio', { name: /Main/, checked: true }), { timeout: 5000 }).toBeVisible(); // 삭제 뒤 목록은 열린 채
      expect(page.getByRole('menuitemradio').elements()).toHaveLength(2);
      expect(busySeen).toBe(true);
      await userEvent.keyboard('{Escape}');
      await expect.element(branchButton(/Main/)).toBeVisible();
      await expect.element(button('RESULT')).toBeEnabled(); // 종료한 원본 = 복기
    } finally {
      observer.disconnect();
      restore();
    }
  });
});
