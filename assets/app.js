/**
 * 보드게임 랭킹 랩
 *
 * 설계 요약
 *  - data/games.json 을 한 번 읽어 메모리에 올린다.
 *  - 점수 계산에 쓰는 지표는 전부 "백분위(0~1)"로 미리 변환해 둔다.
 *    평점 8.4, 투표수 6만 같은 서로 다른 단위를 가중합하려면 척도를 맞춰야 하고,
 *    백분위는 이상치(투표수 10만짜리 카탄 등)에 흔들리지 않는다.
 *  - 필터 → 점수 → 정렬 → 렌더 순서로 흐르고, 상태는 전부 URL과 localStorage에 남는다.
 */

const CONFIG = window.LZ_CONFIG ?? {};
const TERMS = window.LZ_TERMS ?? { categories: {}, mechanics: {} };

/**
 * 배포 번호. 배포 스크립트가 index.html 을 `assets/app.js?v=<번호>` 로 바꾸므로
 * 여기서 그 번호를 되읽을 수 있다.
 *
 * 데이터 주소에도 같은 번호를 붙인다. 자산에만 붙이고 data/games.json 에는
 * 붙이지 않으면, 새 코드가 브라우저에 캐시된 옛 데이터를 읽는다.
 * GitHub Pages 가 자산에 max-age=600 을 주기 때문에 매일 동기화한 결과가
 * 한동안 화면에 안 나오는 일이 실제로 있었다(3604개를 배포했는데 3000개가 보였다).
 * 로컬 개발에서는 ?v= 가 없으므로 그대로 둔다.
 */
const ASSET_VERSION = new URL(import.meta.url).searchParams.get('v');

/** 배포 번호가 있으면 붙여서 캐시를 피한다 */
function versioned(url) {
  if (!ASSET_VERSION) return url;
  return url + (url.includes('?') ? '&' : '?') + 'v=' + ASSET_VERSION;
}

/**
 * BGG 원어 용어를 한글 이름과 설명으로 바꾼다.
 * 사전에 없으면 원어를 그대로 쓴다(새 용어가 생겨도 화면이 비지 않는다).
 */
function term(kind, name) {
  const hit = TERMS[kind]?.[name];
  return { ko: hit?.[0] || name, desc: hit?.[1] || '', en: name };
}

/** 태그에 띄울 설명. "원어 · 설명" 형태 */
function termTitle(kind, name) {
  const t = term(kind, name);
  if (t.ko === t.en) return t.desc || t.en;
  return t.desc ? `${t.en} · ${t.desc}` : t.en;
}
const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const k of kids.flat()) {
    if (k != null) node.append(k);
  }
  return node;
};

/**
 * 자식을 통째로 갈아끼운다.
 *
 * el() 과 달리 DOM 의 replaceChildren 은 null 을 걸러주지 않고 "null" 이라는
 * 글자로 바꿔 넣는다. `조건 ? el(...) : null` 을 그대로 넘기면 화면에 null 이
 * 찍히므로(내 서재에서 빈 목록마다 실제로 그랬다) 여기서 걸러낸다.
 */
const setChildren = (node, ...kids) =>
  node.replaceChildren(...kids.flat().filter((k) => k != null));

/* ── 점수 축 정의 ─────────────────────────────────────────
 * value(game, m) 는 "클수록 좋다"는 방향으로 맞춘 원시값을 돌려준다.
 * 실제 점수 계산은 이 값들의 백분위에 가중치를 곱해 더한다. */
const AXES = [
  {
    key: 'rating',
    label: '긱 평점',
    note: 'BGG 베이즈 평점',
    value: (g) => g.bayes,
  },
  {
    key: 'margin',
    label: '유저 열기',
    note: '유저 평균 − 베이즈 평점. 평가 수가 적어 순위에 덜 반영된 게임',
    value: (g) => g.margin,
  },
  {
    key: 'votes',
    label: '인기도',
    note: '평가 수(로그). −로 두면 숨은 게임 발굴',
    value: (g) => (g.votes ? Math.log10(g.votes) : null),
  },
  {
    key: 'momentum',
    label: '상승세',
    note: '최근 30일 순위 상승률',
    value: (g) => g.delta?.[30]?.rankPct,
  },
  {
    key: 'fresh',
    label: '최신성',
    note: '출시 연도',
    value: (g) => g.year,
  },
  {
    key: 'light',
    label: '가벼움',
    note: '난이도가 낮을수록 높음. −로 두면 헤비겜 우선',
    value: (g) => (g.weight != null ? -g.weight : null),
  },
  {
    key: 'owned',
    label: '보유율',
    note: '실제로 소장한 사람 수',
    value: (g) => (g.owned ? Math.log10(g.owned) : null),
  },
  /*
   * 내 평점은 반드시 맨 뒤에 둔다.
   * URL의 w 파라미터가 이 배열 순서대로 직렬화되므로, 중간에 끼우면
   * 예전에 공유한 링크의 가중치가 한 칸씩 밀린다.
   */
  {
    key: 'mine',
    label: '내 평점',
    note: '내가 매긴 점수. 기록이 없는 게임은 중간값으로 친다',
    value: (g) => noteOf(g.id)?.rating ?? null,
  },
];

/** BGG의 언어 의존도 투표 결과를 짧은 한국어로 바꾼다 */
const LANG_DEP = [
  [/no necessary in-game text/i, '텍스트 없음'],
  [/some necessary text/i, '약간의 텍스트'],
  [/moderate in-game text/i, '보통 (요약본 필요)'],
  [/extensive use of text/i, '텍스트 많음 (번역 필요)'],
  [/unplayable in another language/i, '번역 없이 불가'],
];

function langDepText(raw) {
  if (!raw) return '–';
  return LANG_DEP.find(([re]) => re.test(raw))?.[1] ?? raw;
}

const PRESETS = {
  '긱 기본': { rating: 100, margin: 0, votes: 0, momentum: 0, fresh: 0, light: 0, owned: 0, mine: 0 },
  '숨은 명작': { rating: 65, margin: 45, votes: -70, momentum: 10, fresh: 0, light: 0, owned: -25, mine: 0 },
  '요즘 뜨는': { rating: 30, margin: 15, votes: 0, momentum: 100, fresh: 35, light: 0, owned: 0, mine: 0 },
  '신작 헌터': { rating: 50, margin: 20, votes: -15, momentum: 40, fresh: 100, light: 0, owned: 0, mine: 0 },
  '가족·입문': { rating: 60, margin: 0, votes: 25, momentum: 0, fresh: 10, light: 85, owned: 30, mine: 0 },
  '헤비 전략': { rating: 80, margin: 15, votes: -10, momentum: 0, fresh: 5, light: -85, owned: 0, mine: 0 },
  '검증된 스테디': { rating: 70, margin: -10, votes: 55, momentum: 0, fresh: -25, light: 0, owned: 60, mine: 0 },
  // 내 평점을 축으로 쓰는 프리셋. 기록이 쌓일수록 쓸모가 커진다.
  '내 취향순': { rating: 25, margin: 0, votes: 0, momentum: 0, fresh: 0, light: 0, owned: 0, mine: 100 },
};

const DEFAULT_FILTERS = () => ({
  players: [],
  strictPlayers: false,
  weightMin: null,
  weightMax: null,
  timeMin: null,
  timeMax: null,
  timeByMax: true,
  yearMin: null,
  yearMax: null,
  rankMin: null,
  rankMax: null,
  votesMin: null,
  votesMax: null,
  mech: {},
  cat: {},
  risingOnly: false,
  noTextOnly: false,
  krOnly: false,
  myListOnly: false,
  // 내 목록 한 갈래만 보기: null | 'want' | 'own' | 'gone' | 'unplayed' | 'rated'
  list: null,
  hideExcluded: true,
  q: '',
});

/** 한 번에 비교할 수 있는 게임 수 */
const COMPARE_MAX = 4;

/** 서재의 각 구역에 한 번에 그릴 카드 수. 넘치면 "결과 화면에서 보기"로 넘긴다. */
const SHELF_CARD_MAX = 60;

/* ── 내 기록 ──────────────────────────────────────────────
 * 게임별로 붙는 개인 자료. localStorage 의 lz.notes 에 통째로 들어간다.
 *
 *   {
 *     rating: 8.5,                       내 평점 (0~10)
 *     fair:   45000,                     내가 생각하는 적정가
 *     target: 30000,                     관심 게임의 목표가 ("이 값 이하면 산다")
 *     memo:   '...',
 *     buy:  { price, date, from },       구입
 *     sell: { price, date, to },         판매
 *     plays: [ { date, players, winner, minutes, note } ]
 *   }
 *
 * 비어 있는 항목은 아예 저장하지 않는다(빈 객체가 쌓이면 내보낸 파일이 지저분해진다).
 */
const notes = JSON.parse(localStorage.getItem('lz.notes') ?? '{}');

const noteOf = (id) => notes[id];

/**
 * 서버에서 받은 것을 적용하는 중인지.
 *
 * 켜져 있는 동안에는 저장이 다시 "올리기"를 부르지 않게 한다.
 * 안 그러면 받자마자 올리고, 그게 또 받기를 부르는 식으로 계속 돈다.
 */
let applyingRemote = false;

/** 이 게임의 기록을 방금 고쳤다고 표시한다. 기기 간 병합에서 최신 판정에 쓴다. */
function touchNote(id) {
  const n = notes[id];
  if (n) n.u = Date.now();
}

function saveNotes() {
  // 값이 하나도 없는 기록은 버린다
  for (const [id, n] of Object.entries(notes)) {
    const empty =
      n.rating == null &&
      n.qty == null &&
      n.fair == null &&
      n.target == null &&
      !n.memo &&
      !n.buy &&
      !n.sell &&
      !n.playsExtra &&
      !(n.plays?.length);
    if (empty) delete notes[id];
  }
  localStorage.setItem('lz.notes', JSON.stringify(notes));
  if (!applyingRemote) syncSoon();
}

/** 해당 게임의 기록을 꺼내되, 없으면 만들어서 돌려준다 */
function noteFor(id) {
  return (notes[id] ??= {});
}

/**
 * 총 플레이 판수 = 자세히 적은 기록 + 세어만 둔 판수.
 *
 * 예전에 산 게임을 몇십 판씩 했는데 그걸 한 판씩 입력하게 하면 아무도 안 적는다.
 * "총 몇 판" 숫자만 적어도 1판당 비용과 "아직 안 한 것"이 동작하도록,
 * 날짜·승자까지 남기고 싶을 때만 아래 플레이 기록을 쓰게 나눠 두었다.
 */
/**
 * 가지고 있는 개 수.
 *
 * 수업에서는 한 개로 부족한 경우가 흔해서(학급을 모둠으로 나누므로) 몇 개인지가
 * 중요하다. 따로 적지 않았어도 보유로 표시했으면 한 개로 친다 — 대부분 한 개이라,
 * 그렇게 두면 아무것도 입력하지 않아도 계산이 맞는다.
 */
const ownedQty = (id) => {
  const q = noteOf(id)?.qty;
  if (q != null) return q;
  return state.flags[id] === 'own' ? 1 : 0;
};

const playCount = (id) => {
  const n = noteOf(id);
  return (n?.plays?.length ?? 0) + (n?.playsExtra ?? 0);
};

/** 판수를 총합으로 맞춘다. 자세한 기록은 건드리지 않고 나머지를 조정한다. */
function setTotalPlays(id, total) {
  const n = noteFor(id);
  const logged = n.plays?.length ?? 0;
  if (total == null) {
    delete n.playsExtra;
    return;
  }
  const extra = Math.max(0, Math.round(total) - logged);
  if (extra) n.playsExtra = extra;
  else delete n.playsExtra;
}

/** 마지막으로 플레이한 날짜 문자열. 기록이 없으면 null */
function lastPlayed(id) {
  const plays = noteOf(id)?.plays;
  if (!plays?.length) return null;
  return plays.reduce((a, p) => (p.date > a ? p.date : a), plays[0].date);
}

/**
 * 1판당 비용. 보드게이머가 "이거 살 만했나"를 판단할 때 실제로 쓰는 지표다.
 * 구입가와 플레이 기록이 둘 다 있어야 나온다.
 */
function costPerPlay(id) {
  const n = noteOf(id);
  const price = n?.buy?.price;
  const plays = playCount(id);
  if (price == null || !plays) return null;
  return Math.round(price / plays);
}

/** 판매까지 마쳤다면 손익 */
function profit(id) {
  const n = noteOf(id);
  if (n?.buy?.price == null || n?.sell?.price == null) return null;
  return n.sell.price - n.buy.price;
}

const daysSince = (date) =>
  date ? Math.floor((Date.now() - Date.parse(date + 'T00:00:00')) / 86400000) : null;

const state = {
  data: null,
  weights: { ...PRESETS['긱 기본'] },
  filters: DEFAULT_FILTERS(),
  sort: { key: 'score', dir: -1 },
  flags: JSON.parse(localStorage.getItem('lz.flags') ?? '{}'),
  compare: [],
  rendered: 0,
  view: [],
  // 'table' | 'cards'. 표는 값을 비교할 때, 카드는 훑어볼 때 쓴다.
  viewMode: localStorage.getItem('lz.viewMode') === 'cards' ? 'cards' : 'table',
  // 내 평점·플레이·1판당 비용 열을 표에 보일지. 기록이 있으면 자동으로 켜진다.
  showNotes: false,
};

/* ── 백분위 계산 ──────────────────────────────────────── */
function attachPercentiles(games) {
  for (const axis of AXES) {
    const pairs = [];
    for (const g of games) {
      const v = axis.value(g);
      if (v != null && Number.isFinite(v)) pairs.push([g, v]);
    }
    pairs.sort((a, b) => a[1] - b[1]);

    // 동점은 같은 백분위를 받아야 한다(평균 순위 방식)
    let i = 0;
    while (i < pairs.length) {
      let j = i;
      while (j + 1 < pairs.length && pairs[j + 1][1] === pairs[i][1]) j++;
      const p = pairs.length > 1 ? (i + j) / 2 / (pairs.length - 1) : 0.5;
      for (let k = i; k <= j; k++) {
        (pairs[k][0].p ??= {})[axis.key] = p;
      }
      i = j + 1;
    }
    // 값이 없는 게임은 중앙값으로 취급해 점수가 과하게 깎이지 않게 한다
    for (const g of games) {
      (g.p ??= {})[axis.key] ??= 0.5;
    }
  }
}

function rawScore(g) {
  let sum = 0;
  for (const axis of AXES) {
    const w = state.weights[axis.key] ?? 0;
    if (w) sum += (w / 100) * g.p[axis.key];
  }
  return sum;
}

/* ── 필터 ─────────────────────────────────────────────── */
function matches(g, f) {
  if (f.q) {
    const q = f.q.toLowerCase();
    const hit =
      g.name?.toLowerCase().includes(q) ||
      g.kor?.toLowerCase().includes(q) ||
      g.korAlt?.some((n) => n.toLowerCase().includes(q));
    if (!hit) return false;
  }

  if (f.players.length) {
    const pool = f.strictPlayers ? g.best ?? [] : [...(g.best ?? []), ...(g.recommended ?? [])];
    if (!f.players.some((p) => pool.includes(p))) return false;
  }

  if (f.weightMin != null && (g.weight == null || g.weight < f.weightMin)) return false;
  if (f.weightMax != null && (g.weight == null || g.weight > f.weightMax)) return false;

  const t = f.timeByMax ? g.maxTime : g.minTime;
  if (f.timeMin != null && (t == null || t < f.timeMin)) return false;
  if (f.timeMax != null && (t == null || t > f.timeMax)) return false;

  if (f.yearMin != null && (g.year == null || g.year < f.yearMin)) return false;
  if (f.yearMax != null && (g.year == null || g.year > f.yearMax)) return false;

  // 순위가 없는 게임(평가 30개 미만)은 순위 범위를 걸면 빠진다.
  // null 을 그대로 비교하면 0위처럼 취급돼 엉뚱하게 걸린다.
  if (f.rankMin != null && (g.rank == null || g.rank < f.rankMin)) return false;
  if (f.rankMax != null && (g.rank == null || g.rank > f.rankMax)) return false;

  if (f.votesMin != null && g.votes < f.votesMin) return false;
  if (f.votesMax != null && g.votes > f.votesMax) return false;

  if (f.risingOnly && !(g.delta?.[30]?.rank > 0)) return false;
  if (f.noTextOnly && !/no necessary in-game text/i.test(g.langDep ?? '')) return false;
  if (f.krOnly && !g.kr) return false;

  const flag = state.flags[g.id];
  if (f.myListOnly && flag !== 'want' && flag !== 'own') return false;

  // 내 목록 한 갈래만 보기. 서재의 목록을 그대로 카드/표로 훑기 위한 것이다.
  if (f.list) {
    if (f.list === 'unplayed') {
      // 보유 중인데 아직 한 판도 안 한 것. 컬렉션 정리할 때 제일 먼저 본다.
      if (!(flag === 'own' && !playCount(g.id))) return false;
    } else if (f.list === 'rated') {
      if (noteOf(g.id)?.rating == null) return false;
    } else if (flag !== f.list) return false;
  }

  // 제외한 게임 숨기기. 단 "제외 목록"을 일부러 보는 중일 때는 숨기지 않는다.
  if (f.hideExcluded && flag === 'skip' && f.list !== 'skip') return false;

  for (const [name, mode] of Object.entries(f.mech)) {
    const has = g.mechanics?.includes(name);
    if (mode === 'include' && !has) return false;
    if (mode === 'exclude' && has) return false;
  }
  for (const [name, mode] of Object.entries(f.cat)) {
    const has = g.categories?.includes(name);
    if (mode === 'include' && !has) return false;
    if (mode === 'exclude' && has) return false;
  }
  return true;
}

/* ── 정렬 키 ──────────────────────────────────────────── */
const SORT_VALUE = {
  score: (g) => g._score,
  rank: (g) => g.rank,
  name: (g) => g.kor ?? g.name ?? '',
  year: (g) => g.year,
  players: (g) => g.best?.[0] ?? g.minPlayers,
  weight: (g) => g.weight,
  time: (g) => g.maxTime,
  bayes: (g) => g.bayes,
  average: (g) => g.average,
  margin: (g) => g.margin,
  votes: (g) => g.votes,
  d30: (g) => g.delta?.[30]?.rank,
  d30pct: (g) => g.delta?.[30]?.rankPct,
  dvotes: (g) => g.delta?.[30]?.votes,
  // 내 기록에서 나오는 값들
  mine: (g) => noteOf(g.id)?.rating,
  plays: (g) => playCount(g.id) || null,
  cpp: (g) => costPerPlay(g.id),
};

/*
 * mine: true 인 열은 "내 기록" 열이라 기본으로는 감춰 둔다.
 * 기록이 없으면 전부 '–' 라 표만 넓어지기 때문이다.
 * 기록이 하나라도 있으면 처음부터 켜진다(아래 main 참고).
 */
const COLUMNS = [
  { key: 'score', label: '점수' },
  { key: 'rank', label: '긱순위' },
  { key: 'name', label: '게임', left: true },
  { key: 'mine', label: '내 평점', mine: true },
  { key: 'plays', label: '플레이', mine: true },
  { key: 'cpp', label: '1판당', mine: true },
  { key: 'year', label: '연도' },
  { key: 'players', label: '추천인원' },
  { key: 'weight', label: '난이도' },
  { key: 'time', label: '시간' },
  { key: 'bayes', label: 'BGG' },
  { key: 'average', label: '유저평점' },
  { key: 'margin', label: '차이' },
  { key: 'votes', label: '평가수' },
  { key: 'd30', label: '30일 변동' },
  { key: 'dvotes', label: '평가 증가' },
];

const visibleColumns = () => COLUMNS.filter((c) => !c.mine || state.showNotes);

/**
 * 자리를 되돌릴 때 한 번에 다시 그릴 수 있는 최대 줄 수.
 * 이보다 많이 내려가 있었으면 여기까지만 그리고 나머지는 스크롤에 맡긴다.
 */
const RESTORE_MAX = 400;

/**
 * 목록을 다시 거르고 정렬해 그린다.
 *
 * keepPosition: 보고 있던 줄 수와 스크롤 위치를 되돌린다.
 *   표시(관심·보유)를 눌렀을 때처럼 목록이 거의 그대로일 때만 쓴다.
 *   가중치·필터를 바꿀 때 쓰면 순서가 달라져 자리가 의미도 없고, 그려둔 줄을
 *   전부 다시 만드느라 느려진다.
 */
function recompute({ keepPosition = false } = {}) {
  const f = state.filters;
  const list = state.data.games.filter((g) => matches(g, f));
  for (const g of list) g._score = rawScore(g);

  // 화면에 보이는 0~100 점수는 현재 결과 집합 안에서 상대적으로 매긴다
  const scores = list.map((g) => g._score);
  const lo = Math.min(...scores);
  const hi = Math.max(...scores);
  const span = hi - lo || 1;
  for (const g of list) g._score100 = Math.round(((g._score - lo) / span) * 1000) / 10;

  const get = SORT_VALUE[state.sort.key] ?? SORT_VALUE.score;
  const dir = state.sort.dir;
  list.sort((a, b) => {
    const av = get(a);
    const bv = get(b);
    if (av == null && bv == null) return 0;
    if (av == null) return 1; // 값 없는 행은 항상 아래로
    if (bv == null) return -1;
    if (typeof av === 'string') return dir * av.localeCompare(bv);
    return dir * (av - bv);
  });

  /*
   * 보고 있던 자리를 되돌릴지.
   *
   * 표시(관심·보유)를 눌렀을 때처럼 목록이 거의 그대로일 때만 되돌린다.
   * 가중치나 필터를 바꾸면 순서 자체가 달라져서 원래 자리가 의미를 잃고,
   * 그때까지 그려둔 줄을 전부 다시 만드느라 오히려 크게 느려진다.
   * (1000줄 그려진 상태에서 슬라이더를 움직이면 브라우저가 멈출 정도였다.)
   *
   * 되돌릴 때도 상한을 둔다. 수천 줄을 한 번에 다시 만들면 그 자체가 멈춤이다.
   */
  const box = $('#tableWrap');
  const keepScroll = keepPosition ? box.scrollTop : 0;
  const keepRendered = keepPosition
    ? Math.min(state.rendered, list.length, RESTORE_MAX)
    : 0;

  state.view = list;
  state.rendered = 0;
  $('#tbody').replaceChildren();
  $('#cards').replaceChildren();
  $('#resultCount').textContent = `${list.length.toLocaleString('ko-KR')}개`;
  $('#empty').hidden = list.length > 0;

  renderMore();
  while (state.rendered < keepRendered) renderMore();
  if (keepScroll) box.scrollTop = Math.min(keepScroll, box.scrollHeight);

  renderExcludedNote();
  renderPanelSummaries();
  syncUrl();
}

/**
 * 표시(관심·보유·방출·제외)를 바꿨을 때 목록 전체를 다시 만들어야 하는가.
 *
 * 대부분은 아니다. 표시는 그 줄의 아이콘 색만 바뀔 뿐이라, 걸려 있는 필터가
 * 표시를 보고 있을 때만 목록이 달라진다. 1만 개를 매번 거르고 정렬하고 다시
 * 그리면 누를 때마다 화면이 끊긴다.
 */
function flagAffectsList(prev, next) {
  const f = state.filters;
  if (f.myListOnly || f.list) return true;
  // 제외 숨기기는 "제외"가 붙거나 떨어질 때만 영향을 준다
  if (f.hideExcluded && (prev === 'skip' || next === 'skip')) return true;
  return false;
}

