const STORAGE_KEY = 'candy_vocab_local_v1';
const ORDER = { F: 0, L: 1, P: 2 };
const POOLS = ['ALL', 'FFF', 'LLL', 'PPP', 'FFL', 'FFP', 'FLL', 'LLP', 'FPP', 'LPP', 'FLP'];

const DEFAULT_PROFILE = {
  nickname: '초록여우',
  grade: 2,
  classNo: 1,
  totalXp: 0,
  streak: 0,
  bestStreak: 0,
  candies: { F: 6, L: 6, P: 6 },
  badges: {}
};

const SAMPLE_RANKINGS = {
  personalTop: [
    { nickname: '달빛사과', grade: 2, classNo: 3, xp: 420 },
    { nickname: '한문러버', grade: 2, classNo: 1, xp: 360 },
    { nickname: '독일어노트', grade: 1, classNo: 5, xp: 310 }
  ],
  classBoard: { '2-1': 840, '2-3': 790, '1-5': 620 },
  gradeBoard: { 2: 1630, 1: 1120, 3: 940 }
};

let profile = loadProfile();
let words = [];
let badges = [];
let currentQ = null;
let activeSubject = 'ALL';
let activeRankTab = 'personal';
let mixSelection = [];
let activeDexPool = 'ALL';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_PROFILE);
    return { ...structuredClone(DEFAULT_PROFILE), ...JSON.parse(raw) };
  } catch {
    return structuredClone(DEFAULT_PROFILE);
  }
}

function saveProfile() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
}

function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/).slice(1);
  return lines.map((line) => {
    const cols = [];
    let cur = '', inQ = false;
    for (const ch of line) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) { cols.push(cur); cur = ''; }
      else cur += ch;
    }
    cols.push(cur);
    return {
      subject: cols[0],
      itemId: cols[1],
      prompt: cols[2],
      answer: cols[3],
      distractors: (cols[4] || '').split('|').filter(Boolean),
      tier: Number(cols[5] || 1)
    };
  });
}

async function loadStaticData() {
  const [csvRes, badgeRes] = await Promise.all([
    fetch('./data/words.csv'),
    fetch('./data/badges.json')
  ]);
  words = parseCsv(await csvRes.text());
  badges = await badgeRes.json();
  renderTopbar();
  renderRankList();
  renderDexFilters();
  nextQuestion();
  renderDex();
}

function makePoolKey(arr) {
  return [...arr].sort((a, b) => ORDER[a] - ORDER[b]).join('');
}

function pickBadgeFromPool(poolKey) {
  const poolItems = badges.filter((b) => b.pool === poolKey);
  if (!poolItems.length) return badges[0];
  const ssr = poolItems.filter((b) => b.rarity === 'SSR');
  const r = poolItems.filter((b) => b.rarity === 'R');
  const n = poolItems.filter((b) => b.rarity === 'N');
  const roll = Math.random() * 100;
  let bucket = n.length ? n : (r.length ? r : ssr);
  if (roll < 10 && ssr.length) bucket = ssr;
  else if (roll < 40 && r.length) bucket = r;
  return bucket[Math.floor(Math.random() * bucket.length)];
}

function renderTopbar() {
  document.getElementById('user-badge').textContent =
    `${profile.nickname} (${profile.grade}-${profile.classNo})`;
  document.getElementById('stat-xp').textContent = profile.totalXp ?? 0;
  document.getElementById('stat-streak').textContent = profile.streak ?? 0;
  document.getElementById('candy-F').textContent = profile.candies?.F ?? 0;
  document.getElementById('candy-L').textContent = profile.candies?.L ?? 0;
  document.getElementById('candy-P').textContent = profile.candies?.P ?? 0;
}

function renderRankList() {
  const el = document.getElementById('rank-list');
  if (activeRankTab === 'personal') {
    const merged = [
      ...SAMPLE_RANKINGS.personalTop,
      {
        nickname: `${profile.nickname} (나)`,
        grade: profile.grade,
        classNo: profile.classNo,
        xp: profile.totalXp
      }
    ].sort((a, b) => b.xp - a.xp);
    el.innerHTML = merged
      .slice(0, 10)
      .map((r) => `<li><b>${r.nickname}</b> (${r.grade}-${r.classNo}) · ${r.xp} XP</li>`)
      .join('');
    return;
  }

  const board = activeRankTab === 'class' ? SAMPLE_RANKINGS.classBoard : SAMPLE_RANKINGS.gradeBoard;
  const suffix = activeRankTab === 'class' ? '반' : '학년';
  const rows = Object.entries(board).sort((a, b) => b[1] - a[1]);
  el.innerHTML = rows.map(([k, v]) => `<li><b>${k}${suffix}</b> · ${v} XP</li>`).join('');
}

