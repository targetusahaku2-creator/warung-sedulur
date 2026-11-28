/* ============================================================
 * WARUNG SEDULUR — aplikasi kasir, stok & pembukuan (PWA offline-first)
 * Data disimpan di IndexedDB HP; transaksi masuk antrean (outbox)
 * lalu dikirim ke Google Apps Script saat ada internet.
 * ============================================================ */
'use strict';

/* ---------- Penyimpanan lokal (IndexedDB) ---------- */
const DB = (() => {
  let dbp;
  function open() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        const r = indexedDB.open('warung-sedulur', 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore('kv');
          r.result.createObjectStore('outbox', { keyPath: 'id' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out && 'result' in out ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  }
  return {
    get: k => tx('kv', 'readonly', s => s.get(k)),
    set: (k, v) => tx('kv', 'readwrite', s => s.put(v, k)),
    del: k => tx('kv', 'readwrite', s => s.delete(k)),
    outboxAll: () => tx('outbox', 'readonly', s => s.getAll()),
    outboxPut: v => tx('outbox', 'readwrite', s => s.put(v)),
    outboxDel: id => tx('outbox', 'readwrite', s => s.delete(id)),
  };
})();

/* ---------- State ---------- */
const S = {
  apiUrl: localStorage.getItem('apiUrl') || '',
  sesi: null,
  produk: [], pelanggan: [], supplier: [], akunBiaya: [], usaha: {},
  keranjang: [],
  outbox: [],
  sedangSync: false,
  penutup: localStorage.getItem('penutup') || '',
  laporanCache: null,
  terlaris: [], kategoriAktif: '', beranda: null, berandaAt: 0,
};
const TAB_PERAN = {
  PEMILIK: ['tabBeranda', 'tabKasir', 'tabKasbon', 'tabStok', 'tabBuku', 'tabAtur'],
  KASIR: ['tabKasir', 'tabKasbon', 'tabAtur'],
  STOK: ['tabStok', 'tabAtur'],
};

const $ = id => document.getElementById(id);
const fmt = n => new Intl.NumberFormat('id-ID').format(Math.round(n || 0));
const rp = n => (n < 0 ? '−Rp' : 'Rp') + fmt(Math.abs(n));
const acc = n => (Math.round(n) < 0 ? '(' + fmt(-n) + ')' : fmt(n));   // gaya akuntansi
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const buatId = p => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
const deviceId = localStorage.getItem('deviceId') || (() => { const d = buatId('D'); localStorage.setItem('deviceId', d); return d; })();
const hariIni = () => new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
const hp62 = hp => String(hp || '').replace(/\D/g, '').replace(/^0/, '62');
const peran = () => (S.sesi ? S.sesi.user.peran : '');
const pemilik = () => peran() === 'PEMILIK';
const tglIndo = s => { const d = new Date(s + 'T00:00:00'); return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }); };
const waktuDari = tgl => (!tgl || tgl === hariIni() ? new Date().toISOString() : tgl + 'T12:00:00+07:00');
const produkById = id => S.produk.find(x => x.id === id);
/** Jumlah: bilangan bulat apa adanya, pecahan (kg) maksimal 3 desimal, koma ala Indonesia */
const fmtJml = n => new Intl.NumberFormat('id-ID', { maximumFractionDigits: 3 }).format(Math.round((Number(n) || 0) * 1000) / 1000);
const gram = kg => Math.round(kg * 1000).toLocaleString('id-ID') + ' g';
const subtotalItem = x => (x.subtotal !== undefined ? x.subtotal : Math.round(x.harga * x.qty));
/* Barcode: tanpa spasi; pembanding tanpa nol di depan (UPC-A 12 digit = EAN-13 berawalan 0) */
/* Cek digit EAN-8 / EAN-13 / UPC-A (modulo 10, bobot 3-1) — sama persis dengan server */
const gtinValid = s => {
  if (!/^\d{8}$|^\d{12,14}$/.test(s)) return false;
  let sum = 0;
  for (let i = s.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(s[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(s[s.length - 1]);
};
/** Bentuk baku barcode: angka 0 di depan yang hilang dikembalikan bila check digit membuktikannya */
const normBarcode = v => {
  const asli = String(v == null ? '' : v).trim().replace(/\s+/g, '');
  const s = asli.replace(/-/g, '');
  if (!/^\d+$/.test(s)) return asli;
  if (s.length === 14 && s[0] === '0' && gtinValid(s.slice(1))) return s.slice(1);
  if (s.length === 13 || (s.length === 8 && gtinValid(s))) return s;
  if (s.length === 7 && gtinValid('0' + s)) return '0' + s;
  if (s.length >= 9 && s.length <= 12) { const p = ('0000' + s).slice(-13); if (gtinValid(p)) return p; }
  return s;
};
const kunciBarcode = s => normBarcode(s).replace(/^0+/, '');
const cariBarcode = kode => {
  const n = normBarcode(kode);
  if (!n) return null;
  return S.produk.find(p => p.barcode && normBarcode(p.barcode) === n)            // cocok persis
    || S.produk.find(p => p.barcode && kunciBarcode(p.barcode) === kunciBarcode(n)); // cadangan: abaikan nol depan
};
const miripBarcode = s => /^[0-9A-Za-z-]{6,}$/.test(normBarcode(s)) && /\d{4,}/.test(s);

/* ---------- Loading overlay (bisa dipanggil bertumpuk) ---------- */
let hitungLoading = 0;
function loading(on, teks) {
  hitungLoading = Math.max(0, hitungLoading + (on ? 1 : -1));
  if (on && teks) $('teksLoading').textContent = teks;
  $('loading').classList.toggle('tampil', hitungLoading > 0);
}
/** Jalankan fungsi async sambil menampilkan loading */
async function denganLoading(teks, fn) {
  loading(true, teks);
  try { return await fn(); } finally { loading(false); }
}

function toast(pesan, ms = 2400) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = pesan;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/* ---------- API ---------- */
async function api(action, payload) {
  if (!S.apiUrl) throw new Error('URL server belum diisi');
  const res = await fetch(S.apiUrl, {
    method: 'POST',
    body: JSON.stringify({ action, token: S.sesi && S.sesi.token, payload }),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('Server error ' + res.status);
  const j = await res.json();
  if (!j.ok) {
    const e = new Error(j.error);
    e.sesiHabis = /Sesi|Belum login|dinonaktifkan/i.test(j.error);
    e.wajibGanti = /Wajib ganti PIN/i.test(j.error);
    throw e;
  }
  return j.data;
}

/* ============================================================
 * EFEK LOKAL (agar layar langsung benar walau offline)
 * ============================================================ */
function terapkanLokal(item) {
  const d = item.data;
  const P = id => produkById(id);
  switch (item.type) {
    case 'pelanggan':
      if (!S.pelanggan.find(p => p.id === d.id)) S.pelanggan.push({ id: d.id, nama: d.nama, hp: d.hp || '', catatan: d.catatan || '', aktif: true, saldo_kasbon: 0 });
      break;
    case 'ubah_pelanggan': {
      const c = S.pelanggan.find(x => x.id === d.pelanggan_id);
      if (c) ['nama', 'hp', 'catatan', 'aktif'].forEach(k => { if (d[k] !== undefined) c[k] = d[k]; });
      break;
    }
    case 'supplier':
      if (!S.supplier.find(p => p.id === d.id)) S.supplier.push({ id: d.id, nama: d.nama, hp: d.hp, saldo_utang: 0 });
      break;
    case 'trx': {
      d.items.forEach(it => { const p = P(it.produk_id); if (p) p.stok = Math.round((p.stok - it.qty) * 1000) / 1000; });
      if (d.metode === 'KASBON') {
        const c = S.pelanggan.find(x => x.id === d.pelanggan_id);
        if (c) c.saldo_kasbon += d.total - Math.min(d.bayar, d.total);
      }
      break;
    }
    case 'bayar_kasbon': {
      const c = S.pelanggan.find(x => x.id === d.pelanggan_id);
      if (c) c.saldo_kasbon -= d.jumlah;
      break;
    }
    case 'kulakan': {
      let total = 0;
      d.items.forEach(it => {
        const p = P(it.produk_id);
        total += it.qty * it.harga_beli;
        if (!p) return;
        if ('harga_modal' in p) p.harga_modal = p.stok > 0 ? (p.stok * p.harga_modal + it.qty * it.harga_beli) / (p.stok + it.qty) : it.harga_beli;
        p.stok += it.qty;
      });
      if (d.metode === 'TEMPO') {
        const s = S.supplier.find(x => x.id === d.supplier_id);
        if (s) s.saldo_utang += Math.round(total);
      }
      break;
    }
    case 'opname':
      d.items.forEach(it => { const p = P(it.produk_id); if (p) p.stok = it.stok_fisik; });
      break;
    case 'penyesuaian': {
      const p = P(d.produk_id);
      if (p) p.stok -= d.qty;
      break;
    }
    case 'bayar_utang': {
      const s = S.supplier.find(x => x.id === d.supplier_id);
      if (s) s.saldo_utang -= d.jumlah;
      break;
    }
    default: break;   // biaya: tidak mengubah data master
  }
}

async function simpanMaster() {
  await DB.set('master', { produk: S.produk, pelanggan: S.pelanggan, supplier: S.supplier, akunBiaya: S.akunBiaya, usaha: S.usaha, terlaris: S.terlaris });
}

async function pakaiMasterServer(m) {
  S.masterAt = Date.now();
  if (m.versi !== undefined) { S.dataVersi = String(m.versi); localStorage.setItem('dataVersi', S.dataVersi); }
  S.produk = m.produk;
  S.pelanggan = m.pelanggan;
  S.supplier = m.supplier || [];
  S.akunBiaya = m.akunBiaya || [];
  S.usaha = m.pengaturan || {};
  if (m.terlaris) S.terlaris = m.terlaris;
  S.outbox.forEach(terapkanLokal);
  await simpanMaster();
  renderSemua();
  cekLogo();
}

async function antre(type, data) {
  const item = { id: data.id, type, data, dibuat: new Date().toISOString(), error: null };
  await DB.outboxPut(item);
  S.outbox.push(item);
  terapkanLokal(item);
  await simpanMaster();
  renderSemua();
  sinkron();
}

/** Sangat ringan: server hanya menjawab satu angka versi. Data lengkap diunduh hanya bila berubah. */
async function cekPerubahan() {
  if (!S.sesi || !navigator.onLine || S.sedangSync || document.visibilityState !== 'visible') return;
  try {
    const r = await api('cekVersi');
    if (String(r.versi) !== String(S.dataVersi || localStorage.getItem('dataVersi') || '')) await sinkron(true);
  } catch (e) { /* jaringan putus: coba lagi di putaran berikutnya */ }
}

/* ============================================================
 * SINKRONISASI
 * ============================================================ */
async function sinkron(paksa) {
  if (S.sedangSync || !S.sesi) return;
  const basi = Date.now() - (S.masterAt || 0) > 600000;   // cadangan: paling lambat 10 menit
  if (!navigator.onLine || (!S.outbox.length && !paksa && !basi)) { renderStatus(); return; }
  S.sedangSync = true;
  renderStatus();
  let berhasil = false;
  try {
    let master;
    if (S.outbox.length) {
      const kirim = S.outbox.filter(x => !x.error).slice(0, 50);
      const r = await api('sync', { items: kirim.map(({ id, type, data }) => ({ id, type, data })) });
      for (const h of r.hasil) {
        const item = S.outbox.find(x => x.id === h.id);
        if (!item) continue;
        if (h.ok) {
          await DB.outboxDel(h.id);
          S.outbox = S.outbox.filter(x => x.id !== h.id);
        } else {
          item.error = h.error;
          await DB.outboxPut(item);
        }
      }
      master = r.master;
    } else {
      master = await api('getMaster');
    }
    await pakaiMasterServer(master);
    S.laporanCache = null;
    berhasil = true;
  } catch (e) {
    if (e.sesiHabis) { toast(e.message, 4000); await keluar(true); }
    else if (e.wajibGanti) bukaGantiPin(true);
    else console.warn('Sinkron gagal:', e.message);
  } finally {
    S.sedangSync = false;
    renderStatus();
  }
  if (berhasil && S.outbox.some(x => !x.error)) setTimeout(sinkron, 500);
}

function renderStatus() {
  const el = $('statusSync');
  const n = S.outbox.length;
  const gagal = S.outbox.filter(x => x.error).length;
  el.classList.toggle('offline', !navigator.onLine || gagal > 0);
  if (!navigator.onLine) el.textContent = n ? `Offline · ${n} antre` : 'Offline';
  else if (S.sedangSync) el.textContent = 'Menyinkron…';
  else if (gagal) el.textContent = `${gagal} gagal`;
  else el.textContent = n ? `${n} antre` : 'Tersinkron';
  $('infoAntrean').textContent = n
    ? `${n} data menunggu dikirim${gagal ? `, ${gagal} ditolak server (lihat di bawah)` : ''}.`
    : 'Semua data sudah terkirim ke server.';
  $('daftarGagal').innerHTML = S.outbox.filter(x => x.error).map(x => `
    <div class="daftar-item"><div class="isi"><b>${esc(x.type)}</b> <small>${esc(x.id)}</small><br><small class="utang">${esc(x.error)}</small></div>
    <button class="kecil" data-hapus-antre="${esc(x.id)}">Hapus</button></div>`).join('');
}

/* ============================================================
 * LOGIN / NAVIGASI
 * ============================================================ */
async function login() {
  const url = $('loginUrl').value.trim();
  if (url) { S.apiUrl = url; localStorage.setItem('apiUrl', url); }
  $('loginPesan').textContent = '';
  $('btnLogin').disabled = true;
  loading(true, 'Masuk…');
  try {
    const r = await api('login', { username: $('loginUser').value, pin: $('loginPin').value });
    // ganti pengguna = data master lama (mis. harga modal) dibuang
    if (S.sesi && S.sesi.user.username !== r.user.username) { S.produk = []; S.supplier = []; }
    S.sesi = r;
    await DB.set('sesi', r);
    $('loginPin').value = '';
    masukAplikasi();
    if (r.user.wajib_ganti_pin) bukaGantiPin(true);
    else await sinkron(true);
  } catch (e) {
    $('loginPesan').textContent = navigator.onLine ? e.message : 'Login pertama butuh internet.';
  } finally {
    loading(false);
    $('btnLogin').disabled = false;
  }
}

async function keluar(paksa) {
  if (!paksa && S.outbox.length) { toast('Masih ada data di antrean. Sinkronkan dulu.'); return; }
  if (!paksa) { S.produk = []; S.pelanggan = []; S.supplier = []; await DB.del('master'); }
  S.sesi = null;
  await DB.del('sesi');
  $('layarApp').classList.add('hidden');
  $('layarLogin').classList.remove('hidden');
  ulangAnimasiLogin();
}

function masukAplikasi() {
  $('layarLogin').classList.add('hidden');
  $('layarApp').classList.remove('hidden');
  const u = S.sesi.user;
  const label = { PEMILIK: 'Pemilik', KASIR: 'Kasir', STOK: 'Petugas Stok' }[u.peran] || u.peran;
  $('infoPengguna').textContent = `${u.nama} · ${label}`;
  const boleh = TAB_PERAN[u.peran] || ['tabAtur'];
  document.querySelectorAll('#navUtama button').forEach(b => b.classList.toggle('hidden', boleh.indexOf(b.dataset.tab) < 0));
  document.querySelectorAll('.khusus-pemilik').forEach(el => el.classList.toggle('hidden', !pemilik()));
  bukaTab(boleh[0]);
  renderSemua();
}

/** "Selamat pagi, Bu Siti" di header */
function renderSapaan() {
  if (!S.sesi) return;
  const j = new Date().getHours();
  const w = j < 11 ? 'pagi' : j < 15 ? 'siang' : j < 18 ? 'sore' : 'malam';
  const kata = S.sesi.user.nama.trim().split(/\s+/);
  const nama = /^(bu|ibu|pak|bapak|mas|mbak|kak|bang)$/i.test(kata[0]) && kata[1] ? kata[0] + ' ' + kata[1] : kata[0];
  $('sapaan').textContent = `Selamat ${w}, ${nama}`;
}

function bukaTab(id) {
  S.tabAktif = id;
  document.querySelectorAll('#navUtama button').forEach(x => x.classList.toggle('aktif', x.dataset.tab === id));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('hidden', t.id !== id));
  renderBarKeranjang();
  if (id === 'tabBeranda') muatBeranda(false);
  window.scrollTo(0, 0);
}

/* ============================================================
 * MODAL & SCANNER
 * ============================================================ */
function bukaModal(html) {
  $('isiModal').innerHTML = html;
  $('modal').classList.remove('hidden');
}
function tutupModal() {
  S.modalTerkunci = false;
  $('modal').classList.add('hidden');
  $('isiModal').innerHTML = '';
}

/* ===== Pembaca barcode cadangan (EAN-13, UPC-A, EAN-8) untuk HP tanpa BarcodeDetector ===== */
const DekoderEAN = (() => {
  const L = ['3211', '2221', '2122', '1411', '1132', '1231', '1114', '1312', '1213', '3112'];   // lebar 4 garis tiap digit (kode L/R)
  const G = L.map(s => s.split('').reverse().join(''));                                            // kode G = L dibalik
  const PARITAS = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  const cekDigit = s => {
    let sum = 0;
    for (let i = s.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(s[i]) * w;
    return (10 - (sum % 10)) % 10 === Number(s[s.length - 1]);
  };
  // cocokkan 4 lebar garis dengan pola terdekat; kembalikan {d, jenis, galat}
  function digit(runs, tabel) {
    const tot = runs[0] + runs[1] + runs[2] + runs[3];
    let terbaik = null;
    for (const [jenis, pola] of tabel) {
      pola.forEach((p, d) => {
        let e = 0;
        for (let k = 0; k < 4; k++) e += Math.abs(runs[k] * 7 / tot - Number(p[k]));
        if (!terbaik || e < terbaik.galat) terbaik = { d, jenis, galat: e };
      });
    }
    return terbaik;
  }
  const MAKS_GALAT = 1.2;
  const mirip = (w, unit, m) => w > unit * m * 0.5 && w < unit * m * 1.6;
  // penjaga (garis 1 modul) & total lebar tiap digit = 7 modul
  function penjagaOk(r, i, n, unit) { for (let k = 0; k < n; k++) if (!mirip(r[i + k], unit, 1)) return false; return true; }
  function lebarDigitOk(r, i, unit) { const t = r[i] + r[i + 1] + r[i + 2] + r[i + 3]; return t > unit * 7 * 0.75 && t < unit * 7 * 1.3; }
  function cobaEAN13(r, i) {           // r[i] = garis hitam pertama dari penjaga awal
    if (i + 59 > r.length) return null;
    const unit = (r[i] + r[i + 1] + r[i + 2]) / 3;
    if (r[i - 1] < unit * 5) return null;                                     // butuh zona sepi di depan
    const unitAll = (r.slice(i, i + 59).reduce((a, b) => a + b, 0)) / 95;
    if (!penjagaOk(r, i, 3, unitAll) || !penjagaOk(r, i + 27, 5, unitAll) || !penjagaOk(r, i + 56, 3, unitAll)) return null;
    if (r[i + 59] !== undefined && r[i + 59] < unitAll * 4) return null;      // zona sepi di belakang
    for (let k = 0; k < 12; k++) if (!lebarDigitOk(r, i + 3 + k * 4 + (k >= 6 ? 5 : 0), unitAll)) return null;
    let kiri = '', par = '';
    for (let k = 0; k < 6; k++) {
      const x = digit(r.slice(i + 3 + k * 4, i + 7 + k * 4), [['L', L], ['G', G]]);
      if (!x || x.galat > MAKS_GALAT) return null;
      kiri += x.d; par += x.jenis;
    }
    let kanan = '';
    for (let k = 0; k < 6; k++) {
      const x = digit(r.slice(i + 32 + k * 4, i + 36 + k * 4), [['R', L]]);
      if (!x || x.galat > MAKS_GALAT) return null;
      kanan += x.d;
    }
    const d0 = PARITAS.indexOf(par);
    if (d0 < 0) return null;
    const kode = d0 + kiri + kanan;
    return cekDigit(kode) ? kode : null;
  }
  function cobaEAN8(r, i) {
    if (i + 43 > r.length) return null;
    const unit = (r[i] + r[i + 1] + r[i + 2]) / 3;
    if (r[i - 1] < unit * 5) return null;
    const unitAll = (r.slice(i, i + 43).reduce((a, b) => a + b, 0)) / 67;
    if (!penjagaOk(r, i, 3, unitAll) || !penjagaOk(r, i + 19, 5, unitAll) || !penjagaOk(r, i + 40, 3, unitAll)) return null;
    if (r[i + 43] !== undefined && r[i + 43] < unitAll * 4) return null;
    for (let k = 0; k < 8; k++) if (!lebarDigitOk(r, i + 3 + k * 4 + (k >= 4 ? 5 : 0), unitAll)) return null;
    let kode = '';
    for (let k = 0; k < 4; k++) { const x = digit(r.slice(i + 3 + k * 4, i + 7 + k * 4), [['L', L]]); if (!x || x.galat > MAKS_GALAT) return null; kode += x.d; }
    for (let k = 0; k < 4; k++) { const x = digit(r.slice(i + 24 + k * 4, i + 28 + k * 4), [['R', L]]); if (!x || x.galat > MAKS_GALAT) return null; kode += x.d; }
    return cekDigit(kode) ? kode : null;
  }
  // ubah satu baris kecerahan jadi lebar garis bergantian (mulai dari garis hitam)
  function keRuns(baris) {
    const n = baris.length, jendela = Math.max(12, Math.round(n / 10));
    let min = 255, max = 0;
    for (let x = 0; x < n; x++) { if (baris[x] < min) min = baris[x]; if (baris[x] > max) max = baris[x]; }
    if (max - min < 40) return null;                                          // terlalu datar, tidak ada barcode
    const runs = [];
    let warna = null, pjg = 0;
    for (let x = 0; x < n; x++) {
      // ambang = titik tengah antara tergelap & terterang di sekitar x (tahan cahaya tidak rata)
      let lo = 255, hi = 0;
      for (let k = Math.max(0, x - jendela), b = Math.min(n, x + jendela); k < b; k++) { const v = baris[k]; if (v < lo) lo = v; if (v > hi) hi = v; }
      const hitam = hi - lo > (max - min) * 0.35 ? baris[x] < (lo + hi) / 2 : false;
      if (warna === null) { if (!hitam) continue; warna = true; pjg = 1; continue; }   // mulai dari hitam pertama
      if (hitam === warna) pjg++; else { runs.push(pjg); warna = hitam; pjg = 1; }
    }
    if (warna !== null) runs.push(pjg);
    return runs;
  }
  function bacaRuns(runs) {
    if (!runs) return null;
    const dg = [1e9].concat(runs);         // dg[0] = zona sepi buatan di depan garis hitam pertama
    for (let i = 1; i < dg.length; i += 2) {
      const k13 = cobaEAN13(dg, i); if (k13) return k13;
      const k8 = cobaEAN8(dg, i); if (k8) return k8;
    }
    return null;
  }
  /** abu: Uint8Array kecerahan lebar×tinggi. Mencoba beberapa baris, dua arah. */
  function baca(abu, lebar, tinggi) {
    const urutan = [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75];
    const hitung = {};
    for (const f of urutan) {
      const y = Math.floor(tinggi * f);
      const baris = abu.subarray(y * lebar, (y + 1) * lebar);
      const k = bacaRuns(keRuns(baris)) || bacaRuns(keRuns(Uint8Array.from(baris).reverse()));
      if (k && (hitung[k] = (hitung[k] || 0) + 1) >= 2) return k;          // harus sama di 2 baris
    }
    return null;
  }
  return { baca, cekDigit };
})();

/* ============================================================
 * PEMINDAI BARCODE: kamera selalu menyala, bunyi "thit", senter, ketik manual.
 * Memakai BarcodeDetector bawaan Chrome bila ada; bila tidak, pembaca cadangan EAN/UPC.
 * ============================================================ */
let audioCtx = null;
function siapkanAudio() {   // harus dipanggil dari ketukan pengguna (aturan browser)
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) { audioCtx = null; }
}
/** "thit" pendek bernada tinggi saat berhasil; dua nada rendah saat barcode tidak dikenal */
function bunyi(jenis) {
  if (audioCtx) {
    try {
      const nada = jenis === 'gagal' ? [[440, 0, 0.12], [330, 0.16, 0.14]] : [[2400, 0, 0.09]];
      nada.forEach(([frek, mulai, lama]) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime + mulai;
        o.type = 'square'; o.frequency.value = frek;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.22, t + 0.006);
        g.gain.exponentialRampToValueAtTime(0.0001, t + lama);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t); o.stop(t + lama + 0.02);
      });
    } catch (e) { /* tanpa suara */ }
  }
  if (navigator.vibrate) navigator.vibrate(jenis === 'gagal' ? [60, 60, 60] : 70);
}

const SCAN = { stream: null, loop: null, detektor: null, kanvas: null, senter: false, onKode: null, bebas: false, terakhir: '', dilihat: 0, calon: '' };

async function bukaScan(onKode, opsi = {}) {
  siapkanAudio();
  Object.assign(SCAN, { onKode, bebas: !!opsi.bebas, terakhir: '', dilihat: 0, calon: '', senter: false });
  $('modalScan').classList.remove('hidden');
  $('btnSenter').classList.add('hidden');
  $('btnSenter').classList.remove('aktif');
  $('scanManual').value = '';
  $('infoScan').textContent = 'Menyalakan kamera…';
  const v = $('video');
  try {
    SCAN.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
    });
  } catch (e) {
    $('infoScan').textContent = (e.name === 'NotAllowedError'
      ? 'Izin kamera ditolak. Izinkan kamera untuk aplikasi ini di pengaturan HP.'
      : 'Kamera tidak bisa dinyalakan (' + e.message + ').') + ' Sementara itu, ketik barcode di kolom bawah.';
    return;
  }
  if ($('modalScan').classList.contains('hidden')) { tutupScan(); return; }   // ditutup sebelum kamera siap
  v.srcObject = SCAN.stream;
  await v.play().catch(() => {});
  const track = SCAN.stream.getVideoTracks()[0];
  try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (e) { /* tidak semua HP */ }
  const kemampuan = track.getCapabilities ? track.getCapabilities() : {};
  $('btnSenter').classList.toggle('hidden', !kemampuan.torch);

  SCAN.detektor = null;
  if ('BarcodeDetector' in window) {
    try {
      const ada = await BarcodeDetector.getSupportedFormats();
      const pilih = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'].filter(f => ada.includes(f));
      if (pilih.length) SCAN.detektor = new BarcodeDetector({ formats: pilih });
    } catch (e) { SCAN.detektor = null; }
  }
  $('infoScan').textContent = SCAN.detektor ? 'Arahkan barcode ke dalam bingkai.'
    : 'Arahkan barcode ke dalam bingkai. (Pembaca cadangan: EAN-13, UPC, EAN-8.)';
  const putaran = async () => {
    if (!SCAN.stream) return;
    let kode = null;
    if (v.videoWidth) {
      if (SCAN.detektor) { const h = await SCAN.detektor.detect(v).catch(() => []); if (h.length) kode = h[0].rawValue; }
      else kode = bacaFrameCadangan(v);
    }
    if (kode) terimaKode(kode, false);
    if (SCAN.stream) SCAN.loop = setTimeout(putaran, SCAN.detektor ? 120 : 150);
  };
  putaran();
}