/** 그 게임이 그려져 있는 줄·카드의 표시 아이콘만 다시 칠한다 */
function repaintFlags(id) {
  for (const host of document.querySelectorAll(`#tableWrap [data-id="${id}"]`)) {
    // .flag[data-flag] 로 좁힌다. 비교 버튼도 .flag 인데 data-flag 가 없어서,
    // 그냥 .flag 로 찾으면 다른 표시를 누를 때마다 비교 담기가 꺼져 보였다.
    for (const btn of host.querySelectorAll('.flag[data-flag]')) {
      const on = state.flags[id] === btn.dataset.flag;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
}

/**
 * 다음 화면 갱신에 맞춰 한 번만 다시 그린다.
 *
 * 슬라이더를 끄는 동안 input 이 초당 수십 번 나온다. 그때마다 1만 개를 거르고
 * 정렬하고 다시 그리면 하나도 못 따라가 뚝뚝 끊긴다. 프레임당 한 번으로 묶으면
 * 중간 값은 건너뛰고 마지막 상태만 그린다.
 */
let recomputeFrame = null;
function recomputeSoon() {
  if (recomputeFrame) return;
  recomputeFrame = requestAnimationFrame(() => {
    recomputeFrame = null;
    recompute();
  });
}

/** 표 / 카드 중 어느 쪽을 보여줄지 화면에 반영한다 */
function applyViewMode() {
  const cards = state.viewMode === 'cards';
  $('#table').hidden = cards;
  $('#cards').hidden = !cards;
  document
    .querySelectorAll('#viewMode button')
    .forEach((b) => b.classList.toggle('on', b.dataset.view === state.viewMode));
  localStorage.setItem('lz.viewMode', state.viewMode);
}

/**
 * "1만 개 중 지금 몇 개를 보고 있는지"를 알려준다.
 *
 * 스크롤로 조금씩 불러오는 구조라, 이 표시가 없으면 목록 끝에 닿았는지
 * 아직 더 있는지를 알 수 없다.
 */
function renderShownCount() {
  const total = state.view.length;
  const shown = state.rendered;
  $('#shownCount').textContent = total
    ? shown >= total
      ? `${total.toLocaleString('ko-KR')}개 전부 표시`
      : `${total.toLocaleString('ko-KR')}개 중 ${shown.toLocaleString('ko-KR')}개 표시 · 스크롤하면 더 불러옵니다`
    : '–';
  $('#sentinel').hidden = shown >= total;
}

/* ── 렌더 ─────────────────────────────────────────────── */
const CHUNK = 80;
const fmt = (v, digits = 0) =>
  v == null ? '–' : v.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits });

function deltaCell(value, suffix = '') {
  if (value == null || value === 0) {
    return el('td', {}, el('span', { className: 'delta flat', textContent: '–' }));
  }
  const cls = value > 0 ? 'up' : 'down';
  const sign = value > 0 ? '▲' : '▼';
  return el(
    'td',
    {},
    el('span', {
      className: `delta ${cls}`,
      textContent: `${sign} ${Math.abs(value).toLocaleString('ko-KR')}${suffix}`,
    })
  );
}

/** 점수를 5단계 순차 램프로 나눈다(색 하나를 밝기로만 구분). */
function scorePill(score) {
  const tier = score >= 92 ? 5 : score >= 78 ? 4 : score >= 58 ? 3 : score >= 34 ? 2 : 1;
  return el('span', { className: `score-pill t${tier}`, textContent: score.toFixed(1) });
}

/** 난이도 1~5를 다섯 칸 미터로 보여준다. 숫자만으로는 눈에 안 들어온다. */
function weightCell(weight) {
  if (weight == null) return el('td', { textContent: '–' });
  const meter = el('div', { className: 'weight-meter' });
  for (let i = 1; i <= 5; i++) {
    meter.append(el('i', { className: i <= Math.round(weight) ? 'f' : '' }));
  }
  return el(
    'td',
    {},
    el('span', { className: 'weight-cell' }, meter, el('span', { textContent: weight.toFixed(2) }))
  );
}

function playersText(g) {
  const best = g.best ?? [];
  const rec = (g.recommended ?? []).filter((p) => !best.includes(p));
  const span = (arr) => {
    if (!arr.length) return null;
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    return min === max ? `${min}` : `${min}–${max}`;
  };
  const b = span(best);
  const r = span(rec);
  if (b && r) return `${b} (${r})`;
  if (b) return b;
  if (r) return `(${r})`;
  return g.minPlayers ? `${g.minPlayers}–${g.maxPlayers}` : '–';
}

function saveFlags() {
  localStorage.setItem('lz.flags', JSON.stringify(state.flags));
  if (!applyingRemote) syncSoon();
}

/**
 * 표의 행에 붙는 표시 버튼. 아이콘 옆에 글자를 붙인다.
 * 아이콘만 있을 때는 21×19px 라 누르기 어렵고, ●와 ○처럼 뜻이 바로 안 읽혔다.
 * 좁은 화면에서는 CSS 가 글자를 숨기고 누르는 면적만 키운다.
 */
function flagChildren(glyph, label) {
  return [
    el('span', { className: 'flag-glyph', textContent: glyph }),
    el('span', { className: 'flag-label', textContent: label }),
  ];
}

function flagButton(g, type, glyph, title) {
  const on = state.flags[g.id] === type;
  const btn = el(
    'button',
    { className: `flag${on ? ' on' : ''}`, title, type: 'button' },
    ...flagChildren(glyph, title)
  );
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', title);
  btn.dataset.flag = type; // 표시 종류마다 색을 달리하기 위해
  btn.onclick = async (e) => {
    e.stopPropagation();
    const already = state.flags[g.id] === type;

    // 제외는 목록에서 사라져 되돌리기 어려우므로 한 번 확인한다.
    // 해제(이미 제외된 것을 다시 누르는 경우)는 물어보지 않는다.
    if (!already && type === 'skip') {
      const ok = await confirmDialog({
        title: '이 게임을 제외할까요?',
        body: `「${g.kor ?? g.name}」이(가) 목록에서 숨겨집니다. 데이터가 지워지는 것은 아니며, 언제든 다시 되돌릴 수 있습니다.`,
        confirmText: '제외하기',
        danger: true,
      });
      if (!ok) return;
    }

    const prev = state.flags[g.id];
    if (already) delete state.flags[g.id];
    else state.flags[g.id] = type;
    saveFlags();

    /*
     * 목록이 달라지지 않는 경우에는 그 줄의 아이콘만 다시 칠한다.
     * 1만 개를 매번 거르고 정렬하고 다시 그리면 누를 때마다 화면이 끊긴다.
     */
    if (flagAffectsList(prev, state.flags[g.id])) recompute({ keepPosition: true });
    else {
      repaintFlags(g.id);
      renderExcludedNote();
      renderPanelSummaries();
    }

    if (!already && type === 'skip') {
      toast(`「${g.kor ?? g.name}」을(를) 제외했습니다`, {
        label: '실행 취소',
        action: () => {
          delete state.flags[g.id];
          saveFlags();
          if (flagAffectsList('skip', undefined)) recompute({ keepPosition: true });
          else {
            repaintFlags(g.id);
            renderExcludedNote();
            renderPanelSummaries();
          }
        },
      });
    }
  };
  return btn;
}

/* ── 확인 창 ──────────────────────────────────────────── */
function confirmDialog({ title, body, confirmText = '확인', cancelText = '취소', danger = false }) {
  return new Promise((resolve) => {
    const modal = $('#modal');

    const done = (value) => {
      modal.hidden = true;
      modal.replaceChildren();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Enter') done(true);
    };

    const cancel = el('button', { className: 'ghost-btn', textContent: cancelText });
    cancel.onclick = () => done(false);

    const ok = el('button', {
      className: `solid-btn${danger ? ' danger' : ''}`,
      textContent: confirmText,
    });
    ok.onclick = () => done(true);

    modal.replaceChildren(
      el(
        'div',
        { className: 'modal-card', role: 'alertdialog', 'aria-modal': 'true' },
        el('h3', { textContent: title }),
        el('p', { textContent: body }),
        el('div', { className: 'modal-actions' }, cancel, ok)
      )
    );
    modal.hidden = false;
    // 바깥을 눌러도 닫히게 한다
    modal.onclick = (e) => {
      if (e.target === modal) done(false);
    };
    document.addEventListener('keydown', onKey);
    ok.focus();
  });
}

/* ── 제외 목록 관리 ───────────────────────────────────── */
function renderExcludedNote() {
  const box = $('#excludedNote');
  const ids = Object.entries(state.flags)
    .filter(([, v]) => v === 'skip')
    .map(([id]) => Number(id));

  if (!ids.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }

  const show = el('button', { className: 'link-btn', textContent: '보기' });
  show.onclick = () => {
    $('#hideExcluded').checked = false;
    state.filters.hideExcluded = false;
    state.filters.q = '';
    $('#search').value = '';
    recompute();
    toast('제외한 게임이 목록에 다시 표시됩니다. ✕를 눌러 해제하세요');
  };

  const clear = el('button', { className: 'link-btn', textContent: '모두 해제' });
  clear.onclick = async () => {
    const names = ids
      .map((id) => state.data.games.find((g) => g.id === id))
      .filter(Boolean)
      .map((g) => g.kor ?? g.name);
    const okay = await confirmDialog({
      title: `제외 표시 ${ids.length}개를 모두 해제할까요?`,
      body: names.slice(0, 8).join(', ') + (names.length > 8 ? ` 외 ${names.length - 8}개` : ''),
      confirmText: '모두 해제',
    });
    if (!okay) return;
    for (const id of ids) delete state.flags[id];
    saveFlags();
    recompute();
    toast(`${ids.length}개를 되돌렸습니다`);
  };

  box.replaceChildren(
    el('span', { textContent: `제외한 게임 ${ids.length}개` }),
    show,
    el('span', { className: 'dot-sep', textContent: '·' }),
    clear
  );
  box.hidden = false;
}

/** 행에 붙는 "비교 담기" 토글 */
function compareButton(g) {
  const on = state.compare.includes(g.id);
  const btn = el(
    'button',
    {
      className: `flag compare-flag${on ? ' on' : ''}`,
      title: on ? '비교에서 빼기' : '비교에 담기',
      type: 'button',
    },
    ...flagChildren('⇄', '비교')
  );
  btn.setAttribute('aria-label', '비교');
  btn.setAttribute('aria-pressed', String(on));
  btn.onclick = (e) => {
    e.stopPropagation();
    toggleCompare(g.id);
  };
  return btn;
}

function toggleCompare(id) {
  const i = state.compare.indexOf(id);
  if (i >= 0) {
    state.compare.splice(i, 1);
  } else {
    if (state.compare.length >= COMPARE_MAX) {
      toast(`비교는 최대 ${COMPARE_MAX}개까지 담을 수 있습니다`);
      return;
    }
    state.compare.push(id);
  }
  refreshCompareUi();
}

function refreshCompareUi() {
  // 이미 그려진 행의 버튼 상태만 갱신한다(표 전체를 다시 그리면 스크롤이 튄다)
  for (const tr of document.querySelectorAll('#tbody tr')) {
    const on = state.compare.includes(Number(tr.dataset.id));
    const btn = tr.querySelector('.compare-flag');
    if (btn) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? '비교에서 빼기' : '비교에 담기';
    }
  }
  renderCompareBar();
  if (!$('#compareView').hidden) {
    if (state.compare.length >= 2) openCompare();
    else $('#compareView').hidden = true;
  }
}

function renderCompareBar() {
  const bar = $('#compareBar');
  if (!state.compare.length) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const games = state.compare.map((id) => state.data.games.find((g) => g.id === id)).filter(Boolean);

  const chips = games.map((g) => {
    const chip = el('button', {
      className: 'compare-chip',
      title: '빼기',
    });
    chip.append(
      g.thumb ? el('img', { src: g.thumb, alt: '' }) : null,
      el('span', { textContent: g.kor ?? g.name ?? '' }),
      el('b', { textContent: '×' })
    );
    chip.onclick = () => toggleCompare(g.id);
    return chip;
  });

  const open = el('button', {
    className: 'preset-btn on',
    textContent: `${games.length}개 비교하기`,
  });
  open.onclick = openCompare;

  const clear = el('button', { className: 'ghost-btn', textContent: '비우기' });
  clear.onclick = () => {
    state.compare = [];
    refreshCompareUi();
  };

  bar.replaceChildren(el('span', { className: 'sub', textContent: '비교함' }), ...chips, open, clear);
  bar.hidden = false;
}

/* ── 비교 화면 ────────────────────────────────────────── */

/** 여러 게임의 5년 순위 추이를 한 좌표계에 겹쳐 그린다 */
function compareSpark(games, colors) {
  const dates = state.data.histDates ?? [];
  const series = games.map((g) => historyPoints(g, dates));
  const all = series.flat().map((p) => p.rank);
  if (all.length < 2) return null;

  const W = 700;
  const H = 170;
  const PAD = { l: 46, r: 14, t: 14, b: 26 };
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const px = (i) => PAD.l + (i / (dates.length - 1)) * (W - PAD.l - PAD.r);
  const py = rankScale(lo, hi, PAD.t, H - PAD.b); // 순위는 작을수록 위

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'compare-spark' });

  // 로그 척도라 가운데 눈금이 없으면 읽기 어렵다
  const mid = Math.round(10 ** ((Math.log10(Math.max(1, lo)) + Math.log10(Math.max(1, hi))) / 2));
  const ticks = hi / Math.max(1, lo) >= 20 ? [lo, mid, hi] : [lo, hi];

  for (const rank of ticks) {
    const y = py(rank);
    svg.append(
      svgEl('line', { x1: PAD.l, y1: y, x2: W - PAD.r, y2: y, class: 'chart-grid' }),
      Object.assign(svgEl('text', { x: PAD.l - 7, y: y + 3, class: 'chart-tick', 'text-anchor': 'end' }), {
        textContent: `${rank}위`,
      })
    );
  }

  let lastYear = '';
  for (const p of series.flat().sort((a, b) => a.i - b.i)) {
    const year = p.date.slice(0, 4);
    if (year !== lastYear) {
      lastYear = year;
      svg.append(
        Object.assign(
          svgEl('text', { x: px(p.i), y: H - 8, class: 'chart-tick', 'text-anchor': 'middle' }),
          { textContent: year }
        )
      );
    }
  }

  series.forEach((pts, i) => {
    if (pts.length < 2) return;
    svg.append(
      svgEl('path', {
        d: pts.map((p, j) => `${j ? 'L' : 'M'}${px(p.i).toFixed(1)},${py(p.rank).toFixed(1)}`).join(' '),
        fill: 'none',
        stroke: colors[i],
        'stroke-width': 2.5,
        'stroke-linejoin': 'round',
      })
    );
    for (const p of pts) {
      svg.append(
        svgEl('circle', { cx: px(p.i).toFixed(1), cy: py(p.rank).toFixed(1), r: 3, fill: colors[i] })
      );
    }
  });

  return svg;
}

/** 숫자 행에서 가장 좋은 값에 표시를 남긴다. better: 'high' | 'low' */
function bestIndexes(values, better) {
  const nums = values.filter((v) => v != null && Number.isFinite(v));
  if (nums.length < 2) return new Set();
  // 전부 같은 값이면 우열이 없으므로 아무것도 표시하지 않는다
  if (Math.min(...nums) === Math.max(...nums)) return new Set();
  const target = better === 'low' ? Math.min(...nums) : Math.max(...nums);
  const set = new Set();
  values.forEach((v, i) => {
    if (v === target) set.add(i);
  });
  return set;
}

function openCompare() {
  const games = state.compare.map((id) => state.data.games.find((g) => g.id === id)).filter(Boolean);
  const view = $('#compareView');
  if (games.length < 2) {
    toast('비교하려면 2개 이상 담아주세요');
    view.hidden = true;
    return;
  }
  // 상세 패널은 비교 화면보다 위에 뜨므로(서재 위에 겹치기 위해) 여기서 닫는다
  $('#drawer').hidden = true;

  // 계열색은 CSS 토큰에서 읽는다. 라이트/다크 각각 dataviz 검증을 통과한 값이라
  // 테마가 바뀌면 그에 맞는 단계가 자동으로 적용된다.
  const css = getComputedStyle(document.documentElement);
  const colors = [1, 2, 3, 4].map((i) => css.getPropertyValue(`--series-${i}`).trim() || '#666');

  const close = el('button', { className: 'close', textContent: '×', title: '닫기' });
  close.onclick = () => (view.hidden = true);

  // 헤더: 게임 카드
  const head = el('div', { className: 'compare-head' });
  games.forEach((g, i) => {
    const card = el(
      'div',
      { className: 'compare-card' },
      el('div', { className: 'swatch', style: `background:${colors[i]}` }),
      g.image ? el('img', { src: g.image, alt: '', loading: 'lazy' }) : null,
      el('b', { textContent: g.kor ?? g.name ?? '' }),
      el('small', { textContent: `${g.rank}위 · ${g.year ?? ''}` })
    );
    head.append(card);
  });

  // 스펙 비교표
  const ROWS = [
    { label: '내 점수', get: (g) => g._score100, fmt: (v) => v?.toFixed(1), better: 'high' },
    { label: 'BGG 순위', get: (g) => g.rank, fmt: (v) => `${v}위`, better: 'low' },
    { label: 'BGG 평점', get: (g) => g.bayes, fmt: (v) => v?.toFixed(2), better: 'high' },
    { label: '유저 평점', get: (g) => g.average, fmt: (v) => v?.toFixed(2), better: 'high' },
    { label: '평점 차이', get: (g) => g.margin, fmt: (v) => v?.toFixed(2), better: 'high' },
    { label: '평가 수', get: (g) => g.votes, fmt: (v) => fmt(v), better: 'high' },
    { label: '난이도', get: (g) => g.weight, fmt: (v) => `${v?.toFixed(2)} / 5`, better: null },
    { label: '추천 인원', get: () => null, text: (g) => playersText(g) },
    { label: '전체 인원', get: () => null, text: (g) => `${g.minPlayers}–${g.maxPlayers}명` },
    {
      label: '플레이 시간',
      get: (g) => g.maxTime,
      fmt: (v) => `${v}분`,
      text: (g) => (g.minTime === g.maxTime ? `${g.maxTime}분` : `${g.minTime}–${g.maxTime}분`),
      better: 'low',
    },
    { label: '연령', get: (g) => g.minAge, fmt: (v) => `${v}세+`, better: 'low' },
    { label: '언어 의존', get: () => null, text: (g) => langDepText(g.langDep) },
    { label: '보유자 수', get: (g) => g.owned, fmt: (v) => fmt(v), better: 'high' },
    { label: '위시리스트', get: (g) => g.wishing, fmt: (v) => fmt(v), better: 'high' },
    {
      label: '30일 순위 변동',
      get: (g) => g.delta?.[30]?.rank,
      fmt: (v) => (v > 0 ? `▲ ${v}` : v < 0 ? `▼ ${Math.abs(v)}` : '–'),
      better: 'high',
    },
    {
      label: '1년 순위 변동',
      get: (g) => g.delta?.[365]?.rank,
      fmt: (v) => (v > 0 ? `▲ ${v}` : v < 0 ? `▼ ${Math.abs(v)}` : '–'),
      better: 'high',
    },
  ];

  const table = el('table', { className: 'compare-table' });
  const tb = el('tbody');
  for (const row of ROWS) {
    const values = games.map(row.get);
    const best = row.better ? bestIndexes(values, row.better) : new Set();
    const tr = el('tr', {}, el('th', { textContent: row.label }));
    games.forEach((g, i) => {
      const text = row.text ? row.text(g) : values[i] == null ? '–' : row.fmt(values[i]);
      tr.append(el('td', { className: best.has(i) ? 'best' : '', textContent: text }));
    });
    tb.append(tr);
  }
  table.append(tb);

  // 공통점과 차이점
  const mechSets = games.map((g) => new Set(g.mechanics ?? []));
  const shared = [...(mechSets[0] ?? [])].filter((m) => mechSets.every((s) => s.has(m)));
  const uniqueBlocks = games.map((g, i) => {
    const own = (g.mechanics ?? []).filter((m) => !mechSets.some((s, j) => j !== i && s.has(m)));
    return el(
      'div',
      { className: 'compare-unique' },
      el('div', { className: 'sub' }, el('span', { className: 'dot', style: `background:${colors[i]}` }), ` ${g.kor ?? g.name} 에만 있는 메커니즘`),
      own.length
        ? el('div', { className: 'taglist' }, ...own.map((m) => el('span', { textContent: term('mechanics', m).ko, title: termTitle('mechanics', m) })))
        : el('div', { className: 'sub', textContent: '없음' })
    );
  });

  view.replaceChildren(
    el('div', { className: 'compare-inner' },
      close,
      el('h2', { textContent: '게임 비교' }),
      head,
      el('div', { className: 'compare-scroll' }, table),
      el('h3', { textContent: '순위 추이 (최근 1년)' }),
      compareSpark(games, colors) ?? el('p', { className: 'sub', textContent: '비교할 순위 기록이 부족합니다.' }),
      el('h3', { textContent: '공통 메커니즘' }),
      shared.length
        ? el('div', { className: 'taglist' }, ...shared.map((m) => el('span', { textContent: term('mechanics', m).ko, title: termTitle('mechanics', m) })))
        : el('p', { className: 'sub', textContent: '겹치는 메커니즘이 없습니다.' }),
      ...uniqueBlocks
    )
  );
  view.hidden = false;
}

/** 카드 한 장. 표지를 크게 두고 핵심 수치 네 개만 얹는다. */
function renderCard(g) {
  const card = el('button', { className: 'game-card', type: 'button' });
  card.dataset.id = g.id;

  const stat = (label, value) =>
    el('span', {}, el('i', { textContent: label }), document.createTextNode(value));

  card.append(
    el(
      'div',
      { className: 'card-cover' },
      el('img', { src: g.image ?? g.thumb ?? '', alt: '', loading: 'lazy' }),
      el(
        'div',
        { className: 'card-badges' },
        // 점수는 지금 결과 집합 안에서만 계산된다. 서재처럼 결과 밖의 게임을
        // 그릴 때는 값이 없으므로 생략한다(0.0 으로 보이면 오해를 부른다).
        g._score100 != null ? scorePill(g._score100) : el('span', {}),
        el('span', {
          className: 'card-rank',
          textContent: g.rank ? `${g.rank}위` : '순위 없음',
          title: g.rank ? '' : 'BGG 평가가 30개 미만이라 순위가 매겨지지 않은 게임',
        })
      )
    ),
    el(
      'div',
      { className: 'card-body' },
      el(
        'div',
        { className: 'card-title' },
        g.kor ?? g.name ?? '',
        g.kr
          ? el('span', {
              className: 'kr-badge',
              textContent: '정발',
              title: g.krPub ? `국내 발매: ${g.krPub}` : '한글 발매명이 BGG에 등록돼 있음',
            })
          : null
      ),
      el('div', {
        className: 'card-sub',
        textContent: `${g.kor && g.name !== g.kor ? g.name + ' · ' : ''}${g.year ?? ''}`,
      }),
      el(
        'div',
        { className: 'card-stats' },
        stat('평점', g.bayes != null ? g.bayes.toFixed(2) : '–'),
        stat('난이도', g.weight != null ? g.weight.toFixed(1) : '–'),
        stat('인원', playersText(g)),
        stat('시간', g.maxTime ? `${g.maxTime}분` : '–')
      )
    )
  );

  card.onclick = () => openDrawer(g);
  return card;
}

