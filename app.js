import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, setPersistence, browserLocalPersistence,
  GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, runTransaction, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// TODO: 본인 Firebase 값으로 교체
const firebaseConfig = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT.appspot.com',
  messagingSenderId: 'YOUR_SENDER_ID',
  appId: 'YOUR_APP_ID'
};

const ALLOWED_DOMAIN = '@ewha.hs.kr';
const ORDER = { F: 0, L: 1, P: 2 };
const POOLS = ['ALL', 'FFF', 'LLL', 'PPP', 'FFL', 'FFP', 'FLL', 'LLP', 'FPP', 'LPP', 'FLP'];

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
await setPersistence(auth, browserLocalPersistence);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ hd: 'ewha.hs.kr', prompt: 'select_account' });

let currentUser = null;
let profile = null;
let rankingsData = { personalTop: [], classBoard: {}, gradeBoard: {} };
let words = [];
let badges = [];
let currentQ = null;
let activeSubject = 'ALL';
let activeRankTab = 'personal';
let mixSelection = [];
let activeDexPool = 'ALL';
let switchingAccount = false;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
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

function setScreens({ loggedIn, hasNickname }) {
  const loginScreen = document.getElementById('login-screen');
  const appScreen = document.getElementById('app-screen');
  const nickModal = document.getElementById('nick-modal');

  if (!loggedIn) {
    loginScreen.classList.remove('hidden');
    appScreen.classList.add('hidden');
    nickModal.classList.add('hidden');
    return;
  }
  loginScreen.classList.add('hidden');
  appScreen.classList.remove('hidden');
  if (!hasNickname) {
    nickModal.classList.remove('hidden');
  }
}

function renderTopbar() {
  if (!profile) return;
  document.getElementById('user-badge').textContent =
    `${profile.nickname || '미설정'} (${profile.grade || '-'}-${profile.classNo || '-'})`;
  document.getElementById('stat-xp').textContent = profile.totalXp ?? 0;
  document.getElementById('stat-streak').textContent = profile.streak ?? 0;
  document.getElementById('candy-F').textContent = profile.candies?.F ?? 0;
  document.getElementById('candy-L').textContent = profile.candies?.L ?? 0;
  document.getElementById('candy-P').textContent = profile.candies?.P ?? 0;
}

async function loadRankings() {
  const snap = await getDoc(doc(db, 'rankings', 'current'));
  rankingsData = snap.exists()
    ? snap.data()
    : { personalTop: [], classBoard: {}, gradeBoard: {} };
  renderRankList();
}

function renderRankList() {
  const el = document.getElementById('rank-list');
  if (activeRankTab === 'personal') {
    const list = rankingsData.personalTop || [];
    el.innerHTML = list.length
      ? list.slice(0, 10).map((r) => `<li><b>${r.nickname}</b> (${r.grade}-${r.classNo}) · ${r.xp} XP</li>`).join('')
      : '<li class="muted">집계 데이터 없음</li>';
    return;
  }
  const board = activeRankTab === 'class' ? (rankingsData.classBoard || {}) : (rankingsData.gradeBoard || {});
  const suffix = activeRankTab === 'class' ? '반' : '학년';
  const rows = Object.entries(board).sort((a, b) => b[1] - a[1]);
  el.innerHTML = rows.length
    ? rows.map(([k, v]) => `<li><b>${k}${suffix}</b> · ${v} XP</li>`).join('')
    : '<li class="muted">집계 데이터 없음</li>';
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

async function handleAnswer(isCorrect) {
  const fb = document.getElementById('q-feedback');
  if (!currentUser) return;
  const ref = doc(db, 'users', currentUser.uid);

  if (isCorrect) {
    const rewardCandy = ['F', 'L', 'P'][Math.floor(Math.random() * 3)];
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data() || {};
      const nextStreak = (d.streak || 0) + 1;
      const gainXp = 10 + Math.min(nextStreak * 2, 20);
      tx.set(ref, {
        totalXp: (d.totalXp || 0) + gainXp,
        streak: nextStreak,
        bestStreak: Math.max(d.bestStreak || 0, nextStreak),
        candies: {
          F: d.candies?.F ?? 0,
          L: d.candies?.L ?? 0,
          P: d.candies?.P ?? 0,
          [rewardCandy]: (d.candies?.[rewardCandy] || 0) + 1
        }
      }, { merge: true });
    });
    fb.textContent = `정답! ${rewardCandy} 사탕 +1`;
  } else {
    await setDoc(ref, { streak: 0 }, { merge: true });
    fb.textContent = `오답! 정답: ${currentQ.item.answer}`;
  }

  const fresh = await getDoc(ref);
  profile = fresh.data();
  renderTopbar();
}

