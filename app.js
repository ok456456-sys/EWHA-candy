import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, setPersistence, browserLocalPersistence,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, runTransaction, increment
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// TODO: 본인 Firebase 프로젝트 값으로 교체
const firebaseConfig = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT.appspot.com',
  messagingSenderId: 'YOUR_SENDER_ID',
  appId: 'YOUR_APP_ID'
};

const ORDER = { F: 0, L: 1, P: 2 };
const POOLS = ['ALL', 'FFF', 'LLL', 'PPP', 'FFL', 'FFP', 'FLL', 'LLP', 'FPP', 'LPP', 'FLP'];

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
await setPersistence(auth, browserLocalPersistence);

let currentUser = null;
let profile = null;
let words = [];
let badges = [];
let currentQ = null;
let mixSelection = [];
let activeDexPool = 'ALL';

// Service Worker 등록
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// CSV 파서 (따옴표 포함 최소 대응)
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
  renderDexFilters();
  nextQuestion();
  renderDex();
}

function makePoolKey(arr) {
  return [...arr].sort((a, b) => ORDER[a] - ORDER[b]).join('');
}

function pickBadgeFromPool(poolKey) {
  const poolItems = badges.filter((b) => b.pool === poolKey);
  const ssr = poolItems.filter((b) => b.rarity === 'SSR');
  const r = poolItems.filter((b) => b.rarity === 'R');
  const n = poolItems.filter((b) => b.rarity === 'N');

  const roll = Math.random() * 100;
  let bucket = n;
  if (roll < 10 && ssr.length) bucket = ssr;
  else if (roll < 40 && r.length) bucket = r;

  return bucket[Math.floor(Math.random() * bucket.length)];
}

function renderTopbar() {
  if (!profile) {
    document.getElementById('user-badge').textContent = '로그아웃 상태';
    return;
  }
  document.getElementById('user-badge').textContent =
    `${profile.nickname} (${profile.grade}-${profile.classNo})`;
  document.getElementById('stat-xp').textContent = profile.totalXp ?? 0;
  document.getElementById('stat-streak').textContent = profile.streak ?? 0;
  document.getElementById('candy-F').textContent = profile.candies?.F ?? 0;
  document.getElementById('candy-L').textContent = profile.candies?.L ?? 0;
  document.getElementById('candy-P').textContent = profile.candies?.P ?? 0;
}

async function loadRankings() {
  const snap = await getDoc(doc(db, 'rankings', 'current'));
  if (!snap.exists()) return;
  const data = snap.data();

  const pEl = document.getElementById('rank-personal');
  pEl.innerHTML = (data.personalTop || [])
    .map((r) => `<li>${r.nickname} (${r.grade}-${r.classNo}) — <b>${r.xp} XP</b></li>`).join('');

  const cEl = document.getElementById('rank-class');
  cEl.innerHTML = Object.entries(data.classBoard || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<li>${k}반: <b>${v} XP</b></li>`).join('');

  const gEl = document.getElementById('rank-grade');
  gEl.innerHTML = Object.entries(data.gradeBoard || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<li>${k}학년: <b>${v} XP</b></li>`).join('');
}

function nextQuestion() {
  const sub = document.getElementById('quiz-subject').value;
  const pool = sub === 'ALL' ? words : words.filter((w) => w.subject === sub);
  if (!pool.length) return;

  const item = pool[Math.floor(Math.random() * pool.length)];
  const opts = [item.answer, ...item.distractors.slice(0, 4)]
    .sort(() => Math.random() - 0.5);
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

async function handleAnswer(isCorrect) {
  const fb = document.getElementById('q-feedback');
  if (!currentUser) {
    fb.textContent = isCorrect ? '정답! (로그인하면 XP와 사탕이 저장됩니다)' : `오답 — 정답: ${currentQ.item.answer}`;
    return;
  }

  const ref = doc(db, 'users', currentUser.uid);
  if (isCorrect) {
    const rewardCandy = ['F', 'L', 'P'][Math.floor(Math.random() * 3)];
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data();
      const nextStreak = (d.streak || 0) + 1;
      const gainXp = 10 + Math.min(nextStreak * 2, 20);
      tx.update(ref, {
        totalXp: (d.totalXp || 0) + gainXp,
        streak: nextStreak,
        bestStreak: Math.max(d.bestStreak || 0, nextStreak),
        [`candies.${rewardCandy}`]: (d.candies?.[rewardCandy] || 0) + 1
      });
    });
    fb.textContent = `정답! 보상: ${rewardCandy} 사탕 +1`;
  } else {
    await setDoc(ref, { streak: 0 }, { merge: true });
    fb.textContent = `오답! 정답은 "${currentQ.item.answer}" (연속 기록 초기화)`;
  }

  const fresh = await getDoc(ref);
  profile = fresh.data();
  renderTopbar();
}