function renderMore() {
  if (state.viewMode === 'cards') {
    const box = $('#cards');
    const slice = state.view.slice(state.rendered, state.rendered + CHUNK);
    const frag = document.createDocumentFragment();
    for (const g of slice) frag.append(renderCard(g));
    box.append(frag);
    state.rendered += slice.length;
    renderShownCount();
    return;
  }

  const tbody = $('#tbody');
  const slice = state.view.slice(state.rendered, state.rendered + CHUNK);
  const frag = document.createDocumentFragment();

  slice.forEach((g) => {
    const tr = el('tr');
    tr.dataset.id = g.id;
    tr.append(...visibleColumns().map((c) => CELL[c.key](g)));
    tr.onclick = () => openDrawer(g);
    frag.append(tr);
  });

  tbody.append(frag);
  state.rendered += slice.length;
  renderShownCount();
}

/*
 * 열 하나를 그리는 함수들. COLUMNS 의 key 와 짝을 이룬다.
 * 머리글과 본문이 같은 목록(visibleColumns)을 돌게 해서, 열을 켜고 끌 때
 * 둘이 어긋나는 일이 없도록 한다.
 */
const CELL = {
  score: (g) => el('td', {}, scorePill(g._score100)),
  rank: (g) =>
    el('td', {
      // g.rank 가 null 이면 `null <= 3` 이 참이 되어 메달 색이 붙는다. 먼저 거른다.
      className: `rank-cell${g.rank != null && g.rank <= 3 ? ` m${g.rank}` : ''}`,
      textContent: g.rank ?? '–',
      title: g.rank == null ? 'BGG 순위가 아직 없는 게임 (평가 30개 미만)' : '',
    }),
  name: (g) =>
    el(
      'td',
      { className: 'left' },
      el(
        'div',
        { className: 'title-cell' },
        el('img', { src: g.thumb ?? '', alt: '', loading: 'lazy' }),
        el(
          'div',
          { className: 'title-main' },
          el(
            'b',
            {},
            g.kor ?? g.name ?? '',
            g.kr
              ? el('span', {
                  className: 'kr-badge',
                  textContent: '정발',
                  title: g.krPub ? `국내 발매: ${g.krPub}` : '한글 발매명이 BGG에 등록돼 있음',
                })
              : null
          ),
          el('small', { textContent: g.kor ? g.name : g.desc ?? '' })
        ),
        el(
          'span',
          { className: 'row-actions' },
          // 표시 종류는 FLAG_KINDS 한 곳에서 정한다(상세 패널의 버튼과 같은 목록)
          ...FLAG_KINDS.map((k) => flagButton(g, k.type, k.glyph, k.label)),
          compareButton(g)
        )
      )
    ),
  mine: (g) => {
    const r = noteOf(g.id)?.rating;
    return el('td', {}, r == null ? '–' : el('span', { className: 'my-rating', textContent: r.toFixed(1) }));
  },
  plays: (g) => {
    const n = playCount(g.id);
    const since = daysSince(lastPlayed(g.id));
    return el('td', {
      textContent: n || '–',
      title: since == null ? '' : since === 0 ? '오늘 플레이' : `마지막 플레이 ${since}일 전`,
    });
  },
  cpp: (g) => {
    const v = costPerPlay(g.id);
    return el('td', { textContent: v == null ? '–' : `${fmt(v)}원` });
  },
  year: (g) => el('td', { textContent: g.year ?? '–' }),
  players: (g) => el('td', { textContent: playersText(g) }),
  weight: (g) => weightCell(g.weight),
  time: (g) =>
    el('td', {
      textContent: g.maxTime ? (g.minTime === g.maxTime ? `${g.maxTime}` : `${g.minTime}–${g.maxTime}`) : '–',
    }),
  bayes: (g) => el('td', { textContent: g.bayes != null ? g.bayes.toFixed(2) : '–' }),
  average: (g) => el('td', { textContent: g.average != null ? g.average.toFixed(2) : '–' }),
  margin: (g) => el('td', { textContent: g.margin != null ? g.margin.toFixed(2) : '–' }),
  votes: (g) => el('td', { textContent: fmt(g.votes) }),
  d30: (g) => deltaCell(g.delta?.[30]?.rank),
  dvotes: (g) => deltaCell(g.delta?.[30]?.votes),
};

function renderHead() {
  const row = $('#headRow');
  row.replaceChildren(
    ...visibleColumns().map((c) => {
      const th = el('th', {
        textContent: c.label + (state.sort.key === c.key ? (state.sort.dir < 0 ? ' ▼' : ' ▲') : ''),
        className: `${c.left ? 'left ' : ''}${state.sort.key === c.key ? 'sorted' : ''}`,
      });
      th.onclick = () => {
        if (state.sort.key === c.key) state.sort.dir *= -1;
        else state.sort = { key: c.key, dir: c.key === 'name' ? 1 : -1 };
        renderHead();
        recompute();
      };
      return th;
    })
  );
}

/* ── 당근 열기 ────────────────────────────────────────────
 *
 * https 주소만 걸어두면 앱이 깔려 있어도 웹으로 열린다(실제로 그랬다).
 * 앱 연결(App Links / Universal Links)은 조건이 까다롭다 — 특히
 * target="_blank" 로 새 탭에 여는 경우 전환이 끊긴다.
 *
 * 안드로이드는 확실한 방법이 있다. intent:// 주소로 패키지를 직접 지정하면
 * 앱이 열리고, 없으면 browser_fallback_url 로 웹이 열린다.
 * 패키지명 com.towneers.www 는 당근이 공개한 assetlinks.json 에서 확인한 값이다.
 *
 * iOS 는 이런 표준 장치가 없어 앱 고유 스킴이 필요한데, 그 값은 공개된 곳에서
 * 확인하지 못했다. config.js 의 DAANGN_IOS_SCHEME 에 넣으면 그때부터 쓰인다.
 * 비어 있으면 지금처럼 웹으로 연다.
 */
/**
 * 글자를 클립보드에 넣는다.
 *
 * navigator.clipboard 는 https 가 아니거나 권한이 없으면 거부한다.
 * 그때를 위해 화면 밖에 임시 입력칸을 만들어 옛 방식으로 한 번 더 시도한다.
 */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* 아래 예비 수단으로 넘어간다 */
  }
  try {
    const ta = el('textarea', { value: text, readOnly: true });
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

const isAndroid = () => /Android/i.test(navigator.userAgent);
const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobile = () => isAndroid() || isIOS();

/**
 * 바깥 사이트 검색 버튼 하나를 만든다.
 *
 * 주소는 config.js 의 LINKS 에서 온다. 휴대폰용 주소가 따로 있으면 그것을 쓴다
 * (PC 주소가 모바일에서 다른 주소로 넘어가며 검색어가 사라지는 경우가 있다).
 * 안드로이드에서 앱을 열어야 하는 곳은 intent:// 로 패키지를 직접 지정한다.
 */
/**
 * 바깥 사이트에 넘길 검색어를 다듬는다.
 *
 * 우리 쪽 이름은 BGG 표기라 "팬데믹 레거시: 시즌 1" 처럼 콜론이 들어간다.
 * 중고 매물 제목이나 커뮤니티 글은 그렇게 안 쓰기 때문에 그대로 넣으면
 * 결과가 거의 안 나온다. 구분기호만 공백으로 풀어 준다.
 */
const searchTerm = (name) =>
  String(name ?? '')
    .replace(/[:：·–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function externalLink(key, name) {
  const conf = CONFIG.LINKS?.[key];
  if (!conf?.url) return null;

  const q = searchTerm(name);
  const fill = (tpl) => tpl.replace('{q}', encodeURIComponent(q));
  const web = fill(isMobile() && conf.mobile ? conf.mobile : conf.url);
  const a = el('a', { className: 'ghost-btn', textContent: `${conf.label} ↗`, rel: 'noopener' });

  /*
   * 앱이 검색 주소를 받아주지 않는 곳(당근)에서 쓰는 차선책.
   *
   * 실제로 재보니 당근 앱은 /articles/... 같은 개별 글 주소만 앱으로 받고,
   * 검색·첫 화면 주소는 그냥 주소든 intent:// 든 전부 웹으로 떨어졌다
   * (assets/deeplink-test.html 로 여섯 가지를 나란히 확인). 앱 고유 스킴은
   * 공개돼 있지 않다. 그래서 웹 링크만으로 앱 검색까지 가는 길은 없다.
   *
   * 대신 이름을 복사해 두면 앱에서 붙여넣기만 하면 되므로, 폰 자판으로 긴
   * 이름을 다시 치는 수고는 없앤다. intent:// 보다 앞에 둔다 — 어차피 앱이
   * 안 받아 웹으로 떨어질 링크라면 복사라도 해 주는 편이 낫다.
   */
  if (isMobile() && conf.copyName) {
    /*
     * 앱의 검색 화면으로는 갈 수 없는 곳(당근)에서 쓰는 방식.
     *
     * 이름을 복사한 뒤 앱 쪽으로 넘긴다. 검색어까지 들고 갈 수는 없으므로
     * 앱에서 붙여넣게 된다. 그래도 폰 자판으로 긴 이름을 다시 치는 일은 없다.
     *
     * androidOpen 이 있으면 그리로(플레이스토어의 당근 페이지 → "열기"),
     * 없으면 복사만 하고 화면을 옮기지 않는다.
     */
    const goTo = isAndroid() && conf.androidOpen ? conf.androidOpen : null;
    a.textContent = goTo ? `${conf.label} (이름 복사 후 앱)` : `${conf.label}용 이름 복사`;
    a.href = web; // 길게 눌러 "새 탭으로 열기" 같은 기본 동작은 살려 둔다
    a.onclick = async (e) => {
      e.preventDefault();
      const copied = await copyText(q);
      if (goTo) {
        // 복사가 끝난 뒤에 넘긴다. 먼저 넘기면 클립보드에 아무것도 안 남는다.
        toast(copied ? `「${q}」 복사됨 · 앱에서 붙여넣으세요` : `복사 실패 · ${q}`);
        location.href = goTo;
        return;
      }
      toast(copied ? `「${q}」 복사됨 · 당근 앱에서 붙여넣으세요` : `복사하지 못했습니다 · ${q}`, {
        label: '웹으로 열기',
        action: () => (location.href = web),
      });
    };
    return a;
  }

  // 안드로이드에서 앱이 그 주소를 받아주는 곳: intent:// 로 앱을 열고,
  // 못 받으면 browser_fallback_url 로 웹이 열린다.
  if (isAndroid() && conf.androidPackage) {
    a.href =
      `intent://${web.replace(/^https?:\/\//, '')}#Intent;scheme=https;` +
      `package=${conf.androidPackage};S.browser_fallback_url=${encodeURIComponent(web)};end`;
    return a; // 새 탭으로 열면 앱 전환이 끊기므로 target 을 두지 않는다
  }

  if (isIOS() && conf.iosScheme) {
    a.href = fill(conf.iosScheme);
    // 앱이 없으면 아무 일도 안 일어난다. 잠시 뒤 웹으로 넘겨준다.
    a.onclick = () => {
      const t = setTimeout(() => (location.href = web), 1200);
      addEventListener('pagehide', () => clearTimeout(t), { once: true });
    };
    return a;
  }

  a.href = web;
  // 휴대폰에서는 새 탭이 오히려 불편하다(뒤로가기로 못 돌아옴)
  if (!isMobile()) a.target = '_blank';
  return a;
}

/* ── 상세 서랍 ────────────────────────────────────────── */
const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

/** 'YYYY-MM-DD' → '2024년 8월' */
function ymLabel(date) {
  const [y, m] = date.split('-');
  return `${y}년 ${Number(m)}월`;
}

/** hist 배열과 날짜를 짝지어 값이 있는 점만 남긴다 */
function historyPoints(g, dates) {
  const hist = g.hist ?? [];
  return dates
    .map((date, i) => ({ i, date, rank: hist[i] }))
    .filter((p) => p.rank != null && p.rank > 0);
}

/**
 * 순위를 세로 좌표로 바꾸는 함수를 만든다.
 *
 * 로그 척도를 쓴다. 순위는 1위와 5위의 차이가 3000위와 3004위의 차이보다
 * 훨씬 크기 때문이다. 신작이 16000위에서 시작하면 선형 척도에서는 상위권
 * 구간이 한 줄로 뭉개져 아무것도 읽을 수 없다.
 * 범위가 좁을 때는 선형과 거의 같게 나오므로 손해가 없다.
 */
function rankScale(lo, hi, top, bottom) {
  const a = Math.log10(Math.max(1, lo));
  const b = Math.log10(Math.max(1, hi));
  const span = b - a || 1;
  return (rank) => top + ((Math.log10(Math.max(1, rank)) - a) / span) * (bottom - top);
}

/**
 * 5년 순위 추이 그래프.
 * 점에 마우스를 올리면 그 시점의 순위를 보여준다.
 */
function rankChart(g) {
  const dates = state.data.histDates ?? [];
  const pts = historyPoints(g, dates);
  if (pts.length < 2) return null;

  const W = 700;
  const H = 170;
  const PAD = { l: 46, r: 14, t: 14, b: 26 };
  const ranks = pts.map((p) => p.rank);
  const lo = Math.min(...ranks);
  const hi = Math.max(...ranks);

  const px = (i) => PAD.l + (i / (dates.length - 1)) * (W - PAD.l - PAD.r);
  const py = rankScale(lo, hi, PAD.t, H - PAD.b); // 낮은 순위가 위

  const wrap = el('div', { className: 'chart-wrap' });
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'rank-chart' });

  // 위아래 기준선과 눈금
  for (const [rank, anchor] of [
    [lo, 'top'],
    [hi, 'bottom'],
  ]) {
    const y = py(rank);
    svg.append(
      svgEl('line', { x1: PAD.l, y1: y, x2: W - PAD.r, y2: y, class: 'chart-grid' }),
      Object.assign(svgEl('text', { x: PAD.l - 7, y: y + 3, class: 'chart-tick', 'text-anchor': 'end' }), {
        textContent: `${rank}위`,
      })
    );
    void anchor;
  }

  // 연도 눈금 (1월이 들어 있는 표본에만)
  let lastYear = '';
  for (const p of pts) {
    const year = p.date.slice(0, 4);
    if (year !== lastYear) {
      lastYear = year;
      svg.append(
        Object.assign(
          svgEl('text', { x: px(p.i), y: H - 8, class: 'chart-tick', 'text-anchor': 'middle' }),
          { textContent: year }
        )
      );
    }
  }

  svg.append(
    svgEl('path', {
      d: pts.map((p, k) => `${k ? 'L' : 'M'}${px(p.i).toFixed(1)},${py(p.rank).toFixed(1)}`).join(' '),
      class: 'chart-line',
    })
  );

  for (const p of pts) {
    svg.append(svgEl('circle', { cx: px(p.i).toFixed(1), cy: py(p.rank).toFixed(1), r: 3.5, class: 'chart-dot' }));
  }

  // 마우스를 따라다니는 세로선과 강조점
  const cross = svgEl('line', { y1: PAD.t, y2: H - PAD.b, class: 'chart-cross', visibility: 'hidden' });
  const focus = svgEl('circle', { r: 5.5, class: 'chart-focus', visibility: 'hidden' });
  svg.append(cross, focus);

  const tip = el('div', { className: 'chart-tip', hidden: true });
  wrap.append(svg, tip);

  const show = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * W;
    // x가 가장 가까운 표본을 고른다
    let best = pts[0];
    for (const p of pts) {
      if (Math.abs(px(p.i) - x) < Math.abs(px(best.i) - x)) best = p;
    }
    const cx = px(best.i);
    const cy = py(best.rank);
    cross.setAttribute('x1', cx);
    cross.setAttribute('x2', cx);
    cross.setAttribute('visibility', 'visible');
    focus.setAttribute('cx', cx);
    focus.setAttribute('cy', cy);
    focus.setAttribute('visibility', 'visible');

    tip.textContent = `${ymLabel(best.date)} · ${best.rank}위`;
    tip.hidden = false;
    // 말풍선이 그래프 밖으로 나가지 않게 붙잡는다
    const ratio = rect.width / W;
    const left = Math.max(4, Math.min(cx * ratio - tip.offsetWidth / 2, rect.width - tip.offsetWidth - 4));
    tip.style.left = `${left}px`;
    tip.style.top = `${Math.max(0, cy * ratio - 34)}px`;
  };

  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    focus.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };

  svg.addEventListener('pointermove', (e) => show(e.clientX));
  svg.addEventListener('pointerleave', hide);
  // 손가락으로도 짚어볼 수 있게
  svg.addEventListener('pointerdown', (e) => show(e.clientX));

  return wrap;
}

/* ── BGG 리뷰 ─────────────────────────────────────────────
 * 클릭했을 때만 불러온다. 표에 3000개를 미리 담아두지 않는 이유는
 * 남의 사이트 글을 통째로 복사해 두지 않기 위해서다. 화면에는 앞부분만
 * 보여주고, 전체는 원문 링크로 넘긴다. */
const REVIEW_COUNT = 10;
const REVIEW_MIN_LEN = 80;
/** 워커의 TRANSLATE_MAX 와 같은 값. 번역이 잘렸는지 화면에서 알려주는 데 쓴다. */
const TRANSLATE_LIMIT = 2000;
const reviewCache = new Map();
/** 번역 결과는 원문을 키로 기억해 둔다. 같은 리뷰를 다시 열어도 재요청하지 않는다. */
const translationCache = new Map();

const wantsKorean = () => localStorage.getItem('lz.translate') !== 'off';

/** 리뷰 본문을 번역문/원문 사이로 바꾸고, 접힘 여부를 다시 판정한다 */
function paintReviewBodies(box, translated) {
  for (const article of box.querySelectorAll('.review')) {
    const body = article.querySelector('.review-body');
    const ko = article.dataset.ko;
    const en = article.dataset.en;
    const useKo = translated && ko;
    body.textContent = useKo ? ko : en;
    article.classList.toggle('is-translated', Boolean(useKo));
    updateReviewClamp(article);
  }
}

/**
 * 접힌 상태에서 넘치는 글에만 '더 보기'를 보여준다.
 * 번역문과 원문은 길이가 달라서, 전환할 때마다 다시 재어야 한다.
 */
function updateReviewClamp(article) {
  const body = article.querySelector('.review-body');
  const more = article.querySelector('.review-more');
  if (!more) return;

  const expanded = article.classList.contains('expanded');
  if (expanded) {
    more.hidden = false;
    more.textContent = '접기';
    article.classList.remove('is-clamped');
  } else {
    // 접힌 높이보다 실제 내용이 길면 넘친다
    const overflows = body.scrollHeight - body.clientHeight > 4;
    more.hidden = !overflows;
    more.textContent = '더 보기';
    // 흐림 처리와 버튼은 항상 같이 간다. 흐린데 버튼이 없으면 막힌 것처럼 보인다.
    article.classList.toggle('is-clamped', overflows);
  }

  // 번역은 앞부분까지만 한다. 펼쳤는데도 원문보다 짧으면 그 사실을 알려준다.
  const note = article.querySelector('.review-note');
  if (note) {
    const cut =
      article.classList.contains('is-translated') && article.dataset.en.length > TRANSLATE_LIMIT;
    note.hidden = !(expanded && cut);
  }
}

async function translateReviews(box, texts) {
  const need = texts.filter((t) => !translationCache.has(t));
  if (need.length) {
    const res = await fetch(`${CONFIG.LIVE_PROXY}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: need }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { translated } = await res.json();
    need.forEach((t, i) => translationCache.set(t, translated?.[i] ?? ''));
  }
  return texts.map((t) => translationCache.get(t) ?? '');
}

async function loadReviews(g, box) {
  if (!CONFIG.LIVE_PROXY) return;

  box.replaceChildren(el('p', { className: 'sub', textContent: '리뷰를 불러오는 중…' }));
  try {
    let items = reviewCache.get(g.id);
    if (!items) {
      const res = await fetch(`${CONFIG.LIVE_PROXY}/comments?objectid=${g.id}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      items = (json.items ?? [])
        .map((i) => ({
          user: i.user?.username ?? '(알 수 없음)',
          country: i.user?.country ?? '',
          rating: Number(i.rating),
          text: (i.textfield?.comment?.value ?? '').trim(),
        }))
        .filter((r) => r.text);
      reviewCache.set(g.id, items);
    }

    // "충실한 것"의 기준. 길이순으로만 뽑으면 초장문만 올라와 전부 잘린 채로 보인다.
    // 200~1200자 구간을 가장 높게 치고, 그보다 긴 글은 점수를 조금씩 깎는다.
    const score = (r) => {
      const n = r.text.length;
      if (n < REVIEW_MIN_LEN) return -1;
      return n <= 1200 ? n : 1200 - (n - 1200) * 0.15;
    };
    const picked = items
      .filter((r) => r.text.length >= REVIEW_MIN_LEN)
      .sort((a, b) => score(b) - score(a))
      .slice(0, REVIEW_COUNT);

    const list = picked.length ? picked : items.slice(0, REVIEW_COUNT);

    if (!list.length) {
      box.replaceChildren(el('p', { className: 'sub', textContent: '등록된 리뷰가 없습니다.' }));
      return;
    }

    const status = el('p', {
      className: 'sub',
      textContent: `평가 ${items.length}개 중 내용이 있는 ${list.length}개 · BGG 이용자가 쓴 글입니다`,
    });

    const toggle = el('button', { className: 'link-btn', type: 'button' });
    const articles = list.map((r) => {
      const a = el(
        'article',
        { className: 'review' },
        el(
          'div',
          { className: 'review-head' },
          el('span', {
            className: `review-score ${r.rating >= 8 ? 'high' : r.rating >= 6 ? 'mid' : 'low'}`,
            textContent: Number.isFinite(r.rating) ? r.rating.toFixed(1) : '–',
          }),
          el('span', { className: 'review-user', textContent: r.user }),
          r.country ? el('span', { className: 'review-country', textContent: r.country }) : null
        ),
        el('p', { className: 'review-body', textContent: r.text })
      );
      a.dataset.en = r.text;

      const more = el('button', { className: 'review-more', type: 'button', hidden: true });
      more.onclick = () => {
        a.classList.toggle('expanded');
        updateReviewClamp(a);
      };
      const note = el('p', {
        className: 'review-note',
        hidden: true,
        textContent: `번역은 앞 ${TRANSLATE_LIMIT.toLocaleString('ko-KR')}자까지입니다. 나머지는 '원문 보기'나 BGG에서 확인하세요.`,
      });
      a.append(more, note);
      return a;
    });

    box.replaceChildren(
      el('div', { className: 'review-bar' }, status, toggle),
      ...articles,
      el('a', {
        className: 'ghost-btn',
        href: `https://boardgamegeek.com/boardgame/${g.id}/ratings?rated=1&comment=1`,
        target: '_blank',
        rel: 'noopener',
        textContent: 'BGG에서 전체 리뷰 보기 ↗',
      })
    );

    let showKo = wantsKorean();
    let busy = false;

    const paintToggle = () => {
      toggle.textContent = showKo ? '원문 보기' : '한국어로 보기';
      toggle.disabled = busy;
    };

    const ensureTranslation = async () => {
      if (articles.every((a) => a.dataset.ko)) return true;
      busy = true;
      status.textContent = '한국어로 옮기는 중…';
      paintToggle();
      try {
        const ko = await translateReviews(box, articles.map((a) => a.dataset.en));
        articles.forEach((a, i) => {
          if (ko[i]) a.dataset.ko = ko[i];
        });
        return true;
      } catch {
        status.textContent = '번역에 실패했습니다. 원문을 표시합니다.';
        return false;
      } finally {
        busy = false;
      }
    };

    const render = async () => {
      if (showKo) {
        const ok = await ensureTranslation();
        if (!ok) showKo = false;
        else {
          status.textContent =
            `평가 ${items.length}개 중 내용이 있는 ${list.length}개 · 기계 번역이라 어색할 수 있습니다`;
        }
      } else {
        status.textContent = `평가 ${items.length}개 중 내용이 있는 ${list.length}개 · BGG 이용자가 쓴 글입니다`;
      }
      paintReviewBodies(box, showKo);
      paintToggle();
      // 웹폰트가 늦게 실리면 줄 높이가 달라진다. 폰트가 준비된 뒤 한 번 더 잰다.
      document.fonts?.ready.then(() => {
        box.querySelectorAll('.review').forEach(updateReviewClamp);
      });
    };

    toggle.onclick = () => {
      if (busy) return;
      showKo = !showKo;
      localStorage.setItem('lz.translate', showKo ? 'on' : 'off');
      render();
    };

    paintToggle();
    render();
  } catch {
    box.replaceChildren(
      el('p', { className: 'sub', textContent: '리뷰를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' })
    );
  }
}