async function brewCandies() {
  const resBox = document.getElementById('brew-result');
  if (mixSelection.length !== 3) {
    resBox.textContent = '사탕 3개를 선택하세요.';
    return;
  }
  const poolKey = makePoolKey(mixSelection);
  const picked = pickBadgeFromPool(poolKey);
  const ref = doc(db, 'users', currentUser.uid);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data() || {};
      const candies = { F: d.candies?.F ?? 0, L: d.candies?.L ?? 0, P: d.candies?.P ?? 0 };
      for (const c of mixSelection) {
        if (candies[c] < 1) throw new Error('사탕이 부족합니다.');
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
    resBox.innerHTML = `<b>[${poolKey} · ${picked.rarity}] ${picked.name}</b> 획득!`;
  } catch (err) {
    resBox.textContent = err.message;
  }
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
  const owned = profile?.badges || {};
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

// 로그인 & 계정 전환
document.getElementById('btn-google-login').onclick = async () => {
  const errEl = document.getElementById('login-error');
  errEl.textContent = '';
  try {
    const cred = await signInWithPopup(auth, googleProvider);
    const email = (cred.user.email || '').toLowerCase();
    if (!email.endsWith(ALLOWED_DOMAIN)) {
      await signOut(auth);
      errEl.textContent = '학교 구글계정(@ewha.hs.kr)으로만 로그인할 수 있습니다.';
    }
  } catch (e) {
    errEl.textContent = e.message || '로그인에 실패했습니다.';
  }
};

document.getElementById('btn-switch-account').onclick = async () => {
  switchingAccount = true;
  await signOut(auth);
  googleProvider.setCustomParameters({ hd: 'ewha.hs.kr', prompt: 'select_account' });
  await signInWithPopup(auth, googleProvider).catch(() => {});
  switchingAccount = false;
};

// 닉네임 저장 (공개 users + 관리자 전용 admin_audit 동기화)
document.getElementById('btn-open-nick').onclick = () => {
  document.getElementById('nick-input').value = profile?.nickname || '';
  document.getElementById('nick-grade').value = profile?.grade || '';
  document.getElementById('nick-class').value = profile?.classNo || '';
  document.getElementById('nick-modal').classList.remove('hidden');
};

document.getElementById('btn-cancel-nick').onclick = () => {
  if (profile?.nickname) document.getElementById('nick-modal').classList.add('hidden');
};

document.getElementById('btn-save-nick').onclick = async () => {
  if (!currentUser) return;
  const nickname = document.getElementById('nick-input').value.trim().slice(0, 16);
  const grade = Number(document.getElementById('nick-grade').value || 1);
  const classNo = Number(document.getElementById('nick-class').value || 1);
  if (!nickname) return;

  const userRef = doc(db, 'users', currentUser.uid);
  const existing = (await getDoc(userRef)).data() || {};
  const nextProfile = {
    nickname,
    grade,
    classNo,
    totalXp: existing.totalXp ?? 0,
    streak: existing.streak ?? 0,
    bestStreak: existing.bestStreak ?? 0,
    candies: existing.candies ?? { F: 3, L: 3, P: 3 },
    badges: existing.badges ?? {},
    updatedAt: serverTimestamp()
  };
  await setDoc(userRef, nextProfile, { merge: true });
  await setDoc(doc(db, 'admin_audit', currentUser.uid), {
    email: currentUser.email,
    nickname,
    grade,
    classNo,
    updatedAt: serverTimestamp()
  }, { merge: true });

  profile = (await getDoc(userRef)).data();
  document.getElementById('nick-modal').classList.add('hidden');
  renderTopbar();
};

// 과목 스크롤박스 / 랭킹 탭 / 보조 탭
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

onAuthStateChanged(auth, async (user) => {
  if (switchingAccount) return;
  if (!user) {
    currentUser = null;
    profile = null;
    setScreens({ loggedIn: false, hasNickname: false });
    return;
  }
  const email = (user.email || '').toLowerCase();
  if (!email.endsWith(ALLOWED_DOMAIN)) {
    await signOut(auth);
    document.getElementById('login-error').textContent = '학교 구글계정(@ewha.hs.kr)으로만 접속할 수 있습니다.';
    setScreens({ loggedIn: false, hasNickname: false });
    return;
  }

  currentUser = user;
  const snap = await getDoc(doc(db, 'users', user.uid));
  profile = snap.exists() ? snap.data() : null;
  setScreens({ loggedIn: true, hasNickname: Boolean(profile?.nickname) });
  renderTopbar();
  renderDex();
  loadRankings().catch(() => {});
});

await loadStaticData();