/** Ambil bagian tengah gambar kamera pada lebar 960 px lalu baca dengan DekoderEAN */
function bacaFrameCadangan(v) {
  const W = 960, tinggiSumber = v.videoHeight * 0.5;
  const H = Math.round(tinggiSumber * W / v.videoWidth);
  const cv = SCAN.kanvas || (SCAN.kanvas = document.createElement('canvas'));
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.drawImage(v, 0, v.videoHeight * 0.25, v.videoWidth, tinggiSumber, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  const abu = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < abu.length; i++, j += 4) abu[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return DekoderEAN.baca(abu, W, H);
}

function terimaKode(kodeMentah, langsung) {
  const kode = normBarcode(kodeMentah);
  if (!kode) return;
  const kini = Date.now();
  // barcode yang masih tertahan di depan kamera tidak dihitung berulang;
  // barang yang sama dihitung lagi setelah barcode keluar dari bingkai (>0,9 detik tak terlihat) lalu di-scan ulang
  if (!langsung && kode === SCAN.terakhir && kini - SCAN.dilihat < 900) { SCAN.dilihat = kini; return; }
  SCAN.dilihat = kini;
  if (!langsung && !SCAN.detektor && kode !== SCAN.calon) { SCAN.calon = kode; return; }   // cadangan: wajib sama 2 kali
  SCAN.calon = ''; SCAN.terakhir = kode;
  if (SCAN.bebas) { bunyi('sukses'); kilatBingkai(); const cb = SCAN.onKode; tutupScan(); cb(kode); return; }
  const p = cariBarcode(kode);
  if (p) { bunyi('sukses'); kilatBingkai(); SCAN.onKode(p); toast('+ ' + p.nama, 1000); }
  else barcodeTakDikenal(kode, SCAN.onKode);
}

function kilatBingkai() {
  const b = document.querySelector('.bingkai-scan');
  if (!b) return;
  b.classList.add('sukses');
  setTimeout(() => b.classList.remove('sukses'), 350);
}

async function nyalakanSenter() {
  const t = SCAN.stream && SCAN.stream.getVideoTracks()[0];
  if (!t) return;
  SCAN.senter = !SCAN.senter;
  try { await t.applyConstraints({ advanced: [{ torch: SCAN.senter }] }); }
  catch (e) { SCAN.senter = false; toast('Senter tidak didukung di HP ini'); }
  $('btnSenter').classList.toggle('aktif', SCAN.senter);
}

function kirimScanManual() {
  const v = $('scanManual').value.trim();
  if (!v) return;
  $('scanManual').value = '';
  SCAN.terakhir = '';
  terimaKode(v, true);
}

/** Barcode tidak ada di data HP: muat ulang data dulu (mungkin barang baru), lalu tawarkan pendaftaran */
async function barcodeTakDikenal(kode, onKode) {
  if (S.cekBarcode) return;
  S.cekBarcode = true;
  try {
    if (navigator.onLine) {
      if (S.sedangSync) await new Promise(r => setTimeout(r, 1500));
      await sinkron(true);
      const p = cariBarcode(kode);
      if (p) { bunyi('sukses'); kilatBingkai(); onKode(p); toast('+ ' + p.nama, 1000); return; }
    }
    bunyi('gagal');
    tutupScan();
    const el = dialog(`<h4>Barcode belum terdaftar</h4>
      <p class="kecil-teks abu" style="margin:0 0 6px">Kode <b style="color:var(--teks)">${esc(normBarcode(kode))}</b> belum ada di daftar barang${navigator.onLine ? '' : '. HP sedang offline, jadi data barang mungkin belum terbaru'}.</p>
      <p class="kecil-teks abu" style="margin:0">${pemilik() ? 'Daftarkan sebagai barang baru, atau pasang barcode ini ke barang yang sudah ada.' : 'Minta pemilik mendaftarkan barcode ini. Setelah itu buka Atur → Muat ulang data.'}</p>
      <div class="aksi-detail" style="margin-top:12px">
        ${pemilik() ? '<button class="utama" id="bdBaru">Daftarkan barang baru</button><button id="bdAda">Pasang ke barang yang ada</button>' : ''}
        <button id="bdTutup">Tutup</button></div>`);
    el.querySelector('#bdTutup').onclick = () => el.remove();
    if (!pemilik()) return;
    el.querySelector('#bdBaru').onclick = () => { el.remove(); bukaProduk('', kode); };
    el.querySelector('#bdAda').onclick = () => {
      el.querySelector('.kotak').innerHTML = `<h4>Pasang barcode ${esc(normBarcode(kode))} ke…</h4>
        <input id="bdCari" placeholder="Cari nama barang" autocomplete="off"><div id="bdList" style="max-height:46vh;overflow:auto;margin-top:6px"></div>
        <button id="bdBatal" style="width:100%;margin-top:10px">Batal</button>`;
      const render = () => {
        const q = el.querySelector('#bdCari').value.trim().toLowerCase();
        el.querySelector('#bdList').innerHTML = S.produk.filter(p => !q || p.nama.toLowerCase().includes(q)).slice(0, 40).map(p => `
          <button class="kartu-user" data-bd="${esc(p.id)}"><span class="isi"><b>${esc(p.nama)}</b><br><small>${p.barcode ? 'barcode lama: ' + esc(p.barcode) : 'belum ada barcode'}</small></span></button>`).join('');
        el.querySelectorAll('[data-bd]').forEach(b => b.onclick = () => { el.remove(); bukaProduk(b.dataset.bd, kode); });
      };
      el.querySelector('#bdCari').oninput = render;
      el.querySelector('#bdBatal').onclick = () => el.remove();
      render();
    };
  } finally {
    S.cekBarcode = false;
  }
}

function tutupScan() {
  clearTimeout(SCAN.loop); SCAN.loop = null;
  if (SCAN.stream) { SCAN.stream.getTracks().forEach(t => t.stop()); SCAN.stream = null; }
  SCAN.senter = false;
  $('modalScan').classList.add('hidden');
}

function opsiProduk(terpilih) {
  return '<option value="">— pilih barang —</option>' + S.produk.slice().sort((a, b) => a.nama.localeCompare(b.nama))
    .map(p => `<option value="${esc(p.id)}" ${p.id === terpilih ? 'selected' : ''}>${esc(p.nama)} (stok ${fmtJml(p.stok)})</option>`).join('');
}
function opsiPelanggan(terpilih, kosong) {
  return `<option value="">${kosong || '— pilih pelanggan —'}</option>` + S.pelanggan.filter(c => c.aktif !== false).sort((a, b) => a.nama.localeCompare(b.nama))
    .map(c => `<option value="${esc(c.id)}" ${c.id === terpilih ? 'selected' : ''}>${esc(c.nama)}${c.saldo_kasbon > 0 ? ' (kasbon ' + rp(c.saldo_kasbon) + ')' : ''}</option>`).join('');
}
function opsiSupplier(terpilih, kosong) {
  return `<option value="">${kosong || '— pilih supplier —'}</option>` + S.supplier.slice().sort((a, b) => a.nama.localeCompare(b.nama))
    .map(s => `<option value="${esc(s.id)}" ${s.id === terpilih ? 'selected' : ''}>${esc(s.nama)}${s.saldo_utang > 0 ? ' (utang ' + rp(s.saldo_utang) + ')' : ''}</option>`).join('');
}

/* ============================================================
 * KASIR
 * ============================================================ */
/* Warna ubin per kategori (tetap sama untuk kategori yang sama) */
const WARNA_UBIN = [['#fef3c7', '#b45309'], ['#dbeafe', '#1d4ed8'], ['#dcfce7', '#15803d'], ['#fce7f3', '#be185d'],
  ['#ede9fe', '#6d28d9'], ['#ffedd5', '#c2410c'], ['#cffafe', '#0e7490'], ['#f1f5f9', '#475569']];
function warnaUbin(kategori) {
  const k = String(kategori || '').toLowerCase();
  let h = 0; for (let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
  return WARNA_UBIN[k ? h % (WARNA_UBIN.length - 1) : WARNA_UBIN.length - 1];
}
const inisialBarang = nama => {
  const kata = String(nama).replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(w => /^\p{L}/u.test(w) && !/^(ml|l|kg|g|gr|gram|pcs|liter|ons)$/i.test(w));
  return ((kata[0] || '?')[0] + (kata[1] ? kata[1][0] : (kata[0] || '').slice(1, 2))).toUpperCase();
};
const ubinStyle = p => { const w = warnaUbin(p.kategori); return `background:${w[0]};color:${w[1]}`; };
const terlarisIds = () => (S.terlaris || []).filter(id => produkById(id));

function renderChipKategori() {
  const kat = [...new Set(S.produk.map(p => p.kategori).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'id'));
  const ada = terlarisIds().length > 0;
  if (!S.kategoriAktif || (S.kategoriAktif === 'TERLARIS' && !ada) || (S.kategoriAktif.startsWith('K:') && kat.indexOf(S.kategoriAktif.slice(2)) < 0)) {
    S.kategoriAktif = ada ? 'TERLARIS' : 'SEMUA';
  }
  const chip = [ada ? ['TERLARIS', 'Terlaris'] : null, ['SEMUA', 'Semua']].filter(Boolean).concat(kat.map(k => ['K:' + k, k]));
  $('chipKategori').innerHTML = chip.map(([v, t]) => `<button data-kat="${esc(v)}" class="${v === S.kategoriAktif ? 'aktif' : ''}">${v === 'TERLARIS' ? '<svg class="ik" aria-hidden="true"><use href="#i-bintang"/></svg> ' : ''}${esc(t)}</button>`).join('');
  $('chipKategori').classList.toggle('hidden', !!$('cariProduk').value.trim());
}

function renderProduk() {
  renderChipKategori();
  const q = $('cariProduk').value.trim().toLowerCase();
  const kb = kunciBarcode(q);
  const laris = terlarisIds();
  let list;
  if (q) list = S.produk.filter(p => p.nama.toLowerCase().includes(q) || (kb && kunciBarcode(p.barcode) === kb));
  else if (S.kategoriAktif === 'TERLARIS') list = laris.map(produkById);
  else if (S.kategoriAktif.startsWith('K:')) list = S.produk.filter(p => p.kategori === S.kategoriAktif.slice(2));
  else list = S.produk.slice();
  list = list.slice(0, 60);
  const diKeranjang = {};
  S.keranjang.forEach(x => { diKeranjang[x.produk_id] = (diKeranjang[x.produk_id] || 0) + x.qty; });
  $('gridProduk').innerHTML = list.length ? list.map(p => {
    const lencana = laris.indexOf(p.id) >= 0 && laris.indexOf(p.id) < 6 ? '<span class="lencana laris">Terlaris</span>'
      : p.stok <= p.stok_min ? '<span class="lencana tipis">Stok tipis</span>'
      : p.curah ? '<span class="lencana curah">Curah</span>' : '';
    const n = diKeranjang[p.id];
    return `<button class="produk${n ? ' dipilih' : ''}" data-produk="${esc(p.id)}" aria-label="Tambah ${esc(p.nama)}">
      <span class="ubin" style="${ubinStyle(p)}">${esc(inisialBarang(p.nama))}${lencana}${n ? `<span class="di-keranjang">${p.curah ? fmtJml(n) + 'kg' : fmtJml(n)}</span>` : ''}</span>
      <b>${esc(p.nama)}</b>
      <span class="bawah"><span><span class="harga rp">${rp(p.harga_jual)}${p.curah ? '<small>/kg</small>' : ''}</span><br>
        <small class="${p.stok <= p.stok_min ? 'stok-tipis' : ''}">Stok ${fmtJml(p.stok)} ${esc(p.satuan)}</small></span>
        <span class="plus-kecil" aria-hidden="true"><svg class="ik"><use href="#i-plus"/></svg></span></span>
    </button>`;
  }).join('') : `<p class="kosong">${q ? 'Barang tidak ditemukan. Coba kata lain atau scan barcodenya.' : S.produk.length ? 'Belum ada barang di kelompok ini.' : 'Belum ada barang. Pemilik bisa menambah barang di menu Stok.'}</p>`;
}

function tambahKeKeranjang(id) {
  const p = produkById(id);
  if (!p) return;
  if (p.curah) return bukaCurah(p);
  const ada = S.keranjang.find(x => x.produk_id === p.id);
  if (ada) ada.qty++;
  else S.keranjang.push({ produk_id: p.id, nama: p.nama, harga: p.harga_jual, qty: 1 });
  renderKeranjang();
  goyangBar();
}
function goyangBar() {
  const b = $('barKeranjang');
  b.classList.remove('goyang'); void b.offsetWidth; b.classList.add('goyang');
}
/* ---------- Barang curah: jual sesuai uang atau sesuai berat (kg) ---------- */
function bukaCurah(p, indeksUbah) {
  const lama = indeksUbah !== undefined ? S.keranjang[indeksUbah] : null;
  const harga = lama ? lama.harga : p.harga_jual;
  let mode = lama && lama.modeBerat ? 'berat' : 'uang';
  const el = dialog(`<h4>${esc(p.nama)} <span class="label-curah">curah</span></h4>
    <p class="kecil-teks abu" style="margin:0 0 10px">Harga ${rp(harga)} per kg · stok ${fmtJml(p.stok)} kg</p>
    <div class="chips" style="margin:0 0 8px"><button class="chip" data-mode="uang">Sesuai uang</button><button class="chip" data-mode="berat">Sesuai berat</button></div>
    <div id="cUang"><div class="uang-cepat" style="margin:0 0 8px">${[2000, 5000, 10000, 20000, 50000].map(v => `<button data-nom="${v}">${rp(v)}</button>`).join('')}</div>
      <input id="cNominal" type="number" inputmode="numeric" placeholder="Ketik nominal, mis. 10000" value="${lama && !lama.modeBerat ? lama.subtotal : ''}"></div>
    <div id="cBerat" class="hidden"><div class="uang-cepat" style="margin:0 0 8px">${[100, 250, 500, 1000, 2000].map(v => `<button data-gram="${v}">${v >= 1000 ? v / 1000 + ' kg' : v + ' g'}</button>`).join('')}</div>
      <input id="cGram" type="number" inputmode="numeric" placeholder="Ketik berat dalam gram, mis. 250" value="${lama && lama.modeBerat ? Math.round(lama.qty * 1000) : ''}"></div>
    <div class="kotak-pin" style="margin:12px 0;padding:12px"><div class="kecil-teks abu" id="cLabel">Timbang</div><div class="angka" style="font-size:28px;letter-spacing:1px" id="cHasil">–</div>
      <div class="kecil-teks abu" id="cKet"></div></div>
    <p id="cPesan" class="kecil-teks utang" style="margin:0 0 8px"></p>
    <div class="baris"><button id="cBatal">Batal</button><button class="utama" id="cOk">${lama ? 'Simpan' : 'Tambah'}</button></div>`);
  const $c = s => el.querySelector(s);
  let hasil = null;   // { qty (kg, 3 desimal), subtotal }
  const hitung = () => {
    hasil = null; $c('#cPesan').textContent = '';
    if (mode === 'uang') {
      const nom = Math.round(Number($c('#cNominal').value) || 0);
      if (nom > 0) {
        const qty = Math.round(nom / harga * 1000) / 1000;
        if (qty < 0.001) { $c('#cPesan').textContent = 'Nominal terlalu kecil.'; }
        else hasil = { qty, subtotal: nom };
      }
      $c('#cLabel').textContent = 'Timbang';
      $c('#cHasil').textContent = hasil ? gram(hasil.qty) : '–';
      $c('#cKet').textContent = hasil ? `${fmtJml(hasil.qty)} kg · pembeli bayar ${rp(hasil.subtotal)}` : '';
    } else {
      const g = Math.round(Number($c('#cGram').value) || 0);
      if (g > 0) hasil = { qty: g / 1000, subtotal: Math.round(g / 1000 * harga) };
      $c('#cLabel').textContent = 'Harga';
      $c('#cHasil').textContent = hasil ? rp(hasil.subtotal) : '–';
      $c('#cKet').textContent = hasil ? `${gram(hasil.qty)} (${fmtJml(hasil.qty)} kg)` : '';
    }
    if (hasil && hasil.qty > p.stok + (lama ? lama.qty : 0) - totalCurahDiKeranjang(p.id, indeksUbah)) {
      $c('#cPesan').textContent = 'Melebihi stok tercatat. Tetap bisa disimpan, tapi cek stok nanti.';
    }
  };
  const gantiMode = m => {
    mode = m;
    el.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('aktif', b.dataset.mode === m));
    $c('#cUang').classList.toggle('hidden', m !== 'uang'); $c('#cBerat').classList.toggle('hidden', m !== 'berat');
    (m === 'uang' ? $c('#cNominal') : $c('#cGram')).focus();
    hitung();
  };
  el.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => gantiMode(b.dataset.mode));
  el.querySelectorAll('[data-nom]').forEach(b => b.onclick = () => { $c('#cNominal').value = b.dataset.nom; hitung(); });
  el.querySelectorAll('[data-gram]').forEach(b => b.onclick = () => { $c('#cGram').value = b.dataset.gram; hitung(); });
  $c('#cNominal').oninput = hitung; $c('#cGram').oninput = hitung;
  $c('#cBatal').onclick = () => el.remove();
  $c('#cOk').onclick = () => {
    if (!hasil) { $c('#cPesan').textContent = mode === 'uang' ? 'Isi nominal dulu.' : 'Isi berat dulu.'; return; }
    const item = { produk_id: p.id, nama: p.nama, harga, qty: hasil.qty, subtotal: hasil.subtotal, curah: true, modeBerat: mode === 'berat' };
    if (lama) S.keranjang[indeksUbah] = item; else S.keranjang.push(item);
    el.remove();
    renderKeranjang();
    toast(`+ ${p.nama} ${gram(hasil.qty)} = ${rp(hasil.subtotal)}`, 1600);
  };
  gantiMode(mode);
}
const totalCurahDiKeranjang = (id, kecuali) => S.keranjang.reduce((s, x, i) => s + (x.produk_id === id && i !== kecuali ? x.qty : 0), 0);

/** Ketuk angka jumlah di keranjang untuk mengetik langsung (mis. 24 butir telur) */
function ketikJumlah(i) {
  const x = S.keranjang[i];
  const el = dialog(`<h4>Jumlah ${esc(x.nama)}</h4>
    <input id="kjInput" type="number" inputmode="numeric" min="0" value="${x.qty}">
    <p class="kecil-teks abu">Isi 0 untuk menghapus dari keranjang.</p>
    <div class="baris"><button id="kjBatal">Batal</button><button class="utama" id="kjOk">Simpan</button></div>`);
  const inp = el.querySelector('#kjInput');
  inp.focus(); inp.select();
  const simpan = () => {
    const n = Math.floor(Number(inp.value));
    if (!(n >= 0)) return;
    if (n === 0) S.keranjang.splice(i, 1); else x.qty = n;
    el.remove(); renderKeranjang();
  };
  el.querySelector('#kjOk').onclick = simpan;
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') simpan(); });
  el.querySelector('#kjBatal').onclick = () => el.remove();
}

const totalKeranjang = () => S.keranjang.reduce((s, x) => s + subtotalItem(x), 0);

const jumlahBarang = () => S.keranjang.reduce((s, x) => s + (x.curah ? 1 : x.qty), 0);