/* ── 서랍 폭 조절 ─────────────────────────────────────────
 * 왼쪽 모서리를 잡아끌어 넓힐 수 있다. 리뷰처럼 긴 글은 좁은 패널에서
 * 읽기 나쁘기 때문이다. 정한 폭은 기억하고, 더블클릭하면 기본으로 돌아간다. */
const DRAWER_MIN = 340;
const DRAWER_DEFAULT = 450;
const drawerMax = () => Math.min(window.innerWidth - 80, 1100);

function setDrawerWidth(px, save = true) {
  const w = Math.round(Math.max(DRAWER_MIN, Math.min(px, drawerMax())));
  document.documentElement.style.setProperty('--drawer-w', `${w}px`);
  if (save) localStorage.setItem('lz.drawerWidth', String(w));
}

function initDrawerResize() {
  const saved = Number(localStorage.getItem('lz.drawerWidth'));
  setDrawerWidth(Number.isFinite(saved) && saved > 0 ? saved : DRAWER_DEFAULT, false);

  // 창을 줄였을 때 서랍이 화면 밖으로 나가지 않게 한다
  addEventListener('resize', () => {
    const cur = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--drawer-w'), 10);
    if (Number.isFinite(cur)) setDrawerWidth(cur, false);
  });
}

function drawerResizer() {
  const handle = el('div', {
    className: 'drawer-resizer',
    title: '좌우로 끌어 폭 조절 (더블클릭하면 기본값)',
  });

  handle.onpointerdown = (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');

    const move = (ev) => setDrawerWidth(window.innerWidth - ev.clientX, false);
    const up = (ev) => {
      handle.releasePointerCapture(ev.pointerId);
      document.body.classList.remove('resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      setDrawerWidth(window.innerWidth - ev.clientX); // 여기서만 저장한다
      // 폭이 바뀌면 줄 수가 달라지므로 '더 보기' 표시를 다시 판정한다
      document.querySelectorAll('#drawer .review').forEach(updateReviewClamp);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  };

  handle.ondblclick = () => {
    setDrawerWidth(DRAWER_DEFAULT);
    document.querySelectorAll('#drawer .review').forEach(updateReviewClamp);
  };

  return handle;
}

function openDrawer(g) {
  const d = $('#drawer');
  d.hidden = false;
  // 표의 행과 카드 양쪽 모두 열린 항목을 표시한다
  const clearOpen = () =>
    document.querySelectorAll('#tableWrap .open').forEach((r) => r.classList.remove('open'));
  clearOpen();
  document.querySelector(`#tableWrap [data-id="${g.id}"]`)?.classList.add('open');

  const close = el('button', { className: 'close', textContent: '×', title: '닫기' });
  close.onclick = () => {
    d.hidden = true;
    clearOpen();
  };

  const kv = el('dl', { className: 'kv' });
  const add = (k, v) => kv.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
  add('BGG 순위', `${g.rank}위`);
  add('점수', `${g._score100.toFixed(1)} / 100`);
  add('평점', `${g.bayes?.toFixed(2) ?? '–'} (유저 ${g.average?.toFixed(2) ?? '–'})`);
  add('평가 수', fmt(g.votes));
  add('난이도', `${g.weight?.toFixed(2) ?? '–'} / 5 (${fmt(g.weightVotes)}표)`);
  add('인원', `${g.minPlayers}–${g.maxPlayers}명 · 추천 ${playersText(g)}`);
  add('시간', g.maxTime ? `${g.minTime}–${g.maxTime}분` : '–');
  add('연령', g.minAge ? `${g.minAge}세+` : '–');
  add('언어 의존', langDepText(g.langDep));
  add('국내 정발', g.krPub ? `있음 · ${g.krPub}` : g.kr ? '있음 (한글 발매명 등록)' : '확인 안 됨');
  add('보유 / 위시', `${fmt(g.owned)} / ${fmt(g.wishing)}`);
  for (const off of [7, 30, 365]) {
    const dd = g.delta?.[off];
    if (dd?.rank != null) {
      add(`${off}일 변동`, `${dd.rank > 0 ? '▲' : dd.rank < 0 ? '▼' : '–'} ${Math.abs(dd.rank)}위 (평가 ${dd.votes > 0 ? '+' : ''}${fmt(dd.votes)})`);
    }
  }

  // kind 를 주면 한글 이름으로 바꾸고 설명을 툴팁에 단다(디자이너 같은 고유명사는 그대로).
  const tags = (title, arr, kind = null) =>
    arr?.length
      ? el(
          'div',
          {},
          el('div', { className: 'sub', style: 'margin-top:10px' }, title),
          el(
            'div',
            { className: 'taglist' },
            ...arr.map((t) =>
              el('span', {
                textContent: kind ? term(kind, t).ko : t,
                title: kind ? termTitle(kind, t) : '',
              })
            )
          )
        )
      : null;

  const actions = el('div', { className: 'drawer-actions' });
  actions.append(
    el('a', {
      className: 'ghost-btn',
      href: `https://boardgamegeek.com${g.href ?? `/boardgame/${g.id}`}`,
      target: '_blank',
      rel: 'noopener',
      textContent: 'BGG에서 보기 ↗',
    }),
    // 국내 사이트이므로 한글명이 있으면 그쪽으로 찾는 편이 잘 걸린다.
    // 주소는 전부 config.js 의 LINKS 에서 온다. 설정에 없으면 버튼을 만들지 않는다.
    ...['boardlife', 'bumagall', 'daangn']
      .map((k) => externalLink(k, g.kor ?? g.name ?? ''))
      .filter(Boolean)
  );

  const liveBox = el('div', { className: 'sub', style: 'margin-top:8px' });
  if (CONFIG.LIVE_PROXY) {
    const btn = el('button', { className: 'ghost-btn', textContent: '실시간 새로고침' });
    btn.onclick = async () => {
      btn.textContent = '조회 중…';
      try {
        const res = await fetch(`${CONFIG.LIVE_PROXY}/dynamicinfo?objectid=${g.id}`);
        const j = await res.json();
        const s = j.item?.stats ?? {};
        const rank = (j.item?.rankinfo ?? []).find((r) => r.rankobjectid === 1)?.rank;
        liveBox.textContent = `지금 이 순간: ${rank}위 · 평점 ${Number(s.baverage).toFixed(2)} · 평가 ${Number(s.usersrated).toLocaleString('ko-KR')}개`;
        btn.textContent = '실시간 새로고침';
      } catch {
        liveBox.textContent = '실시간 조회 실패 (프록시 주소를 확인하세요)';
        btn.textContent = '다시 시도';
      }
    };
    actions.append(btn);
  }

  const reviewBox = el('div', { className: 'reviews' });
  const reviewSection = CONFIG.LIVE_PROXY
    ? el(
        'section',
        { className: 'review-section' },
        el('h4', { textContent: 'BGG 리뷰' }),
        reviewBox
      )
    : null;

  setChildren(
    d,
    drawerResizer(),
    close,
    el('h3', { textContent: g.kor ?? g.name ?? '' }),
    el('div', { className: 'sub', textContent: `${g.kor ? g.name + ' · ' : ''}${g.year ?? ''}` }),
    g.image ? el('img', { className: 'cover', src: g.image, alt: '', loading: 'lazy' }) : null,
    g.desc ? el('p', { className: 'sub', textContent: g.desc }) : null,
    drawerFlags(g),
    drawerPlan(g),
    actions,
    liveBox,
    kv,
    el('div', { className: 'sub', style: 'margin-top:14px' }, '순위 추이 (최근 5년)'),
    rankChart(g) ?? el('p', { className: 'sub', textContent: '순위 기록이 부족합니다.' }),
    noteSection(g),
    tags('메커니즘', g.mechanics, 'mechanics'),
    tags('카테고리', g.categories, 'categories'),
    tags('디자이너', g.designers),
    g.subranks?.length
      ? el(
          'div',
          {},
          el('div', { className: 'sub', style: 'margin-top:10px' }, '분야별 순위'),
          el('div', { className: 'taglist' }, ...g.subranks.map((s) => el('span', { textContent: `${s.name} ${s.rank}위` })))
        )
      : null,
    reviewSection,
    (() => {
      // 내용이 길어 한참 내려온 뒤에도 바로 닫을 수 있게
      const b = el('button', { className: 'drawer-close-bottom', textContent: '닫기' });
      b.onclick = () => {
        d.hidden = true;
        clearOpen();
      };
      return b;
    })()
  );

  if (CONFIG.LIVE_PROXY) loadReviews(g, reviewBox);
}

/**
 * 상세 패널에서 바로 수업 계획에 담는 줄.
 *
 * 게임을 살펴보다가 "이건 5월에 쓰면 되겠다" 싶을 때 화면을 옮기지 않고
 * 담을 수 있어야 한다. 이미 담긴 달은 눌러서 뺀다.
 */
function drawerPlan(g) {
  const box = el('div', { className: 'drawer-plan' });

  const paint = () => {
    const inMonths = planMonthsOf(g.id);
    setChildren(
      box,
      el('span', { className: 'drawer-plan-label', textContent: '수업 계획' }),
      el(
        'div',
        { className: 'drawer-plan-months' },
        ...SCHOOL_MONTHS.map((m) => {
          const on = inMonths.includes(m);
          const b = el('button', {
            className: `plan-month-btn${on ? ' on' : ''}`,
            textContent: `${m}월`,
            title: on ? `${m}월에서 빼기` : `${m}월에 담기`,
          });
          b.onclick = () => {
            if (on) removeFromPlan(m, g.id);
            else addToPlan(m, g.id);
            paint();
            if (!$('#planView').hidden) openPlan();
          };
          return b;
        })
      )
    );
  };

  paint();
  return box;
}

/* ── 내 기록 편집 ─────────────────────────────────────── */

/**
 * 서재가 열려 있으면 다시 그린다.
 *
 * 서재 위에 상세 패널을 겹쳐 띄우므로, 거기서 표시나 기록을 바꾸면 뒤에 있는
 * 서재의 목록·통계가 옛것이 된다. 패널을 닫았을 때 바로 맞게 보이도록 갱신한다.
 */
function refreshShelfIfOpen() {
  if (!$('#shelfView').hidden) openShelf();
}

/**
 * 수업 계획이 열려 있으면 다시 그린다.
 *
 * 계획의 판단(몇 개 부족한가, 보유 중인가)은 내 기록과 표시에서 나온다.
 * 상세 패널을 겹쳐 띄운 채 수량이나 보유 표시를 고치면 뒤의 계획이 옛 값을
 * 들고 있게 되므로 함께 갱신한다.
 */
function refreshPlanIfOpen() {
  if (!$('#planView').hidden) openPlan();
}

/** 표시 종류. 표의 작은 아이콘 버튼과 상세 패널의 큰 버튼이 같은 목록을 쓴다. */
const FLAG_KINDS = [
  { type: 'want', glyph: '★', label: '관심' },
  { type: 'own', glyph: '●', label: '보유' },
  // 해봤지만 갖고 있지는 않은 게임. 남의 것으로 하거나 모임에서 해본 경우다.
  { type: 'tried', glyph: '◆', label: '체험' },
  { type: 'gone', glyph: '○', label: '방출' },
  { type: 'skip', glyph: '✕', label: '제외' },
];

/**
 * 상세 패널 위쪽의 표시 버튼 줄.
 *
 * 표의 행에도 같은 버튼이 있지만 아이콘만 있어 뜻이 바로 읽히지 않고, 상세를
 * 열어 기록을 적다가 표시까지 바꾸려면 패널을 닫아야 했다. 여기서 바로 누른다.
 */
function drawerFlags(g) {
  const box = el('div', { className: 'drawer-flags' });

  const paint = () => {
    setChildren(
      box,
      ...FLAG_KINDS.map(({ type, glyph, label }) => {
        const on = state.flags[g.id] === type;
        const btn = el('button', {
          className: `drawer-flag${on ? ' on' : ''}`,
          textContent: `${glyph} ${label}`,
        });
        btn.dataset.flag = type;
        btn.setAttribute('aria-pressed', String(on));
        btn.onclick = () => {
          const prev = state.flags[g.id];
          if (state.flags[g.id] === type) delete state.flags[g.id];
          else state.flags[g.id] = type;
          saveFlags();
          paint();
          // 목록이 달라질 때만 전체를 다시 만든다(표의 표시 버튼과 같은 이유)
          if (flagAffectsList(prev, state.flags[g.id])) recompute({ keepPosition: true });
          else {
            repaintFlags(g.id);
            renderExcludedNote();
            renderPanelSummaries();
          }
          refreshShelfIfOpen();
          refreshPlanIfOpen();
        };
        return btn;
      })
    );
  };

  paint();
  return box;
}

const won = (v) => (v == null ? '–' : `${v.toLocaleString('ko-KR')}원`);
const today = () => new Date().toISOString().slice(0, 10);

/*
 * 구입처·판매처 후보.
 *
 * datalist 로 붙이므로 목록에서 고를 수도 있고 직접 적을 수도 있다.
 * select 로 만들면 여기 없는 곳을 적을 방법이 없어진다.
 */
const BUY_PLACES = [
  '보드게임 전문몰',
  '온라인 종합몰',
  '오프라인 매장',
  '중고 · 보드라이프',
  '중고 · 당근',
  '중고 · 번개장터',
  '중고 · 지인',
  '해외 직구',
  '펀딩 · 킥스타터',
  '무료 · 학교 예산',
  '무료 · 선물',
  '무료 · 나눔',
];

const SELL_PLACES = [
  '보드라이프',
  '당근',
  '번개장터',
  '중고나라',
  '지인 양도',
  '나눔 (무료)',
  '학교·기관 기증',
  '폐기',
];

/**
 * 직접 적어 넣은 구입처·판매처. 기본 목록에 이어 붙여 계속 고를 수 있게 남긴다.
 *   { buy: ['학교 도서관 예산', …], sell: [...] }
 */
const places = JSON.parse(localStorage.getItem('lz.places') ?? '{"buy":[],"sell":[]}');

function savePlaces() {
  localStorage.setItem('lz.places', JSON.stringify(places));
}

/** 기본 후보 + 내가 추가한 것 */
const placeOptions = (kind) => [
  ...(kind === 'buy' ? BUY_PLACES : SELL_PLACES),
  ...(places[kind] ?? []),
];

function addPlace(kind, value) {
  if (!value) return;
  if (placeOptions(kind).includes(value)) return;
  (places[kind] ??= []).push(value);
  savePlaces();
}

/**
 * 목록에서 고르는 입력칸. 마지막 항목이 "직접 입력"이고,
 * 새로 적은 값은 다음부터 목록에 그대로 남는다.
 */
function placeField(label, kind, value, onSet) {
  const wrap = el('div', { className: 'note-field' }, el('span', { textContent: label }));
  const select = el('select', {});
  const custom = el('input', { type: 'text', placeholder: '새 항목 이름', hidden: true });

  // "직접 입력" 항목을 가리키는 표식. 실제 구입처 이름과 겹치지 않을 값이어야 한다.
  const ADD = '__직접입력__';

  const fill = (selected) => {
    setChildren(
      select,
      el('option', { value: '', textContent: '– 선택 –' }),
      ...placeOptions(kind).map((v) =>
        el('option', { value: v, textContent: v, selected: v === selected })
      ),
      el('option', { value: ADD, textContent: '+ 직접 입력…' })
    );
    select.value = selected && placeOptions(kind).includes(selected) ? selected : '';
  };
  fill(value);

  select.onchange = () => {
    if (select.value === ADD) {
      custom.hidden = false;
      custom.value = '';
      custom.focus();
      return;
    }
    custom.hidden = true;
    onSet(select.value || null);
  };

  const commit = () => {
    const v = custom.value.trim();
    custom.hidden = true;
    if (!v) {
      fill(value);
      return;
    }
    addPlace(kind, v);
    fill(v);
    onSet(v);
  };
  custom.onblur = commit;
  custom.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    }
    if (e.key === 'Escape') {
      custom.hidden = true;
      fill(value);
    }
  };

  wrap.append(select, custom);
  return wrap;
}

/**
 * 별 다섯 개짜리 평점 입력. 반 개 단위라 0.5점씩, 최대 10점이다.
 *
 * 별 하나를 좌/우 두 칸으로 나눠 왼쪽은 반 개, 오른쪽은 한 개로 친다.
 * 마우스를 올리면 그 지점까지 미리 채워 보여주고, 벗어나면 실제 값으로 돌아온다.
 * 숫자를 직접 넣고 싶을 때를 위해 옆에 입력칸도 같이 둔다.
 */
/**
 * 점수별 기준. 보드라이프와 같은 1~10점 척도다.
 *
 * 보드라이프는 1~10점으로 매기게만 하고 점수마다 뜻을 정해 두지는 않았다
 * (회원마다 기준이 다르다는 글이 많다). 그래서 문구는 보드라이프 회원들도
 * 자주 인용하는 BGG 공식 평점 기준을 한글로 옮겨 쓴다. 기준을 "얼마나 다시
 * 하고 싶은가"로 잡고 있어, 개인 기록용으로 일관되게 매기기 좋다.
 */
const RATING_GUIDE = {
  10: ['최고', '언제 해도 즐거울 게임'],
  9: ['훌륭함', '아주 즐겁게 하는 게임'],
  8: ['아주 좋음', '즐겁고, 남에게도 권하고 싶은 게임'],
  7: ['좋음', '대체로 기꺼이 하는 게임'],
  6: ['괜찮음', '내킬 때는 하는 게임'],
  5: ['그저 그럼', '해도 그만, 안 해도 그만'],
  4: ['별로', '그래도 다시 할 수는 있음'],
  3: ['나쁨', '다시 하지 않을 것 같음'],
  2: ['아주 나쁨', '다시는 하지 않음'],
  1: ['최악', '게임이라 부르기 어려움'],
};

/** 점수 → 기준 문장. 7.5 처럼 반 점이면 두 기준 사이로 적는다. */
function ratingGuideText(v) {
  if (v == null || !Number.isFinite(v)) return '별을 눌러 점수를 매기세요';
  if (v < 1) return `${v}점 · 1점부터 매깁니다`;
  const lo = Math.floor(v);
  const [name, desc] = RATING_GUIDE[lo];
  if (v === lo) return `${v}점 · ${name} — ${desc}`;
  return `${v}점 · ${name}(${lo})과 ${RATING_GUIDE[lo + 1][0]}(${lo + 1}) 사이`;
}

function ratingStars(value, onSet) {
  const box = el('div', { className: 'stars' });
  const num = el('input', {
    type: 'number',
    className: 'stars-num',
    min: 0,
    max: 10,
    step: 0.5,
    value: value ?? '',
    placeholder: '–',
  });

  let current = value ?? null;
  // 별 오른쪽에 지금 점수(또는 마우스를 올린 점수)의 기준을 보여준다
  const guide = el('span', { className: 'stars-guide' });
  guide.setAttribute('aria-live', 'polite'); // el() 은 속성(attribute)이 아니라 프로퍼티로 넣는다

  const paint = (preview) => {
    const shown = preview ?? current ?? 0;
    guide.textContent = ratingGuideText(preview ?? current);
    guide.classList.toggle('previewing', preview != null);
    guide.classList.toggle('empty', preview == null && current == null);
    for (const [i, star] of [...box.querySelectorAll('.star')].entries()) {
      const filled = Math.max(0, Math.min(1, shown / 2 - i)); // 0, 0.5, 1
      star.dataset.fill = filled >= 1 ? 'full' : filled >= 0.5 ? 'half' : 'none';
    }
    box.classList.toggle('previewing', preview != null);
  };

  for (let i = 0; i < 5; i++) {
    const star = el('span', { className: 'star' }, el('span', { className: 'star-fill' }));
    // 왼쪽 절반 = i*2+1 점, 오른쪽 절반 = i*2+2 점
    for (const [half, score] of [
      ['left', i * 2 + 1],
      ['right', i * 2 + 2],
    ]) {
      const zone = el('button', {
        className: `star-zone ${half}`,
        title: `${score}점 · ${RATING_GUIDE[score][0]}`,
        type: 'button',
      });
      zone.onmouseenter = () => paint(score);
      zone.onclick = (e) => {
        e.stopPropagation();
        // 같은 점수를 다시 누르면 지운다
        current = current === score ? null : score;
        num.value = current ?? '';
        paint();
        onSet(current);
      };
      star.append(zone);
    }
    box.append(star);
  }

  box.onmouseleave = () => paint();

  num.onchange = () => {
    const raw = num.value.trim();
    const v = raw === '' ? null : Math.max(0, Math.min(10, Math.round(Number(raw) * 2) / 2));
    current = v;
    num.value = v ?? '';
    paint();
    onSet(v);
  };

  const clear = el('button', { className: 'stars-clear', textContent: '지우기', type: 'button' });
  clear.onclick = () => {
    current = null;
    num.value = '';
    paint();
    onSet(null);
  };

  paint();
  return el(
    'div',
    { className: 'note-field stars-field' },
    el('span', { textContent: '내 평점 (별 반 개 = 1점, 최대 10점 · 보드라이프와 같은 척도)' }),
    el('div', { className: 'stars-row' }, box, num, clear, guide),
    el(
      'details',
      { className: 'stars-legend' },
      el('summary', { textContent: '점수 기준 전체 보기' }),
      el(
        'ol',
        {},
        ...Object.entries(RATING_GUIDE)
          .sort((a, b) => b[0] - a[0])
          .map(([s, [name, desc]]) =>
            el('li', {}, el('b', { textContent: `${s}점` }), ` ${name} — ${desc}`)
          )
      )
    )
  );
}

/** 라벨 + 입력 한 쌍. 값이 바뀌면 note 에 바로 반영한다. */
function noteField(label, { type = 'number', value, placeholder = '', onSet, step, min, max, options }) {
  const input = el('input', { type, placeholder, value: value ?? '' });
  if (step != null) input.step = step;
  if (min != null) input.min = min;
  if (max != null) input.max = max;
  // options 를 주면 고를 수 있는 목록이 붙는다(직접 입력도 그대로 된다)
  if (options) input.setAttribute('list', ensureDatalist(options.id, options.values));
  input.onchange = () => {
    const raw = input.value.trim();
    onSet(raw === '' ? null : type === 'number' ? Number(raw) : raw);
  };
  return el('label', { className: 'note-field' }, el('span', { textContent: label }), input);
}

