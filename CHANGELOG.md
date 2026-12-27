# Changelog

**English** · [한국어](#한국어)

## 2.0.0 (unreleased)

Match results differ from 1.x: the engine rules and several field values changed, so the same setup and inputs now give a different match. Files saved by 1.x still open (see *Files* below); files saved by 2.0 cannot be opened by 1.x.

### Engine and field

- **HIVE tunnel:** robots and floor pieces can pass under the HIVE (between its legs). Robots cannot shoot from inside the tunnel. The tunnel roof fades while something is under it.
- **Shots are judged by their actual path:** every shot gets its own random spread, and it scores if that path goes through the opening. Fixed shooters no longer have an aim tolerance; the left panel shows the expected hit rate for the current pose.
- **Wall bounces:** pieces in the air bounce off the field walls (and then off the HIVE or the opposite wall).
- **Landing spots:** a piece that lands on a robot or another piece is moved to the nearest free spot.
- **Field tables:** FLOWER capacity (measured) and HIVE TIP thresholds set from FIRST's official HIVE calibration (Event Field Setup Guide, Field Acceptance Checklist): {NECTAR: POLLEN} = {0: 8, 1: 7, 2: 5, 3: 3, 4: 2, 5: 0}, the most demanding table those checks allow.
- **BLUE default start poses** mirror the RED ones.
- **CELL points:** each NECTAR or POLLEN left in the upward CELL at the end of the match scores 2 points (its own line in the results).
- **Scoring after everything stops:** end-of-match scoring (TIP, CELL, FLOWER, GARDEN, PARK) is judged once all pieces and robots have come to rest after 0:00, as the rulebook says. Balls already in the air still land (and can TIP the HIVE); a shot still in its delay at 0:00 is not fired. A shot whose delay ends at 0:00 or later is not fired either. The seconds until everything stops play right after 0:00 (click or Space to skip) and stay in the match as a hatched tail on the timeline (no BRANCH there).

### Robots

- **Shooter setup:** none, POLLEN only (NECTAR is kept for FLOWERS), shared, or one shooter per piece with its own settings and sweet spot.
- **Side offset** of the shooter (the aim compensates for it).
- **Driving with the lift up:** a lift speed limit (0 keeps the 1.x lock).
- **FLOWER drop zones:** the sides of the robot that can drop into a FLOWER.
- **Wedge** (optional): a device that opens under a FLOWER to pull POLLEN out, with its own zones and open time. One button opens and closes it (gamepad RB, keyboard E). The robot pulls from a FLOWER only while the wedge is fully open, and an open wedge blocks the floor pieces it covers. The field shows whether it is closed, opening or open, and a message appears when the wedge is why nothing is picked up. Robots without a wedge pull with the intake as before.
- **Launch point** display option (a reticle where shots leave the robot), separate from the aim guide.

### Scenario

- **Edit on field:** drag robots, place and remove floor pieces, and click the HIVE, FLOWERS, GARDENS or robots to set counts, loadouts and auto moves, with undo / redo.
- **RP thresholds** (SWARM points, POLLINATOR TIPs) can be changed per event.
- **Auto moves** per robot: none / LEAVE / PARK / LEAVE + PARK, counted for the SWARM RP.
- **Seed** can be typed in to reproduce the same floor layout.

### Review and branches

- Unfinished branches and the whole branch tree are saved in match files.
- Up to 16 branches; switching recalculates other branches instead of keeping them in memory.
- Switch branches straight from the comparison row in the result popup.
- **Robot path** display option for reviews.
- **Smooth motion** (on by default): movement is drawn between ticks.

### Input

- **Devices:** assign gamepad slot 0, slot 1 and the keyboard to R1 / R2 / none, and swap R1 ↔ R2.
- **Gamepad mapping:** change the buttons per slot (press to assign) and swap the sticks.

### Saving in the browser

- **Autosave:** the last match is saved automatically and offered for restore after a refresh or crash.
- **Saved lists:** keep robots, scenarios, whole setups and matches by name in this browser.

### Files

- 1.x match files open with an "engine version differs" warning and are recalculated with the 2.0 rules.
- 1.x presets load; the new robot fields are filled with values that behave like 1.x.
- **EXPORT PATH:** save where the robots went and what they did in the current branch as a JSON file for external tools such as an auto converter (it cannot be imported back).
- The aim tolerance field was removed.

## 1.0.0

First release.

---

## 한국어

## 2.0.0 (출시 전)

경기 결과가 1.x와 다릅니다. 엔진 규칙과 필드 값 몇 가지가 바뀌어 같은 설정과 입력에서도 다른 경기가 나옵니다. 1.x에서 저장한 파일은 열 수 있지만(아래 *파일*), 2.0에서 저장한 파일은 1.x에서 열 수 없습니다.

### 엔진과 필드

- **HIVE 터널:** 로봇과 바닥 기물이 HIVE 아래(다리 사이)로 지나갈 수 있습니다. 터널 안에서는 발사할 수 없고, 무언가 아래에 있으면 터널 지붕이 흐려집니다.
- **실제 궤적으로 명중 판정:** 발사마다 편차를 준 궤적을 하나 뽑아, 그 궤적이 투입구를 지나면 득점합니다. 고정형 슈터의 허용 조준 오차가 없어졌고, 좌측 패널에 지금 자세의 기대 명중률이 나옵니다.
- **벽 반사:** 공중의 기물이 필드 벽에 맞고 튕깁니다 (그 뒤 HIVE나 반대쪽 벽에도).
- **착지 자리:** 로봇이나 다른 기물 위에 떨어진 기물은 가장 가까운 빈 자리로 옮겨집니다.
- **필드 테이블:** FLOWER 수용 한도(실측)와, FIRST 공식 HIVE 보정 기준(Event Field Setup Guide, Field Acceptance Checklist)으로 정한 HIVE TIP 임계 {NECTAR: POLLEN} = {0: 8, 1: 7, 2: 5, 3: 3, 4: 2, 5: 0} — 그 기준이 허용하는 가장 많이 드는 표입니다.
- **BLUE 기본 시작 자세**가 RED와 대칭이 됩니다.
- **CELL 점수:** 경기가 끝날 때 상향 CELL에 남은 NECTAR · POLLEN 1개당 2점 (결과에 따로 한 줄).
- **모두 멈춘 뒤 판정:** 경기 종료 득점(TIP, CELL, FLOWER, GARDEN, PARK)을 룰북대로 0:00 뒤 모든 기물과 로봇이 멈춘 상태로 판정합니다. 이미 날아간 공은 끝까지 날아가고(HIVE TIP도 가능), 0:00에 아직 발사 딜레이 중인 공은 나가지 않습니다. 0:00에 딜레이가 끝나는 공도 나가지 않습니다. 모두 멈출 때까지의 몇 초는 0:00 직후 이어서 재생되고(클릭 / Space로 건너뛰기), 타임라인 끝의 빗금 꼬리로 경기에 남습니다 (그 구간에서는 분기 불가).

### 로봇

- **슈터 구성:** 없음, POLLEN 전용(NECTAR는 FLOWER용으로 보관), 공용 1개, 기물별 2개(따로 설정 · 스윗스팟).
- 슈터 **좌우 오프셋** (조준이 보정함).
- **리프트를 올린 채 주행:** 리프트 상태 최고 속도 (0이면 1.x처럼 잠금).
- **FLOWER 투입 방향 구역:** FLOWER에 넣을 수 있는 로봇 면.
- **쐐기**(선택): FLOWER 밑으로 펴서 POLLEN을 빼오는 장치. 구역과 펴는 시간을 정하고, 버튼 하나로 펴고 접습니다 (게임패드 RB, 키보드 E). 다 펴야 FLOWER에서 빼올 수 있고, 편 쐐기에 걸친 바닥 기물은 주울 수 없습니다. 접힘 / 펴는 중 / 다 펴짐이 필드에 보이고, 쐐기 때문에 줍지 못하면 안내가 뜹니다. 쐐기가 없는 로봇은 전처럼 인테이크로 빼옵니다.
- **사출구** 표시 옵션 (공이 로봇에서 출발하는 지점을 조준경으로, 조준선과 따로).

### 시나리오

- **필드에서 편집:** 로봇을 끌어 옮기고, 바닥 기물을 놓고 빼고, HIVE · FLOWER · GARDEN · 로봇을 눌러 개수 · 적재물 · 오토 이동을 정합니다. 되돌리기 / 다시 하기 지원.
- **RP 기준값**(SWARM 점수, POLLINATOR TIP 수)을 대회마다 바꿀 수 있습니다.
- 로봇별 **오토 이동**: 없음 / LEAVE / PARK / LEAVE + PARK (SWARM RP에 반영).
- **시드**를 직접 입력해 같은 바닥 배치를 재현할 수 있습니다.

### 복기와 가지

- 끝나지 않은 가지와 분기 트리 전체가 경기 파일에 저장됩니다.
- 가지는 최대 16개. 다른 가지는 메모리에 두지 않고 전환할 때 다시 계산합니다.
- 결과 팝업의 비교 줄에서 바로 가지를 전환합니다.
- 복기용 **로봇 동선** 표시 옵션.
- **부드러운 움직임**(기본 켜짐): 틱 사이 움직임을 이어서 그립니다.

### 입력

- **장치 배정:** 게임패드 슬롯 0 / 슬롯 1 / 키보드를 R1 / R2 / 없음에 배정하고, R1 ↔ R2를 바꿀 수 있습니다.
- **게임패드 매핑:** 슬롯별로 버튼을 바꾸고(눌러서 지정) 스틱 좌우를 바꿀 수 있습니다.

### 브라우저에 저장

- **자동 저장:** 마지막 경기가 자동으로 저장되고, 새로고침이나 크래시 뒤 복구를 묻습니다.
- **저장 목록:** 로봇 · 시나리오 · 전체 설정 · 경기를 이름 붙여 이 브라우저에 둡니다.

### 파일

- 1.x 경기 파일은 "엔진 버전 다름" 경고와 함께 열리고 2.0 규칙으로 다시 계산됩니다.
- 1.x 프리셋을 불러올 수 있습니다. 새 로봇 항목은 1.x처럼 동작하는 값으로 채워집니다.
- **동선 내보내기:** 지금 가지에서 로봇이 간 길과 한 동작을 JSON 파일로 저장합니다. 오토 변환기 같은 바깥 프로그램용이며 다시 불러올 수 없습니다.
- 허용 조준 오차 항목이 없어졌습니다.

## 1.0.0

첫 출시.