function nextQuestion() {
  const pool = activeSubject === 'ALL' ? words : words.filter((w) => w.subject === activeSubject);
  if (!pool.length) return;
  const item = pool[Math.floor(Math.random() * pool.length)];
  const opts = [item.answer, ...item.distractors.slice(0, 4)].sort(() => Math.random() - 0.5);
  currentQ = { item, opts };

  document.getElementById('q-meta').textContent = `[${item.subject.toUpperCase()}] Tier ${item.tier}`;
  document.getElementById('q-prompt').textContent = item.prompt;
  document.getElementById('q-feedback').textContent = '';

  const box = document.getElementById('q-choices');
  box.innerHTML = '';
  opts.forEach((opt) => {
    const btn = document.createElement('button');
    btn.className = 'choice-btn';
    btn.textContent = opt;
    btn.onclick = () => handleAnswer(opt === item.answer);
    box.appendChild(btn);
  });
}

function handleAnswer(isCorrect) {
  const fb = document.getElementById('q-feedback');
  if (isCorrect) {
    const rewardCandy = ['F', 'L', 'P'][Math.floor(Math.random() * 3)];
    profile.streak = (profile.streak || 0) + 1;
    profile.bestStreak = Math.max(profile.bestStreak || 0, profile.streak);
    const gainXp = 10 + Math.min(profile.streak * 2, 20);
    profile.totalXp = (profile.totalXp || 0) + gainXp;
    profile.candies[rewardCandy] = (profile.candies[rewardCandy] || 0) + 1;
    fb.textContent = `정답! +${gainXp} XP · ${rewardCandy} 사탕 +1`;
  } else {
    profile.streak = 0;
    fb.textContent = `오답! 정답: ${currentQ.item.answer}`;
  }
  saveProfile();
  renderTopbar();
  renderRankList();
}

function brewCandies() {
  const resBox = document.getElementById('brew-result');
  if (mixSelection.length !== 3) {
    resBox.textContent = '사탕 3개를 선택하세요.';
    return;
  }
  for (const c of mixSelection) {
    if ((profile.candies[c] || 0) < 1) {
      resBox.textContent = '사탕이 부족합니다.';
      return;
    }
  }

  const poolKey = makePoolKey(mixSelection);
  const picked = pickBadgeFromPool(poolKey);
  for (const c of mixSelection) profile.candies[c] -= 1;
  profile.badges[picked.id] = (profile.badges[picked.id] || 0) + 1;

  saveProfile();
  renderTopbar();
  renderDex();
  mixSelection = [];
  updateMixPreview();
  resBox.innerHTML = `<b>[${poolKey} · ${picked.rarity}] ${picked.name}</b> 획득!`;
}

function updateMixPreview() {
  document.getElementById('mix-preview').textContent = `[ ${mixSelection.join(' + ') || ' '} ]`;
  document.getElementById('mix-pool').textContent = mixSelection.length === 3 ? makePoolKey(mixSelection) : '-';
}

function renderDexFilters() {
  const wrap = document.getElementById('dex-filters');
  wrap.innerHTML = '';
  POOLS.forEach((p) => {
    const btn = document.createElement('button');
    btn.className = p === activeDexPool ? 'primary sm' : 'ghost sm';
    btn.textContent = p;
    btn.onclick = () => { activeDexPool = p; renderDexFilters(); renderDex(); };
    wrap.appendChild(btn);
  });
}

function renderDex() {
  const owned = profile.badges || {};
  const list = activeDexPool === 'ALL' ? badges : badges.filter((b) => b.pool === activeDexPool);
  const ownedCount = badges.filter((b) => (owned[b.id] || 0) > 0).length;
  document.getElementById('dex-summary').textContent = `수집: ${ownedCount} / ${badges.length}`;
  document.getElementById('dex-grid').innerHTML = list.map((b) => {
    const cnt = owned[b.id] || 0;
    return `
      <div class="badge-card ${cnt > 0 ? '' : 'locked'}">
        <img src="${b.image}" onerror="this.src='assets/icons/icon-192.png'" alt="${b.name}" />
        <div style="font-size:11px"><b>${b.rarity}</b> · ${b.pool}</div>
        <div style="font-size:12px">${b.name}</div>
        <div class="muted">x${cnt}</div>
      </div>
    `;
  }).join('');
}

document.querySelectorAll('.chip').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.chip').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeSubject = btn.dataset.subject;
    nextQuestion();
  };
});

document.querySelectorAll('.r-tab').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.r-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeRankTab = btn.dataset.rank;
    renderRankList();
  };
});

document.querySelectorAll('.sub-tab').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.sub-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.sub-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`subtab-${btn.dataset.subtab}`).classList.add('active');
  };
});

document.getElementById('btn-next-q').onclick = nextQuestion;
document.querySelectorAll('.candy-pick').forEach((btn) => {
  btn.onclick = () => {
    if (mixSelection.length >= 3) mixSelection = [];
    mixSelection.push(btn.dataset.c);
    updateMixPreview();
  };
});
document.getElementById('btn-clear-mix').onclick = () => { mixSelection = []; updateMixPreview(); };
document.getElementById('btn-brew').onclick = brewCandies;

await loadStaticData();