async function brewCandies() {
  const resBox = document.getElementById('brew-result');
  if (mixSelection.length !== 3) {
    resBox.textContent = '사탕 3개를 먼저 선택하세요.';
    return;
  }
  if (!currentUser) {
    resBox.textContent = '로그인 후 배합 뽑기를 사용할 수 있습니다.';
    return;
  }

  const poolKey = makePoolKey(mixSelection);
  const picked = pickBadgeFromPool(poolKey);
  const ref = doc(db, 'users', currentUser.uid);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data();
      const candies = { ...(d.candies || { F: 0, L: 0, P: 0 }) };
      for (const c of mixSelection) {
        if ((candies[c] || 0) < 1) throw new Error('사탕이 부족합니다.');
        candies[c] -= 1;
      }
      const nextBadges = { ...(d.badges || {}) };
      nextBadges[picked.id] = (nextBadges[picked.id] || 0) + 1;
      tx.update(ref, { candies, badges: nextBadges });
    });

    const fresh = await getDoc(ref);
    profile = fresh.data();
    renderTopbar();
    renderDex();
    mixSelection = [];
    updateMixPreview();

    resBox.innerHTML = `
      <b>[${poolKey} · ${picked.rarity}] ${picked.name}</b> 획득!<br/>
      <img src="${picked.image}" onerror="this.style.display='none'" width="80" />
    `;
  } catch (err) {
    resBox.textContent = err.message;
  }
}

function updateMixPreview() {
  document.getElementById('mix-preview').textContent = `[ ${mixSelection.join(' + ') || ' '} ]`;
  document.getElementById('mix-pool').textContent =
    mixSelection.length === 3 ? makePoolKey(mixSelection) : '-';
}

function renderDexFilters() {
  const wrap = document.getElementById('dex-filters');
  wrap.innerHTML = '';
  POOLS.forEach((p) => {
    const btn = document.createElement('button');
    btn.className = p === activeDexPool ? '' : 'ghost';
    btn.textContent = p;
    btn.onclick = () => { activeDexPool = p; renderDexFilters(); renderDex(); };
    wrap.appendChild(btn);
  });
}

function renderDex() {
  const owned = profile?.badges || {};
  const list = activeDexPool === 'ALL' ? badges : badges.filter((b) => b.pool === activeDexPool);
  const ownedCount = badges.filter((b) => (owned[b.id] || 0) > 0).length;
  document.getElementById('dex-summary').textContent =
    `전체 수집: ${ownedCount} / ${badges.length} · 현재 풀 표시: ${list.length}개`;

  const grid = document.getElementById('dex-grid');
  grid.innerHTML = list.map((b) => {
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

// 탭 전환
document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  };
});

// 이벤트 바인딩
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

document.getElementById('btn-login').onclick = async () => {
  const email = document.getElementById('auth-email').value.trim();
  const pass = document.getElementById('auth-pass').value;
  await signInWithEmailAndPassword(auth, email, pass);
};

document.getElementById('btn-signup').onclick = async () => {
  const email = document.getElementById('auth-email').value.trim();
  const pass = document.getElementById('auth-pass').value;
  const nickname = document.getElementById('auth-nick').value.trim() || '학생';
  const grade = Number(document.getElementById('auth-grade').value || 1);
  const classNo = Number(document.getElementById('auth-class').value || 1);

  const cred = await createUserWithEmailAndPassword(auth, email, pass);
  await setDoc(doc(db, 'users', cred.user.uid), {
    nickname, grade, classNo,
    totalXp: 0, streak: 0, bestStreak: 0,
    candies: { F: 3, L: 3, P: 3 },
    badges: {}
  });
};

document.getElementById('btn-logout').onclick = () => signOut(auth);

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  if (user) {
    const snap = await getDoc(doc(db, 'users', user.uid));
    profile = snap.exists() ? snap.data() : null;
  } else {
    profile = null;
  }
  renderTopbar();
  renderDex();
  loadRankings().catch(() => {});
});

await loadStaticData();