/**
 * 상세 패널의 "내 기록" 구역.
 *
 * 값을 고치면 즉시 저장하고 표를 다시 그린다(저장 버튼을 따로 두지 않는다).
 */
function noteSection(g) {
  const box = el('section', { className: 'note-section' });

  const rerender = () => {
    touchNote(g.id); // 기기 간 병합에서 어느 쪽이 최신인지 가리는 기준
    saveNotes();
    autoShowNoteColumns();
    recompute();
    paint();
    refreshShelfIfOpen();
    refreshPlanIfOpen();
  };

  const paint = () => {
    const n = noteFor(g.id);
    const plays = n.plays ?? [];
    const cpp = costPerPlay(g.id);
    const pf = profit(g.id);
    const since = daysSince(lastPlayed(g.id));

    // ── 요약 줄: 기록에서 바로 나오는 지표들
    // 판수는 자세한 기록 + 세어만 둔 판수의 합이다(숫자만 적어도 잡힌다)
    const total = playCount(g.id);
    const chips = [];
    if (total) chips.push(`${total}판`);
    if (since != null) chips.push(since === 0 ? '오늘 플레이' : `${since}일 전`);
    if (cpp != null) chips.push(`1판당 ${won(cpp)}`);
    if (pf != null) chips.push(`${pf >= 0 ? '이익' : '손해'} ${won(Math.abs(pf))}`);

    setChildren(
      box,
      el(
        'div',
        { className: 'note-head' },
        el('h4', { textContent: '내 기록' }),
        chips.length
          ? el('div', { className: 'note-chips' }, ...chips.map((c) => el('span', { textContent: c })))
          : null
      ),

      // ── 평점
      ratingStars(n.rating, (v) => {
        n.rating = v;
        rerender();
      }),

      // ── 보유 수량 · 가격 기준
      el(
        'div',
        { className: 'note-grid' },
        noteField('보유 수량 (개)', {
          value: n.qty,
          min: 0,
          max: 99,
          placeholder: state.flags[g.id] === 'own' ? '1' : '0',
          onSet: (v) => {
            n.qty = v;
            // 수량을 1 이상 적었다면 가지고 있다는 뜻이다
            if (v > 0 && !state.flags[g.id]) {
              state.flags[g.id] = 'own';
              saveFlags();
            }
            rerender();
          },
        }),
        noteField('적정가 (내 기준)', {
          value: n.fair,
          placeholder: '45000',
          onSet: (v) => {
            n.fair = v;
            rerender();
          },
        }),
        noteField('목표가 (이하면 산다)', {
          value: n.target,
          placeholder: '30000',
          onSet: (v) => {
            n.target = v;
            rerender();
          },
        })
      ),

      // ── 구입
      el('div', { className: 'note-label' }, '구입'),
      el(
        'div',
        { className: 'note-grid' },
        noteField('구입가', {
          value: n.buy?.price,
          placeholder: '52000',
          onSet: (v) => {
            n.buy = { ...n.buy, price: v };
            if (v != null && !n.buy.date) n.buy.date = today();
            if (n.buy.price == null && !n.buy.date && !n.buy.from) delete n.buy;
            // 구입가를 적었다는 것은 가지고 있다는 뜻이다. 아직 아무 표시도
            // 없을 때만 보유로 바꾼다(이미 방출로 표시했다면 건드리지 않는다).
            if (v != null && !state.flags[g.id]) {
              state.flags[g.id] = 'own';
              saveFlags();
            }
            rerender();
          },
        }),
        noteField('구입일', {
          type: 'date',
          value: n.buy?.date,
          onSet: (v) => {
            n.buy = { ...n.buy, date: v };
            rerender();
          },
        }),
        placeField('구입처', 'buy', n.buy?.from, (v) => {
          n.buy = { ...n.buy, from: v };
          if (n.buy.price == null && !n.buy.date && !n.buy.from) delete n.buy;
          rerender();
        })
      ),

      // ── 판매
      el('div', { className: 'note-label' }, '판매'),
      el(
        'div',
        { className: 'note-grid' },
        noteField('판매가', {
          value: n.sell?.price,
          placeholder: '38000',
          onSet: (v) => {
            n.sell = { ...n.sell, price: v };
            if (v != null && !n.sell.date) n.sell.date = today();
            if (n.sell.price == null && !n.sell.date && !n.sell.to) delete n.sell;
            // 팔았으면 더는 보유가 아니다. 방출로 옮긴다.
            if (v != null && state.flags[g.id] !== 'skip') {
              state.flags[g.id] = 'gone';
              saveFlags();
            }
            rerender();
          },
        }),
        noteField('판매일', {
          type: 'date',
          value: n.sell?.date,
          onSet: (v) => {
            n.sell = { ...n.sell, date: v };
            rerender();
          },
        }),
        placeField('판매처', 'sell', n.sell?.to, (v) => {
          n.sell = { ...n.sell, to: v };
          if (n.sell.price == null && !n.sell.date && !n.sell.to) delete n.sell;
          rerender();
        })
      ),

      // ── 플레이 판수 (숫자만 적어도 되는 칸)
      el('div', { className: 'note-label' }, '플레이'),
      el(
        'div',
        { className: 'note-grid' },
        noteField('총 몇 판 했나', {
          value: playCount(g.id) || null,
          min: 0,
          placeholder: '0',
          onSet: (v) => {
            setTotalPlays(g.id, v);
            rerender();
          },
        })
      ),
      el('p', {
        className: 'sub note-hint',
        textContent: plays.length
          ? `아래 자세한 기록 ${plays.length}판이 이 숫자에 포함됩니다.`
          : '숫자만 적어도 1판당 비용과 "아직 안 한 것"이 계산됩니다. 날짜·승자까지 남기려면 아래에 기록하세요.',
      }),

      // ── 자세한 플레이 기록
      el(
        'div',
        { className: 'note-label with-action' },
        el('span', { textContent: `자세한 기록 ${plays.length ? `(${plays.length}판)` : ''}` }),
        (() => {
          const add = el('button', { className: 'ghost-btn', textContent: '+ 오늘 한 판' });
          add.onclick = () => {
            (n.plays ??= []).unshift({
              date: today(),
              players: g.best?.[0] ?? g.minPlayers ?? null,
              winner: '',
              minutes: g.maxTime ?? null,
              note: '',
            });
            // 자세한 기록을 더하면 총 판수도 같이 늘어야 한다.
            // (playsExtra 는 "세어만 둔 나머지"이므로 건드리지 않는다)
            rerender();
          };
          return add;
        })()
      ),
      plays.length
        ? el('div', { className: 'play-list' }, ...plays.map((p, i) => playRow(n, p, i, rerender)))
        : null,

      // ── 자유 메모
      el('div', { className: 'note-label' }, '메모'),
      (() => {
        const ta = el('textarea', {
          className: 'note-memo',
          rows: 2,
          placeholder: '확장은 뭘 샀는지, 누구랑 하면 재밌는지 …',
          value: n.memo ?? '',
        });
        ta.onchange = () => {
          n.memo = ta.value.trim() || undefined;
          saveNotes();
        };
        return ta;
      })()
    );
  };

  paint();
  return box;
}

/** 플레이 기록 한 줄 */
function playRow(n, p, i, rerender) {
  const set = (key, type) => (e) => {
    const raw = e.target.value.trim();
    p[key] = raw === '' ? null : type === 'number' ? Number(raw) : raw;
    n.u = Date.now();
    saveNotes();
    if (key === 'date') rerender(); // 날짜가 바뀌면 "마지막 플레이"가 달라진다
  };

  const del = el('button', { className: 'play-del', textContent: '×', title: '이 기록 삭제' });
  del.onclick = () => {
    n.plays.splice(i, 1);
    if (!n.plays.length) delete n.plays;
    rerender();
  };

  const inp = (type, key, ph, value, extra = {}) =>
    el('input', { type, placeholder: ph, value: value ?? '', onchange: set(key, type), ...extra });

  return el(
    'div',
    { className: 'play-row' },
    inp('date', 'date', '', p.date),
    inp('number', 'players', '인원', p.players, { min: 1, max: 20 }),
    inp('text', 'winner', '승자', p.winner),
    inp('number', 'minutes', '분', p.minutes, { min: 1, step: 5 }),
    inp('text', 'note', '메모', p.note),
    del
  );
}

/** 기록이 하나라도 생기면 표의 "내 기록" 열을 자동으로 켠다 */
function autoShowNoteColumns() {
  if (state.showNotes) return;
  if (!Object.keys(notes).length) return;
  state.showNotes = true;
  $('#showNotes').checked = true;
  renderHead();
}

/* ── 수업 계획 ────────────────────────────────────────────
 *
 * 학생들과 한 해 동안 어떤 게임을 할지 달별로 짜 두는 곳.
 * 랭킹·내 서재와는 따로 놀지만, 게임 자료(BGG)와 내 기록(보유 여부)은 그대로 쓴다.
 *
 *   {
 *     settings: { minutes: 40, students: 24 },
 *     months: { '3': { note: '...', items: [ { id, note } ] }, ... }
 *   }
 *
 * 학교 한 해는 3월에 시작해 이듬해 2월에 끝나므로 그 순서로 늘어놓는다.
 */
const SCHOOL_MONTHS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2];

const plan = JSON.parse(localStorage.getItem('lz.plan') ?? '{}');
plan.settings ??= { minutes: 40, students: 24 };
plan.months ??= {};

function savePlan() {
  // 기기 간 병합에서 어느 쪽이 최신인지 가리는 기준
  plan.at = new Date().toISOString();
  localStorage.setItem('lz.plan', JSON.stringify(plan));
  if (!applyingRemote) syncSoon();
}

const monthOf = (m) => (plan.months[m] ??= { note: '', items: [] });

/** 이 게임이 담긴 달들 */
const planMonthsOf = (id) =>
  SCHOOL_MONTHS.filter((m) => plan.months[m]?.items?.some((it) => String(it.id) === String(id)));

function addToPlan(month, id) {
  const mo = monthOf(month);
  if (mo.items.some((it) => String(it.id) === String(id))) return false;
  mo.items.push({ id: String(id), note: '' });
  savePlan();
  return true;
}

function removeFromPlan(month, id) {
  const mo = plan.months[month];
  if (!mo) return;
  mo.items = mo.items.filter((it) => String(it.id) !== String(id));
  if (!mo.items.length && !mo.note) delete plan.months[month];
  savePlan();
}

/**
 * 담아둔 게임을 다른 달로 옮기거나, 같은 달 안에서 순서를 바꾼다.
 *
 * 메모를 그대로 들고 간다 — 옮겼다고 수업 메모가 사라지면 다시 적어야 한다.
 * beforeId 를 주면 그 항목 앞에 끼우고, 없으면 맨 뒤에 붙인다.
 * 이미 그 달에 있는 게임을 또 옮기려 하면 아무 일도 하지 않는다(중복 방지).
 */
function movePlanItem(fromMonth, toMonth, id, beforeId = null) {
  const from = plan.months[fromMonth];
  if (!from) return false;
  const idx = from.items.findIndex((it) => String(it.id) === String(id));
  if (idx < 0) return false;

  if (String(fromMonth) !== String(toMonth)) {
    const dup = plan.months[toMonth]?.items?.some((it) => String(it.id) === String(id));
    if (dup) return false;
  }

  const [item] = from.items.splice(idx, 1);
  if (!from.items.length && !from.note) delete plan.months[fromMonth];

  const to = monthOf(toMonth);
  const at = beforeId == null ? -1 : to.items.findIndex((it) => String(it.id) === String(beforeId));
  if (at < 0) to.items.push(item);
  else to.items.splice(at, 0, item);

  savePlan();
  return true;
}

/**
 * 수업에 올릴 때 걸리는 것들을 짚어 준다.
 *
 * 이게 이 화면의 핵심이다. BGG의 인원·시간과 내 보유 여부를 합쳐야 나오는
 * 정보라, 어느 한쪽만 봐서는 알 수 없다.
 */
function classNotes(g) {
  const { minutes, students } = plan.settings;
  const out = [];

  if (g == null) return [{ kind: 'warn', text: '수집 범위 밖의 게임' }];

  // 한 차시 안에 끝나는가. 설명 시간까지 생각하면 빠듯한 편이 낫다.
  if (g.maxTime != null) {
    if (g.maxTime > minutes) {
      out.push({ kind: 'warn', text: `최대 ${g.maxTime}분 · 한 차시(${minutes}분) 초과` });
    } else {
      out.push({ kind: 'ok', text: `${g.minTime === g.maxTime ? g.maxTime : `${g.minTime}–${g.maxTime}`}분` });
    }
  }

  // 학급 전체가 하려면 몇 개이 필요하고, 몇 개 가지고 있는가
  if (g.maxPlayers) {
    const groups = Math.ceil(students / g.maxPlayers);
    const have = ownedQty(g.id);
    const short = groups - have;
    out.push({
      kind: short > 0 ? 'warn' : 'ok',
      text:
        `${g.minPlayers}–${g.maxPlayers}인 · ${students}명이면 ${groups}모둠` +
        (short > 0 ? ` · ${have}개 보유, ${short}개 부족` : ` · ${have}개 보유 (충분)`),
    });
  }

  if (g.weight != null) {
    out.push({ kind: g.weight >= 3 ? 'warn' : 'ok', text: `난이도 ${g.weight.toFixed(2)}/5` });
  }

  // 언어 의존도가 높으면 한글판이 없을 때 수업에 쓰기 어렵다
  if (/extensive use of text|unplayable in another language/i.test(g.langDep ?? '')) {
    out.push({ kind: 'warn', text: `${langDepText(g.langDep)}${g.kr ? '' : ' · 정발 확인 안 됨'}` });
  }

  const flag = state.flags[g.id];
  if (flag === 'own') out.push({ kind: 'ok', text: '보유 중' });
  else if (flag === 'gone') out.push({ kind: 'warn', text: '방출함 — 지금은 없음' });
  else out.push({ kind: 'warn', text: '보유 표시 없음' });

  return out;
}

/* ── 기기 간 동기화 ───────────────────────────────────────
 *
 * PC 에서 적은 것을 폰에서 보려면 중간에 저장소가 하나 있어야 한다.
 * 다만 서버가 내용을 볼 수 있으면 곤란하므로, **브라우저에서 잠근 뒤** 올린다.
 *
 *   암호구절 --PBKDF2--> 키 --AES-GCM--> 암호문  →  서버에는 이것만 간다
 *
 * 서버(Cloudflare)에 남는 것은 무작위 ID 와 암호문 덩어리뿐이다.
 * 암호구절은 이 기기 밖으로 나가지 않는다. 잃어버리면 복구 방법이 없다.
 */
const sync = JSON.parse(localStorage.getItem('lz.sync') ?? '{}'); // { id, rev, lastAt }

const saveSyncMeta = () => localStorage.setItem('lz.sync', JSON.stringify(sync));

/** 암호구절은 저장하지 않는 것이 원칙이지만, 매번 묻는 것도 못 쓴다.
 *  이 기기에만 남기고 서버로는 절대 보내지 않는다. */
const passphrase = () => sessionStorage.getItem('lz.pass') ?? localStorage.getItem('lz.pass') ?? '';

const enc = new TextEncoder();
const dec = new TextDecoder();

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

const newSyncId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));

/** 암호구절 → 암호화 키. 소금은 동기화 ID 로 쓴다(기기마다 같은 키가 나와야 하므로). */
async function deriveKey(pass, id) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('lz.sync.' + id), iterations: 210_000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptPayload(obj, pass, id) {
  const key = await deriveKey(pass, id);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = enc.encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return `${toB64(iv)}.${toB64(cipher)}`;
}

async function decryptPayload(payload, pass, id) {
  const [ivB64, dataB64] = String(payload).split('.');
  if (!ivB64 || !dataB64) throw new Error('올려둔 자료의 형식이 올바르지 않습니다');
  const key = await deriveKey(pass, id);
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(ivB64) },
      key,
      fromB64(dataB64)
    );
  } catch {
    /*
     * AES-GCM 은 열쇠가 틀리면 인증에 실패해 거부한다. 그런데 브라우저가 던지는
     * 오류에는 설명이 거의 없어(message 가 빈 문자열인 경우가 많다) 화면에
     * "실패:" 만 뜬다. 원인이 사실상 하나뿐이므로 여기서 말로 바꿔 준다.
     */
    throw new Error('암호구절이 다릅니다. 다른 기기에서 쓴 것과 똑같이 입력했는지 확인하세요');
  }
  return JSON.parse(dec.decode(plain));
}

/**
 * 두 기기의 기록을 합친다.
 *
 * 게임 하나하나를 "마지막으로 고친 시각(u)"으로 비교해 최신 쪽을 남긴다.
 * 통째로 덮어쓰면 한쪽에서 적은 것이 통째로 사라지기 때문이다.
 * 시각이 없는 옛 기록은 상대가 시각을 갖고 있으면 그쪽에 양보한다.
 */
function mergeNotes(mine, theirs) {
  const out = { ...mine };
  for (const [id, t] of Object.entries(theirs ?? {})) {
    const m = out[id];
    if (!m) {
      out[id] = t;
      continue;
    }
    const mu = m.u ?? 0;
    const tu = t.u ?? 0;
    if (tu > mu) out[id] = t;
  }
  return out;
}

/** 표시(관심·보유…)도 같은 방식으로 합친다. 시각이 없으므로 상대 것을 채워 넣기만 한다. */
function mergeFlags(mine, theirs) {
  return { ...(theirs ?? {}), ...mine };
}

const syncEndpoint = () => `${CONFIG.LIVE_PROXY}/sync?id=${sync.id}`;

/** 서버에서 받아 내 기록과 합친다. 돌려주는 값은 "바뀐 게 있었나". */
async function syncPull({ quiet = false } = {}) {
  if (!sync.id || !passphrase()) return false;
  const res = await fetch(syncEndpoint());
  if (res.status === 501) throw new Error('워커에 저장소(KV)가 아직 연결되지 않았습니다');
  if (!res.ok) throw new Error(`서버 응답 ${res.status}`);
  const data = await res.json();
  if (data.empty) {
    sync.rev = 0;
    saveSyncMeta();
    return false;
  }

  const remote = await decryptPayload(data.payload, passphrase(), sync.id);
  const before = JSON.stringify({ n: notes, f: state.flags });

  // 받아서 적용하는 동안에는 저장이 "올리기"를 다시 예약하지 않게 막는다.
  // 안 그러면 받자마자 올리고, 그게 또 받기를 부르는 식으로 계속 돈다.
  applyingRemote = true;
  try {
    const merged = mergeNotes(notes, remote.notes);
    for (const k of Object.keys(notes)) delete notes[k];
    Object.assign(notes, merged);
    Object.assign(state.flags, mergeFlags(state.flags, remote.flags));
    if (remote.places) {
      for (const kind of ['buy', 'sell']) {
        const set = new Set([...(places[kind] ?? []), ...(remote.places[kind] ?? [])]);
        places[kind] = [...set];
      }
      savePlaces();
    }
    /*
     * 수업 계획은 통째로 최신 쪽을 쓴다.
     *
     * 기록처럼 게임 단위로 합치기 어렵다 — 달에서 뺀 것과 아직 안 담은 것을
     * 구별할 방법이 없어서, 합치면 지운 게 되살아난다.
     * 두 기기에서 동시에 짜는 일은 드물므로 나중에 저장한 쪽을 남긴다.
     */
    if (remote.plan && (remote.plan.at ?? '') >= (plan.at ?? '')) {
      plan.settings = remote.plan.settings ?? plan.settings;
      plan.months = remote.plan.months ?? {};
      plan.at = remote.plan.at;
      localStorage.setItem('lz.plan', JSON.stringify(plan));
    }

    sync.rev = data.rev;
    sync.lastAt = data.updatedAt;
    saveSyncMeta();
    saveNotes();
    saveFlags();
  } finally {
    applyingRemote = false;
  }

  const changed = before !== JSON.stringify({ n: notes, f: state.flags });
  if (changed && !quiet) {
    autoShowNoteColumns();
    renderHead();
    recompute();
    refreshShelfIfOpen();
    refreshPlanIfOpen();
  }
  return changed;
}

/** 내 기록을 잠가서 올린다. 다른 기기가 먼저 올렸으면 합친 뒤 다시 시도한다. */
async function syncPush({ retry = true } = {}) {
  if (!sync.id || !passphrase()) return false;
  const payload = await encryptPayload(
    { notes, flags: state.flags, places, plan, at: new Date().toISOString() },
    passphrase(),
    sync.id
  );
  const res = await fetch(syncEndpoint(), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload, baseRev: sync.rev ?? 0 }),
  });

  if (res.status === 409) {
    // 그 사이 다른 기기가 올렸다. 받아서 합친 뒤 한 번만 다시 올린다.
    if (!retry) throw new Error('동기화가 계속 어긋납니다. 잠시 뒤 다시 시도하세요.');
    await syncPull({ quiet: true });
    return syncPush({ retry: false });
  }
  if (res.status === 501) throw new Error('워커에 저장소(KV)가 아직 연결되지 않았습니다');
  if (!res.ok) throw new Error(`서버 응답 ${res.status}`);

  const data = await res.json();
  sync.rev = data.rev;
  sync.lastAt = data.updatedAt;
  saveSyncMeta();
  return true;
}

/**
 * 고친 뒤 잠깐 기다렸다가 올린다.
 *
 * 글자를 칠 때마다 올리면 무료 한도(하루 쓰기 1,000회)를 금방 쓴다.
 * 손을 멈추고 3초 뒤 한 번만 올린다.
 */
let pushTimer = null;
function syncSoon() {
  if (!sync.id || !passphrase()) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    syncPush().catch((e) => toast(`동기화 실패: ${e.message}`));
  }, 3000);
}

/* ── 성취기준으로 게임 찾기 ───────────────────────────────
 *
 * 교육과정 성취기준을 고르면 거기에 어울릴 만한 게임을 추려 준다.
 *
 * 자료는 두 개다.
 *   data/standards.json      성취기준 목록 (NCIC 엑셀 → import-standards.mjs)
 *   data/standard-rules.json 낱말 → 메커니즘 연결 규칙
 * 둘 다 수업에 쓸 때만 필요하므로 화면을 열 때 한 번만 받아온다.
 *
 * 추천은 후보를 좁혀 줄 뿐이다. BGG 메커니즘은 교육용 분류가 아니라서,
 * 실제로 그 수업에 맞는지는 게임을 보고 사람이 정해야 한다. 화면에도 그렇게 적는다.
 */
let standardsCache = null;

async function loadStandards() {
  if (standardsCache) return standardsCache;
  const get = (p) =>
    fetch(versioned(p))
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  const [std, rules] = await Promise.all([
    get('data/standards.json'),
    get('data/standard-rules.json'),
  ]);
  standardsCache = {
    standards: std?.standards ?? [],
    rules: rules?.rules ?? [],
    fit: rules?.classFit ?? {},
  };
  return standardsCache;
}

/**
 * 성취기준 하나에 어울릴 만한 게임을 고른다.
 *
 * 1) 성취기준 문장에서 규칙의 낱말을 찾아 어떤 규칙이 걸리는지 본다
 * 2) 그 규칙이 가리키는 메커니즘·카테고리를 가진 게임에 점수를 준다
 * 3) 수업에 쓸 수 있는지로 가감점을 준다(시간 초과, 너무 무거움, 보유 여부 …)
 */