function renderKeranjang() {
  const ubin = x => { const p = produkById(x.produk_id) || { kategori: '' }; return `<span class="ubin-kecil" style="${ubinStyle(p)}">${esc(inisialBarang(x.nama))}</span>`; };
  $('daftarKeranjang').innerHTML = S.keranjang.length ? S.keranjang.map((x, i) => x.curah ? `
    <div class="keranjang-item">${ubin(x)}
      <div class="nama"><b>${esc(x.nama)}</b> <span class="label-curah">curah</span><br>
        <small class="rp abu">${gram(x.qty)} × ${rp(x.harga)}/kg</small><br><b class="rp">${rp(subtotalItem(x))}</b></div>
      <div class="qty"><button data-curah-ubah="${i}" aria-label="Ubah berat"><svg class="ik" aria-hidden="true"><use href="#i-edit"/></svg></button><button data-curah-hapus="${i}" aria-label="Hapus">✕</button></div>
    </div>` : `
    <div class="keranjang-item">${ubin(x)}
      <div class="nama"><b>${esc(x.nama)}</b><br><small class="rp abu">${rp(x.harga)} / ${esc((produkById(x.produk_id) || {}).satuan || 'pcs')}</small><br><b class="rp">${rp(subtotalItem(x))}</b></div>
      <div class="qty"><button data-qty="${i}" data-d="-1" aria-label="Kurangi">−</button><button class="jml-ketik" data-qty-ketik="${i}" aria-label="Ketik jumlah">${fmtJml(x.qty)}</button><button data-qty="${i}" data-d="1" aria-label="Tambah">+</button></div>
    </div>`).join('') : '<p class="kosong">Keranjang kosong. Ketuk barang, scan barcode, atau tekan tombol mikrofon.</p>';
  $('totalKeranjang').textContent = rp(totalKeranjang());
  $('lembarJumlah').textContent = S.keranjang.length ? '· ' + fmtJml(jumlahBarang()) : '';
  renderBarKeranjang();
  if (!S.keranjang.length) tutupLembar();
  if ($('gridProduk')) renderProduk();
}

function renderBarKeranjang() {
  const tampil = S.tabAktif === 'tabKasir' && S.keranjang.length > 0 && $('lembarKeranjang').classList.contains('hidden');
  $('barKeranjang').classList.toggle('hidden', !tampil);
  $('tabKasir').classList.toggle('ada-bar', S.keranjang.length > 0);
  if (!S.keranjang.length) return;
  const n = jumlahBarang();
  $('barJumlah').textContent = fmtJml(n);
  $('barKet').textContent = `${fmtJml(n)} barang di keranjang`;
  $('barTotal').textContent = rp(totalKeranjang());
}
function bukaLembar() {
  if (!S.keranjang.length) return;
  $('lembarKeranjang').classList.remove('hidden');
  renderBarKeranjang();
}
function tutupLembar() {
  $('lembarKeranjang').classList.add('hidden');
  renderBarKeranjang();
}

function bukaBayar(metode) {
  if (!S.keranjang.length) { toast('Keranjang masih kosong'); return; }
  const total = totalKeranjang();
  let isi;
  if (metode === 'TUNAI') {
    const pecahan = [...new Set([total, Math.ceil(total / 5000) * 5000, Math.ceil(total / 10000) * 10000, 20000, 50000, 100000])].filter(v => v >= total).slice(0, 5);
    isi = `<label>Uang diterima</label><input id="inBayar" type="number" inputmode="numeric" value="${total}">
      <div class="uang-cepat">${pecahan.map(v => `<button data-uang="${v}">${v === total ? 'Uang pas' : rp(v)}</button>`).join('')}</div>
      <p>Kembali: <b id="infoKembali" class="rp">Rp0</b></p>
      <label>Pelanggan (opsional)</label><select id="inPelangganOps">${opsiPelanggan('', '— pembeli umum —')}</select>`;
  } else if (metode === 'QRIS') {
    isi = `<p>Minta pelanggan scan QRIS warung, lalu cek notifikasi dana masuk sebelum menekan <b>Sudah dibayar</b>.</p>
      <label>Pelanggan (opsional)</label><select id="inPelangganOps">${opsiPelanggan('', '— pembeli umum —')}</select>`;
  } else {
    isi = `<label>Pelanggan</label><select id="inPelanggan">${opsiPelanggan()}</select>
      <label>Uang muka (opsional)</label><input id="inBayar" type="number" inputmode="numeric" value="0">`;
  }
  bukaModal(`<h3>Bayar ${metode === 'KASBON' ? 'kasbon' : metode}</h3>
    <div class="total"><span>Total</span><span class="rp">${rp(total)}</span></div>${isi}
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button>
    <button class="utama" id="btnSelesai" data-metode="${metode}">${metode === 'QRIS' ? 'Sudah dibayar' : 'Selesaikan'}</button></div>`);
  if (metode === 'TUNAI') {
    const upd = () => { $('infoKembali').textContent = rp(Number($('inBayar').value) - total); };
    $('inBayar').addEventListener('input', upd);
    upd();
  }
}

async function selesaikanTransaksi(metode) {
  const total = totalKeranjang();
  let bayar = total, pelangganId = '';
  if (metode === 'TUNAI') {
    bayar = Number($('inBayar').value) || 0;
    if (bayar < total) { toast('Uang yang diterima kurang'); return; }
  }
  if (metode !== 'KASBON') pelangganId = $('inPelangganOps') ? $('inPelangganOps').value : '';
  if (metode === 'KASBON') {
    pelangganId = $('inPelanggan').value;
    bayar = Math.min(Number($('inBayar').value) || 0, total);
    if (!pelangganId) { toast('Pilih pelanggan dulu'); return; }
  }
  const trx = {
    id: buatId('T'), waktu: new Date().toISOString(), kasir: S.sesi.user.username,
    metode, total, bayar, pelanggan_id: pelangganId, device_id: deviceId,
    items: S.keranjang.map(x => Object.assign({ produk_id: x.produk_id, nama: x.nama, harga: x.harga, qty: x.qty },
      x.curah ? { subtotal: subtotalItem(x), curah: true } : {})),
  };
  await antre('trx', trx);
  S.keranjang = [];
  tutupLembar();
  renderKeranjang();
  tampilkanStruk(trx);
}

function teksStruk(trx) {
  const L = 32;
  const garis = '-'.repeat(L);
  const kanan = (a, b) => a + ' '.repeat(Math.max(1, L - a.length - b.length)) + b;
  const tengah = s => ' '.repeat(Math.max(0, Math.floor((L - s.length) / 2))) + s;
  const w = new Date(trx.waktu);
  const out = [tengah((S.usaha.nama_usaha || 'Warung Sedulur').toUpperCase())];
  if (S.usaha.alamat) out.push(tengah(S.usaha.alamat.slice(0, L)));
  if (S.usaha.hp) out.push(tengah(S.usaha.hp));
  out.push(garis, w.toLocaleDateString('id-ID') + ' ' + w.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }), 'Kasir: ' + trx.kasir, garis);
  trx.items.forEach(it => {
    out.push(it.nama.slice(0, L));
    out.push(kanan(`  ${fmtJml(it.qty)}${it.curah ? ' kg' : ''} x ${fmt(it.harga)}`, fmt(subtotalItem(it))));
  });
  out.push(garis, kanan('TOTAL', fmt(trx.total)));
  if (trx.metode === 'TUNAI') out.push(kanan('Tunai', fmt(trx.bayar)), kanan('Kembali', fmt(trx.bayar - trx.total)));
  if (trx.metode === 'QRIS') out.push(kanan('QRIS', fmt(trx.total)));
  if (trx.metode === 'KASBON') {
    const c = S.pelanggan.find(x => x.id === trx.pelanggan_id);
    out.push(kanan('Uang muka', fmt(trx.bayar)), kanan('Kasbon', fmt(trx.total - trx.bayar)));
    if (c) out.push('Pelanggan: ' + c.nama, kanan('Total kasbon', fmt(c.saldo_kasbon)));
  }
  out.push(garis, tengah(S.penutup || 'Terima kasih!'));
  return out.join('\n');
}

function tampilkanStruk(trx) {
  const teks = teksStruk(trx);
  bukaModal(`<h3>Transaksi tersimpan <svg class="ik" aria-hidden="true"><use href="#i-cek"/></svg></h3><div id="struk" class="struk">${esc(teks)}</div>
    <div class="baris" style="margin-top:12px;flex-wrap:wrap">
      <button id="btnBagiStruk">Bagikan / Cetak</button><button id="btnWaStruk">WhatsApp</button>
      <button class="utama" data-tutup>Transaksi baru</button></div>
    <p class="kecil-teks abu">Printer Bluetooth: pilih "Bagikan / Cetak" lalu kirim ke aplikasi RawBT.</p>`);
  $('btnBagiStruk').onclick = async () => {
    if (navigator.share) { try { await navigator.share({ text: teks }); } catch (_) { /* batal */ } }
    else cetak($('struk'));
  };
  $('btnWaStruk').onclick = () => kirimStrukWa(trx);
}

/* ---------- Kirim struk lewat WhatsApp ---------- */
const bukaWa = (hp, teks, mentah) => window.open(`https://wa.me/${hp ? hp62(hp) : ''}?text=${encodeURIComponent(mentah ? teks : '```\n' + teks + '\n```')}`, '_blank');
const nomorValid = hp => /^62\d{8,13}$/.test(hp62(hp));
const pelangganAktif = () => S.pelanggan.filter(p => p.aktif !== false);

/** Kaitkan transaksi ke pelanggan (untuk riwayat belanja), bila belum terkait */
async function tautkanTrx(trx, pelangganId) {
  if (!pelangganId || trx.pelanggan_id) return;
  trx.pelanggan_id = pelangganId;
  const antri = S.outbox.find(x => x.type === 'trx' && x.id === trx.id);
  if (antri) { antri.data.pelanggan_id = pelangganId; await DB.outboxPut(antri); return; }   // belum terkirim: ubah langsung
  await antre('tautkan_trx', { id: buatId('TT'), waktu: new Date().toISOString(), trx_id: trx.id, pelanggan_id: pelangganId });
}

function dialog(html) {
  const el = document.createElement('div');
  el.id = 'konfirmasi';
  el.innerHTML = `<div class="kotak">${html}</div>`;
  el.onclick = e => { if (e.target === el) el.remove(); };
  document.body.appendChild(el);
  return el;
}

function kirimStrukWa(trx) {
  const teks = teksStruk(trx);
  const pel = S.pelanggan.find(x => x.id === trx.pelanggan_id);
  if (pel && pel.hp) return bukaWa(pel.hp, teks);   // pembeli sudah dipilih & punya nomor → langsung
  if (pel) return formNomorWa(trx, teks, pel);       // pelanggan dipilih tapi belum ada nomor

  const el = dialog(`<h4>Kirim struk via WhatsApp</h4>
    <p class="kecil-teks abu" style="margin:0 0 14px">Apakah kontak WA pembeli sudah ada?</p>
    <div class="pilih-wa">
      <button id="waDaftar"><span class="ikon"><svg class="ik" aria-hidden="true"><use href="#i-pelanggan"/></svg></span><span><b>Sudah, di daftar pelanggan</b><small>Pilih dari pelanggan warung</small></span></button>
      <button id="waKontak"><span class="ikon"><svg class="ik" aria-hidden="true"><use href="#i-hp"/></svg></span><span><b>Sudah, di kontak HP ini</b><small>Pilih sendiri di WhatsApp</small></span></button>
      <button id="waBaru"><span class="ikon">⌨️</span><span><b>Belum ada</b><small>Ketik nomornya, bisa langsung disimpan</small></span></button>
    </div>
    <button id="waBatal" style="width:100%;margin-top:10px;background:none;color:var(--abu)">Batal</button>`);
  el.querySelector('#waBatal').onclick = () => el.remove();
  el.querySelector('#waKontak').onclick = () => { el.remove(); bukaWa('', teks); };
  el.querySelector('#waBaru').onclick = () => { el.remove(); formNomorWa(trx, teks); };
  el.querySelector('#waDaftar').onclick = () => {
    const punyaWa = pelangganAktif().filter(p => p.hp).sort((a, b) => a.nama.localeCompare(b.nama));
    el.querySelector('.kotak').innerHTML = `<h4>Pilih pelanggan</h4>
      <input id="waCari" placeholder="Cari nama atau nomor" autocomplete="off">
      <div id="waList" style="max-height:46vh;overflow:auto;margin-top:6px"></div>
      <button id="waTutup" style="width:100%;margin-top:10px">Batal</button>`;
    const render = () => {
      const q = el.querySelector('#waCari').value.trim().toLowerCase();
      const list = punyaWa.filter(p => !q || p.nama.toLowerCase().includes(q) || p.hp.includes(q)).slice(0, 50);
      el.querySelector('#waList').innerHTML = list.map(p => `
        <button class="kartu-user" data-wa-pilih="${esc(p.id)}"><span class="avatar pel">${esc(inisialBarang(p.nama))}</span>
          <span class="isi"><b>${esc(p.nama)}</b><br><small>${esc(p.hp)}</small></span></button>`).join('')
        || '<p class="kecil-teks abu">Belum ada pelanggan dengan nomor WA. Pilih "Belum ada" untuk mengetik nomor.</p>';
      el.querySelectorAll('[data-wa-pilih]').forEach(b => b.onclick = () => {
        const p = S.pelanggan.find(x => x.id === b.dataset.waPilih);
        bukaWa(p.hp, teks);          // buka dulu (sebelum proses async) agar tidak diblokir browser
        el.remove();
        tautkanTrx(trx, p.id);
      });
    };
    el.querySelector('#waCari').oninput = render;
    el.querySelector('#waTutup').onclick = () => el.remove();
    render();
  };
}

function formNomorWa(trx, teks, pelanggan) {
  const el = dialog(`<h4>Nomor WhatsApp ${pelanggan ? esc(pelanggan.nama) : 'pembeli'}</h4>
    <label>Nomor HP</label>
    <input id="waNomor" type="tel" inputmode="tel" placeholder="0812xxxxxxx" autocomplete="off">
    <small id="waInfo" class="kecil-teks abu"></small>
    <label style="display:flex;gap:8px;align-items:center;margin-top:12px;color:var(--teks)">
      <input type="checkbox" id="waSimpan" checked style="width:20px;height:20px;accent-color:#9333ea;margin:0">
      ${pelanggan ? 'Simpan nomor ini ke data ' + esc(pelanggan.nama) : 'Simpan sebagai pelanggan'}</label>
    ${pelanggan ? '' : '<div id="waNamaBox"><label>Nama pembeli</label><input id="waNama" autocomplete="off"></div>'}
    <div class="baris" style="margin-top:16px"><button id="waKembali">Batal</button><button class="utama" id="waKirim">Kirim</button></div>`);
  const nomor = el.querySelector('#waNomor'), info = el.querySelector('#waInfo'), simpan = el.querySelector('#waSimpan');
  const namaBox = el.querySelector('#waNamaBox');
  const pemilikNomor = () => pelangganAktif().find(p => p.hp && hp62(p.hp) === hp62(nomor.value));
  nomor.focus();
  nomor.oninput = () => {
    const ada = !pelanggan && nomorValid(nomor.value) && pemilikNomor();
    info.className = 'kecil-teks abu';
    info.textContent = ada ? `Nomor ini milik pelanggan ${ada.nama}. Struk akan dicatat ke ${ada.nama}.` : '';
    if (namaBox) { simpan.disabled = !!ada; namaBox.classList.toggle('hidden', !!ada || !simpan.checked); }
  };
  simpan.onchange = () => { if (namaBox) namaBox.classList.toggle('hidden', !simpan.checked); };
  el.querySelector('#waKembali').onclick = () => el.remove();
  el.querySelector('#waKirim').onclick = () => {
    const salah = t => { info.textContent = t; info.className = 'kecil-teks utang'; };
    if (!nomorValid(nomor.value)) return salah('Nomor belum benar. Contoh: 081234567890');
    const ada = !pelanggan && pemilikNomor();
    const nama = el.querySelector('#waNama') ? el.querySelector('#waNama').value.trim() : '';
    if (!pelanggan && !ada && simpan.checked && !nama) return salah('Isi nama pembeli, atau hilangkan centang "Simpan".');
    bukaWa(nomor.value, teks);   // buka WhatsApp dulu, simpan data menyusul
    el.remove();
    (async () => {
      if (pelanggan) {
        if (simpan.checked) await antre('ubah_pelanggan', { id: buatId('UP'), waktu: new Date().toISOString(), pelanggan_id: pelanggan.id, hp: nomor.value.trim() });
      } else if (ada) {
        await tautkanTrx(trx, ada.id);
      } else if (simpan.checked) {
        const id = buatId('C');
        await antre('pelanggan', { id, nama, hp: nomor.value.trim() });
        await tautkanTrx(trx, id);
        toast('Pelanggan ' + nama + ' disimpan');
      }
    })();
  };
}

function cetak(el) {
  document.querySelectorAll('.cetak').forEach(x => x.classList.remove('cetak'));
  el.classList.add('cetak');
  window.print();
  setTimeout(() => el.classList.remove('cetak'), 500);
}

/* ============================================================
 * PELANGGAN & KASBON
 * ============================================================ */
let filterPelanggan = 'SEMUA';

function renderPelanggan() {
  const q = $('cariPelanggan').value.trim().toLowerCase();
  const aktif = pelangganAktif();
  const sumber = filterPelanggan === 'SEMBUNYI' ? S.pelanggan.filter(p => p.aktif === false) : aktif;
  const list = sumber
    .filter(c => filterPelanggan !== 'KASBON' || c.saldo_kasbon > 0)
    .filter(c => filterPelanggan !== 'WA' || c.hp)
    .filter(c => !q || c.nama.toLowerCase().includes(q) || String(c.hp).includes(q.replace(/^\+?62/, '0')))
    .sort((a, b) => b.saldo_kasbon - a.saldo_kasbon || a.nama.localeCompare(b.nama));
  $('jmlPelanggan').textContent = aktif.length;
  $('totalKasbon').textContent = rp(S.pelanggan.reduce((s, c) => s + Math.max(0, c.saldo_kasbon), 0));
  $('daftarPelanggan').innerHTML = list.map(c => `
    <button class="kartu-user ${c.aktif === false ? 'mati' : ''}" data-pelanggan="${esc(c.id)}">
      <span class="avatar pel">${esc(inisialBarang(c.nama))}</span>
      <span class="isi"><b>${esc(c.nama)}</b><br><small>${c.hp ? '<svg class="ik" aria-hidden="true"><use href="#i-hp"/></svg> ' + esc(c.hp) : 'belum ada nomor WA'}${c.catatan ? ' · ' + esc(c.catatan) : ''}</small></span>
      <span class="saldo">${c.saldo_kasbon > 0 ? `<span class="utang rp">${rp(c.saldo_kasbon)}</span><br><small class="abu">kasbon</small>` : '<small class="status-on">lunas</small>'}</span>
    </button>`).join('') || '<p class="abu">Tidak ada pelanggan yang cocok.</p>';
}

function bukaPelangganBaru() {
  bukaModal(`<h3>Pelanggan baru</h3>
    <label>Nama</label><input id="inNama" autocomplete="off">
    <label>No. HP / WhatsApp</label><input id="inHp" type="tel" inputmode="tel" placeholder="08…">
    <label>Catatan (opsional)</label><input id="inCatatan" placeholder="mis. rumah dekat masjid, langganan gas">
    <p id="inPesan" class="kecil-teks utang"></p>
    <div class="baris" style="margin-top:6px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('btnOk').onclick = async () => {
    const nama = $('inNama').value.trim(), hp = $('inHp').value.trim();
    if (!nama) return ($('inPesan').textContent = 'Nama wajib diisi.');
    if (hp && !nomorValid(hp)) return ($('inPesan').textContent = 'Nomor HP belum benar. Contoh: 081234567890');
    const dobel = hp && pelangganAktif().find(p => p.hp && hp62(p.hp) === hp62(hp));
    if (dobel) return ($('inPesan').textContent = `Nomor ini sudah dipakai pelanggan ${dobel.nama}.`);
    await antre('pelanggan', { id: buatId('C'), nama, hp, catatan: $('inCatatan').value.trim() });
    tutupModal(); toast('Pelanggan disimpan');
  };
}

async function bukaDetailPelanggan(id) {
  const c = S.pelanggan.find(x => x.id === id);
  if (!c) return;
  const sembunyi = c.aktif === false;
  bukaModal(`<div class="baris"><button class="tetap kecil" data-tutup>‹ Tutup</button><span></span>
      <button class="tetap kecil" id="dpUbah"><svg class="ik" aria-hidden="true"><use href="#i-edit"/></svg> Ubah</button></div>
    <div class="kepala-detail">
      <span class="avatar besar pel" style="margin:0 auto">${esc(inisialBarang(c.nama))}</span>
      <h3>${esc(c.nama)}${sembunyi ? ' <small class="abu">(disembunyikan)</small>' : ''}</h3>
      <div class="kecil-teks abu">${c.hp ? '<svg class="ik" aria-hidden="true"><use href="#i-hp"/></svg> ' + esc(c.hp) : 'Belum ada nomor WA'}${c.catatan ? '<br>' + esc(c.catatan) : ''}</div>
    </div>
    <div class="mini" style="margin-top:12px;text-align:center"><small>Kasbon belum lunas</small>
      <b class="${c.saldo_kasbon > 0 ? 'utang' : 'status-on'}" style="font-size:24px">${c.saldo_kasbon > 0 ? rp(c.saldo_kasbon) : 'Lunas'}</b></div>
    <div class="aksi-detail">
      ${c.saldo_kasbon > 0 ? `<button class="utama" data-bayar-kasbon="${esc(c.id)}"><svg class="ik" aria-hidden="true"><use href="#i-uang"/></svg> Terima pembayaran kasbon</button>` : ''}
      <div class="baris">
        ${c.hp ? `<button id="dpChat"><svg class="ik" aria-hidden="true"><use href="#i-chat"/></svg> Chat WA</button>` : `<button id="dpTambahHp"><svg class="ik" aria-hidden="true"><use href="#i-hp"/></svg> Tambah nomor WA</button>`}
        ${c.saldo_kasbon > 0 && c.hp ? `<button data-tagih="${esc(c.id)}"><svg class="ik" aria-hidden="true"><use href="#i-lonceng"/></svg> Ingatkan kasbon</button>` : ''}
      </div>
      ${pemilik() ? (sembunyi ? '<button id="dpAktif">Tampilkan lagi di daftar</button>'
        : `<button id="dpAktif" ${c.saldo_kasbon > 0 ? 'disabled title="Lunasi kasbon dulu"' : ''} style="background:none;color:var(--abu)">Sembunyikan pelanggan${c.saldo_kasbon > 0 ? ' (lunasi kasbon dulu)' : ''}</button>`) : ''}
    </div>
    <h4 style="margin:18px 0 4px">Riwayat belanja</h4><div id="dpRiwayat" class="kecil-teks abu">${navigator.onLine ? 'Memuat…' : 'Riwayat butuh internet.'}</div>`);
  $('dpUbah').onclick = () => bukaUbahPelanggan(id);
  if ($('dpChat')) $('dpChat').onclick = () => bukaWa(c.hp, `Halo ${c.nama}, `, true);
  if ($('dpTambahHp')) $('dpTambahHp').onclick = () => bukaUbahPelanggan(id);
  if ($('dpAktif')) $('dpAktif').onclick = async () => {
    if (!sembunyi && !(await konfirmasi('Sembunyikan pelanggan?', `${c.nama} tidak muncul lagi di daftar dan pilihan kasbon. Riwayatnya tetap tersimpan dan bisa ditampilkan lagi.`, 'Sembunyikan'))) return;
    await antre('ubah_pelanggan', { id: buatId('UP'), waktu: new Date().toISOString(), pelanggan_id: id, aktif: sembunyi });
    tutupModal(); toast(sembunyi ? 'Pelanggan ditampilkan lagi' : 'Pelanggan disembunyikan');
  };
  if (!navigator.onLine) return;
  try {
    const r = await api('riwayatPelanggan', { pelanggan_id: id });
    if (!$('dpRiwayat')) return;
    const tgl = s => new Date(s).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
    const belumTerkirim = S.outbox.filter(x => x.type === 'trx' && x.data.pelanggan_id === id).length;
    $('dpRiwayat').innerHTML = `
      <div class="ringkas3">
        <div class="mini"><small>Belanja</small><b>${r.jumlah_trx}×</b></div>
        <div class="mini"><small>Total</small><b class="rp">${rp(r.total_belanja)}</b></div>
        <div class="mini"><small>Terakhir</small><b>${r.terakhir ? new Date(r.terakhir).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }) : '–'}</b></div>
      </div>
      ${belumTerkirim ? `<p class="kecil-teks">${belumTerkirim} transaksi masih di antrean, akan muncul setelah sinkron.</p>` : ''}
      ${r.transaksi.map(t => `<div class="log-item"><span class="titik-log"></span><span style="flex:1"><b style="color:var(--teks)">${rp(t.total)}</b> · ${esc(t.metode)}<br>
        ${esc(t.barang || '')}<br><small>${tgl(t.waktu)}</small></span></div>`).join('') || '<p>Belum ada belanja yang tercatat atas nama pelanggan ini.</p>'}
      ${r.kasbon.length ? '<h4 style="margin:14px 0 4px;color:var(--teks)">Riwayat kasbon</h4>' + r.kasbon.map(k => `<div class="log-item"><span class="titik-log"></span>
        <span style="flex:1"><b class="${k.jenis === 'UTANG' ? 'utang' : 'status-on'}">${k.jenis === 'UTANG' ? '+' : '−'}${rp(k.jumlah)}</b> · ${k.jenis === 'UTANG' ? 'kasbon' : 'pembayaran'}${k.keterangan ? ' · ' + esc(k.keterangan) : ''}<br><small>${tgl(k.waktu)}</small></span></div>`).join('') : ''}`;
  } catch (e) { if ($('dpRiwayat')) $('dpRiwayat').textContent = 'Riwayat tidak bisa dimuat: ' + e.message; }
}

function bukaUbahPelanggan(id) {
  const c = S.pelanggan.find(x => x.id === id);
  bukaModal(`<h3>Ubah data pelanggan</h3>
    <label>Nama</label><input id="upNama" value="${esc(c.nama)}">
    <label>No. HP / WhatsApp</label><input id="upHp" type="tel" inputmode="tel" value="${esc(c.hp)}" placeholder="08…">
    <label>Catatan</label><input id="upCatatan" value="${esc(c.catatan || '')}">
    <p id="upPesan" class="kecil-teks utang"></p>
    <div class="baris"><button id="upBatal">Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('upBatal').onclick = () => bukaDetailPelanggan(id);
  $('btnOk').onclick = async () => {
    const nama = $('upNama').value.trim(), hp = $('upHp').value.trim();
    if (!nama) return ($('upPesan').textContent = 'Nama wajib diisi.');
    if (hp && !nomorValid(hp)) return ($('upPesan').textContent = 'Nomor HP belum benar. Contoh: 081234567890');
    const dobel = hp && pelangganAktif().find(p => p.id !== id && p.hp && hp62(p.hp) === hp62(hp));
    if (dobel) return ($('upPesan').textContent = `Nomor ini sudah dipakai pelanggan ${dobel.nama}.`);
    await antre('ubah_pelanggan', { id: buatId('UP'), waktu: new Date().toISOString(), pelanggan_id: id, nama, hp, catatan: $('upCatatan').value.trim() });
    toast('Data pelanggan disimpan');
    bukaDetailPelanggan(id);
  };
}

