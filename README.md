# 스마트 스크롤 캡처 (Chrome 확장) — v2.0

웹페이지를 자동으로 스크롤하며 전체/영역 캡처 이미지를 만드는 MV3 확장.

```
smart-scroll-capture/   확장 본체 (Chrome 에 로드할 폴더)
test/                   Playwright 자동 검증
old/content_original.js 비교용 원본 코드
```

## 설치

`chrome://extensions` → 개발자 모드 → **압축해제된 확장 프로그램을 로드** → `smart-scroll-capture/` 폴더 선택.

---

## 원본에서 무엇이 문제였나

원본은 **모든 페이지가 `window` 를 스크롤한다고 가정**했다. 이 가정이 깨지는 페이지에서 캡처가 실패했다.

| 페이지 유형 | 스크롤 주체 | 원본 |
|---|---|---|
| 일반 정적 사이트 | `window` (`<html>`) | 정상 |
| Gmail·Notion 등 SPA | 내부 `<div>` | **실패** |

SPA 에서는 `<html>` 의 `scrollHeight` 가 뷰포트 높이와 같게 나온다. 그래서 원본은

```js
if (totalHeight <= viewportHeight) break;   // 첫 바퀴에서 즉시 종료
```

에 걸려 **1장만 캡처하고 바로 저장**했다. 나머지 영역은 캔버스에 그려지지 않아 흰색으로 남았다.

### 확인된 결함 목록

1. **중첩 스크롤러 미지원** — `window.scrollTo()` 가 동작하지 않는 페이지에서 캡처 실패
2. **높이를 시작 시 1회만 측정** — 무한 스크롤/지연 로딩 콘텐츠 누락
3. **`scroll-behavior:smooth` 미대응** — `scrollTop` 반영이 지연되어 엉뚱한 위치에서 캡처
4. **진행률 위젯이 결과물에 찍힘** — `position:fixed` 위젯을 고정요소 숨김 처리 *뒤에* 추가
5. **`img.onerror` 누락** — 조각 하나만 로드 실패해도 병합 단계에서 무한 대기
6. **`captureVisibleTab` 레이트 리밋 무시** — 초당 2회 제한 초과 시 `lastError` 를 확인하지 않아 조각이 조용히 누락
7. **캔버스 크기 한계 미검사** — 매우 긴 페이지에서 `toDataURL()` 이 `"data:,"` 를 반환해 깨진 파일 저장
8. **고정요소 복원 부정확** — `pointerEvents` 를 원래 값과 무관하게 `'auto'` 로 되돌림
9. **`overflow:hidden` 강제** — 스크롤바가 사라지며 레이아웃 폭이 바뀜

---

## v2 의 해결 방식

### 1. 실제로 스크롤되는 요소를 찾는다

계산이 아니라 **실제로 `scrollTop` 을 움직여 보고** 판별한다.
`document.scrollingElement` 는 Chrome 에서 항상 `<html>` 을 반환하므로 그 값만으로는 판별할 수 없다.

```js
function isScrollable(el) {
  if (el.scrollHeight - el.clientHeight <= 4) return false;
  const start = el.scrollTop;
  el.scrollTop = start > 0 ? start - 1 : start + 1;
  const moved = el.scrollTop !== start;
  el.scrollTop = start;                      // 원상복구
  return moved;
}
```

루트가 안 움직이면, `overflow-y: auto|scroll` 이면서 실제로 스크롤되는 요소 중
**뷰포트를 가장 많이 차지하는 것**을 고른다(사이드바가 아닌 본문 영역 선택).

### 2. 종료 조건을 "전진 실패"로 바꿨다

높이 변화가 아니라 `scrollTop` 이 더 이상 늘지 않는 것을 기준으로 삼는다.
정적 페이지와 무한 스크롤 모두에서 안전하다. 바닥 도달 시 500ms 더 기다려
지연 로딩이 콘텐츠를 추가할 기회를 준다.

### 3. 좌표계를 하나로 통일

모든 좌표를 **스크롤 요소의 콘텐츠 좌표**로 계산한다.
루트 스크롤러는 `viewTop = 0` 인 특수 경우로 자연히 포함된다.

```
스크린샷의 y = viewTop + (콘텐츠 y − scrollTop)
```

### 4. 기타

- `* { scroll-behavior: auto !important }` 를 주입해 smooth 스크롤 무력화
- 캡처 직전 진행률 위젯을 `visibility:hidden` 처리
- `img.onerror` + 10초 타임아웃
- 배경 스크립트에서 `lastError` 확인 후 백오프 재시도(600·1200·1800ms)
- 캔버스 한계 초과 시 자동 축소, 그래도 안 되면 명시적 오류
- 고정요소는 원래 인라인 스타일 값 그대로 복원

---

## 검증

```bash
cd test && npm install && npm test      # 전체 12종
node compare.js                          # 원본 vs 신규 비교
```

실제 Chromium 에 확장의 `content.js` 를 주입하고, 100px 마다 고유색을 칠한
테스트 페이지를 캡처한 뒤 **결과 PNG 의 픽셀을 직접 검사**한다.

### 전체 스크롤 캡처 (7/7)

| 시나리오 | 출력 | 결과 |
|---|---|---|
| 정적 페이지 | 1280×4000 | 띠 40/40 |
| SPA (중첩 스크롤러) | 1280×4000 | 띠 40/40 |
| 무한 스크롤 | 1280×4000 | 띠 40/40 |
| 뷰포트보다 짧은 페이지 | 1280×800 | 띠 3/3 |
| `position:fixed` 헤더 숨김 | 1280×4000 | 띠 40/40 |
| `scroll-behavior:smooth` | 1280×4000 | 띠 40/40 |
| 이미 스크롤된 상태 | 1280×4000 | 띠 40/40 |

### 드래그 영역 캡처 (5/5)

| 시나리오 | 출력 | 검사 지점 |
|---|---|---|
| 정적 · 한 화면 내 선택 | 600×400 | 16 |
| 정적 · 스크롤 1500 후 선택 | 800×500 | 21 |
| SPA · 중첩 스크롤러 선택 | 800×500 | 21 |
| 정적 · 오토스크롤 다중 화면 | 800×2510 | 106 |
| SPA · 오토스크롤 다중 화면 | 800×2535 | 105 |

### 원본 대비

| 페이지 | 원본 | 신규 |
|---|---|---|
| 정적 페이지 | ✅ 40/40 | ✅ 40/40 |
| SPA (중첩 스크롤러) | ❌ 1장만 캡처, 0/40 (32개 빈영역) | ✅ 40/40 |
| 무한 스크롤 | ❌ 20/40 (20개 빈영역) | ✅ 40/40 |
| `scroll-behavior:smooth` | ❌ 37/40 + 위젯 오염 29행 | ✅ 40/40 |

---

## 남아 있는 한계

- **iframe 내부**는 캡처 불가 (`captureVisibleTab` 은 최상위 뷰포트만 촬영)
- **가상 스크롤**(react-window 등)은 화면 밖 콘텐츠가 DOM 에 존재하지 않으므로
  스크롤하며 찍는 방식으로는 원리상 완전 캡처 불가
- **매우 긴 페이지**(DPR 2 기준 약 32,000 CSS px 초과)는 자동 축소됨
- `chrome://`, Chrome 웹스토어 등에서는 확장 주입이 금지됨 (팝업에 오류 표시)
- 캡처 간격은 `captureVisibleTab` 초당 2회 제한 때문에 600ms 이하로 줄일 수 없음