function recommendFor(std, { rules, fit }) {
  const haystack = `${std.text} ${std.area ?? ''}`;
  /*
   * 한 글자 낱말은 쓰지 않는다.
   * "시"를 넣었더니 시장·시간·제시·표시에 전부 걸려 거의 모든 성취기준에
   * 그 규칙이 잡혔다. 한국어는 낱말 경계가 없어서 짧은 낱말은 오탐이 크다.
   */
  const hits = rules.filter((r) =>
    (r.subjects ? r.subjects.includes(std.subject) : true) &&
      r.keywords.some((k) => k.trim().length >= 2 && haystack.includes(k))
  );
  if (!hits.length) return { hits: [], games: [] };

  const scored = [];
  for (const g of state.data.games) {
    let score = 0;
    const why = [];
    for (const r of hits) {
      const m = (r.prefer.mechanics ?? []).some((x) => g.mechanics?.includes(x));
      const c = (r.prefer.categories ?? []).some((x) => g.categories?.includes(x));
      if (m || c) {
        score += r.weight ?? 1;
        why.push(r.why);
      }
    }
    if (score <= 0) continue;

    // 수업에 쓸 수 있는가 — 이 가감점이 없으면 무겁고 긴 명작이 위로 올라온다
    const bump = (v) => (score += v ?? 0);
    if (g.categories?.includes('Educational')) bump(fit.educationalBonus);
    if (g.categories?.includes("Children's Game")) bump(fit.childrensBonus);
    if (state.flags[g.id] === 'own') bump(fit.ownedBonus);
    if (g.kr) bump(fit.krBonus);
    if (g.maxTime != null && g.maxTime > plan.settings.minutes) bump(fit.overTimePenalty);
    if (g.weight != null && g.weight >= (fit.heavyWeight ?? 2.5)) bump(fit.tooHeavyPenalty);
    if (g.minAge != null && g.minAge > 11) bump(fit.tooOldPenalty);

    scored.push({ g, score, why: [...new Set(why)] });
  }

  scored.sort((a, b) => b.score - a.score || (a.g.maxTime ?? 999) - (b.g.maxTime ?? 999));
  return { hits, games: scored.slice(0, 12) };
}

/** 성취기준 하나를 폈을 때 아래에 붙는 추천 목록 */
function standardRecommendations(std, data) {
  const { hits, games } = recommendFor(std, data);
  const box = el('div', {});

  box.append(
    hits.length
      ? el('p', {
          className: 'sub',
          textContent: `걸린 규칙: ${hits.map((h) => h.id).join(', ')} · 후보일 뿐이니 게임을 보고 정하세요`,
        })
      : el('p', {
          className: 'sub',
          textContent:
            '이 성취기준에 걸리는 규칙이 없습니다. data/standard-rules.json 에 낱말을 더하면 잡힙니다.',
        })
  );

  if (!games.length) {
    if (hits.length) box.append(el('p', { className: 'sub', textContent: '조건에 맞는 게임을 찾지 못했습니다.' }));
    return box;
  }

  box.append(
    el(
      'div',
      { className: 'std-games' },
      ...games.map(({ g, why }) => {
        const open = el(
          'button',
          { className: 'std-game-main' },
          el('img', { src: g.thumb ?? '', alt: '', loading: 'lazy' }),
          el(
            'span',
            {},
            el('b', { textContent: g.kor ?? g.name }),
            el('small', {
              textContent:
                `${g.minPlayers}–${g.maxPlayers}인 · ${g.maxTime ?? '?'}분` +
                `${g.weight != null ? ` · 난이도 ${g.weight.toFixed(1)}` : ''}` +
                `${state.flags[g.id] === 'own' ? ' · 보유 중' : ''}`,
            }),
            el('small', { className: 'std-why', textContent: why.join(' / ') })
          )
        );
        open.onclick = () => openDrawer(g);

        // 어느 달에 담을지 고른다. 담을 때 성취기준을 메모로 남겨 둔다.
        const add = el('select', { className: 'std-add' });
        setChildren(
          add,
          el('option', { value: '', textContent: '수업에 담기' }),
          ...SCHOOL_MONTHS.map((m) => el('option', { value: String(m), textContent: `${m}월` }))
        );
        add.onchange = () => {
          const m = Number(add.value);
          add.value = '';
          if (!m) return;
          if (!addToPlan(m, g.id)) return toast('이미 담겨 있습니다');
          const item = plan.months[m].items.find((it) => String(it.id) === String(g.id));
          if (item && !item.note) item.note = `[${std.code}] ${std.text.slice(0, 40)}`;
          savePlan();
          toast(`${m}월에 담았습니다`);
          refreshPlanIfOpen();
        };

        return el('div', { className: 'std-game' }, open, add);
      })
    )
  );
  return box;
}

async function openStandards() {
  const view = $('#standardsView');
  const data = await loadStandards();

  const close = el('button', { className: 'close', textContent: '×', title: '닫기' });
  close.onclick = () => (view.hidden = true);

  // 아직 자료를 안 넣었을 때: 무엇을 해야 하는지 화면에서 알려준다
  if (!data.standards.length) {
    setChildren(
      view,
      close,
      el('h2', { textContent: '성취기준으로 게임 찾기' }),
      el('p', {
        className: 'sub',
        textContent:
          '성취기준 자료가 아직 없습니다. 국가교육과정정보센터(ncic.re.kr)에서 성취기준 엑셀을 내려받아 CSV로 저장한 뒤, 아래 명령으로 넣으면 여기에 나타납니다.',
      }),
      el('pre', { className: 'std-cmd', textContent: 'node scripts/import-standards.mjs 파일.csv' }),
      el('p', {
        className: 'sub',
        textContent:
          'NCIC은 robots.txt로 자동 접근을 막고 있어 프로그램이 대신 받아올 수 없습니다. 사람이 내려받아야 합니다.',
      })
    );
    view.hidden = false;
    return;
  }

  const subjects = [...new Set(data.standards.map((s) => s.subject))].sort();
  const ui = { subject: null, q: '', open: null };
  const body = el('div', { className: 'std-body' });

  const paint = () => {
    let list = data.standards;
    if (ui.subject) list = list.filter((s) => s.subject === ui.subject);
    if (ui.q) {
      const q = ui.q.toLowerCase();
      list = list.filter((s) => s.text.toLowerCase().includes(q) || s.code.toLowerCase().includes(q));
    }

    setChildren(
      body,
      el('p', { className: 'sub', textContent: `${list.length}개` }),
      ...list.slice(0, 60).map((s) => {
        const rec = el('div', { className: 'std-rec' });
        const head = el(
          'button',
          { className: 'std-head' },
          el('span', { className: 'std-code', textContent: s.code }),
          el('span', { className: 'std-text', textContent: s.text }),
          s.area ? el('span', { className: 'std-area', textContent: s.area }) : null
        );
        head.onclick = () => {
          if (ui.open === s.code) {
            ui.open = null;
            setChildren(rec);
            return;
          }
          ui.open = s.code;
          setChildren(rec, standardRecommendations(s, data));
        };
        if (ui.open === s.code) setChildren(rec, standardRecommendations(s, data));
        return el('div', { className: 'std-item' }, head, rec);
      }),
      list.length > 60
        ? el('p', { className: 'sub', textContent: `외 ${list.length - 60}개 — 교과나 검색으로 좁혀 보세요.` })
        : null
    );
  };

  const search = el('input', {
    type: 'search',
    className: 'sync-input',
    placeholder: '성취기준 내용이나 코드로 찾기',
  });
  let qt;
  search.oninput = () => {
    clearTimeout(qt);
    qt = setTimeout(() => {
      ui.q = search.value.trim();
      paint();
    }, 160);
  };

  const chips = el('div', { className: 'chips' });
  setChildren(
    chips,
    ...subjects.map((sub) => {
      const b = el('button', { className: 'chip', textContent: sub });
      b.onclick = () => {
        ui.subject = ui.subject === sub ? null : sub;
        chips.querySelectorAll('.chip').forEach((c) => c.classList.remove('on'));
        if (ui.subject) b.classList.add('on');
        paint();
      };
      return b;
    })
  );

  paint();
  setChildren(
    view,
    close,
    el('h2', { textContent: '성취기준으로 게임 찾기' }),
    el('p', {
      className: 'sub',
      textContent:
        '성취기준을 누르면 어울릴 만한 게임을 추려 줍니다. 한 차시 시간과 학급 인원은 수업 계획에서 정한 값을 씁니다.',
    }),
    el('p', {
      className: 'std-caution',
      textContent:
        '추천은 후보를 좁혀 줄 뿐입니다. BGG의 메커니즘 분류는 교육용으로 만든 것이 아니므로, 실제로 그 수업에 맞는지는 게임을 보고 정하세요.',
    }),
    el('div', { className: 'std-controls' }, search, chips),
    body
  );
  view.hidden = false;
}

/* ── 수업 계획 화면 ───────────────────────────────────── */

/** 달 하나에 게임을 넣는 작은 검색칸 */
function planSearch(month, rerender) {
  const box = el('div', { className: 'plan-add' });
  const input = el('input', {
    type: 'search',
    className: 'sync-input',
    placeholder: '게임 이름으로 찾아 담기',
    autocomplete: 'off',
  });
  const hits = el('div', { className: 'plan-hits' });

  let timer;
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = input.value.trim().toLowerCase();
      if (q.length < 2) return setChildren(hits);
      const found = state.data.games
        .filter(
          (g) =>
            g.kor?.toLowerCase().includes(q) ||
            g.name?.toLowerCase().includes(q) ||
            g.korAlt?.some((n) => n.toLowerCase().includes(q))
        )
        .slice(0, 8);
      setChildren(
        hits,
        ...found.map((g) => {
          const b = el('button', { className: 'plan-hit' });
          b.append(
            el('img', { src: g.thumb ?? '', alt: '', loading: 'lazy' }),
            el(
              'span',
              {},
              el('b', { textContent: g.kor ?? g.name }),
              el('small', {
                textContent: `${g.minPlayers}–${g.maxPlayers}인 · ${g.maxTime ?? '?'}분 · 난이도 ${g.weight?.toFixed(1) ?? '?'}`,
              })
            )
          );
          b.onclick = () => {
            if (addToPlan(month, g.id)) rerender();
            else toast('이미 담겨 있습니다');
            input.value = '';
            setChildren(hits);
          };
          return b;
        }),
        found.length ? null : el('p', { className: 'sub', textContent: '찾는 게임이 없습니다.' })
      );
    }, 180);
  };

  box.append(input, hits);
  return box;
}

function openPlan() {
  const view = $('#planView');

  const rerender = () => openPlan();

  const close = el('button', { className: 'close', textContent: '×', title: '닫기' });
  close.onclick = () => (view.hidden = true);

  // ── 수업 설정: 여기 값이 아래 모든 판단(모둠 수, 시간 초과)의 기준이 된다
  const setting = (label, key, min, max, unit) => {
    const inp = el('input', { type: 'number', className: 'sync-input', min, max, value: plan.settings[key] });
    inp.onchange = () => {
      const v = Number(inp.value);
      if (Number.isFinite(v) && v > 0) {
        plan.settings[key] = v;
        savePlan();
        rerender();
      }
    };
    return el(
      'div',
      { className: 'sync-field' },
      el('label', { textContent: label }),
      el('span', { className: 'sub', textContent: unit }),
      el('div', { className: 'sync-field-row' }, inp)
    );
  };

  const monthBlocks = SCHOOL_MONTHS.map((m) => {
    const mo = plan.months[m];
    const items = mo?.items ?? [];

    const head = el(
      'div',
      { className: 'plan-month-head' },
      el('h3', { textContent: `${m}월` }),
      el('span', { className: 'sub', textContent: items.length ? `${items.length}개` : '비어 있음' })
    );

    const noteInput = el('input', {
      type: 'text',
      className: 'plan-month-note',
      placeholder: '이 달의 주제 (예: 규칙이 쉬운 것부터, 협력 게임 익히기)',
      value: mo?.note ?? '',
    });
    noteInput.onchange = () => {
      monthOf(m).note = noteInput.value.trim();
      savePlan();
    };

    const list = el(
      'div',
      { className: 'plan-items' },
      ...items.map((it) => {
        const g = gameById(it.id);
        const card = el('div', { className: 'plan-item' });

        const title = el(
          'div',
          { className: 'plan-item-head' },
          el('img', { src: g?.thumb ?? '', alt: '', loading: 'lazy' }),
          el(
            'div',
            { className: 'plan-item-title' },
            el('b', { textContent: g ? g.kor ?? g.name : `#${it.id}` }),
            el(
              'div',
              { className: 'plan-badges' },
              ...classNotes(g).map((n) =>
                el('span', { className: `plan-badge ${n.kind}`, textContent: n.text })
              )
            )
          )
        );
        if (g) {
          title.style.cursor = 'pointer';
          title.onclick = () => openDrawer(g);
        }

        const memo = el('input', {
          type: 'text',
          className: 'plan-item-note',
          placeholder: '수업 메모 (학습 목표, 준비물, 진행 방식)',
          value: it.note ?? '',
          draggable: false, // 부모가 draggable 이라 이걸 꺼야 글자를 고를 수 있다
        });
        memo.onchange = () => {
          it.note = memo.value.trim();
          savePlan();
        };

        const del = el('button', { className: 'play-del', textContent: '×', title: '이 달에서 빼기' });
        del.onclick = () => {
          removeFromPlan(m, it.id);
          rerender();
        };

        /*
         * 달 사이 옮기기.
         *
         * 끌어다 놓는 쪽이 자연스럽지만 휴대폰에서는 HTML5 드래그가 동작하지 않는다.
         * 그래서 고르는 방식도 함께 둔다 — 어느 기기에서든 옮길 수는 있어야 한다.
         */
        const move = el('select', { className: 'plan-move', title: '다른 달로 옮기기' });
        setChildren(
          move,
          el('option', { value: '', textContent: '옮기기' }),
          ...SCHOOL_MONTHS.filter((x) => x !== m).map((x) =>
            el('option', { value: String(x), textContent: `${x}월로` })
          )
        );
        move.onchange = () => {
          const to = Number(move.value);
          move.value = '';
          if (!to) return;
          if (movePlanItem(m, to, it.id)) {
            toast(`${to}월로 옮겼습니다`);
            rerender();
          } else toast(`${to}월에 이미 있습니다`);
        };

        // ── 끌어다 놓기 (데스크톱)
        card.draggable = true;
        card.dataset.id = String(it.id);
        card.dataset.month = String(m);
        card.ondragstart = (e) => {
          /*
           * 입력칸·버튼에서 시작한 끌기는 무시한다.
           *
           * draggable 인 부모 안에서는 브라우저가 mousedown 을 끌기로 채가서
           * 메모 글자를 선택하거나 커서를 옮길 수 없게 된다.
           */
          if (e.target.closest('input, select, button, textarea')) {
            e.preventDefault();
            return;
          }
          e.dataTransfer.effectAllowed = 'move';
          // 텍스트로도 넣어 둔다. 일부 브라우저는 비어 있으면 끌기를 시작하지 않는다.
          e.dataTransfer.setData('text/plain', `${m}:${it.id}`);
          card.classList.add('dragging');
        };
        card.ondragend = () => {
          card.classList.remove('dragging');
          document.querySelectorAll('.plan-month.drop-on, .plan-item.drop-before')
            .forEach((n) => n.classList.remove('drop-on', 'drop-before'));
        };
        // 다른 카드 위에 올리면 그 앞에 끼운다
        card.ondragover = (e) => {
          e.preventDefault();
          card.classList.add('drop-before');
        };
        card.ondragleave = () => card.classList.remove('drop-before');
        card.ondrop = (e) => {
          e.preventDefault();
          e.stopPropagation(); // 달 전체의 drop 이 또 처리하지 않도록
          card.classList.remove('drop-before');
          const [fromM, dragId] = String(e.dataTransfer.getData('text/plain')).split(':');
          if (!dragId || dragId === String(it.id)) return;
          if (movePlanItem(Number(fromM), m, dragId, it.id)) rerender();
          else toast('이 달에 이미 있습니다');
        };

        card.append(title, el('div', { className: 'plan-item-foot' }, memo, move, del));
        return card;
      }),
      items.length ? null : el('p', { className: 'sub', textContent: '아직 담은 게임이 없습니다.' })
    );

    const section = el('section', { className: 'plan-month' }, head, noteInput, list, planSearch(m, rerender));

    /*
     * 달 전체를 받는 자리로 둔다.
     *
     * 카드 위에 놓으면 그 앞에 끼우고, 달의 빈 곳에 놓으면 맨 뒤에 붙는다.
     * 빈 달에도 옮길 수 있어야 하므로 구역 자체가 받아야 한다.
     */
    section.ondragover = (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      section.classList.add('drop-on');
    };
    section.ondragleave = (e) => {
      // 안쪽 요소로 옮겨간 것뿐이면 그대로 둔다
      if (!section.contains(e.relatedTarget)) section.classList.remove('drop-on');
    };
    section.ondrop = (e) => {
      e.preventDefault();
      section.classList.remove('drop-on');
      const [fromM, dragId] = String(e.dataTransfer.getData('text/plain')).split(':');
      if (!dragId) return;
      if (movePlanItem(Number(fromM), m, dragId)) rerender();
      else if (String(fromM) !== String(m)) toast('이 달에 이미 있습니다');
    };

    return section;
  });

  // ── 한 해 요약
  const all = SCHOOL_MONTHS.flatMap((m) => (plan.months[m]?.items ?? []).map((it) => it.id));
  const owned = all.filter((id) => state.flags[id] === 'own').length;
  const overTime = all.filter((id) => {
    const g = gameById(id);
    return g?.maxTime != null && g.maxTime > plan.settings.minutes;
  }).length;

  setChildren(
    view,
    close,
    el('h2', { textContent: '수업 계획' }),
    el('p', {
      className: 'sub',
      textContent:
        '한 해 동안 학생들과 할 게임을 달별로 짜 둡니다. 게임 자료와 보유 여부는 이 사이트의 것을 그대로 씁니다.',
    }),
    el(
      'div',
      { className: 'sync-fields plan-settings' },
      setting('한 차시', 'minutes', 10, 180, '이 시간을 넘는 게임은 표시해 줍니다'),
      setting('학급 인원', 'students', 1, 40, '필요한 모둠 수를 계산합니다')
    ),
    all.length
      ? el(
          'div',
          { className: 'shelf-stats plan-summary' },
          el('div', { className: 'shelf-stat' },
            el('span', { className: 'shelf-stat-label', textContent: '담은 게임' }),
            el('strong', { textContent: `${all.length}개` })),
          el('div', { className: 'shelf-stat' },
            el('span', { className: 'shelf-stat-label', textContent: '보유 중' }),
            el('strong', { textContent: `${owned}개` }),
            el('span', { className: 'shelf-stat-note', textContent: owned < all.length ? `${all.length - owned}개는 확인 필요` : '전부 있음' })),
          el('div', { className: 'shelf-stat' },
            el('span', { className: 'shelf-stat-label', textContent: '한 차시 초과' }),
            el('strong', { textContent: `${overTime}개` }),
            el('span', { className: 'shelf-stat-note', textContent: overTime ? '두 차시로 나누거나 축약 규칙 필요' : '' }))
        )
      : null,
    el('div', { className: 'plan-months' }, ...monthBlocks)
  );
  view.hidden = false;
}