function bukaBayarKasbon(id) {
  const c = S.pelanggan.find(x => x.id === id);
  bukaModal(`<h3>Bayar kasbon — ${esc(c.nama)}</h3>
    <p>Sisa kasbon: <b class="utang rp">${rp(c.saldo_kasbon)}</b></p>
    <label>Jumlah dibayar</label><input id="inJumlah" type="number" inputmode="numeric" value="${c.saldo_kasbon}">
    <label>Diterima lewat</label><select id="inSumber"><option value="KAS">Tunai (laci)</option><option value="BANK">Transfer / QRIS</option></select>
    <label>Keterangan</label><input id="inKet" placeholder="opsional">
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('btnOk').onclick = async () => {
    const jumlah = Math.round(Number($('inJumlah').value) || 0);
    if (jumlah <= 0) return toast('Jumlah tidak valid');
    if (jumlah > c.saldo_kasbon) return toast('Melebihi sisa kasbon');
    await antre('bayar_kasbon', { id: buatId('B'), waktu: new Date().toISOString(), pelanggan_id: c.id, jumlah, sumber: $('inSumber').value, keterangan: $('inKet').value.trim() });
    tutupModal(); toast('Pembayaran dicatat');
  };
}

function tagihWa(id) {
  const c = S.pelanggan.find(x => x.id === id);
  const pesan = `Halo ${c.nama}, ini pengingat dari ${S.usaha.nama_usaha || 'Warung Sedulur'}. Catatan kasbon saat ini ${rp(c.saldo_kasbon)}. Terima kasih 🙏`;
  bukaWa(c.hp, pesan, true);
}

/* ============================================================
 * PENGATURAN USAHA & LOGO (pemilik)
 * ============================================================ */
const logoAktif = () => localStorage.getItem('logoUsaha') || 'logo.svg';

/** Pasang logo & nama usaha ke semua tempat (splash, login, header, loading) */
function terapkanIdentitas() {
  const kustom = localStorage.getItem('logoUsaha');
  document.documentElement.classList.toggle('pakai-logo-kustom', !!kustom);   // logo bawaan = animasi S
  document.querySelectorAll('[data-logo]').forEach(i => {
    const src = kustom || i.dataset.logo || 'logo.svg';   // bawaan: logo.svg (dengan atap) atau logo-ikon.svg
    if (i.getAttribute('src') !== src) i.src = src;
  });
  const nama = S.usaha.nama_usaha || localStorage.getItem('namaUsaha') || 'Warung Sedulur';
  document.querySelectorAll('[data-nama-usaha]').forEach(e => { e.textContent = nama; });
  $('judulToko').textContent = nama;
  document.title = nama;
  if (S.usaha.nama_usaha) localStorage.setItem('namaUsaha', S.usaha.nama_usaha);
}

/** Ambil logo dari server bila pemilik menggantinya dari HP lain */
async function cekLogo() {
  const versi = String(S.usaha.logo_versi || '');
  if (versi === (localStorage.getItem('logoVersi') || '')) return;
  try {
    if (!versi) localStorage.removeItem('logoUsaha');
    else {
      const r = await api('ambilLogo');
      if (r.logo) localStorage.setItem('logoUsaha', r.logo); else localStorage.removeItem('logoUsaha');
    }
    localStorage.setItem('logoVersi', versi);
    terapkanIdentitas();
  } catch (e) { console.warn('Logo gagal dimuat', e.message); }
}

/** Ubah gambar jadi persegi kecil (dipotong di tengah) agar muat disimpan di Google Sheet */
function kecilkanLogo(file) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const sisi = Math.min(img.width, img.height);
      for (const ukuran of [256, 192, 160, 128]) {
        const cv = document.createElement('canvas');
        cv.width = cv.height = ukuran;
        const g = cv.getContext('2d');
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, ukuran, ukuran);
        g.drawImage(img, (img.width - sisi) / 2, (img.height - sisi) / 2, sisi, sisi, 0, 0, ukuran, ukuran);
        for (const [tipe, q] of [['image/png'], ['image/webp', 0.9], ['image/jpeg', 0.88], ['image/jpeg', 0.75]]) {
          const url = cv.toDataURL(tipe, q);
          if (url.startsWith('data:' + tipe) && url.length <= 44000) { URL.revokeObjectURL(img.src); return res(url); }
        }
      }
      rej(new Error('Gambar terlalu rumit, coba gambar lain'));
    };
    img.onerror = () => rej(new Error('File bukan gambar yang didukung'));
    img.src = URL.createObjectURL(file);
  });
}

function bukaPengaturanUsaha() {
  const u = S.usaha;
  let logoBaru;   // undefined = tidak diubah, '' = kembali ke bawaan
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-toko"/></svg> Pengaturan usaha</h3>
    <img id="puLogo" class="logo-pratinjau" src="${esc(logoAktif())}" alt="Logo usaha">
    <div class="baris"><button id="puGanti"><svg class="ik" aria-hidden="true"><use href="#i-gambar"/></svg> Ganti logo</button><button id="puBawaan">Pakai logo bawaan</button></div>
    <input type="file" id="puFile" accept="image/png,image/jpeg,image/webp" class="hidden">
    <p class="kecil-teks abu" style="text-align:center">Gambar dipotong persegi di bagian tengah. Logo ini dipakai di splash, layar masuk, header, dan loading.</p>
    <label>Nama usaha</label><input id="puNama" value="${esc(u.nama_usaha || '')}">
    <label>Nama pemilik (penanda tangan laporan)</label><input id="puPemilik" value="${esc(u.nama_pemilik || '')}">
    <label>Alamat</label><input id="puAlamat" value="${esc(u.alamat || '')}">
    <label>No. HP usaha</label><input id="puHp" type="tel" inputmode="tel" value="${esc(u.hp || '')}">
    <p class="kecil-teks abu">Ikon aplikasi di layar utama HP tetap memakai ikon bawaan. Untuk menggantinya, ganti file icon-192.png & icon-512.png di hosting.</p>
    <p id="puPesan" class="kecil-teks utang"></p>
    <div class="baris"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('puGanti').onclick = () => $('puFile').click();
  $('puFile').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try { logoBaru = await denganLoading('Menyiapkan logo…', () => kecilkanLogo(f)); $('puLogo').src = logoBaru; $('puPesan').textContent = ''; }
    catch (err) { $('puPesan').textContent = err.message; }
  };
  $('puBawaan').onclick = () => { logoBaru = ''; $('puLogo').src = 'logo.svg'; };
  $('btnOk').onclick = async () => {
    const data = { nama_usaha: $('puNama').value.trim(), nama_pemilik: $('puPemilik').value.trim(), alamat: $('puAlamat').value.trim(), hp: $('puHp').value.trim() };
    if (!data.nama_usaha) return ($('puPesan').textContent = 'Nama usaha wajib diisi.');
    if (data.hp && !nomorValid(data.hp)) return ($('puPesan').textContent = 'Nomor HP belum benar.');
    if (!navigator.onLine) return ($('puPesan').textContent = 'Menyimpan pengaturan butuh internet.');
    if (logoBaru !== undefined) data.logo = logoBaru;
    try {
      S.usaha = Object.assign({}, S.usaha, await denganLoading('Menyimpan pengaturan…', () => api('simpanPengaturan', data)));
      if (logoBaru !== undefined) {
        if (logoBaru) localStorage.setItem('logoUsaha', logoBaru); else localStorage.removeItem('logoUsaha');
        localStorage.setItem('logoVersi', String(S.usaha.logo_versi || ''));
      }
      await simpanMaster();
      terapkanIdentitas();
      tutupModal(); toast('Pengaturan usaha disimpan');
    } catch (err) { $('puPesan').textContent = err.message; }
  };
}

/* ============================================================
 * STOK
 * ============================================================ */
function renderStok() {
  const q = $('cariStok').value.trim().toLowerCase();
  const kb = kunciBarcode(q);
  const list = S.produk.filter(p => !q || p.nama.toLowerCase().includes(q) || (kb && kunciBarcode(p.barcode) === kb))
    .sort((a, b) => (a.stok <= a.stok_min ? 0 : 1) - (b.stok <= b.stok_min ? 0 : 1) || a.nama.localeCompare(b.nama));
  const tipis = S.produk.filter(p => p.stok <= p.stok_min).length;
  let ring = `${S.produk.length} barang · ${tipis} perlu kulakan`;
  if (pemilik()) ring += ` · nilai persediaan ${rp(S.produk.reduce((s, p) => s + Math.max(0, p.stok) * (p.harga_modal || 0), 0))}`;
  $('ringkasStok').textContent = ring;
  $('daftarStok').innerHTML = list.map(p => `
    <div class="daftar-item">
      <div class="isi"><b>${esc(p.nama)}</b><br>
        <small>Jual ${rp(p.harga_jual)}${pemilik() ? ' · modal ' + rp(p.harga_modal) : ''} · min ${p.stok_min}</small></div>
      <span class="${p.stok <= p.stok_min ? 'stok-tipis' : ''}">${fmtJml(p.stok)} ${esc(p.satuan)}</span>
      ${pemilik() ? `<button class="kecil" data-edit-produk="${esc(p.id)}">Ubah</button>` : ''}
    </div>`).join('') || '<p class="abu">Barang tidak ditemukan.</p>';
}

/* ---- Barang masuk (kulakan) ---- */
let formKulakan = null;
function bukaKulakan() {
  formKulakan = { items: [] };
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-masuk"/></svg> Barang masuk (kulakan)</h3>
    <label>Supplier</label><select id="kSup">${opsiSupplier('', '— tanpa supplier / beli di pasar —')}</select>
    <div class="baris">
      <div><label>Pembayaran</label><select id="kMetode"><option value="TUNAI">Tunai dari laci</option><option value="TRANSFER">Transfer / e-wallet</option><option value="TEMPO">Tempo (utang)</option></select></div>
      <div><label>No. nota</label><input id="kNota" placeholder="opsional"></div>
    </div>
    <label>Tambah barang</label>
    <div class="baris"><select id="kProduk">${opsiProduk()}</select><button class="tetap" id="kScan"><svg class="ik" aria-hidden="true"><use href="#i-kamera"/></svg></button></div>
    <div style="margin-top:8px" class="kecil-teks abu baris-input"><span>Barang</span><span>Qty</span><span>Harga beli/satuan</span><span></span></div>
    <div id="kDaftar"></div>
    <div class="total"><span>Total nota</span><span id="kTotal" class="rp">Rp0</span></div>
    <div class="baris"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  const tambah = id => {
    if (!id) return;
    const ada = formKulakan.items.find(x => x.produk_id === id);
    if (ada) ada.qty++;
    else formKulakan.items.push({ produk_id: id, nama: produkById(id).nama, qty: 1, harga_beli: Math.round(produkById(id).harga_modal || 0) || '' });
    renderKulakan();
  };
  $('kProduk').onchange = e => { tambah(e.target.value); e.target.value = ''; };
  $('kScan').onclick = () => bukaScan(p => tambah(p.id));
  $('btnOk').onclick = simpanKulakan;
  renderKulakan();
}
function renderKulakan() {
  $('kDaftar').innerHTML = formKulakan.items.map((it, i) => `
    <div class="baris-input"><span>${esc(it.nama)}</span>
      <input type="number" inputmode="decimal" data-k="${i}" data-f="qty" value="${it.qty}">
      <input type="number" inputmode="numeric" data-k="${i}" data-f="harga_beli" value="${it.harga_beli}" placeholder="Rp">
      <button class="kecil" data-k-hapus="${i}">✕</button></div>`).join('') || '<p class="abu kecil-teks">Pilih atau scan barang yang datang.</p>';
  $('kTotal').textContent = rp(formKulakan.items.reduce((s, x) => s + (Number(x.qty) || 0) * (Number(x.harga_beli) || 0), 0));
  $('kDaftar').querySelectorAll('input').forEach(inp => inp.oninput = e => {
    formKulakan.items[e.target.dataset.k][e.target.dataset.f] = e.target.value;
    $('kTotal').textContent = rp(formKulakan.items.reduce((s, x) => s + (Number(x.qty) || 0) * (Number(x.harga_beli) || 0), 0));
  });
  $('kDaftar').querySelectorAll('[data-k-hapus]').forEach(b => b.onclick = () => { formKulakan.items.splice(b.dataset.kHapus, 1); renderKulakan(); });
}
async function simpanKulakan() {
  const items = formKulakan.items.map(x => ({ produk_id: x.produk_id, nama: x.nama, qty: Number(x.qty), harga_beli: Number(x.harga_beli) }));
  if (!items.length) return toast('Belum ada barang');
  if (items.some(x => !(x.qty > 0) || !(x.harga_beli >= 0) || x.harga_beli === 0)) return toast('Isi qty dan harga beli setiap barang');
  const metode = $('kMetode').value, sup = $('kSup').value;
  if (metode === 'TEMPO' && !sup) return toast('Kulakan tempo wajib memilih supplier');
  await antre('kulakan', { id: buatId('KLK'), waktu: new Date().toISOString(), supplier_id: sup, metode, no_nota: $('kNota').value.trim(), items });
  tutupModal(); toast('Barang masuk dicatat');
}

/* ---- Stok opname ---- */
function bukaOpname() {
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-opname"/></svg> Stok opname</h3>
    <p class="kecil-teks abu">Hitung barang di rak, isi jumlah fisiknya. Barang yang dikosongkan tidak ikut diopname.</p>
    <div class="baris"><input id="oCari" placeholder="Cari nama / barcode"><button class="tetap" id="oScan"><svg class="ik" aria-hidden="true"><use href="#i-kamera"/></svg> Scan</button></div>
    <p class="kecil-teks abu" style="margin:6px 0 0">Scan barang satu per satu: setiap scan menambah hitungan fisik 1.</p>
    <div class="opname-item kecil-teks abu" style="margin-top:8px"><span>Barang</span><span>Sistem</span><span>Fisik</span></div>
    <div id="oDaftar">${S.produk.slice().sort((a, b) => a.nama.localeCompare(b.nama)).map(p => `
      <div class="opname-item" data-nama="${esc(p.nama.toLowerCase())}" data-kb="${esc(kunciBarcode(p.barcode))}"><span>${esc(p.nama)}<br><small class="abu" id="oSel-${esc(p.id)}"></small></span>
      <span>${fmtJml(p.stok)}</span><input type="number" ${p.curah ? 'inputmode="decimal" step="0.001" placeholder="kg"' : 'inputmode="numeric"'} data-o="${esc(p.id)}" min="0"></div>`).join('')}</div>
    <label>Keterangan</label><input id="oKet" placeholder="mis. opname akhir bulan">
    <div class="baris" style="margin-top:12px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan opname</button></div>`);
  $('oCari').oninput = e => {
    const q = e.target.value.toLowerCase(), kb = kunciBarcode(q);
    $('oDaftar').querySelectorAll('.opname-item').forEach(r => r.classList.toggle('hidden', !(r.dataset.nama.includes(q) || (kb && r.dataset.kb === kb))));
  };
  $('oScan').onclick = () => bukaScan(p => {
    const inp = $('oDaftar').querySelector(`input[data-o="${CSS.escape(p.id)}"]`);
    if (!inp) return;
    inp.value = (Number(inp.value) || 0) + 1;
    inp.dispatchEvent(new Event('input'));
    inp.closest('.opname-item').classList.remove('hidden');
  });
  $('oDaftar').querySelectorAll('input').forEach(inp => inp.oninput = e => {
    const p = produkById(e.target.dataset.o);
    const v = e.target.value === '' ? null : Number(e.target.value) - p.stok;
    const el = $('oSel-' + p.id);
    el.textContent = v === null ? '' : v === 0 ? 'cocok' : (v > 0 ? 'lebih ' + v : 'kurang ' + (-v));
    el.className = v < 0 ? 'utang' : v > 0 ? 'plus' : 'abu';
  });
  $('btnOk').onclick = async () => {
    const items = [...$('oDaftar').querySelectorAll('input')].filter(i => i.value !== '').map(i => ({ produk_id: i.dataset.o, stok_fisik: Number(i.value) }));
    if (!items.length) return toast('Belum ada barang yang dihitung');
    if (items.some(x => !(x.stok_fisik >= 0))) return toast('Jumlah fisik tidak valid');
    await antre('opname', { id: buatId('OPN'), waktu: new Date().toISOString(), keterangan: $('oKet').value.trim(), items });
    tutupModal(); toast(`Opname ${items.length} barang dicatat`);
  };
}

/* ---- Penyesuaian ---- */
function bukaPenyesuaian() {
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-rusak"/></svg> Barang rusak / hilang</h3>
    <label>Barang</label><div class="baris"><select id="pProduk">${opsiProduk()}</select><button class="tetap" id="pScan"><svg class="ik" aria-hidden="true"><use href="#i-kamera"/></svg></button></div>
    <div class="baris">
      <div><label>Jumlah berkurang</label><input id="pQty" type="number" inputmode="numeric" value="1"></div>
      <div><label>Alasan</label><select id="pAlasan"><option value="RUSAK">Rusak</option><option value="KEDALUWARSA">Kedaluwarsa</option><option value="HILANG">Hilang</option>
        ${pemilik() ? '<option value="PAKAI_SENDIRI">Dipakai sendiri (prive)</option>' : ''}</select></div>
    </div>
    <label>Keterangan</label><input id="pKet" placeholder="mis. kemasan bocor">
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('pScan').onclick = () => bukaScan(p => { $('pProduk').value = p.id; tutupScan(); });
  $('btnOk').onclick = async () => {
    const produk_id = $('pProduk').value, qty = Number($('pQty').value);
    if (!produk_id) return toast('Pilih barang');
    if (!(qty > 0)) return toast('Jumlah tidak valid');
    await antre('penyesuaian', { id: buatId('ADJ'), waktu: new Date().toISOString(), produk_id, qty, alasan: $('pAlasan').value, keterangan: $('pKet').value.trim() });
    tutupModal(); toast('Penyesuaian dicatat');
  };
}

