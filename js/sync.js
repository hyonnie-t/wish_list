// 구글 시트(앱스 스크립트 웹 앱)와 동기화. 폰이 원본, 시트는 공유·백업.
// 같은 상품을 양쪽에서 고치면 updatedAt이 늦은 쪽이 이긴다.
// 받아 올 범위(since)는 시트 서버 시계로 적은 syncedAt으로 정해서 기기 시계 차이에 흔들리지 않게 한다.
import { db } from './db.js';

// 응답이 없으면 끝없이 «맞추는 중»에 머물지 않게 끊는다(사진 한 장도 이 안에 충분히 오간다)
const TIMEOUT_MS = 60000;

async function call(url, body) {
  // 앱스 스크립트는 CORS 사전 요청을 못 받으므로 text/plain으로 보낸다
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let r, j;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow', signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    j = await r.json();
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('시트가 1분 동안 답이 없어요. 인터넷을 확인하고 다시 눌러 주세요') : e;
  } finally { clearTimeout(t); }
  if (!j.ok) throw new Error(j.error || '실패');
  return j;
}

export async function getConfig() {
  return { url: await db.meta('syncUrl', ''), key: await db.meta('syncKey', ''), last: await db.meta('lastPull', 0), lastAt: await db.meta('lastSyncAt', 0), serverV: await db.meta('serverV', 1) };
}

export async function testConnection(url, key) {
  return call(url, { action: 'hello', key });
}

const strip = ({ _dirty, _base, _touched, data, uploaded, ...rest }) => rest;