/** 내 서재 안의 동기화 설정 구역 */
function syncSection() {
  const box = el('section', { className: 'shelf-backup' });

  const paint = () => {
    const on = Boolean(sync.id);
    const hasPass = Boolean(passphrase());

    const status = !CONFIG.LIVE_PROXY
      ? '중계 서버(LIVE_PROXY)가 설정돼 있지 않아 쓸 수 없습니다.'
      : !on
        ? '아직 꺼져 있습니다. 켜면 이 기기의 기록을 잠가서 올리고, 다른 기기에서 같은 열쇠로 받아볼 수 있습니다.'
        : !hasPass
          ? '암호구절이 이 기기에 없습니다. 아래에 입력하면 다시 연결됩니다.'
          : `켜짐 · 마지막 동기화 ${sync.lastAt ? new Date(sync.lastAt).toLocaleString('ko-KR') : '없음'}`;

    const rows = [];

    if (on) {
      rows.push(
        el(
          'div',
          { className: 'sync-key' },
          el('span', { className: 'sub', textContent: '동기화 열쇠 (다른 기기에 그대로 입력)' }),
          el('code', { textContent: sync.id })
        )
      );

      /*
       * 진단 줄.
       *
       * 잘 안 될 때 "왜 안 되는지"를 알 방법이 없으면 손을 못 댄다.
       * 두 기기에서 이 줄을 나란히 보면 원인이 대개 바로 드러난다
       * (열쇠가 다른가 / 암호구절이 없는가 / 서버에 아직 아무것도 없는가).
       */
      const diag = el('div', { className: 'sync-diag' });
      const line = (k, v) => el('div', {}, el('b', { textContent: k }), el('span', { textContent: v }));
      const paintDiag = (extra = '확인 전') =>
        setChildren(
          diag,
          line('이 기기 열쇠', `${sync.id.slice(0, 8)}… (${sync.id.length}자리)`),
          line('암호구절', hasPass ? '입력됨' : '없음'),
          line('내 기록', `${Object.keys(notes).length}개 · 표시 ${Object.keys(state.flags).length}개`),
          line('서버', extra)
        );
      paintDiag();

      const checkBtn = el('button', { className: 'ghost-btn', textContent: '서버 상태 확인' });
      checkBtn.onclick = async () => {
        checkBtn.disabled = true;
        try {
          const res = await fetch(syncEndpoint());
          const d = await res.json();
          paintDiag(
            res.status === 501
              ? '저장소(KV) 미연결'
              : !res.ok
                ? `오류 ${res.status}`
                : d.empty
                  ? '아직 아무것도 올라와 있지 않음'
                  : `자료 있음 · 버전 ${d.rev} · ${new Date(d.updatedAt).toLocaleString('ko-KR')}`
          );
        } catch (e) {
          paintDiag(`연결 실패 (${e.message})`);
        } finally {
          checkBtn.disabled = false;
        }
      };

      rows.push(diag, el('div', { className: 'shelf-actions' }, checkBtn));
    }

    /*
     * 두 칸을 나란히 두었더니 열쇠를 암호구절 칸에 넣는 일이 실제로 있었다.
     * 이름을 흐린 안내문이 아니라 제목으로 달고, 가린 글자를 볼 수 있게 하고,
     * 열쇠처럼 생긴 값이 들어오면 바로 알려 준다.
     */
    const passInput = el('input', {
      type: 'password',
      className: 'sync-input',
      placeholder: '예: 내가 기억할 문장',
      value: passphrase(),
      autocomplete: 'off',
    });
    const warn = el('p', { className: 'sync-warn', hidden: true });
    const checkPass = () => {
      const looksLikeKey = /^[a-f0-9]{32}$/i.test(passInput.value.trim());
      warn.hidden = !looksLikeKey;
      warn.textContent = looksLikeKey
        ? '이 값은 동기화 열쇠처럼 보입니다. 암호구절 칸에는 열쇠가 아니라 처음 정한 문구를 넣으세요.'
        : '';
    };
    passInput.oninput = checkPass;
    checkPass();

    const reveal = el('button', { className: 'sync-eye', textContent: '보기', type: 'button' });
    reveal.onclick = () => {
      const hidden = passInput.type === 'password';
      passInput.type = hidden ? 'text' : 'password';
      reveal.textContent = hidden ? '가리기' : '보기';
    };

    const idInput = el('input', {
      type: 'text',
      className: 'sync-input',
      placeholder: '예: d2aa5a8a1cf8248c…',
      value: '',
      autocomplete: 'off',
    });

    const field = (title, note, ...kids) =>
      el(
        'div',
        { className: 'sync-field' },
        el('label', { textContent: title }),
        el('span', { className: 'sub', textContent: note }),
        el('div', { className: 'sync-field-row' }, ...kids)
      );

    const busy = (btn, fn) => async () => {
      const old = btn.textContent;
      btn.textContent = '…';
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        toast(`실패: ${e.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = old;
        paint();
      }
    };

    const startBtn = el('button', { className: 'ghost-btn', textContent: on ? '지금 올리기' : '동기화 켜기' });
    startBtn.onclick = busy(startBtn, async () => {
      if (!passInput.value.trim()) throw new Error('암호구절을 입력하세요');
      localStorage.setItem('lz.pass', passInput.value.trim());
      if (!sync.id) {
        sync.id = newSyncId();
        sync.rev = 0;
        saveSyncMeta();
      }
      await syncPush();
      toast('올렸습니다');
    });

    const pullBtn = el('button', { className: 'ghost-btn', textContent: '지금 받기' });
    pullBtn.onclick = busy(pullBtn, async () => {
      if (!sync.id) throw new Error('먼저 동기화를 켜거나 열쇠를 연결하세요');
      const changed = await syncPull();
      toast(changed ? '다른 기기의 기록을 합쳤습니다' : '바뀐 내용이 없습니다');
    });

    const joinBtn = el('button', { className: 'ghost-btn', textContent: '이 열쇠로 연결' });
    joinBtn.onclick = busy(joinBtn, async () => {
      const id = idInput.value.trim().toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('열쇠는 32자리 16진수입니다');
      if (!passInput.value.trim()) throw new Error('암호구절을 입력하세요');
      localStorage.setItem('lz.pass', passInput.value.trim());
      sync.id = id;
      sync.rev = 0;
      saveSyncMeta();
      await syncPull();
      toast('연결하고 받아왔습니다');
    });

    /*
     * 암호구절을 잊었거나 잘못 바꿔 넣어 서버 자료를 못 여는 상태에서 빠져나오는 길.
     *
     * 이 기기의 기록은 멀쩡하므로, 서버에 올려둔 것을 지금 암호구절로 다시 덮어쓰면
     * 된다. 서버가 rev 를 확인해 거절하므로 현재 rev 를 먼저 받아 그대로 실어 보낸다.
     */
    const resetBtn = el('button', { className: 'ghost-btn', textContent: '서버 자료 새로 덮어쓰기' });
    resetBtn.onclick = busy(resetBtn, async () => {
      if (!passInput.value.trim()) throw new Error('암호구절을 입력하세요');
      const ok = await confirmDialog({
        title: '서버에 올려둔 자료를 지우고 다시 올릴까요?',
        body:
          `이 기기의 기록(${Object.keys(notes).length}개, 표시 ${Object.keys(state.flags).length}개)으로 서버를 덮어씁니다. ` +
          '암호구절을 잊어 서버 자료를 못 여는 경우에 씁니다. ' +
          '다른 기기에만 있는 기록이 있다면 그 기기에서 먼저 받아두세요. 이 기기의 기록은 지워지지 않습니다.',
        confirmText: '덮어쓰기',
        danger: true,
      });
      if (!ok) return;
      localStorage.setItem('lz.pass', passInput.value.trim());
      // 서버의 현재 버전을 그대로 받아 충돌 검사를 통과시킨다
      const cur = await (await fetch(syncEndpoint())).json();
      sync.rev = cur.rev ?? 0;
      saveSyncMeta();
      await syncPush();
      toast('서버 자료를 이 기기 기록으로 다시 올렸습니다');
    });

    const offBtn = el('button', { className: 'ghost-btn', textContent: '이 기기에서 끄기' });
    offBtn.onclick = async () => {
      const ok = await confirmDialog({
        title: '이 기기에서 동기화를 끌까요?',
        body: '서버에 올려둔 기록은 지워지지 않고, 이 기기의 기록도 그대로 남습니다. 연결만 끊습니다.',
        confirmText: '끄기',
      });
      if (!ok) return;
      delete sync.id;
      delete sync.rev;
      delete sync.lastAt;
      saveSyncMeta();
      localStorage.removeItem('lz.pass');
      paint();
    };

    setChildren(
      box,
      el('h3', { textContent: '기기 간 동기화' }),
      el('p', { className: 'sub', textContent: status }),
      el('p', {
        className: 'sub',
        textContent:
          '기록은 이 브라우저에서 암호구절로 잠근 뒤 올라갑니다. 서버에는 알아볼 수 없는 덩어리만 남아, 서버 운영자도 내용을 볼 수 없습니다. 암호구절은 기기 밖으로 나가지 않으며, 잃어버리면 되살릴 방법이 없습니다.',
      }),
      ...rows,
      el(
        'div',
        { className: 'sync-fields' },
        field('암호구절', '자료를 잠그는 문구입니다. 모든 기기에서 똑같아야 합니다.', passInput, reveal),
        field('다른 기기의 동기화 열쇠', '이 기기를 기존 것에 연결할 때만 넣습니다.', idInput)
      ),
      warn,
      el(
        'div',
        { className: 'shelf-actions' },
        startBtn,
        on ? pullBtn : null,
        joinBtn,
        on ? resetBtn : null,
        on ? offBtn : null
      )
    );
  };

  paint();
  return box;
}

/* ── 내 서재 (기록 요약) ──────────────────────────────── */

/**
 * 보드게이머용 H-index.
 *
 * "N개의 게임을 각각 N번 이상 플레이했다"의 최대 N. 한 게임만 100판 한 사람과
 * 100개를 골고루 한 사람을 구분해 준다. 총 플레이 수만 보면 안 보이는 값이다.
 */
function playHIndex() {
  const counts = Object.keys(notes)
    .map((id) => playCount(id))
    .filter(Boolean)
    .sort((a, b) => b - a);
  let h = 0;
  while (h < counts.length && counts[h] >= h + 1) h++;
  return h;
}

/** id로 게임을 찾는다. 아직 안 받은 순위대의 게임은 없을 수 있다. */
const gameById = (id) => state.data?.games.find((g) => String(g.id) === String(id));
const titleOf = (id) => {
  const g = gameById(id);
  return g ? g.kor ?? g.name : `#${id}`;
};

/**
 * 서재 통계.
 *
 * 대상은 "기록이 있는 게임"과 "표시(관심·보유·방출)를 해 둔 게임"의 합집합이다.
 * 값을 하나도 안 적고 보유 버튼만 누른 게임도 서재에 있어야 하기 때문이다.
 */
function shelfStats() {
  const ids = [...new Set([...Object.keys(notes), ...Object.keys(state.flags)])];
  let spent = 0;
  let earned = 0;
  let plays = 0;
  let rated = 0;
  let diffSum = 0;
  let diffN = 0;
  const own = []; // 보유 중
  let copies = 0; // 보유 게임의 총 개 수(같은 게임을 여러 개 가진 경우 포함)
  const tried = []; // 해봤지만 갖고 있지 않음
  const gone = []; // 방출함
  const want = []; // 관심
  const dusty = []; // 보유인데 한 번도 안 한 것
  const stale = []; // 180일 넘게 안 꺼낸 것

  for (const id of ids) {
    const n = notes[id] ?? {};
    const flag = state.flags[id];
    if (n.buy?.price != null) spent += n.buy.price;
    if (n.sell?.price != null) earned += n.sell.price;
    const pc = playCount(id);
    plays += pc;
    if (n.rating != null) {
      rated++;
      const g = gameById(id);
      if (g?.bayes != null) {
        diffSum += n.rating - g.bayes;
        diffN++;
      }
    }

    if (flag === 'own') {
      own.push(id);
      copies += ownedQty(id);
    } else if (flag === 'tried') tried.push(id);
    else if (flag === 'gone') gone.push(id);
    else if (flag === 'want') want.push(id);

    // "샀는데 안 한 것"은 지금 가지고 있는 것만 따진다. 이미 방출했다면
    // 알려줘봐야 할 수 있는 일이 없다.
    if (flag === 'own' && !pc) dusty.push(id);
    else if (flag !== 'gone') {
      const since = daysSince(lastPlayed(id));
      if (since != null && since >= 180) stale.push({ id, since });
    }
  }
  stale.sort((a, b) => b.since - a.since);
  // 보유 목록은 비싼 것부터. 관심은 목표가가 있는 것부터.
  const price = (id) => notes[id]?.buy?.price ?? -1;
  own.sort((a, b) => price(b) - price(a));
  gone.sort((a, b) => (notes[b]?.sell?.date ?? '').localeCompare(notes[a]?.sell?.date ?? ''));
  want.sort((a, b) => (notes[b]?.target ?? -1) - (notes[a]?.target ?? -1));

  return {
    tracked: ids.length,
    own,
    copies,
    tried,
    gone,
    want,
    spent,
    earned,
    net: spent - earned,
    plays,
    rated,
    avgDiff: diffN ? diffSum / diffN : null,
    // 1판당 비용은 "지금까지 쓴 돈"이 아니라 순지출 기준이다(되판 돈은 회수분).
    perPlay: plays ? Math.round((spent - earned) / plays) : null,
    hIndex: playHIndex(),
    dusty,
    stale,
  };
}

function openShelf() {
  const view = $('#shelfView');
  const s = shelfStats();

  const close = el('button', { className: 'close', textContent: '×', title: '닫기' });
  close.onclick = () => (view.hidden = true);

  const stat = (label, value, note = '') =>
    el(
      'div',
      { className: 'shelf-stat' },
      el('span', { className: 'shelf-stat-label', textContent: label }),
      el('strong', { textContent: value }),
      note ? el('span', { className: 'shelf-stat-note', textContent: note }) : null
    );

  /** 게임 목록을 눌러서 바로 상세로 갈 수 있게 */
  const gameLinks = (ids, suffix = () => '', tone = '') =>
    el(
      'div',
      { className: `shelf-links${tone ? ` tone-${tone}` : ''}` },
      ...ids.slice(0, 24).map((item) => {
        const id = item.id ?? item;
        const btn = el('button', { className: 'shelf-link', textContent: titleOf(id) + suffix(item) });
        btn.onclick = () => {
          const g = gameById(id);
          if (!g) return toast('이 게임은 아직 수집 범위 밖입니다');
          // 서재를 닫지 않는다. 닫으면 뒤에 있던 랭킹 화면으로 튕겨나가서,
          // 서재에서 게임 하나를 보고 다시 목록으로 돌아오는 흐름이 끊긴다.
          openDrawer(g);
        };
        return btn;
      }),
      ids.length > 24 ? el('span', { className: 'sub', textContent: `외 ${ids.length - 24}개` }) : null
    );

  /**
   * 목록 하나를 구역으로.
   *
   * listKey 를 주면 "카드로 보기" 버튼이 붙는다. 서재의 칩 목록은 한눈에
   * 세기에는 좋지만 표지가 없어 훑어보기에는 불편하다. 그 버튼을 누르면
   * 결과 화면이 그 목록만 담은 상태가 되어, 평소처럼 카드/표로 볼 수 있다.
   */
  const listSection = (title, ids, note, suffix, listKey) => {
    if (!ids.length) return null;

    /*
     * 구역 안에서 좁혀 보기.
     *
     * 보유가 284개쯤 되면 목록을 훑는 것만으로는 원하는 것을 못 찾는다.
     * 이름으로 찾거나, 정발된 것만 보거나, 수업에 쓸 만한 시간대만 볼 수 있게 한다.
     */
    const narrow = { q: '', kr: false, short: false };
    const apply = (list) =>
      list.filter((item) => {
        const g = gameById(item.id ?? item);
        if (!g) return !narrow.q && !narrow.kr && !narrow.short;
        if (narrow.kr && !g.kr) return false;
        if (narrow.short && !(g.maxTime != null && g.maxTime <= plan.settings.minutes)) return false;
        if (narrow.q) {
          const q = narrow.q.toLowerCase();
          const hit =
            g.kor?.toLowerCase().includes(q) ||
            g.name?.toLowerCase().includes(q) ||
            g.korAlt?.some((n) => n.toLowerCase().includes(q));
          if (!hit) return false;
        }
        return true;
      });

    const body = el('div', {});
    // 목록 ↔ 카드 전환. 어느 쪽으로 봤는지는 다음에 열 때도 유지된다.
    const modeKey = `lz.shelfView.${listKey ?? title}`;
    let asCards = localStorage.getItem(modeKey) !== 'list';

    const toggle = el('button', { className: 'ghost-btn' });

    const countLabel = el('span', { className: 'sub' });

    const paint = () => {
      toggle.textContent = asCards ? '목록으로' : '카드로';
      localStorage.setItem(modeKey, asCards ? 'cards' : 'list');
      const shown = apply(ids);
      countLabel.textContent =
        shown.length === ids.length ? '' : `${ids.length}개 중 ${shown.length}개`;
      setChildren(
        body,
        shown.length
          ? asCards
            ? shelfCards(shown, suffix)
            : gameLinks(shown, suffix, listKey)
          : el('p', { className: 'sub', textContent: '조건에 맞는 게임이 없습니다.' })
      );
    };

    toggle.onclick = () => {
      asCards = !asCards;
      paint();
    };

    // 좁혀 보기 줄
    const search = el('input', {
      type: 'search',
      className: 'sync-input shelf-narrow-q',
      placeholder: '이 목록에서 이름으로 찾기',
    });
    let qt;
    search.oninput = () => {
      clearTimeout(qt);
      qt = setTimeout(() => {
        narrow.q = search.value.trim();
        paint();
      }, 160);
    };

    const chip = (label, key, title) => {
      const b = el('button', { className: 'chip', textContent: label, title });
      b.onclick = () => {
        narrow[key] = !narrow[key];
        b.classList.toggle('on', narrow[key]);
        paint();
      };
      return b;
    };

    const narrowRow = el(
      'div',
      { className: 'shelf-narrow' },
      search,
      el(
        'div',
        { className: 'chips' },
        chip('정발', 'kr', '한글 발매명이 있거나 국내 발매사가 등록된 게임'),
        chip(`${plan.settings.minutes}분 이내`, 'short', '수업 한 차시 안에 끝나는 게임')
      ),
      countLabel
    );

    paint();

    return el(
      'section',
      {},
      el(
        'div',
        { className: 'shelf-section-head' },
        el('h3', { textContent: `${title} (${ids.length})` }),
        el(
          'div',
          { className: 'shelf-section-actions' },
          toggle,
          listKey
            ? (() => {
                const b = el('button', { className: 'ghost-btn', textContent: '결과 화면에서 보기 →' });
                b.onclick = () => showListInResults(listKey);
                return b;
              })()
            : null
        )
      ),
      note ? el('p', { className: 'sub', textContent: note }) : null,
      // 목록이 길어지면 눈으로 훑기 어렵다. 8개부터 좁혀 보기 줄을 붙인다.
      ids.length >= 8 ? narrowRow : null,
      body
    );
  };

  /**
   * 서재 안에서 표지 카드로 보여준다.
   *
   * 이름만 늘어놓은 칩은 개수를 세기엔 좋지만 표지가 없어 고르기 어렵다.
   * 결과 화면의 카드를 그대로 쓰되, 점수는 지금 화면의 필터 결과에서만
   * 계산되므로(서재 게임은 걸러져 있을 수 있다) 없으면 생략한다.
   */
  const shelfCards = (ids, suffix = () => '') => {
    const shown = ids.slice(0, SHELF_CARD_MAX);
    const grid = el(
      'div',
      { className: 'card-grid shelf-cards' },
      ...shown.map((item) => {
        const id = item.id ?? item;
        const g = gameById(id);
        if (!g) {
          return el('div', { className: 'game-card missing' }, el('div', { className: 'card-body' },
            el('div', { className: 'card-title', textContent: titleOf(id) }),
            el('div', { className: 'card-sub', textContent: '수집 범위 밖' })));
        }
        const card = renderCard(g);
        const tag = suffix(item);
        if (tag) {
          card.querySelector('.card-stats')?.prepend(
            el('span', { className: 'card-note-tag', textContent: tag.replace(/^ · /, '') })
          );
        }
        return card;
      })
    );
    return ids.length > SHELF_CARD_MAX
      ? el('div', {}, grid, el('p', { className: 'sub', textContent: `외 ${ids.length - SHELF_CARD_MAX}개 — "결과 화면에서 보기"로 전부 볼 수 있습니다.` }))
      : grid;
  };

  const priceTag = (id) => {
    const p = notes[id]?.buy?.price;
    const q = notes[id]?.qty;
    // 두 개 이상은 눈에 띄어야 한다(수업에서 모둠 수를 채우는 데 쓴다)
    return (p == null ? '' : ` · ${won(p)}`) + (q > 1 ? ` · ${q}개` : '');
  };
  const targetTag = (id) => {
    const t = notes[id]?.target;
    return t == null ? '' : ` · 목표 ${won(t)}`;
  };
  // 체험은 값을 치를 일이 없으니 내 평점을 달아 준다
  const ratingTag = (id) => {
    const r = notes[id]?.rating;
    return r == null ? '' : ` · ${r}점`;
  };
  const soldTag = (id) => {
    const pf = profit(id);
    return pf == null ? '' : ` · ${pf >= 0 ? '+' : '−'}${Math.abs(pf).toLocaleString('ko-KR')}원`;
  };

  setChildren(
    view,
    close,
    el('h2', { textContent: '내 서재' }),
    s.tracked
      ? el('p', {
          className: 'sub',
          textContent: `보유 ${s.own.length} · 체험 ${s.tried.length} · 방출 ${s.gone.length} · 관심 ${s.want.length} (기록·표시가 있는 게임 ${s.tracked}개)`,
        })
      : el('p', {
          className: 'sub',
          textContent:
            '아직 비어 있습니다. 표에서 ● 보유를 누르거나, 게임을 열어 "내 기록"에 구입가를 적으면 여기에 쌓입니다.',
        }),

    el(
      'div',
      { className: 'shelf-stats' },
      stat(
        '보유 중',
        `${s.own.length}개`,
        // 여러 개 가진 게임이 있으면 총 개 수도 함께 보여준다
        s.copies > s.own.length ? `모두 ${s.copies}개` : s.gone.length ? `방출 ${s.gone.length}개` : ''
      ),
      stat('쓴 돈', won(s.spent)),
      stat('되판 돈', won(s.earned)),
      stat('순지출', won(s.net), s.earned ? '쓴 돈 − 되판 돈' : ''),
      stat('총 플레이', `${s.plays}판`),
      stat('1판당 비용', s.perPlay == null ? '–' : won(s.perPlay), '순지출 ÷ 총 플레이'),
      stat('H-지수', String(s.hIndex), `${s.hIndex}개를 각각 ${s.hIndex}판 이상`),
      stat(
        'BGG와의 차이',
        s.avgDiff == null ? '–' : `${s.avgDiff > 0 ? '+' : ''}${s.avgDiff.toFixed(2)}`,
        s.avgDiff == null ? `내가 매긴 평점 ${s.rated}개` : s.avgDiff > 0 ? '내가 더 후하다' : '내가 더 짜다'
      )
    ),

    listSection('보유 중', s.own, '표에서 ● 를 누른 게임입니다.', priceTag, 'own'),
    listSection('체험', s.tried, '해봤지만 갖고 있지는 않은 게임입니다.', ratingTag, 'tried'),
    listSection('방출함', s.gone, '가지고 있었지만 이제 없는 게임입니다.', soldTag, 'gone'),
    listSection('관심', s.want, '★ 로 담아둔 게임입니다.', targetTag, 'want'),

    listSection(
      '사놓고 아직 안 한 게임',
      s.dusty,
      '보유 중인데 플레이 기록이 없습니다.',
      priceTag,
      'unplayed'
    ),

    s.stale.length
      ? el(
          'section',
          {},
          el('h3', { textContent: `한동안 안 꺼낸 게임 (${s.stale.length})` }),
          el('p', { className: 'sub', textContent: '마지막 플레이가 180일 이상 지났습니다.' }),
          gameLinks(s.stale, (x) => ` · ${x.since}일`)
        )
      : null,

    syncSection(),

    // ── 백업
    el(
      'section',
      { className: 'shelf-backup' },
      el('h3', { textContent: '백업' }),
      el('p', {
        className: 'sub',
        textContent:
          '기록은 이 브라우저에만 저장됩니다. 브라우저 데이터를 지우면 함께 사라지므로, 가끔 파일로 내보내 두세요.',
      }),
      el(
        'div',
        { className: 'shelf-actions' },
        (() => {
          const b = el('button', { className: 'ghost-btn', textContent: '기록 내보내기 (JSON)' });
          b.onclick = exportNotes;
          return b;
        })(),
        (() => {
          const b = el('button', { className: 'ghost-btn', textContent: '기록 가져오기' });
          b.onclick = importNotes;
          return b;
        })()
      )
    )
  );
  view.hidden = false;
}

/** 기록 + 관심/보유 표시를 한 파일로 내보낸다 */
function exportNotes() {
  const payload = {
    kind: 'boardgame-ranking-lab/notes',
    version: 1,
    exportedAt: new Date().toISOString(),
    flags: state.flags,
    notes,
    places,
    plan,
  };
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  );
  const a = el('a', { href: url, download: `보드게임-내기록-${today()}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast('기록을 내보냈습니다');
}

/**
 * 파일에서 기록을 되살린다.
 *
 * 지금 기록을 통째로 갈아엎지 않고 게임 단위로 합친다. 다른 기기에서 적은
 * 것을 가져올 때 이쪽 기록이 사라지면 곤란하기 때문이다. 같은 게임이 양쪽에
 * 있으면 물어본다.
 */
function importNotes() {
  const input = el('input', { type: 'file', accept: 'application/json,.json' });
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      return toast('JSON 파일을 읽지 못했습니다');
    }
    if (data?.kind !== 'boardgame-ranking-lab/notes' || !data.notes) {
      return toast('이 사이트에서 내보낸 파일이 아닙니다');
    }

    const incoming = Object.keys(data.notes);
    const clash = incoming.filter((id) => notes[id]);
    if (clash.length) {
      const ok = await confirmDialog({
        title: `${clash.length}개 게임의 기록이 겹칩니다`,
        body: `가져온 파일의 내용으로 덮어씁니다. 겹치지 않는 ${incoming.length - clash.length}개는 그대로 추가됩니다. 지금 기록을 먼저 내보내 두는 편이 안전합니다.`,
        confirmText: '덮어쓰기',
        danger: true,
      });
      if (!ok) return;
    }

    Object.assign(notes, data.notes);
    if (data.flags) Object.assign(state.flags, data.flags);
    if (data.places) {
      for (const kind of ['buy', 'sell']) {
        places[kind] = [...new Set([...(places[kind] ?? []), ...(data.places[kind] ?? [])])];
      }
      savePlaces();
    }
    // 수업 계획은 통째로 들여온다(달에서 뺀 것과 안 담은 것을 구별할 수 없어 합치지 않는다)
    if (data.plan?.months) {
      plan.settings = data.plan.settings ?? plan.settings;
      plan.months = data.plan.months;
      savePlan();
    }
    saveNotes();
    saveFlags();
    autoShowNoteColumns();
    renderHead();
    recompute();
    $('#shelfView').hidden = true;
    toast(`${incoming.length}개 게임의 기록을 가져왔습니다`);
  };
  input.click();
}

/* ── UI 구성 ──────────────────────────────────────────── */
function buildSliders() {
  const box = $('#sliders');
  box.replaceChildren(
    ...AXES.map((axis) => {
      const val = el('span', { className: 'val' });
      const paintVal = (v) => {
        val.textContent = v > 0 ? `+${v}` : String(v);
        val.className = `val ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}`.trim();
      };
      paintVal(state.weights[axis.key]);

      const input = el('input', {
        type: 'range',
        min: -100,
        max: 100,
        step: 5,
        value: state.weights[axis.key],
      });
      input.dataset.axis = axis.key;
      input.oninput = () => {
        state.weights[axis.key] = Number(input.value);
        paintVal(Number(input.value)); // 숫자는 바로 바꿔 손끝 반응을 유지한다
        markPreset();
        recomputeSoon();
      };
      return el(
        'div',
        { className: 'slider' },
        el('label', { textContent: axis.label }),
        val,
        el('div', { className: 'note', textContent: axis.note }),
        input
      );
    })
  );
}

function syncSliders() {
  for (const input of document.querySelectorAll('#sliders input[type=range]')) {
    const key = input.dataset.axis;
    const v = state.weights[key];
    input.value = v;
    const val = input.parentElement.querySelector('.val');
    val.textContent = v > 0 ? `+${v}` : String(v);
    val.className = `val ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}`.trim();
  }
}

function markPreset() {
  const current = JSON.stringify(state.weights);
  for (const btn of document.querySelectorAll('.preset-btn')) {
    btn.classList.toggle('on', JSON.stringify(PRESETS[btn.textContent]) === current);
  }
  renderPanelSummaries();
}

/**
 * 접힌 패널의 제목 옆에 붙는 한 줄 요약.
 *
 * 접었을 때 "지금 무슨 설정이었더라"를 다시 펴서 확인하게 만들면 접는 의미가 없다.
 */
function renderPanelSummaries() {
  const scoreBox = $('#scoreSummary');
  if (scoreBox) {
    const current = JSON.stringify(state.weights);
    const preset = Object.keys(PRESETS).find((n) => JSON.stringify(PRESETS[n]) === current);
    const used = AXES.filter((a) => state.weights[a.key]);
    scoreBox.textContent = preset
      ? `· ${preset}`
      : `· 직접 조절 (${used.map((a) => `${a.label} ${state.weights[a.key] > 0 ? '+' : ''}${state.weights[a.key]}`).join(', ')})`;
  }

  const filterBox = $('#filterSummary');
  if (filterBox) {
    const f = state.filters;
    const def = DEFAULT_FILTERS();
    let n = 0;
    for (const [k, v] of Object.entries(f)) {
      if (k === 'q') continue; // 검색은 상단바에 이미 보인다
      if (k === 'mech' || k === 'cat') n += Object.keys(v).length;
      else if (Array.isArray(v)) n += v.length ? 1 : 0;
      else if (v !== def[k]) n += 1;
    }
    filterBox.textContent = n ? `· ${n}개 적용` : '· 전체';
  }
}

/** 패널 제목의 ▾ 를 눌러 접고 편다. 상태는 브라우저에 남는다. */
function initCollapsibles() {
  for (const btn of document.querySelectorAll('.collapse-btn')) {
    const panel = btn.closest('.panel');
    const key = `lz.panel.${btn.dataset.panel}`;
    const apply = (collapsed) => {
      panel.classList.toggle('collapsed', collapsed);
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.title = collapsed ? '펴기' : '접기';
      btn.setAttribute('aria-label', `${panel.querySelector('h2').textContent.trim()} ${btn.title}`);
    };
    apply(localStorage.getItem(key) === 'collapsed');
    btn.onclick = () => {
      const collapsed = !panel.classList.contains('collapsed');
      localStorage.setItem(key, collapsed ? 'collapsed' : 'open');
      apply(collapsed);
    };
  }
  renderPanelSummaries();
}

function buildPresets() {
  $('#presets').replaceChildren(
    ...Object.keys(PRESETS).map((name) => {
      const btn = el('button', { className: 'preset-btn', textContent: name });
      btn.onclick = () => {
        state.weights = { ...PRESETS[name] };
        syncSliders();
        markPreset();
        state.sort = { key: 'score', dir: -1 };
        renderHead();
        recompute();
      };
      return btn;
    })
  );
}

/** 숫자 범위 입력 두 개 */
function rangeInputs(container, minKey, maxKey, { min, max, step = 1, labelEl, unit = '' }) {
  const mk = (key, ph) => {
    const input = el('input', { type: 'number', placeholder: ph, min, max, step });
    if (state.filters[key] != null) input.value = state.filters[key];
    input.oninput = () => {
      state.filters[key] = input.value === '' ? null : Number(input.value);
      updateLabel();
      recompute();
    };
    return input;
  };
  const a = mk(minKey, String(min));
  const b = mk(maxKey, String(max));

  const updateLabel = () => {
    if (!labelEl) return;
    const lo = state.filters[minKey];
    const hi = state.filters[maxKey];
    labelEl.textContent =
      lo == null && hi == null ? '전체' : `${lo ?? min} – ${hi ?? max}${unit}`;
  };
  updateLabel();

  container.replaceChildren(a, el('span', { textContent: '~' }), b);
  container._sync = () => {
    a.value = state.filters[minKey] ?? '';
    b.value = state.filters[maxKey] ?? '';
    updateLabel();
  };
}

/** 값을 즉시 넣어주는 단축 칩 */
function quickChips(container, options, apply) {
  container.replaceChildren(
    ...options.map(({ label, values }) => {
      const btn = el('button', { className: 'chip', textContent: label });
      btn.onclick = () => {
        const active = btn.classList.contains('on');
        container.querySelectorAll('.chip').forEach((c) => c.classList.remove('on'));
        if (!active) btn.classList.add('on');
        apply(active ? null : values);
        recompute();
      };
      return btn;
    })
  );
}

function buildTagBox(box, facetList, bucket) {
  const kind = bucket === 'mech' ? 'mechanics' : 'categories';
  box.replaceChildren(
    ...facetList.slice(0, 90).map(({ name, count }) => {
      const tag = el('button', {
        className: 'tag',
        textContent: `${term(kind, name).ko} ${count}`,
        title: termTitle(kind, name),
      });
      const paint = () => {
        tag.className = `tag ${state.filters[bucket][name] ?? ''}`.trim();
      };
      paint();
      tag.onclick = () => {
        // 클릭할 때마다 포함 → 제외 → 해제 순으로 돈다
        const cur = state.filters[bucket][name];
        if (!cur) state.filters[bucket][name] = 'include';
        else if (cur === 'include') state.filters[bucket][name] = 'exclude';
        else delete state.filters[bucket][name];
        paint();
        recompute();
      };
      return tag;
    })
  );
}

/** 내 목록 갈래를 고르는 칩. 서재의 목록을 표/카드로 그대로 훑기 위한 통로다. */
const LIST_CHIPS = [
  { key: 'want', label: '★ 관심' },
  { key: 'own', label: '● 보유' },
  { key: 'tried', label: '◆ 체험' },
  { key: 'gone', label: '○ 방출' },
  { key: 'unplayed', label: '아직 안 한 것' },
  { key: 'rated', label: '평점 매김' },
];

function buildListChips() {
  const box = $('#listChips');
  if (!box) return;
  setChildren(
    box,
    ...LIST_CHIPS.map(({ key, label }) => {
      const btn = el('button', {
        className: `chip${state.filters.list === key ? ' on' : ''}`,
        textContent: label,
      });
      btn.onclick = () => {
        // 같은 칩을 다시 누르면 해제
        state.filters.list = state.filters.list === key ? null : key;
        buildListChips();
        syncListLabel();
        recompute();
      };
      return btn;
    })
  );
  syncListLabel();
}

function syncListLabel() {
  const label = $('#listLabel');
  if (!label) return;
  const hit = LIST_CHIPS.find((c) => c.key === state.filters.list);
  // 칩 라벨 앞의 기호는 떼고 이름만 보여준다
  label.textContent = hit ? hit.label.replace(/^[★●◆○✕]\s*/, '') : '전체';
}

/** 서재에서 목록 하나를 눌렀을 때, 그 목록만 담긴 결과 화면으로 넘어간다 */
function showListInResults(key) {
  state.filters.list = key;
  buildListChips();
  $('#shelfView').hidden = true;
  $('#drawer').hidden = true;
  recompute();
  $('#tableWrap').scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function buildFilters() {
  const f = state.filters;

  // 인원
  const chips = $('#playersChips');
  chips.replaceChildren(
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((p) => {
      const btn = el('button', { className: 'chip', textContent: `${p}인` });
      btn.onclick = () => {
        const i = f.players.indexOf(p);
        if (i >= 0) f.players.splice(i, 1);
        else f.players.push(p);
        btn.classList.toggle('on');
        $('#playersLabel').textContent = f.players.length
          ? f.players.sort((a, b) => a - b).join(', ') + '인'
          : '전체';
        recompute();
      };
      return btn;
    })
  );
  $('#strictPlayers').onchange = (e) => {
    f.strictPlayers = e.target.checked;
    recompute();
  };

  rangeInputs($('#weightRange'), 'weightMin', 'weightMax', {
    min: 1,
    max: 5,
    step: 0.1,
    labelEl: $('#weightLabel'),
  });
  quickChips(
    $('#weightChips'),
    [
      { label: '가벼움 ~2.0', values: [null, 2.0] },
      { label: '중간 2~3', values: [2.0, 3.0] },
      { label: '무거움 3~4', values: [3.0, 4.0] },
      { label: '아주 무거움 4+', values: [4.0, null] },
    ],
    (v) => {
      f.weightMin = v ? v[0] : null;
      f.weightMax = v ? v[1] : null;
      $('#weightRange')._sync();
    }
  );

  rangeInputs($('#timeRange'), 'timeMin', 'timeMax', {
    min: 5,
    max: 600,
    step: 5,
    labelEl: $('#timeLabel'),
    unit: '분',
  });
  $('#timeByMax').onchange = (e) => {
    f.timeByMax = e.target.checked;
    recompute();
  };

  const thisYear = new Date().getFullYear();
  rangeInputs($('#yearRange'), 'yearMin', 'yearMax', {
    min: 1950,
    max: thisYear,
    labelEl: $('#yearLabel'),
  });
  quickChips(
    $('#yearChips'),
    [
      { label: '3년 내', values: [thisYear - 3, null] },
      { label: '5년 내', values: [thisYear - 5, null] },
      { label: '10년 내', values: [thisYear - 10, null] },
      { label: '고전 ~2000', values: [null, 2000] },
    ],
    (v) => {
      f.yearMin = v ? v[0] : null;
      f.yearMax = v ? v[1] : null;
      $('#yearRange')._sync();
    }
  );

  const lastRank = state.data.games.at(-1)?.rank ?? 1500;
  rangeInputs($('#rankRange'), 'rankMin', 'rankMax', {
    min: 1,
    max: lastRank,
    labelEl: $('#rankLabel'),
  });
  // 1만 개를 한 줄씩 스크롤해 내려가는 대신 순위대를 바로 집는다.
  // 수집 범위(LIMIT)를 줄여서 빌드하면 뒤쪽 구간은 빈 칩이 되므로 잘라낸다.
  const rankBands = [
    { label: 'TOP 100', values: [null, 100] },
    { label: '~500', values: [null, 500] },
    { label: '500–2000', values: [500, 2000] },
    { label: '2000–5000', values: [2000, 5000] },
    { label: `5000–${lastRank.toLocaleString('ko-KR')}`, values: [5000, null] },
  ].filter((b) => (b.values[0] ?? 0) < lastRank);
  quickChips(
    $('#rankChips'),
    rankBands,
    (v) => {
      f.rankMin = v ? v[0] : null;
      f.rankMax = v ? v[1] : null;
      $('#rankRange')._sync();
    }
  );
  rangeInputs($('#votesRange'), 'votesMin', 'votesMax', {
    min: 0,
    max: 200000,
    step: 100,
    labelEl: $('#votesLabel'),
  });

  buildTagBox($('#mechBox'), state.data.facets.mechanics, 'mech');
  buildTagBox($('#catBox'), state.data.facets.categories, 'cat');

  buildListChips();

  for (const [id, key] of [
    ['risingOnly', 'risingOnly'],
    ['noTextOnly', 'noTextOnly'],
    ['krOnly', 'krOnly'],
    ['myListOnly', 'myListOnly'],
    ['hideExcluded', 'hideExcluded'],
  ]) {
    const box = document.getElementById(id);
    box.checked = f[key];
    box.onchange = () => {
      f[key] = box.checked;
      recompute();
    };
  }
}

/* ── URL 상태 ─────────────────────────────────────────── */
function syncUrl() {
  const p = new URLSearchParams();
  const w = AXES.map((a) => state.weights[a.key]).join(',');
  if (w !== AXES.map((a) => PRESETS['긱 기본'][a.key]).join(',')) p.set('w', w);

  const f = state.filters;
  const def = DEFAULT_FILTERS();
  for (const [k, v] of Object.entries(f)) {
    if (k === 'mech' || k === 'cat') {
      const s = Object.entries(v)
        .map(([n, m]) => (m === 'exclude' ? '!' : '') + n)
        .join('|');
      if (s) p.set(k, s);
    } else if (Array.isArray(v)) {
      if (v.length) p.set(k, v.join(','));
    } else if (v !== def[k] && v != null && v !== '') {
      p.set(k, String(v));
    }
  }
  if (state.sort.key !== 'score' || state.sort.dir !== -1) {
    p.set('sort', `${state.sort.key}:${state.sort.dir}`);
  }
  history.replaceState(null, '', p.toString() ? `?${p}` : location.pathname);
}

function loadUrl() {
  const p = new URLSearchParams(location.search);
  if (p.has('w')) {
    const vals = p.get('w').split(',').map(Number);
    AXES.forEach((a, i) => {
      if (Number.isFinite(vals[i])) state.weights[a.key] = vals[i];
    });
  }
  const f = state.filters;
  for (const [k, raw] of p.entries()) {
    if (k === 'w' || k === 'sort') continue;
    if (k === 'mech' || k === 'cat') {
      for (const item of raw.split('|')) {
        if (!item) continue;
        const ex = item.startsWith('!');
        f[k][ex ? item.slice(1) : item] = ex ? 'exclude' : 'include';
      }
    } else if (k === 'players') {
      f.players = raw.split(',').map(Number).filter(Boolean);
    } else if (typeof f[k] === 'boolean') {
      f[k] = raw === 'true';
    } else if (k in f) {
      f[k] = raw === '' ? null : Number.isNaN(Number(raw)) ? raw : Number(raw);
    }
  }
  if (p.has('sort')) {
    const [key, dir] = p.get('sort').split(':');
    if (SORT_VALUE[key]) state.sort = { key, dir: Number(dir) || -1 };
  }
}

/* ── 기타 액션 ────────────────────────────────────────── */

/** 필터·가중치·정렬·검색을 처음 상태로 되돌린다 */
function goHome() {
  state.filters = DEFAULT_FILTERS();
  state.weights = { ...PRESETS['긱 기본'] };
  state.sort = { key: 'score', dir: -1 };
  state.compare = [];

  $('#drawer').hidden = true;
  $('#compareView').hidden = true;
  $('#search').value = '';
  $('#compactMode').checked = false;
  document.body.classList.remove('compact');

  buildFilters();
  syncSliders();
  markPreset();
  renderHead();
  refreshCompareUi();
  recompute();

  $('#tableWrap').scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function toast(msg, undo = null) {
  const t = $('#toast');
  t.replaceChildren(el('span', { textContent: msg }));

  if (undo) {
    const btn = el('button', { className: 'toast-action', textContent: undo.label });
    btn.onclick = () => {
      clearTimeout(toast._timer);
      t.hidden = true;
      undo.action();
    };
    t.append(btn);
  }

  t.hidden = false;
  clearTimeout(toast._timer);
  // 실행 취소 버튼이 있으면 누를 시간을 넉넉히 준다
  toast._timer = setTimeout(() => (t.hidden = true), undo ? 7000 : 2200);
}

function exportCsv() {
  const head = ['순위', '점수', '이름', '한글명', '국내정발', '국내발매사', '내평점', '보유수량', '플레이수', '마지막플레이', '구입가', '판매가', '1판당비용', '연도', '난이도', '최소인원', '최대인원', '추천인원', '최소시간', '최대시간', 'BGG평점', '유저평점', '평가수', '30일변동'];
  const rows = state.view.map((g) => [
    g.rank,
    g._score100,
    g.name,
    g.kor ?? '',
    g.kr ? 'O' : '',
    g.krPub ?? '',
    noteOf(g.id)?.rating ?? '',
    ownedQty(g.id) || '',
    playCount(g.id) || '',
    lastPlayed(g.id) ?? '',
    noteOf(g.id)?.buy?.price ?? '',
    noteOf(g.id)?.sell?.price ?? '',
    costPerPlay(g.id) ?? '',
    g.year,
    g.weight,
    g.minPlayers,
    g.maxPlayers,
    (g.best ?? []).join(' '),
    g.minTime,
    g.maxTime,
    g.bayes,
    g.average,
    g.votes,
    g.delta?.[30]?.rank ?? '',
  ]);
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = '﻿' + [head, ...rows].map((r) => r.map(esc).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = el('a', { href: url, download: `boardgames-${state.data.date}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* ── 화면 모드 ────────────────────────────────────────────
 * 시스템 → 라이트 → 다크 순으로 도는 3단계. 예전에는 라이트/다크만
 * 오갔는데, 그러면 한번 누른 뒤로는 기기 설정을 다시 따라갈 수 없었다. */
const THEMES = [
  { key: 'system', label: '시스템', icon: '◐' },
  { key: 'light', label: '라이트', icon: '☀' },
  { key: 'dark', label: '다크', icon: '☾' },
];

function applyTheme(key) {
  if (key === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = key;

  const t = THEMES.find((x) => x.key === key) ?? THEMES[0];
  const btn = $('#themeToggle');
  if (btn) {
    btn.querySelector('.theme-icon').textContent = t.icon;
    btn.querySelector('.theme-label').textContent = t.label;
    btn.title = `화면 모드: ${t.label} (눌러서 전환)`;
    btn.setAttribute('aria-label', btn.title);
  }
}

function initTheme() {
  const saved = localStorage.getItem('lz.theme');
  let current = THEMES.some((t) => t.key === saved) ? saved : 'system';
  applyTheme(current);

  $('#themeToggle').onclick = () => {
    const i = THEMES.findIndex((t) => t.key === current);
    current = THEMES[(i + 1) % THEMES.length].key;
    localStorage.setItem('lz.theme', current);
    applyTheme(current);
  };
}

/* ── 시작 ─────────────────────────────────────────────── */
async function main() {
  initTheme();
  initDrawerResize();

  const res = await fetch(versioned(CONFIG.DATA_URL ?? 'data/games.json'));
  if (!res.ok) {
    $('#stamp').textContent = 'data/games.json 을 불러오지 못했습니다. npm run sync 를 먼저 실행하세요.';
    return;
  }
  state.data = await res.json();
  attachPercentiles(state.data.games);

  loadUrl();

  $('#stamp').textContent = `BGG ${state.data.date} 기준 · 상위 ${state.data.count.toLocaleString('ko-KR')}개`;

  buildPresets();
  buildSliders();
  buildFilters();
  // 열 구성은 renderHead 보다 먼저 정해야 머리글과 본문이 어긋나지 않는다.
  // 기록이 이미 있으면 "내 기록" 열을 켠 채로 시작한다.
  state.showNotes = Object.keys(notes).length > 0;
  $('#showNotes').checked = state.showNotes;
  renderHead();
  markPreset();
  initCollapsibles();

  // URL로 들어온 필터 값을 UI에 반영
  $('#search').value = state.filters.q;
  state.filters.players.forEach((p) => {
    $('#playersChips').children[p - 1]?.classList.add('on');
  });
  $('#strictPlayers').checked = state.filters.strictPlayers;
  $('#timeByMax').checked = state.filters.timeByMax;

  let searchTimer;
  $('#search').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.q = e.target.value.trim();
      recompute();
    }, 160);
  };

  $('#showNotes').onchange = (e) => {
    state.showNotes = e.target.checked;
    renderHead();
    recompute();
  };
  $('#myShelf').onclick = openShelf;
  $('#myPlan').onclick = openPlan;
  $('#myStandards').onclick = () => openStandards().catch((e) => toast('성취기준 자료를 불러오지 못했습니다: ' + e.message));

  // 다른 기기에서 적은 것을 열자마자 받아온다. 실패해도 사이트는 그대로 쓴다.
  if (sync.id && passphrase() && CONFIG.LIVE_PROXY) {
    syncPull().catch(() => toast('동기화 서버에 연결하지 못했습니다'));
    // 폰을 주머니에서 꺼내 다시 볼 때도 최신이 되게 한다
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncPull().catch(() => {});
    });
  }

  applyViewMode();

  $('#tableWrap').onscroll = (e) => {
    const box = e.target;
    if (box.scrollTop + box.clientHeight > box.scrollHeight - 400) renderMore();
    // 한참 내려왔을 때만 "맨 위로"를 띄운다
    $('#toTop').hidden = box.scrollTop < 600;
  };

  $('#toTop').onclick = () => $('#tableWrap').scrollTo({ top: 0, behavior: 'smooth' });

  $('#viewMode').onclick = (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn || btn.dataset.view === state.viewMode) return;
    state.viewMode = btn.dataset.view;
    applyViewMode();
    recompute();
  };

  // 사이드바를 접으면 표가 화면 전체 폭을 쓴다
  const sidebarKey = 'lz.sidebar';
  if (localStorage.getItem(sidebarKey) === 'off') $('#workspace').classList.add('solo');
  $('#sidebarToggle').onclick = () => {
    const solo = $('#workspace').classList.toggle('solo');
    localStorage.setItem(sidebarKey, solo ? 'off' : 'on');
  };

  // 로고 = 처음 화면. 새로고침 대신 상태만 되돌려 즉시 반응하게 한다.
  // 관심·보유·제외 목록은 내가 만든 자료이므로 건드리지 않는다.
  $('#homeLink').onclick = (e) => {
    // 새 탭으로 열기(ctrl/cmd/가운데 버튼)는 그대로 둔다
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    goHome();
  };

  $('#compactMode').onchange = (e) => document.body.classList.toggle('compact', e.target.checked);
  $('#copyLink').onclick = async () => {
    await navigator.clipboard.writeText(location.href);
    toast('현재 필터·가중치가 담긴 링크를 복사했습니다');
  };
  $('#exportCsv').onclick = exportCsv;
  $('#resetFilters').onclick = () => {
    state.filters = DEFAULT_FILTERS();
    buildFilters();
    $('#search').value = '';
    recompute();
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // 위에 떠 있는 것부터 닫는다 (상세 80 > 서재·비교 70)
      if (!$('#drawer').hidden) {
        $('#drawer').hidden = true;
        document.querySelectorAll('#tableWrap .open').forEach((r) => r.classList.remove('open'));
      } else if (!$('#shelfView').hidden) $('#shelfView').hidden = true;
      else if (!$('#compareView').hidden) $('#compareView').hidden = true;
    }
    if (e.key === '/' && document.activeElement !== $('#search')) {
      e.preventDefault();
      $('#search').focus();
    }
  });

  recompute();
}

main();