/* ---- Supplier ---- */
function bukaSupplier() {
  const list = S.supplier.slice().sort((a, b) => b.saldo_utang - a.saldo_utang || a.nama.localeCompare(b.nama));
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-truk"/></svg> Supplier</h3>
    ${list.map(s => `<div class="daftar-item"><div class="isi"><b>${esc(s.nama)}</b><br><small>${esc(s.hp || '')}</small></div>
      <span class="${s.saldo_utang > 0 ? 'utang' : ''} rp">${rp(s.saldo_utang)}</span>
      ${pemilik() && s.saldo_utang > 0 ? `<button class="kecil" data-bayar-utang="${esc(s.id)}">Bayar</button>` : ''}</div>`).join('') || '<p class="abu">Belum ada supplier.</p>'}
    <h4 style="margin-bottom:0">Tambah supplier</h4>
    <label>Nama</label><input id="sNama"><label>No. HP</label><input id="sHp" inputmode="tel">
    <div class="baris" style="margin-top:14px"><button data-tutup>Tutup</button><button class="utama" id="btnOk">Simpan supplier</button></div>`);
  $('btnOk').onclick = async () => {
    const nama = $('sNama').value.trim();
    if (!nama) return toast('Nama wajib diisi');
    await antre('supplier', { id: buatId('S'), nama, hp: $('sHp').value.trim() });
    toast('Supplier disimpan'); bukaSupplier();
  };
}

function bukaBayarUtang(id) {
  if (!id) { const s = S.supplier.find(x => x.saldo_utang > 0); id = s ? s.id : ''; }
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-uang"/></svg> Bayar utang supplier</h3>
    <label>Supplier</label><select id="uSup">${opsiSupplier(id)}</select>
    <label>Jumlah</label><input id="uJumlah" type="number" inputmode="numeric">
    <label>Dibayar dari</label><select id="uSumber"><option value="KAS">Kas (laci)</option><option value="BANK">Bank / e-wallet</option></select>
    <label>Keterangan</label><input id="uKet">
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  const isi = () => { const s = S.supplier.find(x => x.id === $('uSup').value); $('uJumlah').value = s ? s.saldo_utang : ''; };
  $('uSup').onchange = isi; isi();
  $('btnOk').onclick = async () => {
    const s = S.supplier.find(x => x.id === $('uSup').value);
    const jumlah = Math.round(Number($('uJumlah').value) || 0);
    if (!s) return toast('Pilih supplier');
    if (jumlah <= 0 || jumlah > s.saldo_utang) return toast('Jumlah harus antara 1 dan sisa utang');
    await antre('bayar_utang', { id: buatId('BU'), waktu: new Date().toISOString(), supplier_id: s.id, jumlah, sumber: $('uSumber').value, keterangan: $('uKet').value.trim() });
    tutupModal(); toast('Pembayaran utang dicatat');
  };
}

/* ---- Produk (pemilik, perlu internet) ---- */
function bukaProduk(id, barcodeAwal) {
  const p = Object.assign({}, id ? produkById(id) : { nama: '', barcode: '', kategori: '', satuan: 'pcs', harga_jual: '', stok_min: 0 });
  if (barcodeAwal) p.barcode = normBarcode(barcodeAwal);
  bukaModal(`<h3>${id ? 'Ubah produk' : 'Produk baru'}</h3>
    <label>Nama</label><input id="fNama" value="${esc(p.nama)}">
    <label>Barcode</label><div class="baris"><input id="fBarcode" type="text" value="${esc(p.barcode)}" inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="mis. 0896860…"><button class="tetap" id="fScan"><svg class="ik" aria-hidden="true"><use href="#i-kamera"/></svg></button></div>
    <div class="baris"><div><label>Kategori</label><input id="fKat" value="${esc(p.kategori)}"></div><div><label>Satuan</label><input id="fSat" value="${esc(p.satuan)}"></div></div>
    <div class="baris"><div><label>Harga jual</label><input id="fHarga" type="number" inputmode="numeric" value="${p.harga_jual}"></div>
      <div><label>Stok minimum</label><input id="fMin" type="number" inputmode="numeric" value="${p.stok_min}"></div></div>
    ${id ? `<p class="kecil-teks abu">Stok ${fmtJml(p.stok)} · modal rata-rata ${rp(p.harga_modal)}. Stok & modal berubah lewat <b>Barang masuk</b> atau <b>Stok opname</b> agar pembukuan tetap benar.</p>`
      : '<p class="kecil-teks abu">Stok awal 0. Setelah disimpan, catat lewat <b>Barang masuk</b>.</p>'}
    <label style="display:flex;gap:10px;align-items:flex-start;background:#faf5ff;border-radius:12px;padding:10px;color:var(--teks)">
      <input type="checkbox" id="fCurah" style="width:20px;height:20px;margin:0;accent-color:#9333ea" ${p.curah ? 'checked' : ''}>
      <span><b>Barang curah (dijual per kg)</b><br><span class="kecil-teks abu">Harga jual diisi per kg. Di kasir bisa dijual sesuai uang (mis. Rp10.000) atau sesuai berat.</span></span></label>
    <label><input type="checkbox" id="fAktif" style="width:auto" ${id ? '' : 'checked'} ${p.id ? 'checked' : ''}> Aktif dijual</label>
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('fScan').onclick = () => {
    // scan bebas (barcode belum terdaftar)
    bukaScanBebas(kode => { $('fBarcode').value = kode; });
  };
  $('btnOk').onclick = async () => {
    if (!navigator.onLine) return toast('Menyimpan produk butuh internet');
    const data = { id: id || '', nama: $('fNama').value.trim(), barcode: $('fBarcode').value.trim(), kategori: $('fKat').value.trim(),
      satuan: $('fCurah').checked ? 'kg' : ($('fSat').value.trim() || 'pcs'), curah: $('fCurah').checked, harga_jual: Number($('fHarga').value), stok_min: Number($('fMin').value) || 0, aktif: $('fAktif').checked };
    if (!data.nama || !(data.harga_jual > 0)) return toast('Nama dan harga jual wajib diisi');
    data.barcode = normBarcode(data.barcode);
    const dobel = data.barcode && S.produk.find(x => x.id !== id && x.barcode && kunciBarcode(x.barcode) === kunciBarcode(data.barcode));
    if (dobel) return toast(`Barcode ini sudah dipakai untuk ${dobel.nama}`, 3500);
    $('btnOk').disabled = true;
    try { await denganLoading('Menyimpan produk…', () => api('simpanProduk', data)); tutupModal(); toast('Produk disimpan'); sinkron(true); }
    catch (e) { toast(e.message); $('btnOk').disabled = false; }
  };
}
function bukaScanBebas(onKode) { return bukaScan(onKode, { bebas: true }); }

/* ---- Riwayat stok (perlu internet) ---- */
async function bukaRiwayat() {
  bukaModal('<h3><svg class="ik" aria-hidden="true"><use href="#i-riwayat"/></svg> Riwayat stok</h3><p>Memuat…</p>');
  try {
    const rows = await denganLoading('Memuat riwayat…', () => api('mutasi', { limit: 100 }));
    const label = { JUAL: 'Terjual', MASUK: 'Masuk', OPNAME: 'Opname', RUSAK: 'Rusak', HILANG: 'Hilang', KEDALUWARSA: 'Kedaluwarsa', PAKAI_SENDIRI: 'Dipakai sendiri', SALDO_AWAL: 'Saldo awal' };
    $('isiModal').innerHTML = `<h3><svg class="ik" aria-hidden="true"><use href="#i-riwayat"/></svg> Riwayat stok (100 terakhir)</h3>` + rows.map(r => `
      <div class="daftar-item"><div class="isi"><b>${esc(r.nama)}</b> <small>· ${esc(label[r.jenis] || r.jenis)}</small><br>
        <small>${new Date(r.waktu).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })} · ${esc(r.petugas)}${r.keterangan ? ' · ' + esc(r.keterangan) : ''}</small></div>
        <span class="${r.qty < 0 ? 'utang' : 'plus'}">${r.qty > 0 ? '+' : ''}${r.qty}</span><small class="abu">→ ${r.stok_sesudah}</small></div>`).join('')
      + '<button data-tutup style="width:100%;margin-top:12px">Tutup</button>';
  } catch (e) {
    $('isiModal').innerHTML = `<h3>Riwayat stok</h3><p class="utang">${esc(navigator.onLine ? e.message : 'Riwayat butuh internet.')}</p><button data-tutup>Tutup</button>`;
  }
}

/* ============================================================
 * BUKU: catat keuangan (pemilik)
 * ============================================================ */
function bukaCatat(jenis) {
  const judul = { BEBAN: '<svg class="ik" aria-hidden="true"><use href="#i-biaya"/></svg> Catat biaya', PRIVE: '<svg class="ik" aria-hidden="true"><use href="#i-dompet"/></svg> Ambil uang untuk pribadi', SETOR_MODAL: '<svg class="ik" aria-hidden="true"><use href="#i-koin"/></svg> Setor modal', PINDAH_KAS: '<svg class="ik" aria-hidden="true"><use href="#i-pindah"/></svg> Pindah dana kas ↔ bank' }[jenis];
  const sumberLabel = { BEBAN: 'Dibayar dari', PRIVE: 'Diambil dari', SETOR_MODAL: 'Disetor ke', PINDAH_KAS: 'Dari' }[jenis];
  bukaModal(`<h3>${judul}</h3>
    ${jenis === 'BEBAN' ? `<label>Jenis biaya</label><select id="cAkun">${S.akunBiaya.map(a => `<option value="${a.kode}">${esc(a.nama)}</option>`).join('')}</select>` : ''}
    <label>Jumlah</label><input id="cJumlah" type="number" inputmode="numeric">
    <div class="baris">
      <div><label>${sumberLabel}</label><select id="cSumber"><option value="KAS">Kas (laci)</option><option value="BANK">Bank / e-wallet</option></select></div>
      <div><label>Tanggal</label><input id="cTgl" type="date" value="${hariIni()}"></div>
    </div>
    ${jenis === 'PINDAH_KAS' ? '<p class="kecil-teks abu">Contoh: setor uang laci ke rekening → Dari "Kas". Tarik tunai → Dari "Bank".</p>' : ''}
    ${jenis === 'PRIVE' ? '<p class="kecil-teks abu">Uang usaha yang dipakai untuk keperluan rumah tangga. Bukan biaya usaha, mengurangi modal.</p>' : ''}
    <label>Keterangan</label><input id="cKet">
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('btnOk').onclick = async () => {
    const jumlah = Math.round(Number($('cJumlah').value) || 0);
    if (jumlah <= 0) return toast('Jumlah tidak valid');
    await antre('biaya', { id: buatId('BY'), waktu: waktuDari($('cTgl').value), jenis, akun: jenis === 'BEBAN' ? $('cAkun').value : '',
      jumlah, sumber: $('cSumber').value, keterangan: $('cKet').value.trim() });
    tutupModal(); toast('Tersimpan');
  };
}

function bukaAset() {
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-peralatan"/></svg> Peralatan baru (aset tetap)</h3>
    <p class="kecil-teks abu">Untuk barang tahan lama seperti etalase, kulkas, timbangan, rak. Nilainya disusutkan tiap bulan.</p>
    <label>Nama peralatan</label><input id="aNama">
    <div class="baris"><div><label>Harga beli</label><input id="aHarga" type="number" inputmode="numeric"></div>
      <div><label>Tanggal beli</label><input id="aTgl" type="date" value="${hariIni()}"></div></div>
    <div class="baris"><div><label>Masa pakai (bulan)</label><input id="aUmur" type="number" inputmode="numeric" value="48"></div>
      <div><label>Nilai sisa</label><input id="aSisa" type="number" inputmode="numeric" value="0"></div></div>
    <p class="kecil-teks abu">Contoh masa pakai: rak/etalase 48 bulan, kulkas 60 bulan, timbangan 24 bulan.</p>
    <label>Sumber dana</label><select id="aSumber"><option value="KAS">Kas (laci)</option><option value="BANK">Bank / e-wallet</option><option value="MODAL">Barang milik pribadi yang diserahkan ke usaha</option></select>
    <div class="baris" style="margin-top:14px"><button data-tutup>Batal</button><button class="utama" id="btnOk">Simpan</button></div>`);
  $('btnOk').onclick = async () => {
    if (!navigator.onLine) return toast('Mencatat peralatan butuh internet');
    const data = { nama: $('aNama').value.trim(), harga: Number($('aHarga').value), tanggal: $('aTgl').value, umur_bulan: Number($('aUmur').value), nilai_sisa: Number($('aSisa').value) || 0, sumber: $('aSumber').value };
    if (!data.nama || !(data.harga > 0) || !(data.umur_bulan > 0)) return toast('Lengkapi nama, harga, dan masa pakai');
    $('btnOk').disabled = true;
    try { await denganLoading('Mencatat peralatan…', () => api('tambahAset', data)); tutupModal(); toast('Peralatan dicatat'); S.laporanCache = null; }
    catch (e) { toast(e.message); $('btnOk').disabled = false; }
  };
}

/* ============================================================
 * LAPORAN
 * ============================================================ */
async function muatLaporan() {
  const jenis = $('jenisLaporan').value, dari = $('tglDari').value, sampai = $('tglSampai').value;
  const el = $('isiLaporan');
  $('peringatanLaporan').innerHTML = '';
  if (!navigator.onLine) { el.innerHTML = '<div class="kartu">Laporan butuh internet.</div>'; return; }
  if (dari > sampai) { el.innerHTML = '<div class="kartu utang">Tanggal "dari" melebihi "sampai".</div>'; return; }
  el.innerHTML = '';
  loading(true, jenis === 'ringkasan' ? 'Menghitung ringkasan…' : 'Menyusun laporan keuangan…');
  try {
    if (S.outbox.length) await sinkron();
    if (jenis === 'ringkasan') { el.innerHTML = renderRingkasan(await api('laporan', { tanggal: sampai })); return; }
    const kunci = dari + '|' + sampai;
    if (!S.laporanCache || S.laporanCache.kunci !== kunci) S.laporanCache = { kunci, data: await api('laporanKeuangan', { dari, sampai }) };
    const L = S.laporanCache.data;
    $('peringatanLaporan').innerHTML = renderPeringatan(L);
    const bagian = {
      labarugi: lapLabaRugi, posisi: lapPosisi, modal: lapModal, aruskas: lapArusKas,
      calk: lapCalk, neracasaldo: lapNeracaSaldo, umurpiutang: lapUmurPiutang, omzet: lapOmzet,
    };
    const urutPaket = ['posisi', 'labarugi', 'modal', 'aruskas', 'calk'];
    el.innerHTML = jenis === 'paket'
      ? urutPaket.map((k, i) => bagian[k](L) + (i < urutPaket.length - 1 ? '<div class="pemisah-halaman"></div>' : '')).join('')
      : bagian[jenis](L);
  } catch (e) {
    el.innerHTML = `<div class="kartu utang">${esc(e.message)}</div>`;
  } finally {
    loading(false);
  }
}

/** Pemilik menandatangani paket laporan periode yang sedang ditampilkan, dengan PIN */
function bukaTtdLaporan() {
  const dari = $('tglDari').value, sampai = $('tglSampai').value;
  if (!navigator.onLine) return toast('Menandatangani butuh internet');
  if (dari > sampai) return toast('Periksa tanggal laporan dulu');
  const L = S.laporanCache && S.laporanCache.kunci === dari + '|' + sampai ? S.laporanCache.data : null;
  const el = dialog(`<h4><svg class="ik" aria-hidden="true"><use href="#i-edit"/></svg> Tandatangani laporan</h4>
    <p class="kecil-teks" style="margin:0 0 8px">Paket laporan keuangan SAK EMKM periode <b>${esc(tglIndo(dari))}</b> s.d. <b>${esc(tglIndo(sampai))}</b> akan ditandatangani secara elektronik atas nama <b>${esc((S.usaha.nama_pemilik || S.sesi.user.nama))}</b>.</p>
    ${L && L.ttd ? `<p class="kecil-teks abu" style="margin:0 0 8px">Periode ini sudah ditandatangani (${esc(L.ttd.id)}). Menandatangani lagi akan menggantikan yang lama.</p>` : ''}
    <ul class="kecil-teks abu" style="padding-left:18px;margin:0 0 8px;line-height:1.5"><li>Kode QR muncul di atas nama pada laporan dan bisa dipindai untuk cek keaslian.</li>
      <li>Bila data periode ini berubah sesudahnya, pemindai QR akan melihat tanda "data sudah berubah".</li></ul>
    <label>Masukkan PIN Anda</label><input id="ttdPin" type="password" inputmode="numeric" autocomplete="current-password">
    <p id="ttdPesan" class="kecil-teks utang"></p>
    <div class="baris"><button id="ttdBatal">Batal</button><button class="utama" id="ttdOk">Tandatangani</button></div>`);
  const pin = el.querySelector('#ttdPin'); pin.focus();
  el.querySelector('#ttdBatal').onclick = () => el.remove();
  const kirim = async () => {
    if (!pin.value) return (el.querySelector('#ttdPesan').textContent = 'PIN wajib diisi.');
    try {
      await denganLoading('Menandatangani laporan…', async () => {
        if (S.outbox.length) await sinkron();
        await api('tandatanganiLaporan', { dari, sampai, pin: pin.value });
      });
      el.remove();
      S.laporanCache = null;   // muat ulang agar laporan membawa QR terbaru
      if ($('jenisLaporan').value === 'ringkasan') $('jenisLaporan').value = 'paket';
      await muatLaporan();
      toast('Laporan sudah ditandatangani');
    } catch (e) {
      if (e.sesiHabis) { el.remove(); return keluar(true); }
      el.querySelector('#ttdPesan').textContent = e.message; pin.select();
    }
  };
  el.querySelector('#ttdOk').onclick = kirim;
  pin.addEventListener('keydown', e => { if (e.key === 'Enter') kirim(); });
}

function renderPeringatan(L) {
  const w = [];
  if (!L.cek.seimbang) w.push(`Neraca tidak seimbang (selisih ${rp(L.cek.selisih_neraca)}). Periksa sheet Jurnal.`);
  if (L.cek.kas_negatif.length) w.push(`Saldo ${L.cek.kas_negatif.join(' & ')} minus. Kemungkinan ada penerimaan yang belum dicatat, atau pengeluaran dicatat dari sumber yang salah (laci vs bank).`);
  if (Math.abs(L.cek.selisih_persediaan) >= 100) w.push(`Nilai persediaan di buku berbeda ${rp(L.cek.selisih_persediaan)} dari rincian stok. Biasanya karena stok/harga modal diubah langsung di Sheet.`);
  if (L.dari < L.mulai) w.push(`Pembukuan dimulai ${tglIndo(L.mulai)}; data sebelum tanggal itu tidak ada.`);
  if (L.ttd_berubah) w.push(`Laporan periode ini pernah ditandatangani (${L.ttd_berubah.id}), tetapi datanya sudah berubah sesudahnya. Tekan "Tandatangani laporan" lagi agar tanda tangan sesuai data terbaru.`);
  const ok = L.ttd ? `<div class="peringatan ttd-ok tidak-cetak"><svg class="ik" aria-hidden="true"><use href="#i-cek"/></svg> Sudah ditandatangani elektronik · ${esc(L.ttd.id)}. Kode QR di bawah nama bisa dipindai untuk cek keaslian.</div>` : '';
  return ok + w.map(x => `<div class="peringatan tidak-cetak"><svg class="ik" aria-hidden="true"><use href="#i-rusak"/></svg> ${esc(x)}</div>`).join('');
}

function renderRingkasan(r) {
  return `<div class="grid-angka">
      <div class="kartu"><small>Omzet</small><div class="angka-besar rp">${rp(r.omzet)}</div></div>
      <div class="kartu"><small>Laba kotor</small><div class="angka-besar rp">${rp(r.laba)}</div></div>
      <div class="kartu"><small>Transaksi</small><div class="angka-besar">${r.jumlah_trx}</div></div>
      <div class="kartu"><small>Kasbon beredar</small><div class="angka-besar utang rp">${rp(r.kasbon_total)}</div><small>${r.kasbon_pelanggan} pelanggan</small></div>
    </div>
    <div class="kartu"><b>Per metode bayar</b>${Object.keys(r.per_metode).map(k => `<div class="daftar-item"><div class="isi">${esc(k)}</div><span class="rp">${rp(r.per_metode[k])}</span></div>`).join('')}</div>
    <div class="kartu"><b>Barang terlaris</b>${r.terlaris.map(x => `<div class="daftar-item"><div class="isi">${esc(x.nama)}<br><small>${x.qty} terjual</small></div><span class="rp">${rp(x.omzet)}</span></div>`).join('') || '<p>Belum ada penjualan.</p>'}</div>
    <div class="kartu"><b>Perlu kulakan</b>${r.stok_menipis.map(x => `<div class="daftar-item"><div class="isi">${esc(x.nama)}</div><span class="utang">sisa ${x.stok}</span></div>`).join('') || '<p>Stok aman.</p>'}</div>`;
}

/* ---- Kerangka dokumen ---- */
function dok(L, judul, periodeTeks, isi, ttd = true) {
  const u = L.usaha;
  return `<div class="dokumen">
    <div class="kop">
      <img class="kop-logo" src="${esc(logoAktif())}" alt="Logo ${esc(u.nama_usaha || 'Warung Sedulur')}">
      <div class="kop-teks">
        <div class="kop-nama">${esc(u.nama_usaha || 'Warung Sedulur')}</div>
        <div class="kop-sub">Usaha perorangan${u.nama_pemilik ? ' · Pemilik: ' + esc(u.nama_pemilik) : ''}</div>
        <div class="kop-alamat">${[u.alamat ? esc(u.alamat) : '', u.hp ? '<span style="white-space:nowrap">WA ' + esc(hpTampil(u.hp)) + '</span>' : ''].filter(Boolean).join(' · ')}</div>
      </div>
      <div class="kop-label">Laporan Keuangan<b>SAK EMKM</b></div>
    </div>
    <div class="kop-garis" aria-hidden="true"><i></i></div>
    <h4>${esc(judul)}</h4><div class="periode">${esc(periodeTeks)}<br><small>(dalam Rupiah)</small></div>
    ${isi}
    ${ttd ? blokTtd(L) : ''}
  </div>`;
}
/** 6281234567890 → 0812-3456-7890 untuk kop laporan */
const hpTampil = hp => { const d = String(hp || '').replace(/\D/g, '').replace(/^62/, '0'); return d.length >= 10 ? d.replace(/^(\d{4})(\d{4})(\d+)$/, '$1-$2-$3') : d; };
/** Blok tanda tangan: QR verifikasi di atas nama bila sudah ditandatangani elektronik, ruang kosong bila belum */
function blokTtd(L) {
  const u = L.usaha, t = L.ttd;
  if (t && t.url && window.buatQrSvg) {
    const w = new Date(t.waktu);
    return `<div class="ttd ttd-qr"><div>${esc(tglIndo(L.sampai))}<br>Pemilik,
      ${window.buatQrSvg(t.url, 92)}
      <div class="ket-tte">Ditandatangani secara elektronik</div>
      <b>${esc(t.penanda_tangan || u.nama_pemilik || '')}</b>
      <div class="no-tte">${esc(t.id)} · ${w.toLocaleDateString('id-ID')} ${w.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} WIB</div></div></div>`;
  }
  return `<div class="ttd"><div>${esc(tglIndo(L.sampai))}<br>Pemilik,<br><br><br><br><b>${esc(u.nama_pemilik || '')}</b></div></div>`;
}
const pPeriode = L => `Untuk periode ${tglIndo(L.dari)} s.d. ${tglIndo(L.sampai)}`;
const pPer = L => `Per ${tglIndo(L.sampai)}`;
const tr = (nama, nilai, kelas = '', ind = 'i1') => `<tr class="${kelas}"><td class="${ind}">${esc(nama)}</td><td class="n">${nilai === '' ? '' : acc(nilai)}</td></tr>`;
const grup = nama => `<tr class="grup"><td colspan="2">${esc(nama)}</td></tr>`;

function lapLabaRugi(L) {
  const r = L.labaRugi;
  const isi = `<table>
    ${grup('Pendapatan')}${r.pendapatan.map(x => tr(x.nama, x.nilai)).join('') || tr('Penjualan', 0)}
    ${tr('Jumlah pendapatan', r.totalPendapatan, 'sub', '')}
    ${grup('Harga pokok penjualan')}${r.hpp.map(x => tr(x.nama, x.nilai)).join('') || tr('Harga pokok penjualan', 0)}
    ${tr('Laba kotor', r.labaKotor, 'sub', '')}
    ${grup('Beban usaha')}${r.beban.map(x => tr(x.nama, x.nilai)).join('') || tr('—', 0)}
    ${tr('Jumlah beban usaha', r.totalBeban, 'sub', '')}
    ${r.lain.length ? grup('Pendapatan lain-lain') + r.lain.map(x => tr(x.nama, x.nilai)).join('') : ''}
    ${tr(r.labaBersih >= 0 ? 'LABA BERSIH' : 'RUGI BERSIH', r.labaBersih, 'tot', '')}
  </table>`;
  return dok(L, 'Laporan Laba Rugi', pPeriode(L), isi);
}

