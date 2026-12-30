/* 登入與資料庫：把 Firebase（Google 登入 + Firestore）包成 app.js 用的 window.backend。
   資料路徑一律在 users/<uid>/ 底下，搭配 Firestore 安全規則，只有帳本主人的帳號讀寫得到。 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider, signOut } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, query, where, limit, onSnapshot, setDoc, getDoc, getDocs,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const $ = id => document.getElementById(id);
const gate = $('gate'), gateMsg = $('gate-msg'), gateBtn = $('gate-in');
function showGate(msg, canSignIn) {
  if (msg) gateMsg.textContent = msg;
  gateBtn.hidden = !canSignIn;
  gate.hidden = false;
}
function publish(backend) {
  window.backend = backend;
  window.dispatchEvent(new Event('backend-ready'));
}

const configured = firebaseConfig && typeof firebaseConfig.apiKey === 'string' && firebaseConfig.apiKey && !firebaseConfig.apiKey.includes('貼上');
if (!configured) {
  showGate('還沒有填 Firebase 設定。請把 Firebase 主控台給的設定貼進 firebase-config.js。', false);
  publish({ use: async () => null });
} else {
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  let fs;
  try {
    // 本機快取：沒網路也能看、能記，連上後自動補傳
    fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  } catch (e) {
    fs = initializeFirestore(app, {});
  }

  const fail = e => {
    const c = e && e.code;
    throw { code: c === 'permission-denied' ? 'denied' : (c || 'unknown'), message: String((e && e.message) || e) };
  };
  const failTo = cb => e => { try { fail(e); } catch (x) { if (cb) cb(x); } };
  const wrapDoc = s => ({ id: s.id, exists: s.exists(), data: () => s.data(), metadata: s.metadata });
  const wrapQuery = q => ({ docs: q.docs.map(wrapDoc), size: q.size, empty: q.empty, metadata: q.metadata });
  const live = { includeMetadataChanges: true };

  function makeDb(uid) {
    const docRef = path => doc(fs, 'users', uid, ...path.split('/'));
    const colRef = path => collection(fs, 'users', uid, ...path.split('/'));
    const mkDoc = path => ({
      id: path.split('/').pop(), path,
      get: () => getDoc(docRef(path)).then(wrapDoc, fail),
      set: data => setDoc(docRef(path), data).catch(fail),
      update: data => setDoc(docRef(path), data, { merge: true }).catch(fail), // 合併寫入：巢狀欄位各寫各的
      onSnapshot: (next, err) => onSnapshot(docRef(path), live, s => next(wrapDoc(s)), failTo(err)),
    });
    const mkQuery = (path, cons) => ({
      path,
      where: (f, op, v) => mkQuery(path, [...cons, where(f, op, v)]),
      limit: n => mkQuery(path, [...cons, limit(n)]),
      get: () => getDocs(query(colRef(path), ...cons)).then(wrapQuery, fail),
      onSnapshot: (next, err) => onSnapshot(query(colRef(path), ...cons), live, q => next(wrapQuery(q)), failTo(err)),
      doc: id => mkDoc(path + '/' + id),
    });
    return { doc: mkDoc, collection: path => mkQuery(path, []) };
  }

  const types = { csv: 'text/csv;charset=utf-8', json: 'application/json', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  const downloads = {
    save: async ({ filename, data }) => {
      const ext = String(filename).split('.').pop().toLowerCase();
      const blob = data instanceof Blob ? data : new Blob([data], { type: types[ext] || 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      return { status: 'saved' };
    },
  };

  let giveDb;
  const dbReady = new Promise(res => { giveDb = res; });
  let signedIn = false;
  onAuthStateChanged(auth, user => {
    if (user) {
      signedIn = true;
      gate.hidden = true;
      $('acct').textContent = user.email || '（沒有信箱）';
      giveDb(makeDb(user.uid));
    } else if (signedIn) {
      location.reload(); // 登出後重新載入，清掉畫面上的資料
    } else {
      showGate('用你自己的 Google 帳號登入後就能記帳。', true);
    }
  });
  gateBtn.addEventListener('click', async () => {
    gateBtn.disabled = true;
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch (e) {
      const c = e && e.code;
      gateMsg.textContent = c === 'auth/popup-blocked' ? '登入視窗被瀏覽器擋住了，請允許彈出視窗後再按一次。'
        : c === 'auth/unauthorized-domain' ? '這個網址還沒加進 Firebase 的「已授權網域」。'
        : (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request') ? '登入視窗關掉了，再按一次就可以重新登入。'
        : '登入沒有完成，請再試一次。';
    }
    gateBtn.disabled = false;
  });
  $('acct-out').addEventListener('click', () => { signOut(auth).catch(() => {}); });

  publish({ use: name => name === 'db' ? dbReady : Promise.resolve(name === 'downloads' ? downloads : null) });
}