// 두 값이 뜻이 같은지: 칸 순서와 빈칸 모양(없음·null·''·false·[]·{})이 앱과 시트에서 달라 그대로 견주면 틀린다.
// 면세 «가능»만은 false(안 됨)와 null(모름)이 다른 뜻이다
const norm = (v) => {
  if (Array.isArray(v)) { const a = v.map(norm).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (v && typeof v === 'object') { const e = Object.keys(v).sort().map((k) => [k, k === '가능' && v[k] === false ? '불가' : norm(v[k])]).filter((x) => x[1] !== undefined); return e.length ? e : undefined; }
  return v === null || v === '' || v === false ? undefined : v;
};
export const sameVal = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
// 두 상품에서 값이 다른 칸 이름들
export const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
  .filter((k) => k !== 'id' && k !== 'updatedAt' && k[0] !== '_' && !sameVal(a[k], b[k]));

// 아직 안 보낸 내 상품(lp)과 그새 시트에서 바뀐 줄(rp)을 칸별로 합친다. _base = 고치기 전 내용, _touched = 내가 손댄 칸.
// 값으로 견주지 않고 손댄 칸을 적어 두는 까닭: 응답이 끊긴 뒤 되돌리면 값은 처음과 같지만 시트에는 되돌리기 전 값이 있다
// 내가 손댄 칸은 내 것, 나머지는 시트 것. 같은 칸을 둘 다 바꿨으면 나중에 고친 쪽
const plainOf = (p) => strip(p);
export function mergeProduct(lp, rp) {
  const b = lp._base, touched = lp._touched || [];
  if (!b || !((rp.updatedAt || 0) > (b.updatedAt || 0))) return null;
  const out = { ...lp }, theirs = (rp.updatedAt || 0) > (lp.updatedAt || 0);
  for (const k of Object.keys(rp)) {
    if (k === 'updatedAt' || k === 'id') continue;
    const mine = touched.includes(k), their = b[k] !== undefined && !sameVal(rp[k], b[k]); // 기준에 없던 칸은 시트가 기본값을 채운 것일 수 있어 내 것을 지킨다
    if (!mine || (their && theirs)) out[k] = rp[k];
  }
  out.updatedAt = Math.max(lp.updatedAt || 0, (rp.updatedAt || 0) + 1);
  out._base = plainOf(rp); out._dirty = true;
  return out;
}

// 보낸 뒤에도 사용자가 그새 또 고쳤으면(updatedAt이 바뀌었으면) _dirty를 그대로 둔다
async function markClean(store, sent, extra = {}) {
  for (const s of sent) {
    const now = await db.get(store, s.id);
    if (!now) continue;
    if ((now.updatedAt || 0) === (s.updatedAt || 0)) await db.put(store, { ...now, ...extra, _base: undefined, _touched: undefined, _dirty: false });
    else if (store === 'products') await db.put(store, { ...now, _base: strip(s), _touched: changedKeys(now, s) }); // 보내는 사이 또 고침: 방금 보낸 것이 새 기준
    else if (Object.keys(extra).length) await db.put(store, { ...now, ...extra });
  }
}

export async function sync(onStep = () => {}) {
  const { url, key, last } = await getConfig();
  if (!url || !key) throw new Error('동기화 주소와 비밀번호를 먼저 넣어 주세요');
  if (!navigator.onLine) throw new Error('인터넷이 연결되지 않았어요');

  // 1) 새로 찍은 사진 올리기
  const toUpload = (await db.all('photos')).filter((p) => p._dirty && p.data && !p.uploaded && !p.deleted);
  for (let i = 0; i < toUpload.length; i++) {
    onStep(`사진 올리는 중 ${i + 1}/${toUpload.length}`);
    const p = toUpload[i];
    const r = await call(url, { action: 'putPhoto', key, id: p.id, productId: p.productId, data: p.data });
    const now = await db.get('photos', p.id);
    if (now) await db.put('photos', { ...now, uploaded: true, fileId: r.fileId });
  }

  // 2) 바뀐 상품·사진 정보 보내기
  onStep('바뀐 내용 보내는 중');
  // 보내기 전에 그새 시트에서 바뀐 줄(여행 수첩·다른 기기)을 받아 칸별로 합친다. 시트는 줄째 덮으므로 그냥 보내면 한쪽 수정이 사라진다
  let merged = 0;
  if ((await db.all('products')).some((p) => p._dirty && p._base)) {
    const pre = await call(url, { action: 'pull', key, since: Math.max(0, last - 60000) });
    for (const rp of pre.products) {
      const lp = await db.get('products', rp.id);
      const m = lp && lp._dirty ? mergeProduct(lp, rp) : null;
      if (m) { await db.put('products', m); merged++; }
    }
  }
  const dirtyP = (await db.all('products')).filter((p) => p._dirty);
  const dirtyPh = (await db.all('photos')).filter((p) => p._dirty && (p.uploaded || p.deleted || !p.data));
  if (dirtyP.length || dirtyPh.length) {
    await call(url, { action: 'push', key, products: dirtyP.map(strip), photos: dirtyPh.map(strip) });
    await markClean('products', dirtyP);
    await markClean('photos', dirtyPh);
  }

  // 3) 시트·다른 기기에서 바뀐 것 받기
  onStep('새 내용 받는 중');
  const res = await call(url, { action: 'pull', key, since: Math.max(0, last - 60000) });
  let changed = merged;
  for (const rp of res.products) {
    const lp = await db.get('products', rp.id);
    if (!lp || (!lp._dirty && (rp.updatedAt || 0) > (lp.updatedAt || 0))) { await db.put('products', { ...rp, _dirty: false }); changed++; }
    else if (lp._dirty) { // 동기화 도중 고친 상품: 지금 합쳐 두지 않으면 다음 받기 범위(last)에서 빠져 시트 수정을 덮는다
      const m = mergeProduct(lp, rp);
      if (m) { await db.put('products', m); changed++; }
    }
  }
  const needData = [];
  for (const rph of res.photos) {
    const lph = await db.get('photos', rph.id);
    if (!lph || (!lph._dirty && (rph.updatedAt || 0) > (lph.updatedAt || 0))) {
      await db.put('photos', { ...rph, data: lph?.data, uploaded: true, _dirty: false });
      if (!lph?.data && !rph.deleted && rph.fileId) needData.push(rph.id);
      changed++;
    }
  }
  // 4) 이 기기에 없는 사진 내려받기 (한 장이 실패해도 나머지는 계속)
  // 예전에 받다 실패한 사진(정보만 있고 그림이 없는 것)도 매번 다시 받는다. 시트 줄은 since 뒤로 밀려 다시 안 오기 때문
  for (const ph of await db.all('photos')) if (!ph.data && !ph.deleted && ph.fileId && !needData.includes(ph.id)) needData.push(ph.id);
  let failed = 0, lastErr = '';
  for (let i = 0; i < needData.length; i++) {
    onStep(`사진 받는 중 ${i + 1}/${needData.length}`);
    try {
      const r = await call(url, { action: 'getPhoto', key, id: needData[i] });
      const ph = await db.get('photos', needData[i]);
      if (ph && /^data:image\//.test(r.data || '')) { await db.put('photos', { ...ph, data: r.data }); changed++; }
      else failed++;
    } catch (e) { failed++; lastErr = e.message; }
  }
  if (res.settings) await mergeSettings(res.settings);
  // 목록은 기기끼리 합친다. 시트에 없는 것이 있으면 다시 보낸다
  const ml = await mergeLists(res.settings || {});
  if (ml) {
    await db.setMeta('lists', ml.merged); await db.setMeta('listsDel', ml.del); await db.setMeta('listsAt', ml.at);
    if (ml.needPush) await call(url, { action: 'saveSettings', key, settings: { 목록들: ml.merged, 목록삭제: ml.del, listsAt: ml.at } });
  }
  // 시트 스크립트가 올라간 첫 동기화: 예전 스크립트가 버린 칸(2: 목록·링크, 3: 필요없음)을 다시 보낸다
  const prevV = await db.meta('serverV', 1), v = res.v || 1;
  let again = false;
  if (prevV < 3 && v > prevV) {
    for (const p of await db.all('products')) if ((prevV < 2 && v >= 2 && (p.목록 || p.링크)) || (v >= 3 && p.필요없음)) { await db.put('products', { ...p, _dirty: true }); again = true; }
  }
  await db.setMeta('lastPull', res.now);
  await db.setMeta('lastSyncAt', Date.now());
  await db.setMeta('serverV', v); // 2부터 목록·링크, 3부터 필요없음 칸이 시트에 있다
  return { sent: dirtyP.length + dirtyPh.length + toUpload.length, got: changed, failed, lastErr, serverV: v, again };
}

const cleanLists = (a) => (Array.isArray(a) ? a : []).filter((l) => l && l.id && l.이름)
  .map((l) => ({ id: String(l.id), 이름: String(l.이름), 통화: l.통화 === 'JPY' ? 'JPY' : 'KRW', 예산: +l.예산 || 0 }));

// 목록은 통째로 덮지 않고 id별로 합친다. 같은 목록을 양쪽에서 고쳤으면 나중에 고친 기기 쪽, 지운 목록은 양쪽 모두에서 뺀다
export async function mergeLists(s) {
  const mine = await db.meta('lists', []), myAt = await db.meta('listsAt', 0), myDel = await db.meta('listsDel', []);
  const theirs = cleanLists(s.목록들), theirAt = Number(s.listsAt) || 0;
  const theirDel = Array.isArray(s.목록삭제) ? s.목록삭제.map(String) : [];
  const del = [...new Set([...myDel, ...theirDel])];
  const [first, second] = theirAt > myAt ? [theirs, mine] : [mine, theirs];
  const merged = [...first, ...second.filter((l) => !first.some((x) => x.id === l.id))].filter((l) => !del.includes(l.id));
  if (!merged.length) return null; // 다 지워지는 일은 없게(앱은 목록이 하나 이상 있어야 한다)
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return { merged, del, at: Math.max(myAt, theirAt), needPush: !same(merged, theirs) || del.length !== theirDel.length };
}

// 판매처 목록은 마지막으로 고친 기기의 것을 따른다
async function mergeSettings(s) {
  const mineAt = await db.meta('storesAt', 0);
  if (Array.isArray(s.판매처목록) && s.판매처목록.length && (s.storesAt || 0) > mineAt) {
    await db.setMeta('stores', s.판매처목록.map(String));
    await db.setMeta('storesAt', s.storesAt);
  }
}

export async function pushSettings(settings) {
  const { url, key } = await getConfig();
  if (!url || !key || !navigator.onLine) return false;
  try { await call(url, { action: 'saveSettings', key, settings }); return true; } catch (e) { return false; }
}