function lapPosisi(L) {
  const p = L.posisiKeuangan;
  const jml = a => a.reduce((s, x) => s + x.nilai, 0);
  const isi = `<table>
    ${grup('ASET')}
    <tr><td class="i1"><b>Aset lancar</b></td><td></td></tr>${p.asetLancar.map(x => tr(x.nama, x.nilai, '', 'i2')).join('')}
    ${tr('Jumlah aset lancar', jml(p.asetLancar), 'sub')}
    <tr><td class="i1"><b>Aset tetap</b></td><td></td></tr>${p.asetTetap.map(x => tr(x.nama, x.nilai, '', 'i2')).join('')}
    ${tr('Nilai buku aset tetap', jml(p.asetTetap), 'sub')}
    ${tr('JUMLAH ASET', p.totalAset, 'tot', '')}
    ${grup('LIABILITAS DAN EKUITAS')}
    <tr><td class="i1"><b>Liabilitas</b></td><td></td></tr>${p.liabilitas.map(x => tr(x.nama, x.nilai, '', 'i2')).join('')}
    ${tr('Jumlah liabilitas', p.totalLiabilitas, 'sub')}
    <tr><td class="i1"><b>Ekuitas</b></td><td></td></tr>${tr('Modal pemilik akhir periode', p.modalAkhir, '', 'i2')}
    ${tr('Jumlah ekuitas', p.modalAkhir, 'sub')}
    ${tr('JUMLAH LIABILITAS DAN EKUITAS', p.totalLiabilitasEkuitas, 'tot', '')}
  </table>`;
  return dok(L, 'Laporan Posisi Keuangan', pPer(L), isi);
}

function lapModal(L) {
  const m = L.perubahanModal;
  const isi = `<table>
    ${tr('Modal pemilik awal periode', m.modalAwal, '', '')}
    ${tr('Ditambah: setoran modal', m.setoran)}
    ${tr(m.labaBersih >= 0 ? 'Ditambah: laba bersih periode berjalan' : 'Dikurangi: rugi bersih periode berjalan', m.labaBersih)}
    ${tr('Dikurangi: pengambilan pribadi (prive)', -m.prive)}
    ${tr('Modal pemilik akhir periode', m.modalAkhir, 'tot', '')}
  </table>`;
  return dok(L, 'Laporan Perubahan Modal', pPeriode(L), isi);
}

function lapArusKas(L) {
  const a = L.arusKas;
  const blok = (judul, arr) => {
    const t = arr.reduce((s, x) => s + x.nilai, 0);
    return grup(judul) + (arr.map(x => tr(x.nama, x.nilai, '', 'i2')).join('') || tr('—', 0, '', 'i2')) + tr('Kas bersih dari ' + judul.toLowerCase().replace('arus kas dari ', ''), t, 'sub');
  };
  const isi = `<table>
    ${blok('Arus kas dari aktivitas operasi', a.operasi)}
    ${blok('Arus kas dari aktivitas investasi', a.investasi)}
    ${blok('Arus kas dari aktivitas pendanaan', a.pendanaan)}
    ${tr('Kenaikan (penurunan) kas', a.kenaikan, 'sub', '')}
    ${tr('Kas dan setara kas awal periode', a.kas_awal, '', '')}
    ${tr('KAS DAN SETARA KAS AKHIR PERIODE', a.kas_akhir, 'tot', '')}
  </table><p class="catatan">Kas dan setara kas = Kas (laci) + Kas di Bank/E-wallet. Disajikan dengan metode langsung.</p>`;
  return dok(L, 'Laporan Arus Kas', pPeriode(L), isi);
}

function lapNeracaSaldo(L) {
  const td = L.neracaSaldo.reduce((s, x) => s + x.debit, 0), tk = L.neracaSaldo.reduce((s, x) => s + x.kredit, 0);
  const isi = `<table><tr><th>Kode</th><th>Akun</th><th class="n">Debit</th><th class="n">Kredit</th></tr>
    ${L.neracaSaldo.map(x => `<tr><td>${x.kode}</td><td>${esc(x.nama)}</td><td class="n">${x.debit ? fmt(x.debit) : ''}</td><td class="n">${x.kredit ? fmt(x.kredit) : ''}</td></tr>`).join('')}
    <tr class="tot"><td></td><td>JUMLAH</td><td class="n">${fmt(td)}</td><td class="n">${fmt(tk)}</td></tr></table>`;
  return dok(L, 'Neraca Saldo', pPer(L), isi, false);
}

function lapUmurPiutang(L) {
  const u = L.rincian.umurPiutang;
  const t = k => u.reduce((s, x) => s + x[k], 0);
  const isi = `<table><tr><th>Pelanggan</th><th class="n">0–30 hr</th><th class="n">31–60 hr</th><th class="n">61–90 hr</th><th class="n">&gt;90 hr</th><th class="n">Jumlah</th></tr>
    ${u.map(x => `<tr><td>${esc(x.nama)}</td>${['h0_30', 'h31_60', 'h61_90', 'h90', 'total'].map(k => `<td class="n">${x[k] ? fmt(x[k]) : '–'}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="6">Tidak ada kasbon beredar.</td></tr>'}
    <tr class="tot"><td>JUMLAH</td>${['h0_30', 'h31_60', 'h61_90', 'h90', 'total'].map(k => `<td class="n">${fmt(t(k))}</td>`).join('')}</tr></table>
    <p class="catatan">Umur dihitung dari tanggal kasbon sampai ${esc(tglIndo(L.sampai))}; pembayaran dialokasikan ke kasbon terlama (FIFO). Kasbon &gt;90 hari perlu ditagih atau dipertimbangkan sebagai piutang tak tertagih.</p>`;
  return dok(L, 'Daftar Umur Piutang (Kasbon)', pPer(L), isi, false);
}

function lapOmzet(L) {
  let kum = 0;
  const isi = `<table><tr><th>Bulan</th><th class="n">Omzet (penjualan bruto)</th><th class="n">Kumulatif</th></tr>
    ${L.omzetBulanan.map(x => { kum += x.omzet; return `<tr><td>${new Date(x.bulan + '-01T00:00:00').toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}</td><td class="n">${fmt(x.omzet)}</td><td class="n">${fmt(kum)}</td></tr>`; }).join('')}
    <tr class="tot"><td>JUMLAH</td><td class="n">${fmt(kum)}</td><td></td></tr></table>
    <p class="catatan">Rekap ini dapat dipakai sebagai dasar penghitungan PPh final UMKM usaha perorangan. Tarif, batas omzet tidak kena pajak, dan jangka waktu fasilitas mengikuti ketentuan perpajakan terbaru; konfirmasikan ke KPP atau konsultan pajak. Omzet sebelum tanggal mulai pembukuan tidak tercatat di sini.</p>`;
  return dok(L, 'Rekap Omzet Bulanan ' + L.sampai.slice(0, 4), `Januari s.d. ${new Date(L.sampai + 'T00:00:00').toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}`, isi, false);
}

function lapCalk(L) {
  const u = L.usaha, R = L.rincian, p = L.posisiKeuangan;
  const nilaiAkun = (arr, kode) => (arr.find(x => x.kode === kode) || { nilai: 0 }).nilai;
  const tabel = (kepala, baris, total) => `<table><tr>${kepala.map((h, i) => `<th class="${i ? 'n' : ''}">${h}</th>`).join('')}</tr>${baris}
    ${total ? `<tr class="tot">${total.map((t, i) => `<td class="${i ? 'n' : ''}">${t}</td>`).join('')}</tr>` : ''}</table>`;
  const isi = `
    <h5>1. Umum</h5>
    <p>${esc(u.nama_usaha)} adalah usaha perorangan milik ${esc(u.nama_pemilik || '-')}, beralamat di ${esc(u.alamat || '-')}, yang bergerak di bidang perdagangan eceran barang kebutuhan sehari-hari. Pembukuan dengan aplikasi ini dimulai pada ${esc(tglIndo(L.mulai))}.</p>
    <h5>2. Ikhtisar kebijakan akuntansi</h5>
    <ol type="a">
      <li><b>Pernyataan kepatuhan.</b> Laporan keuangan disusun berdasarkan Standar Akuntansi Keuangan Entitas Mikro, Kecil, dan Menengah (SAK EMKM).</li>
      <li><b>Dasar penyusunan.</b> Basis akrual dengan pengukuran biaya historis. Mata uang penyajian Rupiah.</li>
      <li><b>Kas dan setara kas.</b> Terdiri atas uang tunai di laci dan saldo rekening bank/e-wallet usaha, termasuk penerimaan QRIS.</li>
      <li><b>Piutang usaha.</b> Kasbon pelanggan diakui sebesar jumlah tagihan saat barang diserahkan, dan berkurang saat dibayar.</li>
      <li><b>Persediaan.</b> Diukur sebesar biaya perolehan dengan metode rata-rata tertimbang dan sistem perpetual. Selisih kurang hasil stok opname serta barang rusak, hilang, atau kedaluwarsa diakui sebagai beban kerugian persediaan; selisih lebih diakui sebagai pendapatan lain-lain. Barang yang dipakai pemilik dicatat sebagai prive.</li>
      <li><b>Aset tetap.</b> Peralatan dicatat sebesar biaya perolehan dikurangi akumulasi penyusutan. Penyusutan dihitung dengan metode garis lurus setiap bulan, dimulai pada bulan perolehan, berdasarkan masa manfaat dan nilai sisa yang ditetapkan pemilik.</li>
      <li><b>Liabilitas.</b> Utang usaha kepada supplier diakui saat barang diterima secara tempo.</li>
      <li><b>Pendapatan dan beban.</b> Pendapatan diakui saat barang diserahkan kepada pembeli. Beban diakui saat terjadi.</li>
      <li><b>Prive.</b> Pengambilan uang atau barang usaha untuk keperluan pribadi pemilik dicatat sebagai pengurang modal, bukan beban usaha.</li>
    </ol>
    <h5>3. Kas dan setara kas</h5>
    ${tabel(['Uraian', 'Jumlah'], tr('Kas (laci)', nilaiAkun(p.asetLancar, '1-101'), '', '') + tr('Kas di bank / e-wallet', nilaiAkun(p.asetLancar, '1-102'), '', ''),
      ['Jumlah', acc(nilaiAkun(p.asetLancar, '1-101') + nilaiAkun(p.asetLancar, '1-102'))])}
    <h5>4. Piutang usaha (kasbon pelanggan)</h5>
    ${tabel(['Pelanggan', 'Jumlah'], R.piutang.map(x => tr(x.nama, x.nilai, '', '')).join('') || '<tr><td colspan="2">Tidak ada.</td></tr>', ['Jumlah', acc(R.piutang.reduce((s, x) => s + x.nilai, 0))])}
    <h5>5. Persediaan barang dagang</h5>
    ${tabel(['Barang', 'Qty', 'Harga rata-rata', 'Nilai'], R.persediaan.map(x => `<tr><td>${esc(x.nama)}</td><td class="n">${x.stok}</td><td class="n">${fmt(x.modal)}</td><td class="n">${fmt(x.nilai)}</td></tr>`).join(''),
      ['Jumlah', '', '', fmt(R.persediaan.reduce((s, x) => s + x.nilai, 0))])}
    <h5>6. Aset tetap</h5>
    ${tabel(['Peralatan', 'Perolehan', 'Harga', 'Masa (bln)', 'Akum. penyusutan', 'Nilai buku'], R.aset.map(x => `<tr><td>${esc(x.nama)}</td><td class="n">${esc(x.tanggal)}</td><td class="n">${fmt(x.harga)}</td><td class="n">${x.umur_bulan}</td><td class="n">${fmt(x.akumulasi)}</td><td class="n">${fmt(x.nilai_buku)}</td></tr>`).join('') || '<tr><td colspan="6">Tidak ada.</td></tr>',
      ['Jumlah', '', fmt(R.aset.reduce((s, x) => s + x.harga, 0)), '', fmt(R.aset.reduce((s, x) => s + x.akumulasi, 0)), fmt(R.aset.reduce((s, x) => s + x.nilai_buku, 0))])}
    <h5>7. Utang usaha</h5>
    ${tabel(['Supplier', 'Jumlah'], R.utang.map(x => tr(x.nama, x.nilai, '', '')).join('') || '<tr><td colspan="2">Tidak ada.</td></tr>', ['Jumlah', acc(R.utang.reduce((s, x) => s + x.nilai, 0))])}
    <h5>8. Modal pemilik</h5>
    <p>Modal awal periode ${acc(L.perubahanModal.modalAwal)}, ditambah setoran ${acc(L.perubahanModal.setoran)}, ${L.perubahanModal.labaBersih >= 0 ? 'ditambah laba' : 'dikurangi rugi'} bersih ${acc(Math.abs(L.perubahanModal.labaBersih))}, dikurangi prive ${acc(L.perubahanModal.prive)}, sehingga modal akhir periode ${acc(L.perubahanModal.modalAkhir)}.</p>
    <h5>9. Pendapatan dan beban</h5>
    <p>Rincian pendapatan, harga pokok penjualan, dan beban usaha disajikan pada Laporan Laba Rugi. Penjualan periode ini ${acc(L.labaRugi.totalPendapatan)} dengan marjin laba kotor ${L.labaRugi.totalPendapatan ? (L.labaRugi.labaKotor / L.labaRugi.totalPendapatan * 100).toFixed(1).replace('.', ',') : '0'}%.</p>`;
  return dok(L, 'Catatan atas Laporan Keuangan', pPeriode(L), isi);
}

/* ============================================================
 * AKUN: GANTI PIN (semua peran) & KELOLA PENGGUNA (pemilik)
 * ============================================================ */
const LABEL_PERAN = { PEMILIK: 'Pemilik', KASIR: 'Kasir', STOK: 'Petugas Stok' };
const KET_PERAN = { PEMILIK: 'Semua fitur & laporan', KASIR: 'Jual & kasbon', STOK: 'Barang masuk & opname' };
const inisial = n => String(n || '?').trim().split(/\s+/).map(s => s[0]).slice(0, 2).join('').toUpperCase();

function waktuRelatif(iso) {
  if (!iso) return 'belum pernah masuk';
  const d = new Date(iso), now = new Date();
  const jam = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  const hari = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (hari <= 0) return 'masuk hari ini ' + jam;
  if (hari === 1) return 'masuk kemarin ' + jam;
  if (hari < 30) return `masuk ${hari} hari lalu`;
  return 'masuk ' + d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Dialog konfirmasi bergaya aplikasi. Resolve true bila disetujui. */
function konfirmasi(judul, teks, labelOk, bahaya) {
  return new Promise(res => {
    const el = document.createElement('div');
    el.id = 'konfirmasi';
    el.innerHTML = `<div class="kotak"><h4>${esc(judul)}</h4><p class="kecil-teks abu" style="margin:0 0 16px">${esc(teks)}</p>
      <div class="baris"><button data-k="0">Batal</button><button data-k="1" class="${bahaya ? 'bahaya' : 'utama'}">${esc(labelOk)}</button></div></div>`;
    el.onclick = e => {
      const b = e.target.closest('button');
      if (!b && e.target !== el) return;
      el.remove();
      res(!!b && b.dataset.k === '1');
    };
    document.body.appendChild(el);
  });
}

/* ---- Ganti PIN saya ---- */
function bukaGantiPin(wajib) {
  S.modalTerkunci = !!wajib;
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-kunci"/></svg> ${wajib ? 'Buat PIN baru Anda' : 'Ganti PIN saya'}</h3>
    ${wajib ? '<div class="peringatan">Demi keamanan, ganti PIN awal dari pemilik sebelum memakai aplikasi.</div>' : ''}
    <label>PIN ${wajib ? 'awal (dari pemilik)' : 'saat ini'}</label><input id="gpLama" type="password" inputmode="numeric" autocomplete="current-password">
    <label>PIN baru (4–8 angka)</label><input id="gpBaru" type="password" inputmode="numeric" autocomplete="new-password">
    <label>Ulangi PIN baru</label><input id="gpUlang" type="password" inputmode="numeric" autocomplete="new-password">
    <p class="kecil-teks abu">Hindari tanggal lahir, angka sama (1111), atau berurutan (1234). Jangan beri tahu siapa pun, termasuk pemilik.</p>
    <p id="gpPesan" class="kecil-teks utang"></p>
    <div class="baris" style="margin-top:6px">${wajib ? '<button id="gpKeluar">Keluar</button>' : '<button data-tutup>Batal</button>'}
      <button class="utama" id="btnOk">Simpan PIN</button></div>`);
  if (wajib) $('gpKeluar').onclick = () => { tutupModal(); keluar(true); };
  $('btnOk').onclick = async () => {
    const lama = $('gpLama').value, baru = $('gpBaru').value;
    const pesan = t => { $('gpPesan').textContent = t; };
    if (!/^\d{4,8}$/.test(baru)) return pesan('PIN baru harus 4–8 digit angka.');
    if (baru !== $('gpUlang').value) return pesan('Ulangi PIN baru belum sama.');
    if (!navigator.onLine) return pesan('Ganti PIN butuh internet.');
    try {
      const r = await denganLoading('Menyimpan PIN baru…', () => api('gantiPin', { pin_lama: lama, pin_baru: baru }));
      S.sesi = r;
      await DB.set('sesi', r);
      tutupModal();
      toast('PIN berhasil diganti. Perangkat lain dengan akun ini akan diminta login ulang.', 3500);
      sinkron(true);
    } catch (e) { pesan(e.message); }
  };
}

/* ---- Kelola pengguna ---- */
const KP = { daftar: [], filter: 'SEMUA', cari: '' };

async function bukaKelolaPengguna() {
  if (!navigator.onLine) return toast('Kelola pengguna butuh internet');
  try {
    KP.daftar = await denganLoading('Memuat pengguna…', () => api('daftarPengguna'));
  } catch (e) { return toast(e.message); }
  const aktif = KP.daftar.filter(u => u.aktif).length;
  bukaModal(`<div class="baris" style="margin-bottom:12px"><h3 style="margin:0"><svg class="ik" aria-hidden="true"><use href="#i-pelanggan"/></svg> Kelola pengguna</h3><button class="tetap kecil" data-tutup aria-label="Tutup">✕</button></div>
    <div class="ringkas-user"><div><b>${KP.daftar.length}</b><small>pengguna</small></div><div><b>${aktif}</b><small>aktif</small></div><div><b>${KP.daftar.length - aktif}</b><small>nonaktif</small></div></div>
    <input id="kpCari" placeholder="Cari nama atau username" value="${esc(KP.cari)}">
    <div class="chips">${[['SEMUA', 'Semua'], ['PEMILIK', 'Pemilik'], ['KASIR', 'Kasir'], ['STOK', 'Petugas Stok'], ['NONAKTIF', 'Nonaktif']]
      .map(([k, l]) => `<button class="chip ${KP.filter === k ? 'aktif' : ''}" data-kp-filter="${k}">${l}</button>`).join('')}</div>
    <div id="kpDaftar"></div>
    <button class="utama" id="kpTambah" style="width:100%;margin-top:14px">＋ Tambah pengguna</button>`);
  $('kpCari').oninput = e => { KP.cari = e.target.value; renderDaftarPengguna(); };
  document.querySelectorAll('[data-kp-filter]').forEach(b => b.onclick = () => {
    KP.filter = b.dataset.kpFilter;
    document.querySelectorAll('[data-kp-filter]').forEach(x => x.classList.toggle('aktif', x === b));
    renderDaftarPengguna();
  });
  $('kpTambah').onclick = () => bukaFormPengguna();
  renderDaftarPengguna();
}

function renderDaftarPengguna() {
  const q = KP.cari.trim().toLowerCase();
  const urut = { PEMILIK: 0, KASIR: 1, STOK: 2 };
  const list = KP.daftar
    .filter(u => KP.filter === 'SEMUA' || (KP.filter === 'NONAKTIF' ? !u.aktif : u.peran === KP.filter && u.aktif))
    .filter(u => !q || u.nama.toLowerCase().includes(q) || u.username.includes(q))
    .sort((a, b) => (b.aktif - a.aktif) || (urut[a.peran] - urut[b.peran]) || a.nama.localeCompare(b.nama));
  const saya = S.sesi.user.username;
  $('kpDaftar').innerHTML = list.map(u => `
    <button class="kartu-user peran-${esc(u.peran)} ${u.aktif ? '' : 'mati'}" data-kp-detail="${esc(u.username)}">
      <span class="avatar">${esc(inisialBarang(u.nama))}</span>
      <span class="isi"><b>${esc(u.nama)}</b><br><small>@${esc(u.username)} · ${u.username === saya ? 'Anda' : u.aktif ? esc(waktuRelatif(u.terakhir_masuk)) : 'nonaktif'}${u.wajib_ganti_pin && u.aktif ? ' · menunggu ganti PIN' : ''}</small></span>
      <span style="text-align:right"><span class="badge ${esc(u.peran)}">${esc(LABEL_PERAN[u.peran] || u.peran)}</span><br>
        <span class="${u.aktif ? 'status-on' : 'status-off'}">● ${u.aktif ? 'Aktif' : 'Nonaktif'}</span></span>
    </button>`).join('') || '<p class="abu">Tidak ada pengguna yang cocok.</p>';
  $('kpDaftar').querySelectorAll('[data-kp-detail]').forEach(b => b.onclick = () => bukaDetailPengguna(b.dataset.kpDetail));
}

function pilihanPeran(terpilih) {
  return `<div class="pilih-peran">${['PEMILIK', 'KASIR', 'STOK'].map(p => `
    <button type="button" data-peran="${p}" class="${p === terpilih ? 'dipilih' : ''}"><b>${LABEL_PERAN[p]}</b><small>${KET_PERAN[p]}</small></button>`).join('')}</div>`;
}
function pasangPilihanPeran() {
  document.querySelectorAll('[data-peran]').forEach(b => b.onclick = () => {
    document.querySelectorAll('[data-peran]').forEach(x => x.classList.toggle('dipilih', x === b));
  });
}
const peranDipilih = () => { const b = document.querySelector('[data-peran].dipilih'); return b ? b.dataset.peran : ''; };
const pinAcak = () => String(100000 + Math.floor(Math.random() * 900000));

function bukaFormPengguna() {
  bukaModal(`<div class="baris" style="margin-bottom:6px"><h3 style="margin:0">Tambah pengguna</h3><button class="tetap kecil" id="fpKembali" aria-label="Kembali">✕</button></div>
    <label>Nama lengkap</label><input id="fpNama" autocomplete="off">
    <label>Username (untuk login)</label><input id="fpUser" autocapitalize="off" autocomplete="off" placeholder="mis. kasir2">
    <small id="fpCekUser" class="kecil-teks"></small>
    <label>Peran</label>${pilihanPeran('KASIR')}
    <div class="baris">
      <div><label>PIN awal (4–8 angka)</label><input id="fpPin" type="password" inputmode="numeric" autocomplete="new-password"></div>
      <div><label>Ulangi PIN</label><input id="fpPin2" type="password" inputmode="numeric" autocomplete="new-password"></div>
    </div>
    <button class="kecil" id="fpAcak" style="margin-top:8px;background:none;color:#6d28d9;font-weight:700;padding:4px 0">Buat PIN acak</button>
    <label style="display:flex;gap:10px;align-items:flex-start;background:#fdf2f8;border-radius:14px;padding:12px;color:var(--teks);margin-top:10px">
      <input type="checkbox" id="fpWajib" checked style="width:20px;height:20px;accent-color:#9333ea;margin:0">
      <span><b>Wajib ganti PIN saat pertama masuk</b><br><span class="abu kecil-teks">Disarankan, agar hanya karyawan ini yang tahu PIN-nya.</span></span></label>
    <p id="fpPesan" class="kecil-teks utang"></p>
    <div class="baris"><button id="fpBatal">Batal</button><button class="utama" id="btnOk">Simpan pengguna</button></div>`);
  pasangPilihanPeran();
  $('fpKembali').onclick = $('fpBatal').onclick = bukaKelolaPengguna;
  $('fpUser').oninput = e => {
    const v = e.target.value = e.target.value.toLowerCase().replace(/\s/g, '');
    const el = $('fpCekUser');
    if (!v) { el.textContent = ''; return; }
    if (!/^[a-z0-9][a-z0-9_.]{2,19}$/.test(v)) { el.textContent = '3–20 karakter: huruf kecil, angka, titik, garis bawah'; el.className = 'kecil-teks utang'; }
    else if (KP.daftar.some(u => u.username === v)) { el.textContent = '✕ Username sudah dipakai'; el.className = 'kecil-teks utang'; }
    else { el.textContent = '✓ Username tersedia'; el.className = 'kecil-teks status-on'; }
  };
  $('fpAcak').onclick = () => {
    const p = pinAcak();
    $('fpPin').value = $('fpPin2').value = p;
    $('fpPin').type = $('fpPin2').type = 'text';
  };
  $('btnOk').onclick = async () => {
    const data = { baru: true, nama: $('fpNama').value.trim(), username: $('fpUser').value.trim(), peran: peranDipilih(),
      pin: $('fpPin').value, wajib_ganti_pin: $('fpWajib').checked };
    const pesan = t => { $('fpPesan').textContent = t; };
    if (!data.nama) return pesan('Nama wajib diisi.');
    if (!/^[a-z0-9][a-z0-9_.]{2,19}$/.test(data.username)) return pesan('Username belum sesuai aturan.');
    if (!/^\d{4,8}$/.test(data.pin)) return pesan('PIN harus 4–8 digit angka.');
    if (data.pin !== $('fpPin2').value) return pesan('Ulangi PIN belum sama.');
    try {
      await denganLoading('Menyimpan pengguna…', () => api('simpanPengguna', data));
      tampilkanPinUntukDibagikan(data.nama, data.username, data.pin, data.peran, data.wajib_ganti_pin, 'Pengguna ditambahkan');
    } catch (e) { pesan(e.message); }
  };
}

/** Tampilkan username & PIN sekali saja, untuk diserahkan ke karyawan */
function tampilkanPinUntukDibagikan(nama, username, pin, peran, wajib, judul) {
  const pesan = `Halo ${nama}, ini akun aplikasi ${S.usaha.nama_usaha || 'Warung Sedulur'}:\nUsername: ${username}\nPIN: ${pin}\n` +
    (wajib ? 'Anda akan diminta membuat PIN baru saat pertama masuk.' : 'Jaga kerahasiaan PIN ini.');
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-cek"/></svg> ${esc(judul)}</h3>
    <p class="kecil-teks abu" style="margin:0">Serahkan langsung kepada ${esc(nama)}. PIN ini <b>hanya tampil sekali</b> dan tidak bisa dilihat lagi.</p>
    <div class="kotak-pin"><div class="kecil-teks abu">Username</div><div style="font-size:20px;font-weight:800">${esc(username)}</div>
      <div class="kecil-teks abu" style="margin-top:10px">PIN ${wajib ? 'awal' : ''}</div><div class="angka">${esc(pin)}</div>
      <span class="badge ${esc(peran)}" style="margin-top:8px">${esc(LABEL_PERAN[peran] || peran)}</span></div>
    <div class="baris"><button id="bpWa">Kirim via WhatsApp</button><button class="utama" id="bpSelesai">Selesai</button></div>`);
  $('bpWa').onclick = () => window.open('https://wa.me/?text=' + encodeURIComponent(pesan), '_blank');
  $('bpSelesai').onclick = bukaKelolaPengguna;
}

async function bukaDetailPengguna(username) {
  const u = KP.daftar.find(x => x.username === username);
  if (!u) return;
  const saya = username === S.sesi.user.username;
  bukaModal(`<div class="baris"><button class="tetap kecil" id="dpKembali">‹ Kembali</button><span></span></div>
    <div class="kepala-detail">
      <span class="avatar besar peran-${esc(u.peran)}" style="margin:0 auto">${esc(inisialBarang(u.nama))}</span>
      <h3>${esc(u.nama)}${saya ? ' (Anda)' : ''}</h3>
      <div class="kecil-teks abu">@${esc(u.username)} · ${esc(waktuRelatif(u.terakhir_masuk))}</div>
      <div style="margin-top:6px"><span class="badge ${esc(u.peran)}">${esc(LABEL_PERAN[u.peran])}</span>
        <span class="${u.aktif ? 'status-on' : 'status-off'}" style="margin-left:6px">● ${u.aktif ? 'Aktif' : 'Nonaktif'}</span></div>
    </div>
    <label>Nama</label><input id="dpNama" value="${esc(u.nama)}">
    <label>Peran</label>${pilihanPeran(u.peran)}
    <p id="dpPesan" class="kecil-teks utang"></p>
    <button class="utama" id="dpSimpan" style="width:100%">Simpan perubahan</button>
    <div class="aksi-detail">
      ${u.aktif ? `<button id="dpReset"><svg class="ik" aria-hidden="true"><use href="#i-kunci"/></svg> Reset PIN</button>` : ''}
      ${saya ? '<p class="kecil-teks abu" style="margin:0">Akun Anda sendiri tidak bisa dinonaktifkan. Ganti PIN Anda lewat menu Atur → Ganti PIN saya.</p>'
        : u.aktif ? '<button class="bahaya" id="dpAktif">Nonaktifkan pengguna</button>' : '<button class="utama" id="dpAktif">Aktifkan kembali</button>'}
    </div>
    <h4 style="margin:18px 0 4px">Riwayat</h4><div id="dpLog" class="kecil-teks abu">Memuat…</div>`);
  pasangPilihanPeran();
  $('dpKembali').onclick = bukaKelolaPengguna;
  const muatUlang = async () => { KP.daftar = await api('daftarPengguna'); bukaDetailPengguna(username); };
  $('dpSimpan').onclick = async () => {
    const data = { username, nama: $('dpNama').value.trim(), peran: peranDipilih() };
    if (!data.nama) return ($('dpPesan').textContent = 'Nama wajib diisi.');
    if (data.peran !== u.peran && !(await konfirmasi('Ubah peran?', `${u.nama} akan menjadi ${LABEL_PERAN[data.peran]}. Hak aksesnya berubah pada sinkron berikutnya.`, 'Ya, ubah'))) return;
    try { await denganLoading('Menyimpan…', () => api('simpanPengguna', data)); toast('Perubahan disimpan'); await muatUlang(); }
    catch (e) { $('dpPesan').textContent = e.message; }
  };
  if ($('dpReset')) $('dpReset').onclick = async () => {
    if (!(await konfirmasi('Reset PIN?', `PIN baru acak dibuat untuk ${u.nama}. Semua HP yang sedang login dengan akun ini akan keluar, dan ${u.nama} wajib membuat PIN baru saat masuk.`, 'Reset PIN'))) return;
    try {
      const r = await denganLoading('Membuat PIN baru…', () => api('resetPin', { username }));
      KP.daftar = await api('daftarPengguna');
      tampilkanPinUntukDibagikan(u.nama, username, r.pin, u.peran, true, 'PIN direset');
    } catch (e) { $('dpPesan').textContent = e.message; }
  };
  if ($('dpAktif')) $('dpAktif').onclick = async () => {
    const jadiAktif = !u.aktif;
    const ok = await konfirmasi(jadiAktif ? 'Aktifkan kembali?' : 'Nonaktifkan pengguna?',
      jadiAktif ? `${u.nama} bisa login lagi dengan PIN terakhirnya. Reset PIN bila perlu.`
        : `${u.nama} langsung tidak bisa login atau sinkron dari HP mana pun. Data transaksinya tetap tersimpan.`,
      jadiAktif ? 'Aktifkan' : 'Nonaktifkan', !jadiAktif);
    if (!ok) return;
    try { await denganLoading('Menyimpan…', () => api('setAktif', { username, aktif: jadiAktif })); toast(jadiAktif ? 'Pengguna diaktifkan' : 'Pengguna dinonaktifkan'); await muatUlang(); }
    catch (e) { $('dpPesan').textContent = e.message; }
  };
  try {
    const log = await api('logPengguna', { username, limit: 20 });
    const label = { DIBUAT: 'Akun dibuat', UBAH_PERAN: 'Peran diubah', UBAH_NAMA: 'Nama diubah', RESET_PIN: 'PIN direset', GANTI_PIN: 'Mengganti PIN sendiri', DIAKTIFKAN: 'Diaktifkan', DINONAKTIFKAN: 'Dinonaktifkan' };
    if ($('dpLog')) $('dpLog').innerHTML = log.map(l => `<div class="log-item"><span class="titik-log"></span><span><b style="color:var(--teks)">${esc(label[l.aksi] || l.aksi)}</b>${l.detail ? ' · ' + esc(l.detail) : ''}<br>
      ${new Date(l.waktu).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })} · oleh ${esc(l.oleh)}</span></div>`).join('') || 'Belum ada riwayat.';
  } catch (e) { if ($('dpLog')) $('dpLog').textContent = 'Riwayat tidak bisa dimuat.'; }
}

/* ============================================================
 * RENDER & EVENT
 * ============================================================ */
/* ============================================================
 * BERANDA PEMILIK
 * ============================================================ */
async function muatBeranda(paksa) {
  if (!pemilik() || !navigator.onLine || !S.apiUrl) return renderBeranda();
  if (!paksa && S.beranda && Date.now() - S.berandaAt < 60000) return renderBeranda();
  if (!S.beranda) renderBeranda();   // tampilkan kerangka dulu
  try {
    S.beranda = await api('beranda', {});
    S.berandaAt = Date.now();
    localStorage.setItem('beranda', JSON.stringify(S.beranda));
  } catch (e) {
    if (e.sesiHabis) return keluar(true);
    S.berandaGagal = e.message;
  }
  renderBeranda();
}

function grafikTujuhHari(data) {
  const maks = Math.max(1, ...data.map(x => x.omzet));
  const hari = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const bar = data.map((x, i) => {
    const h = Math.max(4, Math.round(x.omzet / maks * 50));
    const akhir = i === data.length - 1;
    return `<rect x="${i * 18 + 2}" y="${56 - h}" width="12" height="${h}" rx="4" fill="${akhir ? '#7c3aed' : '#d8c7fb'}"><title>${tglIndo(x.tanggal)}: ${rp(x.omzet)}</title></rect>
      <text x="${i * 18 + 8}" y="69" text-anchor="middle" font-size="8" fill="#6d28d9">${hari[new Date(x.tanggal + 'T00:00:00').getDay()]}</text>`;
  }).join('');
  return `<svg width="128" height="72" viewBox="0 0 128 72" role="img" aria-label="Omzet 7 hari terakhir">${bar}</svg>`;
}

function renderBeranda() {
  if (!$('isiBeranda') || !pemilik()) return;
  const B = S.beranda;
  if (!B) {
    $('isiBeranda').innerHTML = navigator.onLine
      ? '<div class="kartu"><div class="kerangka" style="height:20px;width:40%"></div><div class="kerangka" style="height:34px;width:70%;margin:10px 0"></div><div class="kerangka" style="height:56px"></div></div><div class="kartu"><div class="kerangka" style="height:90px"></div></div>'
      : '<div class="kartu"><p class="abu">Beranda butuh internet. Data akan muncul setelah HP tersambung.</p></div>';
    return;
  }
  const beda = B.omzet_kemarin ? Math.round((B.omzet - B.omzet_kemarin) / B.omzet_kemarin * 100) : null;
  const pil = beda === null ? '' : `<span class="${beda >= 0 ? 'naik' : 'turun'}">${beda >= 0 ? '▲' : '▼'} ${Math.abs(beda)}% dari kemarin</span>`;
  const kulak = (B.stok_menipis || []).map(x => `<div class="baris-daftar"><span class="ubin-kecil" style="${ubinStyle(x)};width:36px;height:36px;border-radius:10px;display:grid;place-items:center;font-weight:800;font-size:13px">${esc(inisialBarang(x.nama))}</span>
      <span class="isi"><b>${esc(x.nama)}</b></span><span class="pil-merah">sisa ${fmtJml(x.stok)} ${esc(x.satuan)}</span></div>`).join('');
  const kasbon = (B.kasbon || []).map(x => `<div class="baris-daftar"><span class="ubin-kecil" style="background:#fce7f3;color:#9d174d;width:36px;height:36px;border-radius:50%;display:grid;place-items:center;font-weight:800;font-size:13px">${esc(inisialBarang(x.nama))}</span>
      <span class="isi"><b>${esc(x.nama)}</b><small>${x.hari ? 'kasbon tertua ' + x.hari + ' hari' : 'kasbon baru'}</small></span>
      <b class="rp">${rp(x.saldo)}</b>${x.hp ? `<button class="tombol-bulat" style="width:38px;height:38px;border-radius:12px" data-tagih="${esc(x.id)}" aria-label="Ingatkan ${esc(x.nama)} lewat WhatsApp"><svg class="ik" aria-hidden="true"><use href="#i-chat"/></svg></button>` : ''}</div>`).join('');
  $('isiBeranda').innerHTML = `
    <div class="kartu kartu-omzet warna-omzet">
      <div class="atas"><div><small class="abu" title="${tglIndo(B.tanggal)}">Omzet hari ini</small><div class="besar rp">${rp(B.omzet)}</div>${pil}</div>${grafikTujuhHari(B.tujuh_hari || [])}</div>
      <div class="tiga-angka"><div><small>Laba kotor</small><b class="rp">${rp(B.laba)}</b></div><div><small>Transaksi</small><b>${fmt(B.trx)}</b></div><div><small>Kas di laci</small><b class="rp">${rp(B.kas)}</b></div></div>
    </div>
    <div class="kartu ${kulak ? 'warna-emas' : ''}"><div class="kepala-kartu"><h4>${kulak ? '<svg class="ik" aria-hidden="true"><use href="#i-rusak"/></svg>' : ''}Perlu kulakan</h4><button class="tautan" data-ke-tab="tabStok">Buka stok</button></div>
      ${kulak || '<p class="abu kecil-teks">Semua stok masih aman.</p>'}</div>
    <div class="kartu"><div class="kepala-kartu"><h4>Kasbon perlu ditagih</h4><b class="rp utang">${rp(B.kasbon_total || 0)}</b></div>
      ${kasbon || '<p class="abu kecil-teks">Tidak ada kasbon. Mantap!</p>'}
      ${B.kasbon_orang > 5 ? `<button class="tautan" data-ke-tab="tabKasbon">Lihat ${B.kasbon_orang} pelanggan</button>` : ''}</div>
    <p class="kecil-teks abu" style="text-align:center">Diperbarui ${S.berandaAt ? 'pukul ' + new Date(S.berandaAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : 'dari simpanan HP'} · <button class="tautan" id="btnSegarkanBeranda">Segarkan</button></p>`;
  const saran = ['Barang apa yang perlu dikulak?', 'Bandingkan omzet minggu ini', 'Barang apa yang untungnya paling besar?', 'Siapa yang perlu ditagih dulu?'];
  if (!$('saranTanya').children.length) $('saranTanya').innerHTML = saran.map(t => `<button data-saran="${esc(t)}">${esc(t)}</button>`).join('');
  $('btnSegarkanBeranda').onclick = () => denganLoading('Memuat beranda…', () => muatBeranda(true));
}

/* ============================================================
 * SUARA & ASISTEN AI (Gemini lewat server; tanpa internet memakai pembaca lokal)
 * ============================================================ */
const PengenalSuara = window.SpeechRecognition || window.webkitSpeechRecognition;

/** Dengarkan satu kalimat. onSela(teks) dipanggil selama bicara; hasil akhir lewat Promise. */
function dengar(onSela) {
  return new Promise((res, rej) => {
    if (!PengenalSuara) return rej(new Error('Pengenalan suara tidak didukung di HP ini. Ketik saja, atau pakai tombol mikrofon di keyboard.'));
    const r = new PengenalSuara();
    r.lang = 'id-ID'; r.interimResults = true; r.continuous = false; r.maxAlternatives = 1;
    let akhir = '';
    r.onresult = e => {
      let sela = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) akhir += e.results[i][0].transcript; else sela += e.results[i][0].transcript;
      }
      onSela && onSela((akhir + ' ' + sela).trim());
    };
    r.onerror = e => rej(new Error({ 'not-allowed': 'Izin mikrofon ditolak. Izinkan mikrofon untuk aplikasi ini di pengaturan HP.',
      'no-speech': 'Tidak terdengar suara. Coba lagi lebih dekat ke HP.', network: 'Pengenalan suara butuh internet.',
      'audio-capture': 'Mikrofon tidak ditemukan.' }[e.error] || 'Suara gagal dikenali (' + e.error + ').'));
    r.onend = () => res(akhir.trim());
    S.pengenal = r;
    try { r.start(); } catch (e) { rej(e); }
  });
}
function berhentiDengar() { try { S.pengenal && S.pengenal.stop(); } catch (e) { /* sudah berhenti */ } }

/** Bacakan teks dengan suara pria. Utama: suara Gemini (server); cadangan: suara bawaan HP dibuat lebih rendah. */
let pemutar = null;
function hentikanSuara() {
  if (pemutar) { pemutar.pause(); pemutar = null; }
  if ('speechSynthesis' in window) speechSynthesis.cancel();
}
function pcmKeWav(b64, rate) {   // bila server mengirim PCM mentah (audio/L16), bungkus jadi WAV
  const pcm = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const buf = new ArrayBuffer(44 + pcm.length), v = new DataView(buf);
  const tulis = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  tulis(0, 'RIFF'); v.setUint32(4, 36 + pcm.length, true); tulis(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tulis(36, 'data'); v.setUint32(40, pcm.length, true); new Uint8Array(buf, 44).set(pcm);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
async function ucapkan(teks, tombol) {
  hentikanSuara();
  const selesai = () => { if (tombol) { tombol.classList.remove('memutar', 'memuat'); tombol.innerHTML = tombol.dataset.label; } };
  if (tombol) { tombol.dataset.label = tombol.dataset.label || tombol.innerHTML; tombol.classList.add('memuat'); tombol.textContent = 'Menyiapkan suara…'; }
  if (S.usaha.ai_aktif && navigator.onLine) {
    try {
      const r = await api('bacakanAi', { teks });
      const rate = Number((/rate=(\d+)/.exec(r.mime || '') || [])[1]) || 24000;
      const src = /L16|pcm/i.test(r.mime) ? pcmKeWav(r.audio, rate) : 'data:' + (r.mime || 'audio/wav') + ';base64,' + r.audio;
      pemutar = new Audio(src);
      pemutar.onended = pemutar.onerror = () => { pemutar = null; selesai(); };
      await pemutar.play();
      if (tombol) { tombol.classList.remove('memuat'); tombol.classList.add('memutar'); tombol.innerHTML = '<svg class="ik" aria-hidden="true"><use href="#i-suara"/></svg> Hentikan'; }
      return;
    } catch (e) {
      if (e.sesiHabis) { selesai(); return keluar(true); }
      toast('Suara AI tidak tersedia (' + e.message + '). Memakai suara HP.', 3500);
    }
  }
  if (!('speechSynthesis' in window)) { selesai(); return toast('HP ini tidak bisa membacakan teks'); }
  const u = new SpeechSynthesisUtterance(teks.replace(/Rp\s?([\d.]+)/g, (_, n) => n.replace(/\./g, '') + ' rupiah'));
  u.lang = 'id-ID'; u.rate = 0.95;
  const id = speechSynthesis.getVoices().filter(x => /^id|indones/i.test(x.lang + ' ' + x.name));
  const pria = id.find(x => /male|pria|laki|ardi|putra|wira/i.test(x.name) && !/female/i.test(x.name));
  if (pria) u.voice = pria; else { if (id[0]) u.voice = id[0]; u.pitch = 0.7; }   // tanpa suara pria: rendahkan nada
  u.onend = u.onerror = selesai;
  speechSynthesis.speak(u);
  if (tombol) { tombol.classList.remove('memuat'); tombol.classList.add('memutar'); tombol.innerHTML = '<svg class="ik" aria-hidden="true"><use href="#i-suara"/></svg> Hentikan'; }
}

/* ---------- Pembaca pesanan lokal (cadangan bila offline / AI belum aktif) ---------- */
const KATA_ANGKA = { nol: 0, satu: 1, se: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9,
  sepuluh: 10, sebelas: 11, seratus: 100, seribu: 1000, setengah: 0.5, seperempat: 0.25, sekilo: 1, sekg: 1, selusin: 12, seons: 0.1,
  siji: 1, loro: 2, telu: 3, papat: 4, limo: 5 };
function bacaAngka(token) {
  // token: array kata; kembalikan { nilai, pakai } — berapa kata terpakai dari depan
  let total = 0, kini = 0, pakai = 0, ada = false;
  for (const t of token) {
    const angka = /^\d+([.,]\d+)?$/.test(t) ? Number(t.replace(/\.(?=\d{3}\b)/g, '').replace(',', '.')) : null;
    if (angka !== null) { kini += angka; ada = true; }
    else if (t in KATA_ANGKA && !['sekilo', 'sekg', 'seons', 'selusin'].includes(t)) { kini += KATA_ANGKA[t]; ada = true; }
    else if (t === 'belas' && ada) kini += 10;
    else if (t === 'puluh' && ada) kini *= 10;
    else if (t === 'ratus' && ada) kini *= 100;
    else if ((t === 'ribu' || t === 'rb' || t === 'k') && ada) { total += kini * 1000; kini = 0; }
    else if (t === 'setengah' || t === 'stengah') { kini += 0.5; ada = true; }
    else break;
    pakai++;
  }
  return { nilai: total + kini, pakai, ada };
}
function cocokkanProduk(kata) {
  const q = kata.filter(k => k.length >= 3);
  if (!q.length) return null;
  let terbaik = null, skor = 0;
  S.produk.forEach(p => {
    const nama = p.nama.toLowerCase();
    const kataNama = nama.split(/[^a-z0-9]+/);
    let n = 0;
    q.forEach(k => {
      if (kataNama.includes(k)) n += 2;
      else if (kataNama.some(w => w.startsWith(k) || (k.length >= 4 && k.startsWith(w) && w.length >= 3))) n += 1;
    });
    if (n > skor || (n === skor && n > 0 && terbaik && p.nama.length < terbaik.nama.length)) { terbaik = p; skor = n; }
  });
  return skor > 0 ? terbaik : null;
}
function bacaPesananLokal(teks) {
  const bersih = teks.toLowerCase().replace(/rp\.?\s?/g, ' rp ').replace(/(\d)\s?(rb|ribu|k)\b/g, '$1 ribu').replace(/(\d)\s?(kg|g|gr|gram|ons)\b/g, '$1 $2');
  const bagian = bersih.split(/,|;|\.\s|\bdan\b|\bsama\b|\bterus\b|\bplus\b|\btambah\b|\bkaro\b|\bjeung\b/).map(x => x.trim()).filter(Boolean);
  const items = [], tidak_dikenal = [];
  bagian.forEach(b => {
    const kata = b.split(/\s+/).filter(Boolean);
    let jumlah = null, nominal = 0, kg = null;
    const sisa = [];
    for (let i = 0; i < kata.length;) {
      const t = kata[i];
      if (t === 'sekilo' || t === 'sekg') { kg = 1; i++; continue; }
      if (t === 'seons') { kg = 0.1; i++; continue; }
      if (t === 'selusin') { jumlah = 12; i++; continue; }
      const a = bacaAngka(kata.slice(i));
      if (a.ada && a.pakai) {
        const sesudah = kata[i + a.pakai] || '', sebelum = kata[i - 1] || '';
        const pakaiRibu = kata.slice(i, i + a.pakai).some(k => ['ribu', 'rb', 'k'].includes(k));
        if (['kg', 'kilo', 'kilogram'].includes(sesudah)) { kg = a.nilai; i += a.pakai + 1; continue; }
        if (sesudah === 'ons') { kg = a.nilai / 10; i += a.pakai + 1; continue; }
        if (['g', 'gr', 'gram'].includes(sesudah)) { kg = a.nilai / 1000; i += a.pakai + 1; continue; }
        if (pakaiRibu || sebelum === 'rp' || a.nilai >= 500) { nominal = a.nilai; i += a.pakai; continue; }
        jumlah = a.nilai; i += a.pakai;
        if (['biji', 'bungkus', 'buah', 'pcs', 'botol', 'btl', 'butir', 'sachet', 'renceng', 'bks'].includes(kata[i])) i++;
        if (['kilo', 'kg'].includes(kata[i])) { kg = jumlah; jumlah = null; i++; }
        continue;
      }
      if (!['rp', 'beli', 'minta', 'tolong', 'mau', 'ya', 'yang', 'kak', 'bu', 'pak', 'mas', 'mbak', 'nya', 'aja', 'saja', 'juga', 'harga'].includes(t)) sisa.push(t);
      i++;
    }
    const p = cocokkanProduk(sisa);
    if (!p) { if (sisa.length) tidak_dikenal.push(b); return; }
    if (p.curah) items.push({ produk_id: p.id, jumlah: kg || (nominal ? 0 : jumlah || 1), nominal: kg ? 0 : nominal, ucapan: b });
    else items.push({ produk_id: p.id, jumlah: Math.max(1, Math.round(jumlah || kg || 1)), nominal: 0, ucapan: b });
  });
  return { items, tidak_dikenal, sumber: 'lokal' };
}

/** Ubah hasil (AI / lokal) jadi baris keranjang yang siap ditambahkan */
function jadikanBaris(hasil) {
  return (hasil.items || []).map(x => {
    const p = produkById(x.produk_id);
    if (!p) return null;
    if (p.curah) {
      if (x.nominal > 0) return { produk_id: p.id, nama: p.nama, harga: p.harga_jual, qty: Math.round(x.nominal / p.harga_jual * 1000) / 1000, subtotal: Math.round(x.nominal), curah: true, modeBerat: false };
      const qty = Math.round((x.jumlah || 1) * 1000) / 1000;
      return { produk_id: p.id, nama: p.nama, harga: p.harga_jual, qty, subtotal: Math.round(qty * p.harga_jual), curah: true, modeBerat: true };
    }
    return { produk_id: p.id, nama: p.nama, harga: p.harga_jual, qty: Math.max(1, Math.round(x.jumlah || 1)) };
  }).filter(x => x && x.qty > 0);
}

async function pahamiPesanan(teks) {
  const pakaiAi = navigator.onLine && S.usaha.ai_aktif && S.apiUrl;
  if (pakaiAi) {
    try { return await api('pesananSuara', { teks }); }
    catch (e) { if (e.sesiHabis) throw e; const h = bacaPesananLokal(teks); h.catatan = 'AI tidak bisa dihubungi (' + e.message + '), dibaca tanpa AI.'; return h; }
  }
  const h = bacaPesananLokal(teks);
  h.catatan = !S.usaha.ai_aktif ? 'Dibaca tanpa AI. Pemilik bisa mengaktifkan Gemini di Atur > Asisten suara AI agar lebih pintar.' : 'Sedang offline, dibaca tanpa AI.';
  return h;
}

/** Tombol mikrofon di Kasir: ucapkan pesanan, periksa, lalu masuk keranjang */
function bukaPesananSuara() {
  siapkanAudio();
  const el = dialog(`<h4><svg class="ik" aria-hidden="true"><use href="#i-mik"/></svg> Pesan dengan suara</h4>
    <p class="kecil-teks abu" style="margin:0 0 6px">Contoh: <i>"indomie goreng dua, bawang merah sepuluh ribu, telur setengah kilo"</i></p>
    <div id="psDengar"><div class="gelombang" id="psGelombang"><i></i><i></i><i></i><i></i><i></i></div>
      <button class="tombol-mik" id="psMik" aria-label="Mulai bicara"><svg class="ik" aria-hidden="true"><use href="#i-mik"/></svg></button>
      <p class="kecil-teks abu" style="text-align:center" id="psStatus">Ketuk mikrofon lalu bicara</p></div>
    <label>Yang terdengar (bisa diperbaiki)</label>
    <textarea id="psTeks" rows="2" placeholder="Atau ketik pesanan di sini"></textarea>
    <div id="psHasil"></div>
    <p id="psPesan" class="kecil-teks utang" style="margin:6px 0"></p>
    <div class="baris" id="psTombol"><button id="psBatal">Tutup</button><button class="utama" id="psProses">Baca pesanan</button></div>`);
  const $p = q => el.querySelector(q);
  let baris = [];
  const tutup = () => { berhentiDengar(); el.remove(); };
  $p('#psBatal').onclick = tutup;
  el.onclick = e => { if (e.target === el) tutup(); };

  const proses = async () => {
    const teks = $p('#psTeks').value.trim();
    if (!teks) return ($p('#psPesan').textContent = 'Belum ada pesanan. Bicara atau ketik dulu.');
    $p('#psPesan').textContent = '';
    $p('#psHasil').innerHTML = '<div class="kerangka" style="height:44px;margin:10px 0"></div><div class="kerangka" style="height:44px"></div>';
    try {
      const h = await pahamiPesanan(teks);
      baris = jadikanBaris(h);
      $p('#psHasil').innerHTML = (baris.length ? `<p class="kecil-teks abu" style="margin:12px 0 2px">Centang yang benar:</p>` + baris.map((x, i) => `
        <label class="hasil-suara"><input type="checkbox" checked data-ps="${i}">
          <span class="ubin-kecil" style="${ubinStyle(produkById(x.produk_id))};width:38px;height:38px;border-radius:11px;display:grid;place-items:center;font-weight:800;font-size:13px">${esc(inisialBarang(x.nama))}</span>
          <span class="isi"><b>${esc(x.nama)}</b><small>${x.curah ? gram(x.qty) + (x.modeBerat ? '' : ' · sesuai uang') : fmtJml(x.qty) + ' × ' + rp(x.harga)}</small></span>
          <b class="rp">${rp(subtotalItem(x))}</b></label>`).join('') : '')
        + ((h.tidak_dikenal || []).length ? `<p class="kecil-teks utang" style="margin:8px 0 0">Tidak ada di daftar barang: ${h.tidak_dikenal.map(esc).join(', ')}</p>` : '')
        + (h.catatan ? `<p class="kecil-teks abu" style="margin:6px 0 0">${esc(h.catatan)}</p>` : (h.sumber === 'gemini' ? '<p class="kecil-teks abu" style="margin:6px 0 0">Dibaca oleh Gemini. Periksa sebelum menambahkan.</p>' : ''));
      if (!baris.length) { $p('#psPesan').textContent = 'Tidak ada barang yang dikenali. Coba sebut nama barang dengan lebih jelas.'; bunyi('gagal'); return; }
      bunyi('sukses');
      $p('#psProses').textContent = `Masukkan ${baris.length} barang`;
      $p('#psProses').onclick = masukkan;
    } catch (e) {
      $p('#psHasil').innerHTML = '';
      if (e.sesiHabis) { tutup(); return keluar(true); }
      $p('#psPesan').textContent = e.message;
    }
  };
  const masukkan = () => {
    const pilih = [...el.querySelectorAll('[data-ps]')].filter(c => c.checked).map(c => baris[Number(c.dataset.ps)]);
    if (!pilih.length) return ($p('#psPesan').textContent = 'Centang minimal satu barang.');
    pilih.forEach(x => {
      const ada = !x.curah && S.keranjang.find(k => k.produk_id === x.produk_id && !k.curah);
      if (ada) ada.qty += x.qty; else S.keranjang.push(x);
    });
    tutup();
    renderKeranjang(); goyangBar();
    toast(`${pilih.length} barang masuk keranjang · total ${rp(totalKeranjang())}`);
  };
  const mulai = async () => {
    $p('#psPesan').textContent = '';
    $p('#psHasil').innerHTML = '';
    $p('#psProses').textContent = 'Baca pesanan'; $p('#psProses').onclick = proses;
    $p('#psMik').classList.add('dengar'); $p('#psGelombang').classList.add('dengar');
    $p('#psStatus').textContent = 'Mendengarkan… bicara sekarang';
    try {
      const teks = await dengar(t => { $p('#psTeks').value = t; });
      if (teks) $p('#psTeks').value = teks;
      $p('#psStatus').textContent = 'Ketuk mikrofon untuk bicara lagi';
      if ($p('#psTeks').value.trim()) proses();
    } catch (e) {
      $p('#psStatus').textContent = 'Ketuk mikrofon untuk mencoba lagi';
      $p('#psPesan').textContent = e.message;
    } finally {
      $p('#psMik').classList.remove('dengar'); $p('#psGelombang').classList.remove('dengar');
    }
  };
  $p('#psProses').onclick = proses;
  $p('#psMik').onclick = () => ($p('#psMik').classList.contains('dengar') ? berhentiDengar() : mulai());
  if (PengenalSuara) mulai();
  else { $p('#psDengar').classList.add('hidden'); $p('#psPesan').textContent = 'HP ini belum mendukung pengenalan suara di aplikasi. Ketik pesanan, atau tekan ikon mikrofon di keyboard.'; $p('#psTeks').focus(); }
}

/* ---------- Tanya AI di Beranda ---------- */
async function tanyaAi(pertanyaan) {
  const q = (pertanyaan || $('inTanya').value).trim();
  if (!q) return toast('Tulis atau ucapkan pertanyaan dulu');
  if (!S.usaha.ai_aktif) return ($('jawabAi').innerHTML = '<div class="jawab-ai">Asisten AI belum aktif. Pasang kunci Gemini di <b>Atur › Asisten suara AI</b>.</div>');
  if (!navigator.onLine) return ($('jawabAi').innerHTML = '<div class="jawab-ai">Tanya AI butuh internet.</div>');
  $('inTanya').value = q;
  $('jawabAi').innerHTML = '<div class="jawab-ai"><div class="kerangka" style="height:14px;width:90%"></div><div class="kerangka" style="height:14px;width:70%;margin-top:8px"></div><div class="kerangka" style="height:14px;width:80%;margin-top:8px"></div></div>';
  try {
    const r = await api('tanyaAi', { pertanyaan: q });
    S.jawabTerakhir = r.jawaban;
    $('jawabAi').innerHTML = `<div class="jawab-ai"><b>${esc(q)}</b>\n\n${esc(r.jawaban)}
      <div class="baris"><button class="kecil tetap" id="btnBacakan"><svg class="ik" aria-hidden="true"><use href="#i-suara"/></svg> Bacakan</button><span class="kecil-teks abu" style="text-align:right">Jawaban AI bisa keliru, cek angka di laporan.</span></div></div>`;
    $('btnBacakan').onclick = e => { const t = e.currentTarget; if (t.classList.contains('memutar')) { hentikanSuara(); t.classList.remove('memutar'); t.innerHTML = t.dataset.label; } else if (!t.classList.contains('memuat')) ucapkan(S.jawabTerakhir, t); };
  } catch (e) {
    if (e.sesiHabis) return keluar(true);
    $('jawabAi').innerHTML = `<div class="jawab-ai utang">${esc(e.message)}</div>`;
  }
}
async function tanyaDenganSuara() {
  const b = $('btnTanyaSuara');
  if (b.classList.contains('dengar')) return berhentiDengar();
  b.classList.add('dengar'); b.style.background = '#fce7f3';
  try {
    const t = await dengar(x => { $('inTanya').value = x; });
    if (t) tanyaAi(t);
  } catch (e) { toast(e.message, 3500); }
  finally { b.classList.remove('dengar'); b.style.background = ''; }
}

/* ---------- Pengaturan kunci Gemini (pemilik) ---------- */
function bukaAsistenAi() {
  const aktif = !!S.usaha.ai_aktif;
  bukaModal(`<h3><svg class="ik" aria-hidden="true"><use href="#i-mik"/></svg> Asisten suara AI</h3>
    <div class="kotak-pin" style="text-align:left;padding:12px 14px"><b>${aktif ? 'Aktif · memakai Google Gemini' : 'Belum aktif'}</b>
      <p class="kecil-teks abu" style="margin:4px 0 0">${aktif ? 'Kasir bisa memesan dengan suara, dan Anda bisa bertanya tentang usaha di Beranda.' : 'Tanpa AI, pesanan suara tetap jalan dengan pembaca sederhana. Dengan Gemini, ucapan bebas (termasuk bahasa daerah) lebih mudah dipahami.'}</p></div>
    <ol class="kecil-teks" style="padding-left:18px;line-height:1.6">
      <li>Buka <b>aistudio.google.com/apikey</b> dengan akun Google warung.</li>
      <li>Tekan <b>Create API key</b>, lalu salin kuncinya.</li>
      <li>Tempel di bawah dan tekan Simpan. Kunci diuji dulu, lalu disimpan di server (tidak tersimpan di HP).</li></ol>
    <label>Kunci API Gemini</label><input id="aiKunci" type="password" autocomplete="off" placeholder="${aktif ? 'Kosongkan bila tidak diganti' : 'Tempel kunci di sini'}">
    <p class="kecil-teks abu">Yang dikirim ke Google: ucapan pesanan, nama &amp; harga barang, dan ringkasan angka usaha saat bertanya. Nama dan nomor HP pelanggan tidak dikirim.</p>
    <p id="aiPesan" class="kecil-teks utang"></p>
    <div class="baris">${aktif ? '<button class="bahaya" id="aiHapus">Matikan</button>' : '<button data-tutup>Batal</button>'}<button class="utama" id="aiSimpan">Simpan</button></div>`);
  const simpan = async data => {
    if (!navigator.onLine) return ($('aiPesan').textContent = 'Butuh internet.');
    try {
      S.usaha = Object.assign({}, S.usaha, await denganLoading(data.hapus ? 'Mematikan asisten…' : 'Menguji kunci ke Gemini…', () => api('simpanKunciAi', data)));
      await simpanMaster();
      tutupModal(); toast(S.usaha.ai_aktif ? 'Asisten AI aktif' : 'Asisten AI dimatikan');
    } catch (e) { $('aiPesan').textContent = e.message; }
  };
  $('aiSimpan').onclick = () => { const k = $('aiKunci').value.trim(); if (!k) return aktif ? tutupModal() : ($('aiPesan').textContent = 'Tempel kuncinya dulu.'); simpan({ kunci: k }); };
  if ($('aiHapus')) $('aiHapus').onclick = async () => { if (await konfirmasi('Matikan asisten AI?', 'Kunci Gemini dihapus dari server. Pesanan suara tetap bisa dipakai tanpa AI.', 'Matikan', true)) simpan({ hapus: true }); };
}

function renderSemua() {
  terapkanIdentitas();
  $('infoUsaha').textContent = [S.usaha.nama_usaha, S.usaha.alamat, S.usaha.tanggal_mulai ? 'Pembukuan sejak ' + tglIndo(S.usaha.tanggal_mulai) : ''].filter(Boolean).join(' · ');
  renderSapaan(); renderKeranjang(); renderPelanggan(); renderStok(); renderStatus(); renderBeranda();
}

function pasangEvent() {
  $('btnLogin').onclick = login;
  $('loginPin').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });
  document.querySelectorAll('#navUtama button').forEach(b => b.onclick = () => bukaTab(b.dataset.tab));

  $('cariProduk').addEventListener('input', renderProduk);
  $('cariProduk').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const q = e.target.value.trim(), ql = q.toLowerCase();
    const cocok = S.produk.filter(x => x.nama.toLowerCase().includes(ql));
    const p = cariBarcode(q) || (cocok.length === 1 ? cocok[0] : null);
    if (p) { tambahKeKeranjang(p.id); e.target.value = ''; renderProduk(); }
    else if (miripBarcode(q)) { e.target.value = ''; renderProduk(); barcodeTakDikenal(q, x => tambahKeKeranjang(x.id)); }
  });
  $('btnScan').onclick = () => bukaScan(p => tambahKeKeranjang(p.id));
  $('btnSuara').onclick = bukaPesananSuara;
  $('barKeranjang').onclick = bukaLembar;
  $('btnTutupLembar').onclick = tutupLembar;
  $('btnTutupLembar2').onclick = tutupLembar;
  $('lembarKeranjang').addEventListener('click', e => { if (e.target.id === 'lembarKeranjang') tutupLembar(); });
  $('btnTanya').onclick = () => tanyaAi();
  $('inTanya').addEventListener('keydown', e => { if (e.key === 'Enter') tanyaAi(); });
  $('btnTanyaSuara').onclick = tanyaDenganSuara;
  $('btnAsistenAi').onclick = bukaAsistenAi;
  $('btnTtdLaporan').onclick = bukaTtdLaporan;
  $('btnTutupScan').onclick = tutupScan;
  $('btnSenter').onclick = nyalakanSenter;
  $('btnScanManual').onclick = kirimScanManual;
  $('scanManual').addEventListener('keydown', e => { if (e.key === 'Enter') kirimScanManual(); });
  $('btnKosongkan').onclick = () => { S.keranjang = []; renderKeranjang(); };
  document.querySelectorAll('[data-bayar]').forEach(b => b.onclick = () => bukaBayar(b.dataset.bayar));

  $('cariPelanggan').addEventListener('input', renderPelanggan);
  document.querySelectorAll('[data-pf]').forEach(b => b.onclick = () => {
    filterPelanggan = b.dataset.pf;
    document.querySelectorAll('[data-pf]').forEach(x => x.classList.toggle('aktif', x === b));
    renderPelanggan();
  });
  $('btnPengaturanUsaha').onclick = bukaPengaturanUsaha;
  $('btnPelangganBaru').onclick = bukaPelangganBaru;

  $('cariStok').addEventListener('input', renderStok);
  $('btnKulakan').onclick = bukaKulakan;
  $('btnOpname').onclick = bukaOpname;
  $('btnPenyesuaian').onclick = bukaPenyesuaian;
  $('btnSupplier').onclick = bukaSupplier;
  $('btnRiwayat').onclick = bukaRiwayat;
  $('btnProdukBaru').onclick = () => bukaProduk();

  document.querySelectorAll('[data-catat]').forEach(b => b.onclick = () => bukaCatat(b.dataset.catat));
  $('btnAset').onclick = bukaAset;
  $('btnBayarUtang').onclick = () => bukaBayarUtang('');
  $('tglSampai').value = hariIni();
  $('tglDari').value = hariIni().slice(0, 8) + '01';
  $('btnMuatLaporan').onclick = muatLaporan;
  $('btnCetakLaporan').onclick = () => {
    if (!$('isiLaporan').querySelector('.dokumen')) return toast('Tampilkan laporan keuangan dulu');
    cetak($('isiLaporan'));
  };

  $('setPenutup').value = S.penutup;
  $('btnSimpanAtur').onclick = () => { S.penutup = $('setPenutup').value.trim(); localStorage.setItem('penutup', S.penutup); toast('Disimpan'); };
  $('btnSyncSekarang').onclick = () => { S.outbox.forEach(x => { x.error = null; }); denganLoading('Menyinkronkan…', () => sinkron(true)); };
  $('btnMuatUlangData').onclick = () => denganLoading('Memuat data terbaru…', () => sinkron(true));
  $('btnLogout').onclick = () => keluar(false);

  document.body.addEventListener('click', async e => {
    const t = e.target.closest('button');
    if (!t) return;
    const d = t.dataset;
    if (d.produk) tambahKeKeranjang(d.produk);
    else if (d.kat) { S.kategoriAktif = d.kat; renderProduk(); }
    else if (d.keTab) bukaTab(d.keTab);
    else if (d.saran) tanyaAi(d.saran);
    else if (d.qtyKetik !== undefined) ketikJumlah(Number(d.qtyKetik));
    else if (d.curahUbah !== undefined) { const x = S.keranjang[Number(d.curahUbah)]; const p = produkById(x.produk_id); if (p) bukaCurah(p, Number(d.curahUbah)); }
    else if (d.curahHapus !== undefined) { S.keranjang.splice(Number(d.curahHapus), 1); renderKeranjang(); }
    else if (d.qty !== undefined) {
      const x = S.keranjang[Number(d.qty)];
      x.qty += Number(d.d);
      if (x.qty <= 0) S.keranjang.splice(Number(d.qty), 1);
      renderKeranjang();
    } else if (d.uang) { $('inBayar').value = d.uang; $('inBayar').dispatchEvent(new Event('input')); }
    else if (t.id === 'btnSelesai') selesaikanTransaksi(d.metode);
    else if ('tutup' in d) tutupModal();
    else if (d.pelanggan) bukaDetailPelanggan(d.pelanggan);
    else if (d.bayarKasbon) bukaBayarKasbon(d.bayarKasbon);
    else if (d.tagih) tagihWa(d.tagih);
    else if (d.editProduk) bukaProduk(d.editProduk);
    else if (d.bayarUtang) bukaBayarUtang(d.bayarUtang);
    else if (d.hapusAntre) {
      if (!confirm('Hapus data ini dari antrean? Data tidak akan masuk ke server.')) return;
      await DB.outboxDel(d.hapusAntre);
      S.outbox = S.outbox.filter(x => x.id !== d.hapusAntre);
      sinkron(true);
    }
  });
  $('modal').addEventListener('click', e => { if (e.target.id === 'modal' && !S.modalTerkunci) tutupModal(); });
  $('btnGantiPin').onclick = () => bukaGantiPin(false);
  $('btnKelolaPengguna').onclick = bukaKelolaPengguna;

  window.addEventListener('online', () => sinkron(true));
  window.addEventListener('offline', renderStatus);
  setInterval(() => sinkron(), 60000);
  // Data selalu terbaru tanpa muat ulang: tanya versi data tiap 30 detik & saat aplikasi dibuka kembali
  setInterval(cekPerubahan, 30000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') cekPerubahan(); });
}

/** Putar ulang animasi logo S (dua lengkung bertemu, atap turun) di layar masuk */
function ulangAnimasiLogin() {
  const svg = document.querySelector('#layarLogin .logo-anim');
  if (!svg) return;
  svg.classList.remove('masuk');
  void svg.getBoundingClientRect();   // paksa browser mengulang animasi
  svg.classList.add('masuk');
}

function tutupSplash(mulaiPada) {
  // splash tampil minimal 1,9 detik agar animasi S & atap terlihat utuh
  setTimeout(() => {
    $('splash').classList.add('selesai');
    if (!$('layarLogin').classList.contains('hidden')) ulangAnimasiLogin();
  }, Math.max(0, 1900 - (Date.now() - mulaiPada)));
}

(async function mulai() {
  const t0 = Date.now();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  $('loginUrl').value = S.apiUrl;
  pasangEvent();
  S.sesi = await DB.get('sesi');
  const m = (await DB.get('master')) || {};
  S.produk = m.produk || []; S.pelanggan = m.pelanggan || []; S.supplier = m.supplier || [];
  S.akunBiaya = m.akunBiaya || []; S.usaha = m.usaha || {}; S.terlaris = m.terlaris || [];
  try { S.beranda = JSON.parse(localStorage.getItem('beranda') || 'null'); } catch (e) { S.beranda = null; }
  S.outbox = ((await DB.outboxAll()) || []).sort((a, b) => a.dibuat.localeCompare(b.dibuat));
  if (S.sesi) { masukAplikasi(); sinkron(true); }
  else {
    $('layarLogin').classList.remove('hidden');
    if (!S.apiUrl) document.querySelector('#layarLogin details').open = true;
  }
  tutupSplash(t0);
})().catch(e => { console.error(e); tutupSplash(0); });
