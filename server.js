import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, CATEGORIES, ORDER_STATUS, VEHICLES, REGIONS, hashPassword, verifyPassword, seedIfEmpty } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const FEE_PERCENT = Number(process.env.PLATFORM_FEE_PERCENT ?? 5); // عمولة المنصة على قيمة المنتجات
const TZ_OFFSET_MS = 3 * 3600 * 1000; // توقيت السعودية UTC+3
const SLOT_HOURS = 2;

if (process.env.SEED !== '0' && seedIfEmpty()) {
  console.log('تمت إضافة بيانات تجريبية (حسابات الأسر: *@demo.sa، كلمة المرور demo1234)');
}

// ---------------- أدوات مساعدة ----------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => new HttpError(status, msg);

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v));
const intIn = (v, min, max) => {
  const n = num(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};
const round2 = (n) => Math.round(n * 100) / 100;
const phoneOk = (p) => /^\+?\d{9,15}$/.test(p);
const normPhone = (p) => str(p, 20).replace(/[\s\-()]/g, '');
const timeOk = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const pad = (n) => String(n).padStart(2, '0');
const fromMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

// "الآن" بتوقيت الرياض ممثلاً كحقول UTC
const nowRiyadh = () => new Date(Date.now() + TZ_OFFSET_MS);
const dateStr = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

function genSlots(f) {
  const out = [];
  const end = toMin(f.slot_end);
  for (let s = toMin(f.slot_start); s + SLOT_HOURS * 60 <= end; s += SLOT_HOURS * 60) {
    out.push({ start: s, value: `${fromMin(s)}-${fromMin(s + SLOT_HOURS * 60)}` });
  }
  return out;
}

const ACTIVE_STATUSES = "('new','accepted','preparing','ready','on_the_way','delivered')";
function usedCapacity(familyId, date) {
  return db.prepare(`SELECT COUNT(*) c FROM orders WHERE family_id=? AND scheduled_date=? AND status IN ${ACTIVE_STATUSES}`).get(familyId, date).c;
}

// أيام الحجز المتاحة لأسرة (14 يوم قادمة) بناءً على ساعات التجهيز المطلوبة
function buildAvailability(f, leadHours) {
  const lead = Math.max(leadHours, f.min_lead_hours);
  const earliestMs = Date.now() + TZ_OFFSET_MS + lead * 3600 * 1000;
  const days = new Set(f.working_days.split(',').filter(Boolean).map(Number));
  const slots = genSlots(f);
  const today = nowRiyadh();
  const out = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    const ds = dateStr(d);
    const working = days.has(d.getUTCDay());
    const remaining = Math.max(0, f.daily_capacity - usedCapacity(f.id, ds));
    const daySlots = slots.map((s) => {
      const slotMs = d.getTime() + s.start * 60000;
      return { value: s.value, ok: working && remaining > 0 && slotMs >= earliestMs };
    });
    out.push({ date: ds, weekday: d.getUTCDay(), working, remaining, full: working && remaining === 0, slots: daySlots });
  }
  return out;
}

function publicFamily(f, extra = {}) {
  return {
    id: f.id, name: f.name, category: f.category, category_label: CATEGORIES[f.category]?.label,
    city: f.city, bio: f.bio, emoji: f.emoji, color: f.color,
    allows_pickup: !!f.allows_pickup, allows_delivery: !!f.allows_delivery, delivery_fee: f.delivery_fee,
    is_open: !!f.is_open, verified: !!f.verified, logo_v: f.logo_v, cover_v: f.cover_v, min_lead_hours: f.min_lead_hours, working_days: f.working_days,
    slot_start: f.slot_start, slot_end: f.slot_end, ...extra,
  };
}

function ratingOf(familyId) {
  const r = db.prepare('SELECT COUNT(*) n, AVG(rating) a FROM reviews WHERE family_id=?').get(familyId);
  return { rating_count: r.n, rating_avg: r.n ? Math.round(r.a * 10) / 10 : null };
}

function orderWithItems(o) {
  const items = db.prepare('SELECT product_id, name, price, qty, note FROM order_items WHERE order_id=?').all(o.id).map((i) => ({ ...i, name: i.note ? `${i.name} — ملاحظة: ${i.note}` : i.name }));
  const driver = o.driver_id ? db.prepare('SELECT id,name,phone,vehicle FROM drivers WHERE id=?').get(o.driver_id) : null;
  return { ...o, items, driver };
}

// ---------------- الجلسات ----------------
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// أسماء الكوكيز ومدة الجلسة (بالساعات) لكل دور: أسرة / مندوب / أدمن
const COOKIE = { family: 'sid', driver: 'dsid', admin: 'asid' };
const TTL_H = { family: 720, driver: 720, admin: 12 };
function getSession(req, role) {
  const token = parseCookies(req)[COOKIE[role]];
  if (!token) return null;
  return db.prepare("SELECT ref_id FROM auth_sessions WHERE token=? AND role=? AND created_at > datetime('now', ?)").get(token, role, `-${TTL_H[role]} hours`) || null;
}
const getFamily = (req) => { const x = getSession(req, 'family'); return x ? db.prepare('SELECT * FROM families WHERE id=?').get(x.ref_id) || null : null; };
const getDriver = (req) => { const x = getSession(req, 'driver'); return x ? db.prepare('SELECT * FROM drivers WHERE id=?').get(x.ref_id) || null : null; };
const getAdmin = (req) => { // المالك (ref_id=0) أو موظف نشط
  const x = getSession(req, 'admin'); if (!x) return null;
  if (x.ref_id === 0) return { id: 0, name: 'المالك', role: 'owner' };
  return db.prepare('SELECT id,name,role FROM staff WHERE id=? AND active=1').get(x.ref_id) || null;
};
function startSession(req, res, role, refId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO auth_sessions (token, role, ref_id) VALUES (?,?,?)').run(token, role, refId);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE[role]}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL_H[role] * 3600}${secure}`);
}
function endSession(c, role) {
  const token = parseCookies(c.req)[COOKIE[role]];
  if (token) db.prepare('DELETE FROM auth_sessions WHERE token=?').run(token);
  c.res.setHeader('Set-Cookie', `${COOKIE[role]}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

// ---------------- تحديد المعدل (بسيط، في الذاكرة) ----------------
const hits = new Map();
function rateLimit(req, key, max, windowMs) {
  const ip = req.headers['x-forwarded-for']?.split(',').pop().trim() || req.socket.remoteAddress;
  const k = `${key}:${ip}`;
  const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw bad('محاولات كثيرة، حاول بعد قليل', 429);
  arr.push(now);
  hits.set(k, arr);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// ---------------- المسارات ----------------
const routes = [];
const route = (method, p, handler, opts = {}) =>
  routes.push({ method, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, auth: opts.auth || false });

route('GET', '/api/meta', () => ({ online_payments: onlineEnabled(), regions: REGIONS, categories: CATEGORIES, fee_percent: FEE_PERCENT, vehicles: VEHICLES, statuses: ORDER_STATUS }));

// --- حسابات الأسر ---
route('POST', '/api/auth/register', (c) => {
  rateLimit(c.req, 'register', 10, 3600e3);
  const b = c.body;
  const email = str(b.email, 120).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';
  const name = str(b.name, 60), city = str(b.city, 40), bio = str(b.bio, 500);
  const phone = normPhone(b.phone), category = str(b.category, 20);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('البريد الإلكتروني غير صحيح');
  if (password.length < 8) throw bad('كلمة المرور لازم تكون 8 خانات على الأقل');
  if (name.length < 2) throw bad('اكتب اسم الأسرة / المشروع');
  if (!CATEGORIES[category]) throw bad('اختر نوع النشاط');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (db.prepare('SELECT 1 FROM families WHERE email=?').get(email)) throw bad('هذا البريد مسجّل من قبل', 409);
  const colors = ['#b5541c', '#c2487a', '#d99a1e', '#6b4a8c', '#2f7d7a', '#3f7d3a'];
  const r = db.prepare(`INSERT INTO families (email,password_hash,name,category,city,bio,phone,emoji,color,approval)
    VALUES (?,?,?,?,?,?,?,?,?,'pending')`).run(email, hashPassword(password), name, category, city, bio, phone,
    CATEGORIES[category].emoji, colors[Math.floor(Math.random() * colors.length)]);
  startSession(c.req, c.res, 'family', r.lastInsertRowid);
  return { ok: true, id: Number(r.lastInsertRowid) };
});

route('POST', '/api/auth/login', (c) => {
  rateLimit(c.req, 'login', 15, 15 * 60e3);
  const email = str(c.body.email, 120).toLowerCase();
  const password = typeof c.body.password === 'string' ? c.body.password : '';
  const ph = normPhone(c.body.email);
  const f = db.prepare('SELECT * FROM families WHERE email=? OR phone=?').get(email, phoneOk(ph) ? ph : '#');
  if (!f || !verifyPassword(password, f.password_hash)) throw bad('الجوال/البريد أو كلمة المرور غير صحيحة', 401);
  startSession(c.req, c.res, 'family', f.id);
  return { ok: true };
});

route('POST', '/api/auth/logout', (c) => { endSession(c, 'family'); return { ok: true }; });

route('GET', '/api/me', (c) => {
  const f = getFamily(c.req);
  return f ? { family: { ...publicFamily(f), email: f.email, phone: f.phone, approval: f.approval, suspended: !!f.suspended } } : { family: null };
});

// --- تصفح الأسر ---
const SORTS = { new: 'id DESC', delivery: 'delivery_fee ASC, id', rating: '(SELECT COALESCE(AVG(rating),0) FROM reviews WHERE family_id=families.id) DESC, id' };
route('GET', '/api/families', (c) => {
  const { category, city, q } = c.query;
  const where = ["approval='approved' AND suspended=0"], args = [];
  if (category && CATEGORIES[category]) { where.push('category=?'); args.push(category); }
  if (city) { where.push('city=?'); args.push(city); }
  if (q) { where.push('(name LIKE ? OR bio LIKE ? OR id IN (SELECT family_id FROM products WHERE name LIKE ?))'); const l = `%${q.slice(0, 40)}%`; args.push(l, l, l); }
  const rows = db.prepare(`SELECT * FROM families WHERE ${where.join(' AND ')} ORDER BY is_open DESC, ${SORTS[c.query.sort] || 'id'}`).all(...args);
  const cities = db.prepare("SELECT DISTINCT city FROM families WHERE approval='approved' AND suspended=0 ORDER BY city").all().map((r) => r.city);
  return {
    cities,
    families: rows.map((f) => publicFamily(f, {
      ...ratingOf(f.id),
      cover: db.prepare('SELECT id,image_v FROM products WHERE family_id=? AND available=1 AND image_v>0 ORDER BY id LIMIT 1').get(f.id) || null,
      product_count: db.prepare('SELECT COUNT(*) c FROM products WHERE family_id=? AND available=1').get(f.id).c,
    })),
  };
});

route('GET', '/api/families/:id', (c) => {
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const products = db.prepare('SELECT id,name,description,price,old_price,options,emoji,prep_hours,image_v,stock,(SELECT ROUND(AVG(rating),1) FROM product_ratings WHERE product_id=products.id) rating_avg,(SELECT COUNT(*) FROM product_ratings WHERE product_id=products.id) rating_count FROM products WHERE family_id=? AND available=1 ORDER BY id').all(f.id).map((p) => ({ ...p, options: p.options ? JSON.parse(p.options) : null }));
  const reviews = db.prepare('SELECT customer_name,rating,comment,created_at FROM reviews WHERE family_id=? ORDER BY id DESC LIMIT 30').all(f.id);
  return { family: publicFamily(f, ratingOf(f.id)), products, reviews };
});

route('GET', '/api/families/:id/availability', (c) => {
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const hours = intIn(c.query.hours ?? 0, 0, 720) ?? 0;
  return { days: buildAvailability(f, hours) };
});

// --- الطلبات (الزبون بدون حساب) ---
route('POST', '/api/orders', async (c) => {
  rateLimit(c.req, 'order', 20, 3600e3);
  const b = c.body;
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(intIn(b.family_id, 1, 1e9) ?? 0);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  if (!f.is_open) throw bad('الأسرة لا تستقبل طلبات حالياً');

  const name = str(b.customer_name, 60), phone = normPhone(b.customer_phone);
  const address = str(b.customer_address, 300), notes = str(b.notes, 300);
  const method = str(b.method, 10);
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (method === 'pickup' && !f.allows_pickup) throw bad('الأسرة لا توفر الاستلام من المكان');
  if (method === 'delivery' && !f.allows_delivery) throw bad('الأسرة لا توفر التوصيل');
  if (method !== 'pickup' && method !== 'delivery') throw bad('اختر طريقة الاستلام');
  if (method === 'delivery' && address.length < 5) throw bad('اكتب عنوان التوصيل');

  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 30) throw bad('السلة فاضية');
  const lines = [], stockUse = new Map();
  let subtotal = 0, maxPrep = 0;
  for (const it of b.items) {
    const pid = intIn(it?.product_id, 1, 1e9), qty = intIn(it?.qty, 1, 50);
    if (!pid || !qty) throw bad('بيانات السلة غير صحيحة');
    const p = db.prepare('SELECT * FROM products WHERE id=? AND family_id=? AND available=1').get(pid, f.id);
    if (!p) throw bad('أحد المنتجات لم يعد متوفراً، حدّث السلة');
    // خيارات الصنف (الحجم والإضافات): السعر يُحسب هنا من السيرفر فقط
    const opts = p.options ? JSON.parse(p.options) : { sizes: [], addons: [] };
    let unit = p.price, label = p.name; const opt = {};
    if (opts.sizes?.length) { const si = intIn(it.size ?? 0, 0, opts.sizes.length - 1); if (si === null) throw bad('حجم غير صحيح'); unit += opts.sizes[si].extra; label += ` (${opts.sizes[si].name})`; opt.size = si; }
    const ads = [...new Set((Array.isArray(it.addons) ? it.addons : []).map(Number))];
    if (ads.some((i) => !Number.isInteger(i) || !opts.addons?.[i])) throw bad('إضافة غير صحيحة');
    if (ads.length) { unit += ads.reduce((t, i) => t + opts.addons[i].extra, 0); label += ' + ' + ads.map((i) => opts.addons[i].name).join('، '); opt.addons = ads; }
    const used = (stockUse.get(p.id) || 0) + qty; stockUse.set(p.id, used);
    if (p.stock !== null && used > p.stock) throw bad(p.stock === 0 ? `نفدت كمية «${p.name}»` : `المتبقي من «${p.name}» ${p.stock} فقط`);
    lines.push({ p, qty, unit: round2(unit), label, opt, note: str(it.note, 120) });
    subtotal += unit * qty; maxPrep = Math.max(maxPrep, p.prep_hours);
  }

  // التحقق من الجدولة
  const date = str(b.scheduled_date, 10), slot = str(b.slot, 11);
  const day = buildAvailability(f, maxPrep).find((d) => d.date === date);
  if (!day) throw bad('اختر تاريخ خلال الأسبوعين القادمين');
  if (!day.working) throw bad('الأسرة لا تعمل في هذا اليوم');
  if (day.remaining <= 0) throw bad('اكتملت طلبات هذا اليوم، اختر يوماً آخر');
  const s = day.slots.find((x) => x.value === slot);
  if (!s || !s.ok) throw bad('هذا الموعد غير متاح، اختر موعداً آخر');

  subtotal = round2(subtotal);
  const delivery_fee = method === 'delivery' ? f.delivery_fee : 0;
  const platform_fee = round2(subtotal * FEE_PERCENT / 100);
  let discount = 0, couponRow = null;
  if (b.coupon) { const cp = couponCheck(str(b.coupon, 30), f.id, subtotal, phone); discount = cp.discount; couponRow = cp.coupon; }
  const total = round2(subtotal + delivery_fee - discount);

  let code;
  for (let i = 0; i < 5; i++) {
    code = 'S' + crypto.randomInt(10000, 99999);
    if (!db.prepare('SELECT 1 FROM orders WHERE code=?').get(code)) break;
  }
  // طلب هدية: اسم وجوال المستلم ورسالة الإهداء
  let gift = null;
  if (b.gift) {
    if (method !== 'delivery') throw bad('الهدية تُرسل بالتوصيل فقط');
    const gt = str(b.gift_to, 60), gph = normPhone(b.gift_phone);
    if (gt.length < 2) throw bad('اكتب اسم مستلم الهدية');
    if (!phoneOk(gph)) throw bad('جوال مستلم الهدية غير صحيح');
    gift = { gt, gph, gm: str(b.gift_msg, 300) };
  }
  const online = b.pay_method === 'online';
  if (online && !onlineEnabled()) throw bad('الدفع الإلكتروني غير متاح حالياً');
  db.exec('BEGIN');
  try {
    const r = db.prepare(`INSERT INTO orders (code,family_id,customer_name,customer_phone,customer_address,method,subtotal,delivery_fee,platform_fee,total,scheduled_date,slot,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(code, f.id, name, phone, method === 'delivery' ? address : '', method, subtotal, delivery_fee, platform_fee, total, date, slot, notes);
    const ins = db.prepare('INSERT INTO order_items (order_id,product_id,name,price,qty,opt,note) VALUES (?,?,?,?,?,?,?)');
    for (const { p, qty, unit, label, opt, note } of lines) ins.run(r.lastInsertRowid, p.id, label, unit, qty, JSON.stringify(opt), note);
    db.prepare('INSERT INTO order_events (order_id,status) VALUES (?,?)').run(r.lastInsertRowid, 'new');
    const g = geoIn(b); if (g) db.prepare('UPDATE orders SET dest_lat=?,dest_lng=? WHERE id=?').run(g.lat, g.lng, r.lastInsertRowid);
    if (online) db.prepare("UPDATE orders SET payment_method='online', payment_status='pending' WHERE id=?").run(r.lastInsertRowid);
    if (couponRow) {
      db.prepare('UPDATE orders SET discount=?, coupon_code=? WHERE id=?').run(discount, couponRow.code, r.lastInsertRowid);
      if (!db.prepare('UPDATE coupons SET used=used+1 WHERE id=? AND (usage_limit IS NULL OR used<usage_limit)').run(couponRow.id).changes) throw bad('انتهت كمية هذا الكوبون');
    }
    if (gift) db.prepare('UPDATE orders SET gift_to=?,gift_phone=?,gift_msg=? WHERE id=?').run(gift.gt, gift.gph, gift.gm, r.lastInsertRowid);
    for (const { p, qty } of lines) if (p.stock !== null) { // خصم الكمية المتاحة (ذرّياً)
      if (!db.prepare('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?').run(qty, p.id, qty).changes) throw bad('نفدت الكمية، حدّث السلة');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  if (online) { // طلب بدفع إلكتروني: ننشئ فاتورة مسّر ونرجّع رابط الدفع
    const row = db.prepare('SELECT * FROM orders WHERE code=?').get(code);
    try { return { ok: true, code, total, scheduled_date: date, slot, family_name: f.name, pay_url: await startPayment(c.req, row) }; }
    catch (e) { console.error('تعذّر إنشاء فاتورة الدفع', e.message); cancelUnpaid(row, 'failed'); throw bad('تعذّر بدء الدفع الإلكتروني، حاول مرة أخرى أو اختر الدفع عند الاستلام', 502); }
  }
  return { ok: true, code, total, scheduled_date: date, slot, family_name: f.name };
});

route('GET', '/api/orders/track', async (c) => {
  rateLimit(c.req, 'track', 400, 15 * 60e3);
  const code = str(c.query.code, 12).toUpperCase(), phone = normPhone(c.query.phone);
  let o = db.prepare('SELECT * FROM orders WHERE code=? AND customer_phone=?').get(code, phone);
  if (!o) throw bad('ما لقينا طلب بهذا الرقم والجوال', 404);
  o = await syncPayment(o); // يتحقق من مسّر إن كان الدفع معلّقاً
  const f = db.prepare('SELECT name,phone,city,emoji,lat,lng FROM families WHERE id=?').get(o.family_id);
  const review = db.prepare('SELECT rating,comment FROM reviews WHERE order_id=?').get(o.id) || null;
  const { platform_fee, invoice_id, payment_id, pay_url, ...safe } = orderWithItems(o);
  // موقع المندوب الحي (يظهر فقط أثناء «في الطريق») + المسافة والوقت المتوقع منه
  const { lat, lng, ...fam } = f;
  const dest = o.dest_lat != null ? { lat: o.dest_lat, lng: o.dest_lng } : null, pickup = lat != null ? { lat, lng } : null;
  let eta = etaOf(o), live = null;
  if (o.status === 'on_the_way' && o.driver_id) {
    const dr = db.prepare("SELECT lat,lng,CAST(strftime('%s','now')-strftime('%s',loc_at) AS INTEGER) age FROM drivers WHERE id=? AND lat IS NOT NULL AND loc_at IS NOT NULL").get(o.driver_id);
    if (dr && dr.age < 600) {
      live = { lat: dr.lat, lng: dr.lng, age_s: dr.age, distance_m: dest ? Math.round(haversine(dr, dest)) : null };
      if (live.distance_m !== null) eta = Math.max(1, Math.ceil(live.distance_m / 400)); // ~24 كم/س داخل المدينة
    }
  }
  return { order: safe, family: fam, driver: safe.driver, review, timeline: buildTimeline(o), eta_minutes: eta, live, dest, pickup, payment: { method: o.payment_method, status: o.payment_status, url: o.payment_status === 'pending' ? o.pay_url : null }, status_label: ORDER_STATUS[o.status] };
});

route('POST', '/api/orders/review', (c) => {
  rateLimit(c.req, 'review', 20, 3600e3);
  const code = str(c.body.code, 12).toUpperCase(), phone = normPhone(c.body.phone);
  const rating = intIn(c.body.rating, 1, 5), comment = str(c.body.comment, 400);
  if (!rating) throw bad('اختر التقييم من 1 إلى 5');
  const o = db.prepare('SELECT * FROM orders WHERE code=? AND customer_phone=?').get(code, phone);
  if (!o) throw bad('الطلب غير موجود', 404);
  if (o.status !== 'delivered') throw bad('يمكن التقييم بعد تسليم الطلب');
  if (db.prepare('SELECT 1 FROM reviews WHERE order_id=?').get(o.id)) throw bad('سبق وقيّمت هذا الطلب', 409);
  db.prepare('INSERT INTO reviews (order_id,family_id,customer_name,rating,comment) VALUES (?,?,?,?,?)')
    .run(o.id, o.family_id, o.customer_name, rating, comment);
  for (const it of (Array.isArray(c.body.items) ? c.body.items.slice(0, 30) : [])) { // تقييم كل منتج على حدة (اختياري)
    const pr = intIn(it.rating, 1, 5), pid = intIn(it.product_id, 1, 1e9);
    if (pr && pid && db.prepare('SELECT 1 FROM order_items WHERE order_id=? AND product_id=?').get(o.id, pid)) db.prepare('INSERT OR IGNORE INTO product_ratings (order_id,product_id,rating) VALUES (?,?,?)').run(o.id, pid, pr);
  }
  return { ok: true };
});

// --- لوحة تحكم الأسرة ---
const NEXT = {
  new: ['accepted', 'rejected'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['delivered'],
};

route('GET', '/api/my/orders', (c) => {
  const status = str(c.query.status, 12);
  let rows;
  if (status === 'active') rows = db.prepare("SELECT * FROM orders WHERE family_id=? AND payment_status IN ('cod','paid','refunded','refunding','refund_failed') AND status IN ('new','accepted','preparing','ready') ORDER BY scheduled_date, slot, id").all(c.family.id);
  else if (status === 'done') rows = db.prepare("SELECT * FROM orders WHERE family_id=? AND payment_status IN ('cod','paid','refunded','refunding','refund_failed') AND status IN ('delivered','rejected','cancelled') ORDER BY id DESC LIMIT 100").all(c.family.id);
  else rows = db.prepare("SELECT * FROM orders WHERE family_id=? AND payment_status IN ('cod','paid','refunded','refunding','refund_failed') ORDER BY id DESC LIMIT 100").all(c.family.id);
  return { orders: rows.map(orderWithItems), next: NEXT };
}, { auth: true });

route('PATCH', '/api/my/orders/:id', (c) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  if (['pending', 'failed', 'expired'].includes(o.payment_status)) throw bad('الطلب بانتظار الدفع من العميل', 409);
  const status = str(c.body.status, 12);
  if (!(NEXT[o.status] || []).includes(status)) throw bad('لا يمكن تغيير الحالة إلى هذا الخيار');
  if (o.status === 'ready' && o.method === 'delivery' && o.driver_id) throw bad('الطلب مُسند لمندوب، هو من يحدّث حالته');
  setStatus(o, status);
  return { ok: true };
}, { auth: true });

route('GET', '/api/my/stats', (c) => {
  const id = c.family.id;
  const one = (sql) => db.prepare(sql).get(id);
  const s = one("SELECT COUNT(*) n FROM orders WHERE family_id=? AND payment_status IN ('cod','paid','refunded','refunding','refund_failed') AND status='new'").n;
  const done = one("SELECT COUNT(*) n, COALESCE(SUM(subtotal),0) sales, COALESCE(SUM(platform_fee),0) fees, COALESCE(SUM(delivery_fee),0) del FROM orders WHERE family_id=? AND status='delivered'");
  return {
    new_orders: s, delivered: done.n, sales: round2(done.sales), platform_fees: round2(done.fees),
    net: round2(done.sales - done.fees + done.del), fee_percent: FEE_PERCENT, ...ratingOf(id),
  };
}, { auth: true });

route('GET', '/api/my/profile', (c) => {
  const f = c.family;
  return { profile: { ...publicFamily(f), email: f.email, phone: f.phone, daily_capacity: f.daily_capacity } };
}, { auth: true });

route('PUT', '/api/my/profile', (c) => {
  const b = c.body, f = c.family;
  const name = str(b.name, 60), city = str(b.city, 40), bio = str(b.bio, 500), phone = normPhone(b.phone);
  const emoji = str(b.emoji, 8) || f.emoji;
  const days = Array.isArray(b.working_days) ? [...new Set(b.working_days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort() : null;
  const cap = intIn(b.daily_capacity, 1, 200), lead = intIn(b.min_lead_hours, 0, 168);
  const fee = num(b.delivery_fee);
  const ss = str(b.slot_start, 5), se = str(b.slot_end, 5);
  if (name.length < 2) throw bad('اكتب اسم الأسرة');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (!days || !days.length) throw bad('اختر يوم عمل واحد على الأقل');
  if (!cap) throw bad('الحد اليومي للطلبات بين 1 و200');
  if (lead === null) throw bad('أقل مدة تجهيز غير صحيحة');
  if (!Number.isFinite(fee) || fee < 0 || fee > 500) throw bad('رسوم التوصيل غير صحيحة');
  if (!timeOk(ss) || !timeOk(se) || toMin(se) - toMin(ss) < SLOT_HOURS * 60) throw bad(`وقت الدوام لازم يكون ${SLOT_HOURS} ساعات على الأقل`);
  const pickup = b.allows_pickup ? 1 : 0, delivery = b.allows_delivery ? 1 : 0;
  if (!pickup && !delivery) throw bad('فعّل الاستلام أو التوصيل على الأقل');
  db.prepare(`UPDATE families SET name=?,city=?,bio=?,phone=?,emoji=?,working_days=?,daily_capacity=?,min_lead_hours=?,
    delivery_fee=?,slot_start=?,slot_end=?,allows_pickup=?,allows_delivery=?,is_open=? WHERE id=?`)
    .run(name, city, bio, phone, emoji, days.join(','), cap, lead, round2(fee), ss, se, pickup, delivery, b.is_open ? 1 : 0, f.id);
  return { ok: true };
}, { auth: true });

// خيارات الصنف: أحجام وإضافات بأسعار زيادة (تُنظَّف وتُحفظ JSON)
function parseOptions(o) {
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { return null; } }
  if (!o || typeof o !== 'object') return null;
  const clean = (arr, max) => (Array.isArray(arr) ? arr : []).slice(0, max).map((x) => ({ name: str(x?.name, 30), extra: Math.max(0, Math.min(1000, round2(Number(x?.extra) || 0))) })).filter((x) => x.name);
  const sizes = clean(o.sizes, 6), addons = clean(o.addons, 10);
  return sizes.length || addons.length ? JSON.stringify({ sizes, addons }) : null;
}
function productInput(b) {
  const name = str(b.name, 80), description = str(b.description, 300), emoji = str(b.emoji, 8) || '🍽️';
  const price = num(b.price), prep = intIn(b.prep_hours, 0, 720);
  // الكمية المتاحة اليوم: فارغة = بدون حد، وإلا رقم من 0 إلى 1000
  const options = parseOptions(b.options), category = str(b.category, 20);
  const old_price = (b.old_price === '' || b.old_price == null) ? null : num(b.old_price);
  if (old_price !== null && !(old_price > price)) throw bad('السعر قبل الخصم لازم يكون أكبر من السعر الحالي');
  const stock = (b.stock === '' || b.stock == null) ? null : intIn(b.stock, 0, 1000);
  if (b.stock !== '' && b.stock != null && stock === null) throw bad('الكمية غير صحيحة');
  if (name.length < 2) throw bad('اكتب اسم المنتج');
  if (!Number.isFinite(price) || price <= 0 || price > 100000) throw bad('السعر غير صحيح');
  if (prep === null) throw bad('مدة التجهيز غير صحيحة (بالساعات)');
  return { name, description, emoji, price: round2(price), prep, available: b.available === false ? 0 : 1, stock, old_price, options, category };
}
route('GET', '/api/my/products', (c) => ({ products: db.prepare('SELECT * FROM products WHERE family_id=? ORDER BY id DESC').all(c.family.id) }), { auth: true });
route('POST', '/api/my/products', (c) => {
  const p = productInput(c.body);
  if (db.prepare('SELECT COUNT(*) c FROM products WHERE family_id=?').get(c.family.id).c >= 100) throw bad('وصلت للحد الأعلى للمنتجات');
  const r = db.prepare('INSERT INTO products (family_id,name,description,price,emoji,prep_hours,available,stock,old_price,options,category) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(c.family.id, p.name, p.description, p.price, p.emoji, p.prep, p.available, p.stock, p.old_price, p.options, p.category);
  return { ok: true, id: Number(r.lastInsertRowid) };
}, { auth: true });
route('PUT', '/api/my/products/:id', (c) => {
  const p = productInput(c.body);
  const r = db.prepare('UPDATE products SET name=?,description=?,price=?,emoji=?,prep_hours=?,available=?,stock=?,old_price=?,options=?,category=? WHERE id=? AND family_id=?')
    .run(p.name, p.description, p.price, p.emoji, p.prep, p.available, p.stock, p.old_price, p.options, p.category, c.params.id, c.family.id);
  if (!r.changes) throw bad('المنتج غير موجود', 404);
  return { ok: true };
}, { auth: true });
route('DELETE', '/api/my/products/:id', (c) => {
  // الطلبات القديمة تحتفظ باسم وسعر المنتج في order_items، فالحذف آمن
  const r = db.prepare('DELETE FROM products WHERE id=? AND family_id=?').run(c.params.id, c.family.id);
  if (!r.changes) throw bad('المنتج غير موجود', 404);
  return { ok: true };
}, { auth: true });

// ======================= أدوات الطلب والتتبع =======================
// تغيير حالة الطلب + تسجيلها في السجل (يُستخدم من الأسرة والمندوب والأدمن)
function setStatus(o, status) {
  const dead = ['rejected', 'cancelled'];
  if (dead.includes(status) && !dead.includes(o.status)) // إلغاء/رفض الطلب يرجّع الكمية المحدودة
    for (const it of db.prepare('SELECT product_id,qty FROM order_items WHERE order_id=?').all(o.id)) db.prepare('UPDATE products SET stock=stock+? WHERE id=? AND stock IS NOT NULL').run(it.qty, it.product_id);
  if (dead.includes(status) && !dead.includes(o.status)) refundIfPaid(o); // طلب مدفوع ملغي → استرداد تلقائي
  if (dead.includes(status) && !dead.includes(o.status) && o.coupon_code) db.prepare('UPDATE coupons SET used=MAX(0,used-1) WHERE code=?').run(o.coupon_code);
  db.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").run(status, o.id);
  db.prepare('INSERT INTO order_events (order_id,status) VALUES (?,?)').run(o.id, status);
  notifyOrder(o, status).catch(() => {}); // إشعار للجوال
}
// الوقت المتبقي التقريبي (بالدقائق) حسب مرحلة الطلب
const ETA_MIN = { new: 60, accepted: 50, preparing: 40, ready: 20, on_the_way: 10 };
function etaOf(o) {
  if (o.method === 'pickup' && o.status === 'ready') return 0;
  return ETA_MIN[o.status] ?? null;
}
// خطوات شريط التتبع: استلام ← تحضير ← جاهز ← في الطريق ← تم (الاستلام من المكان بدون "في الطريق")
function buildTimeline(o) {
  const flow = o.method === 'delivery' ? ['new', 'preparing', 'ready', 'on_the_way', 'delivered'] : ['new', 'preparing', 'ready', 'delivered'];
  const labels = { ...ORDER_STATUS, accepted: ORDER_STATUS.new, ...(o.method === 'pickup' ? { delivered: 'تم الاستلام' } : {}) };
  const ev = {};
  for (const e of db.prepare('SELECT status, created_at FROM order_events WHERE order_id=? ORDER BY id').all(o.id)) ev[e.status === 'accepted' ? 'new' : e.status] = ev[e.status === 'accepted' ? 'new' : e.status] || e.created_at;
  const cur = flow.indexOf(o.status === 'accepted' ? 'new' : o.status);
  const sub = { new: o.status === 'new' ? 'بانتظار تأكيد المتجر' : 'تم تأكيد طلبك من المتجر', preparing: 'الأسرة أو المتجر يجهز طلبك', ready: o.method === 'delivery' ? 'جاهز وبانتظار المندوب' : 'طلبك جاهز للاستلام', on_the_way: 'المندوب استلم الطلب', delivered: 'استمتع بطلبك 💚' };
  return flow.map((k, i) => ({ key: k, label: labels[k], sub: sub[k], at: ev[k] || null, done: cur >= 0 && (i < cur || o.status === 'delivered'), current: i === cur && o.status !== 'delivered' }));
}

// ======================= المناديب (Driver Portal) =======================
const publicDriver = (d) => ({ id: d.id, name: d.name, phone: d.phone, vehicle: d.vehicle, city: d.city, status: d.status, available: !!d.available });
function driverApproved(d) {
  if (d.status === 'pending') throw bad('حسابك قيد المراجعة من الإدارة', 403);
  if (d.status !== 'approved') throw bad('حسابك غير مفعّل، تواصل مع الإدارة', 403);
}
function driverOrderView(o, full) {
  const f = db.prepare('SELECT name,phone,city,lat,lng FROM families WHERE id=?').get(o.family_id);
  const base = { id: o.id, code: o.code, status: o.status, payment_status: o.payment_status, total: o.total, delivery_fee: o.delivery_fee, scheduled_date: o.scheduled_date, slot: o.slot, family: f };
  // بيانات العميل (الجوال والعنوان) لا تظهر إلا بعد قبول المندوب للطلب
  return full ? { ...base, customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address, notes: o.notes, dest_lat: o.dest_lat, dest_lng: o.dest_lng, gift_to: o.gift_to, gift_phone: o.gift_phone, gift_msg: o.gift_msg } : base;
}

route('POST', '/api/driver/register', (c) => {
  rateLimit(c.req, 'dreg', 10, 3600e3);
  const b = c.body;
  const name = str(b.name, 60), phone = normPhone(b.phone), vehicle = str(b.vehicle, 20), city = str(b.city, 40);
  const password = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (!VEHICLES.includes(vehicle)) throw bad('اختر نوع السيارة');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (password.length < 8) throw bad('كلمة المرور لازم تكون 8 خانات على الأقل');
  if (db.prepare('SELECT 1 FROM drivers WHERE phone=?').get(phone)) throw bad('هذا الجوال مسجّل من قبل', 409);
  const r = db.prepare('INSERT INTO drivers (name,phone,password_hash,vehicle,city) VALUES (?,?,?,?,?)').run(name, phone, hashPassword(password), vehicle, city);
  startSession(c.req, c.res, 'driver', r.lastInsertRowid);
  return { ok: true, status: 'pending' };
});
route('POST', '/api/driver/login', (c) => {
  rateLimit(c.req, 'dlogin', 15, 15 * 60e3);
  const phone = normPhone(c.body.phone), password = typeof c.body.password === 'string' ? c.body.password : '';
  const d = db.prepare('SELECT * FROM drivers WHERE phone=?').get(phone);
  if (!d || !verifyPassword(password, d.password_hash)) throw bad('الجوال أو كلمة المرور غير صحيحة', 401);
  if (d.status === 'blocked') throw bad('تم إيقاف حسابك، تواصل مع الإدارة', 403);
  startSession(c.req, c.res, 'driver', d.id);
  return { ok: true };
});
route('POST', '/api/driver/logout', (c) => { endSession(c, 'driver'); return { ok: true }; });
route('GET', '/api/driver/me', (c) => { const d = getDriver(c.req); return { driver: d ? publicDriver(d) : null }; });

// تفعيل / إيقاف حالة التوفر لاستقبال الطلبات
route('PATCH', '/api/driver/availability', (c) => {
  driverApproved(c.driver);
  db.prepare('UPDATE drivers SET available=? WHERE id=?').run(c.body.available ? 1 : 0, c.driver.id);
  return { ok: true, available: !!c.body.available };
}, { auth: 'driver' });

// الطلبات الجاهزة للاستلام في مدينة المندوب + طلباته الحالية
route('GET', '/api/driver/orders', (c) => {
  driverApproved(c.driver);
  const mine = db.prepare("SELECT * FROM orders WHERE driver_id=? AND status IN ('ready','on_the_way') ORDER BY id").all(c.driver.id);
  const open = c.driver.available ? db.prepare(`SELECT o.* FROM orders o JOIN families f ON f.id=o.family_id
    WHERE o.status='ready' AND o.method='delivery' AND o.driver_id IS NULL AND f.city=? ORDER BY o.id LIMIT 30`).all(c.driver.city) : [];
  const done = db.prepare("SELECT COUNT(*) n FROM orders WHERE driver_id=? AND status='delivered'").get(c.driver.id).n;
  const fees = db.prepare("SELECT COALESCE(SUM(delivery_fee),0) n FROM orders WHERE driver_id=? AND status='delivered'").get(c.driver.id).n;
  return { available_orders: open.map((o) => driverOrderView(o, false)), my_orders: mine.map((o) => driverOrderView(o, true)), delivered_count: done, delivered_fees: round2(fees) };
}, { auth: 'driver' });

// قبول التوصيل (الأسبق يفوز، ولا يمكن لمندوبين اثنين أخذ نفس الطلب)
route('POST', '/api/driver/orders/:id/accept', (c) => {
  driverApproved(c.driver);
  if (!c.driver.available) throw bad('فعّل حالة "متاح" أولاً');
  const active = db.prepare("SELECT COUNT(*) n FROM orders WHERE driver_id=? AND status IN ('ready','on_the_way')").get(c.driver.id).n;
  if (active >= 3) throw bad('عندك 3 طلبات نشطة، أكملها أولاً');
  const r = db.prepare("UPDATE orders SET driver_id=?, updated_at=datetime('now') WHERE id=? AND status='ready' AND method='delivery' AND driver_id IS NULL").run(c.driver.id, c.params.id);
  if (!r.changes) throw bad('الطلب لم يعد متاحاً', 409);
  return { ok: true };
}, { auth: 'driver' });

// تحديث التوصيل: on_the_way (استلمت الطلب وفي الطريق) ← delivered (تم التوصيل)
route('PATCH', '/api/driver/orders/:id', (c) => {
  driverApproved(c.driver);
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND driver_id=?').get(c.params.id, c.driver.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  const status = str(c.body.status, 12);
  const ok = (o.status === 'ready' && status === 'on_the_way') || (o.status === 'on_the_way' && status === 'delivered');
  if (!ok) throw bad('لا يمكن تغيير الحالة إلى هذا الخيار');
  setStatus(o, status);
  return { ok: true };
}, { auth: 'driver' });

// ======================= صور المنتجات =======================
// الصورة تصل من الجوال مضغوطة (data URL)، نتحقق من نوعها الحقيقي وحجمها ثم نحفظها
function saveImage(productId, dataUrl) {
  const m = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) throw bad('صيغة الصورة غير مدعومة (JPG أو PNG أو WebP)');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 300 * 1024) throw bad('الصورة كبيرة، الحد الأقصى 300 كيلوبايت');
  const hex = buf.subarray(0, 4).toString('hex');
  const mime = hex.startsWith('ffd8ff') ? 'image/jpeg' : hex === '89504e47' ? 'image/png'
    : (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') ? 'image/webp' : null;
  if (!mime) throw bad('الملف ليس صورة صحيحة');
  db.prepare('INSERT OR REPLACE INTO product_images (product_id,mime,data) VALUES (?,?,?)').run(productId, mime, buf.toString('base64'));
  db.prepare('UPDATE products SET image_v=image_v+1 WHERE id=?').run(productId);
}
function deleteImage(productId) {
  db.prepare('DELETE FROM product_images WHERE product_id=?').run(productId);
  db.prepare('UPDATE products SET image_v=0 WHERE id=?').run(productId);
}
route('PUT', '/api/my/products/:id/image', (c) => {
  rateLimit(c.req, 'img', 60, 3600e3);
  const p = db.prepare('SELECT id FROM products WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  saveImage(p.id, c.body.data); return { ok: true };
}, { auth: true });
route('DELETE', '/api/my/products/:id/image', (c) => {
  const p = db.prepare('SELECT id FROM products WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  deleteImage(p.id); return { ok: true };
}, { auth: true });
route('PUT', '/api/admin/products/:id/image', (c) => {
  const p = db.prepare('SELECT id FROM products WHERE id=?').get(c.params.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  saveImage(p.id, c.body.data); return { ok: true };
}, { auth: 'admin' });
route('DELETE', '/api/admin/products/:id/image', (c) => { deleteImage(+c.params.id); return { ok: true }; }, { auth: 'admin' });

// ======================= الموقع والتتبع على الخريطة =======================
function haversine(a, b) { // المسافة بالأمتار بين نقطتين
  const R = 6371000, r = (x) => (x * Math.PI) / 180, dLa = r(b.lat - a.lat), dLn = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function geoIn(b) { // يقبل إحداثيات رقمية صحيحة فقط
  if (typeof b.lat !== 'number' || typeof b.lng !== 'number' || Math.abs(b.lat) > 90 || Math.abs(b.lng) > 180) return null;
  return { lat: b.lat, lng: b.lng };
}
// المندوب يرسل موقعه كل ~5 ثوانٍ وهو يوصّل
route('POST', '/api/driver/location', (c) => {
  driverApproved(c.driver); rateLimit(c.req, 'loc', 2000, 3600e3);
  const g = geoIn(c.body); if (!g) throw bad('موقع غير صحيح');
  db.prepare("UPDATE drivers SET lat=?,lng=?,loc_at=datetime('now') WHERE id=?").run(g.lat, g.lng, c.driver.id);
  return { ok: true };
}, { auth: 'driver' });
// الأسرة تحدد موقع متجرها (نقطة الاستلام على الخريطة)
route('PUT', '/api/my/location', (c) => {
  const g = geoIn(c.body); if (!g) throw bad('موقع غير صحيح');
  db.prepare('UPDATE families SET lat=?,lng=? WHERE id=?').run(g.lat, g.lng, c.family.id);
  return { ok: true };
}, { auth: true });
// الأدمن: الخريطة الحية (المناديب النشطون + الطلبات الجارية)
route('GET', '/api/admin/live', () => ({
  drivers: db.prepare(`SELECT d.id,d.name,d.phone,d.available,d.lat,d.lng,(SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status IN ('ready','on_the_way')) active
    FROM drivers d WHERE d.status='approved' AND d.lat IS NOT NULL AND d.loc_at > datetime('now','-10 minutes')`).all(),
  orders: db.prepare(`SELECT o.id,o.code,o.status,o.dest_lat,o.dest_lng,o.driver_id,f.name family_name,f.lat fam_lat,f.lng fam_lng
    FROM orders o JOIN families f ON f.id=o.family_id WHERE o.status IN ('ready','on_the_way') AND (o.dest_lat IS NOT NULL OR f.lat IS NOT NULL)`).all(),
}), { auth: 'admin' });

// ======================= الدعم الفني (محادثة مباشرة) =======================
// العميل بدون حساب: يحصل على «توكن» سري يحفظه جواله ويفتح به محادثته فقط
const getThread = (t) => db.prepare('SELECT * FROM support_threads WHERE token=?').get(str(t, 64)) || (() => { throw bad('المحادثة غير موجودة', 404); })();
const addMsg = (tid, sender, body) => db.prepare('INSERT INTO support_messages (thread_id,sender,body) VALUES (?,?,?)').run(tid, sender, body);
route('POST', '/api/support/start', (c) => {
  rateLimit(c.req, 'supstart', 10, 3600e3);
  const b = c.body, name = str(b.name, 60), phone = normPhone(b.phone), msg = str(b.message, 1000);
  const kind = ['customer', 'family', 'driver'].includes(b.kind) ? b.kind : 'customer', code = str(b.order_code, 12).toUpperCase();
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (msg.length < 2) throw bad('اكتب رسالتك');
  const token = crypto.randomBytes(24).toString('hex');
  const r = db.prepare('INSERT INTO support_threads (token,kind,name,phone,order_code,unread_admin) VALUES (?,?,?,?,?,1)').run(token, kind, name, phone, code);
  addMsg(r.lastInsertRowid, 'user', msg);
  return { token };
});
route('GET', '/api/support/messages', (c) => {
  const t = getThread(c.query.t);
  db.prepare('UPDATE support_threads SET unread_user=0 WHERE id=?').run(t.id);
  return { status: t.status, messages: db.prepare('SELECT sender,body,created_at FROM support_messages WHERE thread_id=? ORDER BY id LIMIT 300').all(t.id) };
});
route('POST', '/api/support/send', (c) => {
  rateLimit(c.req, 'supsend', 80, 3600e3);
  const t = getThread(c.body.t), body = str(c.body.body, 1000);
  if (!body) throw bad('اكتب رسالتك');
  addMsg(t.id, 'user', body);
  db.prepare("UPDATE support_threads SET unread_admin=unread_admin+1, status='open', updated_at=datetime('now') WHERE id=?").run(t.id);
  return { ok: true };
});
route('GET', '/api/admin/support', () => ({
  threads: db.prepare(`SELECT t.id,t.kind,t.name,t.phone,t.order_code,t.status,t.unread_admin,t.updated_at,
    (SELECT body FROM support_messages WHERE thread_id=t.id ORDER BY id DESC LIMIT 1) last FROM support_threads t
    ORDER BY (t.status='open') DESC, t.unread_admin DESC, t.updated_at DESC LIMIT 100`).all(),
}), { auth: 'admin' });
route('GET', '/api/admin/support/:id', (c) => {
  const t = db.prepare('SELECT id,kind,name,phone,order_code,status FROM support_threads WHERE id=?').get(c.params.id);
  if (!t) throw bad('غير موجودة', 404);
  db.prepare('UPDATE support_threads SET unread_admin=0 WHERE id=?').run(t.id);
  return { thread: t, messages: db.prepare('SELECT sender,body,created_at FROM support_messages WHERE thread_id=? ORDER BY id LIMIT 300').all(t.id) };
}, { auth: 'admin' });
route('POST', '/api/admin/support/:id/reply', (c) => {
  const body = str(c.body.body, 1000); if (!body) throw bad('اكتب الرد');
  if (!db.prepare('SELECT 1 FROM support_threads WHERE id=?').get(c.params.id)) throw bad('غير موجودة', 404);
  addMsg(c.params.id, 'admin', body);
  db.prepare("UPDATE support_threads SET unread_user=unread_user+1, status='open', updated_at=datetime('now') WHERE id=?").run(c.params.id);
  return { ok: true };
}, { auth: 'admin' });
route('PATCH', '/api/admin/support/:id', (c) => {
  const st = str(c.body.status, 8); if (!['open', 'closed'].includes(st)) throw bad('حالة غير صحيحة');
  db.prepare('UPDATE support_threads SET status=? WHERE id=?').run(st, c.params.id); return { ok: true };
}, { auth: 'admin' });

// ======================= الدفع الإلكتروني (بوابة مسّر Moyasar) =======================
// Apple Pay و mada و STC Pay والبطاقات تتم كلها في صفحة الدفع المستضافة عند مسّر،
// فلا تمر بيانات البطاقة على موقعنا أبداً، ونتحقق من حالة الدفع من السيرفر مباشرة (لا نثق بالمتصفح)
const MOY = { key: process.env.MOYASAR_SECRET_KEY || '', base: (process.env.MOYASAR_API_BASE || 'https://api.moyasar.com/v1').replace(/\/$/, '') };
const onlineEnabled = () => !!MOY.key;
async function moy(method, p, body) {
  const r = await fetch(MOY.base + p, {
    method, signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Basic ' + Buffer.from(MOY.key + ':').toString('base64'), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`moyasar ${r.status} ${j.message || ''}`);
  return j;
}
const siteUrl = (req) => (process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`).replace(/\/$/, '');
const payToken = (code) => crypto.createHmac('sha256', MOY.key).update(code).digest('hex').slice(0, 24);
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const DEAD = ['rejected', 'cancelled'];
const getOrder = (id) => db.prepare('SELECT * FROM orders WHERE id=?').get(id);

// ينشئ فاتورة دفع عند مسّر ويرجّع رابط صفحة الدفع (المبلغ بالهللات ويؤخذ من السيرفر فقط)
async function startPayment(req, o) {
  const base = siteUrl(req), back = `${base}/pay/return?c=${o.code}`;
  const data = { amount: Math.round(o.total * 100), currency: 'SAR', description: `طلب سفرة ${o.code}`, success_url: back, back_url: back,
    callback_url: `${base}/api/pay/callback?c=${o.code}&t=${payToken(o.code)}`, metadata: { order_code: o.code } };
  let inv;
  try { inv = await moy('POST', '/invoices', { ...data, expired_at: new Date(Date.now() + 25 * 60e3).toISOString() }); }
  catch { inv = await moy('POST', '/invoices', data); } // احتياطاً لو رفضت البوابة صيغة تاريخ الانتهاء
  if (!inv.id || !inv.url) throw new Error('invoice response invalid');
  db.prepare('UPDATE orders SET invoice_id=?, pay_url=? WHERE id=?').run(inv.id, inv.url, o.id);
  return inv.url;
}
function cancelUnpaid(o, ps) {
  db.prepare('UPDATE orders SET payment_status=? WHERE id=?').run(ps, o.id);
  const cur = getOrder(o.id);
  if (!DEAD.includes(cur.status)) setStatus(cur, 'cancelled'); // يرجّع الكمية المحدودة أيضاً
}
// يقارن حالة الفاتورة الفعلية عند مسّر ويعتمد الدفع فقط إذا طابق المبلغ والعملة تماماً
async function syncPayment(o) {
  if (o.payment_method !== 'online' || !o.invoice_id || !['pending', 'expired', 'failed'].includes(o.payment_status)) return o;
  let inv; try { inv = await moy('GET', '/invoices/' + o.invoice_id); } catch { return o; }
  const pay = (inv.payments || []).find((p) => ['paid', 'captured'].includes(p.status));
  if (inv.status === 'paid' && pay && Number(inv.amount) === Math.round(o.total * 100) && inv.currency === 'SAR') {
    db.prepare("UPDATE orders SET payment_status='paid', payment_id=?, paid_at=datetime('now') WHERE id=?").run(pay.id, o.id);
    const fresh = getOrder(o.id);
    if (DEAD.includes(fresh.status)) refundIfPaid(fresh); // دفع متأخر لطلب ملغي → استرداد تلقائي
    return fresh;
  }
  if (o.payment_status === 'pending' && ['expired', 'canceled', 'voided'].includes(inv.status)) cancelUnpaid(o, 'expired');
  return getOrder(o.id);
}
// إلغاء/رفض طلب مدفوع → استرداد كامل تلقائي
function refundIfPaid(o) {
  if (o.payment_method !== 'online' || o.payment_status !== 'paid' || !o.payment_id) return;
  db.prepare("UPDATE orders SET payment_status='refunding' WHERE id=?").run(o.id);
  moy('POST', `/payments/${o.payment_id}/refund`, {})
    .then(() => db.prepare("UPDATE orders SET payment_status='refunded' WHERE id=?").run(o.id))
    .catch((e) => { console.error('فشل الاسترداد', o.code, e.message); db.prepare("UPDATE orders SET payment_status='refund_failed' WHERE id=?").run(o.id); });
}
// كل دقيقة: الطلبات الإلكترونية غير المدفوعة بعد 25 دقيقة تُلغى وتُحرَّر كميتها
export async function sweepPayments() {
  if (!onlineEnabled()) return;
  for (const o of db.prepare("SELECT * FROM orders WHERE payment_method='online' AND payment_status='pending' AND created_at < datetime('now','-25 minutes')").all()) {
    const fresh = await syncPayment(o);
    if (fresh.payment_status === 'pending') { cancelUnpaid(fresh, 'expired'); if (fresh.invoice_id) moy('PUT', `/invoices/${fresh.invoice_id}/cancel`).catch(() => {}); }
  }
}
setInterval(() => sweepPayments().catch(console.error), 60e3).unref();

// إشعار مسّر بعد الدفع (الرمز السري في الرابط + نعيد التحقق من مسّر نفسها)
const payCallback = async (c) => {
  rateLimit(c.req, 'paycb', 300, 3600e3);
  const code = str(c.query.c, 12).toUpperCase();
  if (!onlineEnabled() || !safeEq(str(c.query.t, 40), payToken(code))) throw bad('غير مصرّح', 403);
  const o = db.prepare('SELECT * FROM orders WHERE code=?').get(code);
  if (o) await syncPayment(o);
  return { ok: true };
};
route('POST', '/api/pay/callback', payCallback);
route('GET', '/api/pay/callback', payCallback);

// --- المالية: مستحقات الأسر عن الطلبات المدفوعة إلكترونياً والمسلَّمة ---
route('GET', '/api/admin/finance', () => ({
  rows: db.prepare(`SELECT f.id family_id, f.name,
      SUM(CASE WHEN o.payment_status='paid' THEN 1 ELSE 0 END) orders,
      SUM(CASE WHEN o.payment_status='paid' THEN o.subtotal ELSE 0 END) sales,
      SUM(CASE WHEN o.payment_status='paid' THEN o.platform_fee ELSE 0 END) fees,
      SUM(CASE WHEN o.payment_status='cod' THEN o.discount ELSE 0 END) credit
    FROM orders o JOIN families f ON f.id=o.family_id
    WHERE o.status='delivered' AND o.payout_at IS NULL AND (o.payment_status='paid' OR (o.payment_status='cod' AND o.discount>0))
    GROUP BY f.id ORDER BY sales DESC`).all().map((r) => ({ ...r, sales: round2(r.sales), fees: round2(r.fees), credit: round2(r.credit), due: round2(r.sales - r.fees + r.credit) })),
  pending_refunds: db.prepare("SELECT COUNT(*) n FROM orders WHERE payment_status='refund_failed'").get().n,
}), { auth: 'admin' });
route('POST', '/api/admin/finance/payout', (c) => {
  const fid = intIn(c.body.family_id, 1, 1e9); if (!fid) throw bad('أسرة غير صحيحة');
  const r = db.prepare("UPDATE orders SET payout_at=datetime('now') WHERE family_id=? AND status='delivered' AND payout_at IS NULL AND (payment_status='paid' OR (payment_status='cod' AND discount>0))").run(fid);
  return { ok: true, orders: r.changes };
}, { auth: 'admin' });
route('POST', '/api/admin/orders/:id/refund', (c) => {
  const o = getOrder(c.params.id); if (!o) throw bad('الطلب غير موجود', 404);
  if (!(o.payment_status === 'refund_failed' || (o.payment_status === 'paid' && DEAD.includes(o.status)))) throw bad('لا يوجد استرداد معلّق لهذا الطلب');
  db.prepare("UPDATE orders SET payment_status='paid' WHERE id=?").run(o.id);
  refundIfPaid(getOrder(o.id)); return { ok: true };
}, { auth: 'admin' });

// ======================= هوية المتجر: الشعار وصورة الغلاف =======================
function parseImageData(dataUrl, maxKB) {
  const m = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) throw bad('صيغة الصورة غير مدعومة (JPG أو PNG أو WebP)');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > maxKB * 1024) throw bad(`الصورة كبيرة، الحد الأقصى ${maxKB} كيلوبايت`);
  const hex = buf.subarray(0, 4).toString('hex');
  const mime = hex.startsWith('ffd8ff') ? 'image/jpeg' : hex === '89504e47' ? 'image/png'
    : (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') ? 'image/webp' : null;
  if (!mime) throw bad('الملف ليس صورة صحيحة');
  return { mime, b64: buf.toString('base64') };
}
route('PUT', '/api/my/images/:kind', (c) => {
  const kind = c.params.kind; if (!['logo', 'cover'].includes(kind)) throw bad('نوع غير صحيح', 404);
  rateLimit(c.req, 'fimg', 40, 3600e3);
  const im = parseImageData(c.body.data, kind === 'cover' ? 450 : 200);
  db.prepare('INSERT OR REPLACE INTO family_images (family_id,kind,mime,data) VALUES (?,?,?,?)').run(c.family.id, kind, im.mime, im.b64);
  db.prepare(`UPDATE families SET ${kind}_v=${kind}_v+1 WHERE id=?`).run(c.family.id);
  return { ok: true };
}, { auth: true });
route('DELETE', '/api/my/images/:kind', (c) => {
  const kind = c.params.kind; if (!['logo', 'cover'].includes(kind)) throw bad('نوع غير صحيح', 404);
  db.prepare('DELETE FROM family_images WHERE family_id=? AND kind=?').run(c.family.id, kind);
  db.prepare(`UPDATE families SET ${kind}_v=0 WHERE id=?`).run(c.family.id);
  return { ok: true };
}, { auth: true });

// ======================= أقسام الرئيسية والبحث والمفضلة =======================
const HOME_COLS = 'p.id,p.name,p.price,p.old_price,p.emoji,p.image_v,p.stock,f.id family_id,f.name family_name';
const BASE_FROM = "FROM products p JOIN families f ON f.id=p.family_id WHERE p.available=1 AND (p.stock IS NULL OR p.stock>0) AND f.approval='approved' AND f.suspended=0";
const famExtra = (f) => ({
  ...ratingOf(f.id),
  cover: db.prepare('SELECT id,image_v FROM products WHERE family_id=? AND available=1 AND image_v>0 ORDER BY id LIMIT 1').get(f.id) || null,
  product_count: db.prepare('SELECT COUNT(*) c FROM products WHERE family_id=? AND available=1').get(f.id).c,
});
// الأكثر طلباً (آخر 30 يوماً) · وصل حديثاً · عروض اليوم (منتج عليه سعر قبل الخصم)
route('GET', '/api/home', () => ({
  popular: db.prepare(`SELECT ${HOME_COLS}, COUNT(oi.id) n FROM products p JOIN families f ON f.id=p.family_id
    JOIN order_items oi ON oi.product_id=p.id JOIN orders o ON o.id=oi.order_id AND o.status NOT IN ('rejected','cancelled') AND o.created_at > datetime('now','-30 days')
    WHERE p.available=1 AND (p.stock IS NULL OR p.stock>0) AND f.approval='approved' AND f.suspended=0 AND f.is_open=1
    GROUP BY p.id ORDER BY n DESC, p.id DESC LIMIT 10`).all(),
  newest: db.prepare(`SELECT ${HOME_COLS} ${BASE_FROM} AND f.is_open=1 ORDER BY p.id DESC LIMIT 10`).all(),
  deals: db.prepare(`SELECT ${HOME_COLS} ${BASE_FROM} AND f.is_open=1 AND p.old_price IS NOT NULL AND p.old_price > p.price ORDER BY (p.old_price-p.price)/p.old_price DESC LIMIT 10`).all(),
  coupons: db.prepare('SELECT code,kind,value,min_order FROM coupons WHERE active=1 AND family_id IS NULL AND (ends_at IS NULL OR ends_at >= ?) AND (usage_limit IS NULL OR used<usage_limit) ORDER BY id DESC LIMIT 3').all(dateStr(nowRiyadh())),
}));
route('POST', '/api/waitlist', (c) => { // «أشعرني عند توفر أسر في مدينتي»
  rateLimit(c.req, 'wait', 20, 3600e3);
  const city = str(c.body.city, 40), phone = normPhone(c.body.phone);
  if (city.length < 2) throw bad('اختر مدينتك أولاً');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  db.prepare('INSERT OR IGNORE INTO city_waitlist (city,phone) VALUES (?,?)').run(city, phone); return { ok: true };
});
route('GET', '/api/search/products', (c) => {
  const q = str(c.query.q, 40); if (q.length < 2) return { products: [] };
  const l = `%${q}%`;
  return { products: db.prepare(`SELECT ${HOME_COLS} ${BASE_FROM} AND (p.name LIKE ? OR p.description LIKE ?) ORDER BY p.id DESC LIMIT 20`).all(l, l) };
});
route('GET', '/api/favorites', (c) => { // المفضلة محفوظة في الجوال، والسيرفر يرجّع بياناتها الحالية فقط
  const ids = (s) => String(s || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
  const fi = ids(c.query.f), pi = ids(c.query.p), ph = (a) => a.map(() => '?').join(',');
  return {
    families: fi.length ? db.prepare(`SELECT * FROM families WHERE id IN (${ph(fi)}) AND approval='approved' AND suspended=0`).all(...fi).map((f) => publicFamily(f, famExtra(f))) : [],
    products: pi.length ? db.prepare(`SELECT ${HOME_COLS} ${BASE_FROM} AND p.id IN (${ph(pi)})`).all(...pi) : [],
  };
});

// ======================= إعادة الطلب من طلب سابق =======================
route('GET', '/api/orders/reorder', (c) => {
  rateLimit(c.req, 'reorder', 60, 3600e3);
  const o = db.prepare('SELECT * FROM orders WHERE code=? AND customer_phone=?').get(str(c.query.code, 12).toUpperCase(), normPhone(c.query.phone));
  if (!o) throw bad('الطلب غير موجود', 404);
  const f = db.prepare("SELECT id,name FROM families WHERE id=? AND approval='approved' AND suspended=0").get(o.family_id);
  if (!f) throw bad('هذا المتجر غير متاح حالياً');
  const all = db.prepare('SELECT product_id,qty,opt,note FROM order_items WHERE order_id=?').all(o.id), items = [];
  for (const it of all) {
    const p = db.prepare('SELECT id,name,price,emoji,image_v,prep_hours,stock,options FROM products WHERE id=? AND family_id=? AND available=1').get(it.product_id, f.id);
    if (!p || (p.stock !== null && p.stock <= 0)) continue;
    const opts = p.options ? JSON.parse(p.options) : { sizes: [], addons: [] }, old = it.opt ? JSON.parse(it.opt) : {};
    let unit = p.price, label = p.name; const opt = {};
    if (opts.sizes?.length) { const si = opts.sizes[old.size] ? old.size : 0; unit += opts.sizes[si].extra; label += ` (${opts.sizes[si].name})`; opt.size = si; }
    const ads = (old.addons || []).filter((i) => opts.addons?.[i]);
    if (ads.length) { unit += ads.reduce((t, i) => t + opts.addons[i].extra, 0); label += ' + ' + ads.map((i) => opts.addons[i].name).join('، '); opt.addons = ads; }
    const note = it.note || '';
    items.push({ key: `${p.id}|${opt.size ?? ''}|${(opt.addons || []).join(',')}|${note}`, id: p.id, name: p.name, label, price: unit, emoji: p.emoji, image_v: p.image_v, prep: p.prep_hours, opt, note, qty: p.stock === null ? it.qty : Math.min(it.qty, p.stock) });
  }
  if (!items.length) throw bad('منتجات هذا الطلب غير متوفرة حالياً');
  return { family_id: f.id, family_name: f.name, items, skipped: all.length - items.length };
});

// ======================= الكوبونات ورموز الخصم =======================
// الخصم تتحمله المنصة: العميل يدفع أقل، والأسرة تستلم مستحقها كاملاً (يظهر تعويض الطلبات النقدية في «المالية»)
function couponCheck(code, familyId, subtotal, phone) {
  const cp = db.prepare('SELECT * FROM coupons WHERE code=? AND active=1').get(String(code).toUpperCase());
  const today = dateStr(nowRiyadh());
  if (!cp) throw bad('الكوبون غير صحيح');
  if (cp.starts_at && today < cp.starts_at) throw bad('الكوبون لم يبدأ بعد');
  if (cp.ends_at && today > cp.ends_at) throw bad('انتهت صلاحية الكوبون');
  if (cp.usage_limit != null && cp.used >= cp.usage_limit) throw bad('انتهت كمية هذا الكوبون');
  if (cp.family_id && cp.family_id !== familyId) throw bad('هذا الكوبون لا يخص هذا المتجر');
  if (subtotal < cp.min_order) throw bad(`الحد الأدنى للطلب لهذا الكوبون ${cp.min_order} ريال`);
  if (phone && db.prepare("SELECT 1 FROM orders WHERE coupon_code=? AND customer_phone=? AND status NOT IN ('rejected','cancelled') AND payment_status NOT IN ('failed','expired')").get(cp.code, phone)) throw bad('استخدمت هذا الكوبون من قبل');
  let d = cp.kind === 'percent' ? (subtotal * cp.value) / 100 : cp.value;
  if (cp.max_discount) d = Math.min(d, cp.max_discount);
  return { coupon: cp, discount: round2(Math.min(d, subtotal)) };
}
route('POST', '/api/coupons/check', (c) => {
  rateLimit(c.req, 'cpn', 60, 3600e3);
  const r = couponCheck(str(c.body.code, 30), intIn(c.body.family_id, 1, 1e9) ?? 0, Number(c.body.subtotal) || 0, normPhone(c.body.phone));
  return { ok: true, discount: r.discount, label: `تم تطبيق الخصم: ${r.discount} ريال` };
});
route('GET', '/api/admin/coupons', () => ({
  coupons: db.prepare('SELECT c.*, f.name family_name FROM coupons c LEFT JOIN families f ON f.id=c.family_id ORDER BY c.id DESC').all(),
  families: db.prepare("SELECT id,name FROM families WHERE approval='approved' ORDER BY name").all(),
}), { auth: 'admin' });
route('POST', '/api/admin/coupons', (c) => {
  const b = c.body, code = str(b.code, 20).toUpperCase(), kind = b.kind === 'fixed' ? 'fixed' : 'percent';
  const value = num(b.value), min = b.min_order === '' || b.min_order == null ? 0 : num(b.min_order);
  if (!/^[A-Z0-9]{3,20}$/.test(code)) throw bad('الرمز حروف إنجليزية وأرقام (3 إلى 20 خانة)');
  if (!(value > 0) || (kind === 'percent' && value > 100)) throw bad('قيمة الخصم غير صحيحة');
  if (!(min >= 0)) throw bad('الحد الأدنى غير صحيح');
  const mx = b.max_discount === '' || b.max_discount == null ? null : num(b.max_discount);
  const lim = b.usage_limit === '' || b.usage_limit == null ? null : intIn(b.usage_limit, 1, 1e6);
  const fam = b.family_id ? intIn(b.family_id, 1, 1e9) : null, ends = /^\d{4}-\d{2}-\d{2}$/.test(b.ends_at || '') ? b.ends_at : null;
  if (db.prepare('SELECT 1 FROM coupons WHERE code=?').get(code)) throw bad('هذا الرمز موجود من قبل', 409);
  db.prepare('INSERT INTO coupons (code,kind,value,min_order,max_discount,usage_limit,family_id,ends_at) VALUES (?,?,?,?,?,?,?,?)').run(code, kind, value, min, mx, lim, fam, ends);
  return { ok: true };
}, { auth: 'admin' });
route('PATCH', '/api/admin/coupons/:id', (c) => { db.prepare('UPDATE coupons SET active=? WHERE id=?').run(c.body.active ? 1 : 0, c.params.id); return { ok: true }; }, { auth: 'admin' });
route('DELETE', '/api/admin/coupons/:id', (c) => { db.prepare('DELETE FROM coupons WHERE id=?').run(c.params.id); return { ok: true }; }, { auth: 'admin' });

// ======================= إشعارات الجوال (Web Push) =======================
// تعمل على أندرويد وعلى الآيفون (iOS 16.4+) بعد «إضافة للشاشة الرئيسية». مفاتيحها تُولَّد وتُحفظ تلقائياً
let webpush = null, VAPID_PUB = '';
try { webpush = (await import('web-push')).default; } catch { console.warn('⚠️ حزمة web-push غير مثبتة: إشعارات الجوال معطّلة (ارفع package.json)'); }
if (webpush) {
  let keys = process.env.VAPID_PUBLIC_KEY ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY } : null;
  if (!keys) { const v = db.prepare("SELECT value FROM settings WHERE key='vapid'").get(); keys = v ? JSON.parse(v.value) : null; }
  if (!keys) { keys = webpush.generateVAPIDKeys(); db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('vapid',?)").run(JSON.stringify(keys)); }
  webpush.setVapidDetails('mailto:admin@sufra.sa', keys.publicKey, keys.privateKey); VAPID_PUB = keys.publicKey;
}
async function notifyOrder(o, status) {
  if (!webpush) return;
  const subs = db.prepare('SELECT * FROM push_subs WHERE order_code=?').all(o.code); if (!subs.length) return;
  const payload = JSON.stringify({ title: `طلب سفرة #${o.code}`, body: ORDER_STATUS[status] || status, url: `/#/track?code=${o.code}&phone=${o.customer_phone}` });
  for (const s of subs) {
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600 }); }
    catch (e) { if ([404, 410].includes(e.statusCode)) db.prepare('DELETE FROM push_subs WHERE id=?').run(s.id); }
  }
}
route('GET', '/api/push/key', () => { if (!VAPID_PUB) throw bad('الإشعارات غير مفعّلة على الخادم', 503); return { key: VAPID_PUB }; });
route('POST', '/api/push/subscribe', (c) => {
  rateLimit(c.req, 'pushsub', 30, 3600e3);
  const o = db.prepare('SELECT code FROM orders WHERE code=? AND customer_phone=?').get(str(c.body.code, 12).toUpperCase(), normPhone(c.body.phone));
  if (!o) throw bad('الطلب غير موجود', 404);
  const sub = c.body.sub || {}, ep = str(sub.endpoint, 600), p = str(sub.keys?.p256dh, 200), a = str(sub.keys?.auth, 100);
  if (!/^https:\/\//.test(ep) || !p || !a) throw bad('اشتراك غير صحيح');
  db.prepare('INSERT OR REPLACE INTO push_subs (order_code,endpoint,p256dh,auth) VALUES (?,?,?,?)').run(o.code, ep, p, a);
  return { ok: true };
});

// ======================= الموظفون والصلاحيات + سجل العمليات + التقارير =======================
// المالك (ADMIN_PASSWORD) يملك كل شيء. الموظف يدخل باسم مستخدم وكلمة مرور ويرى أقسامه فقط
const STAFF = {
  support: { full: ['/api/admin/support', '/api/admin/complaints'], read: ['/api/admin/orders', '/api/admin/customers', '/api/admin/stats'] },
  operations: { full: ['/api/admin/orders', '/api/admin/drivers', '/api/admin/live', '/api/admin/families', '/api/admin/products', '/api/admin/support', '/api/admin/complaints', '/api/admin/coupons'], read: ['/api/admin/stats', '/api/admin/customers', '/api/admin/reports'] },
  finance: { full: ['/api/admin/finance'], read: ['/api/admin/stats', '/api/admin/orders', '/api/admin/reports', '/api/admin/customers'] },
};
function staffCan(role, method, p) { const r = STAFF[role]; return !!r && (r.full.some((x) => p.startsWith(x)) || (method === 'GET' && r.read.some((x) => p.startsWith(x)))); }
function audit(admin, method, p, body) {
  try { db.prepare('INSERT INTO audit_log (actor,action,detail) VALUES (?,?,?)').run(admin.role === 'owner' ? 'المالك' : `${admin.name} (${admin.role})`, `${method} ${p}`, JSON.stringify(body, (k, v) => (k === 'password' || k === 'data' ? '***' : v)).slice(0, 300)); } catch { /* لا نعطّل العملية */ }
}
route('GET', '/api/admin/staff', () => ({ staff: db.prepare('SELECT id,name,username,role,active,created_at FROM staff ORDER BY id DESC').all() }), { auth: 'admin' });
route('POST', '/api/admin/staff', (c) => {
  const b = c.body, name = str(b.name, 60), username = str(b.username, 30).toLowerCase(), pw = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2) throw bad('اكتب اسم الموظف');
  if (!/^[a-z0-9_.]{3,30}$/.test(username)) throw bad('اسم المستخدم حروف إنجليزية وأرقام (3 إلى 30)');
  if (pw.length < 8) throw bad('كلمة المرور 8 خانات على الأقل');
  if (!STAFF[b.role]) throw bad('اختر الصلاحية');
  if (db.prepare('SELECT 1 FROM staff WHERE username=?').get(username)) throw bad('اسم المستخدم مستخدم من قبل', 409);
  db.prepare('INSERT INTO staff (name,username,password_hash,role) VALUES (?,?,?,?)').run(name, username, hashPassword(pw), b.role);
  return { ok: true };
}, { auth: 'admin' });
route('PATCH', '/api/admin/staff/:id', (c) => {
  const b = c.body; if (!db.prepare('SELECT 1 FROM staff WHERE id=?').get(c.params.id)) throw bad('غير موجود', 404);
  if (b.active !== undefined) { db.prepare('UPDATE staff SET active=? WHERE id=?').run(b.active ? 1 : 0, c.params.id); if (!b.active) db.prepare("DELETE FROM auth_sessions WHERE role='admin' AND ref_id=?").run(c.params.id); }
  if (b.role !== undefined) { if (!STAFF[b.role]) throw bad('صلاحية غير صحيحة'); db.prepare('UPDATE staff SET role=? WHERE id=?').run(b.role, c.params.id); }
  if (b.password !== undefined) { if (typeof b.password !== 'string' || b.password.length < 8) throw bad('كلمة المرور 8 خانات على الأقل'); db.prepare('UPDATE staff SET password_hash=? WHERE id=?').run(hashPassword(b.password), c.params.id); }
  return { ok: true };
}, { auth: 'admin' });
route('GET', '/api/admin/audit', () => ({ log: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all() }), { auth: 'admin' });
route('GET', '/api/admin/reports', () => ({
  top_families: db.prepare(`SELECT f.name, COUNT(*) orders, COALESCE(SUM(o.total),0) sales FROM orders o JOIN families f ON f.id=o.family_id
    WHERE o.status NOT IN ('rejected','cancelled') AND o.created_at > datetime('now','-30 days') GROUP BY f.id ORDER BY sales DESC LIMIT 10`).all(),
  top_products: db.prepare(`SELECT oi.name, SUM(oi.qty) qty, SUM(oi.qty*oi.price) sales FROM order_items oi JOIN orders o ON o.id=oi.order_id
    WHERE o.status NOT IN ('rejected','cancelled') AND o.created_at > datetime('now','-30 days') GROUP BY oi.product_id ORDER BY qty DESC LIMIT 10`).all(),
  waitlist: db.prepare('SELECT city, COUNT(*) n FROM city_waitlist GROUP BY city ORDER BY n DESC LIMIT 15').all(),
  coupons: db.prepare("SELECT COALESCE(SUM(discount),0) discount, COUNT(*) n FROM orders WHERE coupon_code IS NOT NULL AND status NOT IN ('rejected','cancelled')").get(),
}), { auth: 'admin' });

// ======================= واجهة «سفرة بيت»: الكتالوج وإدارة الأسر =======================
// كل المتاجر المعتمدة مع أصنافها في طلب واحد (يعتمد عليه الصفحة الرئيسية)
route('GET', '/api/catalog', () => ({
  families: db.prepare("SELECT * FROM families WHERE approval='approved' AND suspended=0 ORDER BY is_open DESC, id LIMIT 60").all().map((f) => ({
    id: f.id, name: f.name, owner: f.owner || '', category: f.category, category_label: CATEGORIES[f.category]?.label || '', city: f.city,
    is_open: !!f.is_open, delivery_fee: f.delivery_fee, allows_delivery: !!f.allows_delivery, allows_pickup: !!f.allows_pickup, min_lead_hours: f.min_lead_hours,
    ...ratingOf(f.id),
    products: db.prepare('SELECT id,name,description,price,category,prep_hours,stock,options FROM products WHERE family_id=? AND available=1 ORDER BY id').all(f.id).map((p) => ({ ...p, options: p.options ? JSON.parse(p.options) : null })),
  })),
}));
route('PATCH', '/api/my/open', (c) => { db.prepare('UPDATE families SET is_open=? WHERE id=?').run(c.body.is_open ? 1 : 0, c.family.id); return { ok: true }; }, { auth: true });
// الأدمن يضيف أسرة ويعطيها بيانات دخولها (جوال + كلمة مرور)
route('POST', '/api/admin/families', (c) => {
  const b = c.body, name = str(b.name, 60), owner = str(b.owner, 60), category = str(b.category, 20), city = str(b.city, 40), phone = normPhone(b.phone);
  const pw = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2) throw bad('اكتب اسم الأسرة');
  if (!CATEGORIES[category]) throw bad('اختر التصنيف');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (pw.length < 8) throw bad('كلمة المرور 8 خانات على الأقل');
  const email = `${phone}@sufra.local`;
  if (db.prepare('SELECT 1 FROM families WHERE email=? OR phone=?').get(email, phone)) throw bad('هذا الجوال مسجّل لأسرة أخرى', 409);
  const colors = ['#b5541c', '#c2487a', '#d99a1e', '#6b4a8c', '#2f7d7a', '#3f7d3a'];
  const r = db.prepare("INSERT INTO families (email,password_hash,name,category,city,bio,phone,emoji,color,approval,owner) VALUES (?,?,?,?,?,?,?,?,?,'approved',?)")
    .run(email, hashPassword(pw), name, category, city, '', phone, CATEGORIES[category].emoji, colors[Math.floor(Math.random() * colors.length)], owner);
  return { ok: true, id: Number(r.lastInsertRowid) };
}, { auth: 'admin' });

// ======================= «كميات محدودة اليوم» (تظهر في الرئيسية) =======================
route('GET', '/api/specials', () => ({
  items: db.prepare(`SELECT p.id,p.name,p.price,p.emoji,p.image_v,p.stock,f.id family_id,f.name family_name
    FROM products p JOIN families f ON f.id=p.family_id
    WHERE p.available=1 AND p.stock>0 AND f.approval='approved' AND f.suspended=0 AND f.is_open=1
    ORDER BY p.stock ASC, p.id DESC LIMIT 12`).all(),
}));

// ======================= الشكاوى والرسائل (للعملاء) =======================
route('POST', '/api/complaints', (c) => {
  rateLimit(c.req, 'complaint', 5, 3600e3);
  const name = str(c.body.name, 60), phone = normPhone(c.body.phone), code = str(c.body.order_code, 12).toUpperCase(), message = str(c.body.message, 800);
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (message.length < 5) throw bad('اكتب رسالتك');
  db.prepare('INSERT INTO complaints (name,phone,order_code,message) VALUES (?,?,?,?)').run(name, phone, code, message);
  return { ok: true };
});

// ======================= لوحة الإدارة (Super Admin) =======================
// كلمة المرور من متغير البيئة ADMIN_PASSWORD في Render، وبدونها تبقى اللوحة مقفلة
route('POST', '/api/admin/login', (c) => {
  rateLimit(c.req, 'admin', 5, 15 * 60e3);
  const uname = str(c.body.username, 40).toLowerCase();
  if (uname) { // دخول موظف
    const st = db.prepare('SELECT * FROM staff WHERE username=? AND active=1').get(uname);
    if (!st || !verifyPassword(typeof c.body.password === 'string' ? c.body.password : '', st.password_hash)) throw bad('بيانات الدخول غير صحيحة', 401);
    startSession(c.req, c.res, 'admin', st.id); return { ok: true, role: st.role };
  }
  const real = process.env.ADMIN_PASSWORD;
  if (!real || real.length < 10) throw bad('لوحة الإدارة مقفلة: اضبط ADMIN_PASSWORD (10 خانات على الأقل) في Render', 503);
  const given = typeof c.body.password === 'string' ? c.body.password : '';
  const h = (s) => crypto.createHash('sha256').update(s).digest();
  if (!crypto.timingSafeEqual(h(given), h(real))) throw bad('كلمة المرور غير صحيحة', 401);
  startSession(c.req, c.res, 'admin', 0);
  return { ok: true };
});
route('POST', '/api/admin/logout', (c) => { endSession(c, 'admin'); return { ok: true }; });
route('GET', '/api/admin/me', (c) => { const a = getAdmin(c.req); return { admin: !!a, role: a?.role, name: a?.name }; });

// --- إحصائيات فورية ---
route('GET', '/api/admin/stats', () => {
  const today = dateStr(nowRiyadh());
  const q = (sql, ...a) => db.prepare(sql).get(...a);
  const t = q(`SELECT COUNT(*) n,
    COALESCE(SUM(CASE WHEN status NOT IN ('rejected','cancelled') THEN total END),0) sales,
    COALESCE(SUM(CASE WHEN status='delivered' THEN platform_fee END),0) profit
    FROM orders WHERE date(created_at,'+3 hours')=?`, today);
  const all = q("SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status='delivered' THEN platform_fee END),0) profit, COALESCE(SUM(CASE WHEN status='delivered' THEN total END),0) sales FROM orders");
  return {
    orders_today: t.n, sales_today: round2(t.sales), profit_today: round2(t.profit),
    orders_total: all.n, sales_total: round2(all.sales), profit_total: round2(all.profit),
    active_orders: q("SELECT COUNT(*) n FROM orders WHERE status IN ('new','accepted','preparing','ready','on_the_way')").n,
    families_active: q("SELECT COUNT(*) n FROM families WHERE approval='approved' AND suspended=0").n,
    families_pending: q("SELECT COUNT(*) n FROM families WHERE approval='pending'").n,
    drivers_approved: q("SELECT COUNT(*) n FROM drivers WHERE status='approved'").n,
    drivers_available: q("SELECT COUNT(*) n FROM drivers WHERE status='approved' AND available=1").n,
    drivers_pending: q("SELECT COUNT(*) n FROM drivers WHERE status='pending'").n,
    customers: q('SELECT COUNT(DISTINCT customer_phone) n FROM orders').n,
    complaints_open: q("SELECT COUNT(*) n FROM complaints WHERE status='open'").n,
    online_paid_total: round2(q("SELECT COALESCE(SUM(total),0) n FROM orders WHERE payment_status='paid'").n),
    support_open: q('SELECT COUNT(*) n FROM support_threads WHERE unread_admin>0').n,
    daily: (() => { // طلبات آخر 7 أيام (بتوقيت الرياض)
      const rows = Object.fromEntries(db.prepare(`SELECT date(created_at,'+3 hours') d, COUNT(*) n FROM orders WHERE date(created_at,'+3 hours') >= date('now','+3 hours','-6 days') GROUP BY d`).all().map((x) => [x.d, x.n]));
      return Array.from({ length: 7 }, (_, i) => { const d = new Date(Date.now() + 3 * 3600e3 - (6 - i) * 864e5).toISOString().slice(0, 10); return { d: d.slice(5), n: rows[d] || 0 }; });
    })(),
  };
}, { auth: 'admin' });

// --- إدارة الطلبات: عرض / تعديل الحالة / إسناد مندوب / إلغاء ---
route('GET', '/api/admin/orders', (c) => {
  const st = str(c.query.status, 12), qs = str(c.query.q, 30);
  const where = ['1=1'], args = [];
  if (st === 'active') where.push("o.status IN ('new','accepted','preparing','ready','on_the_way')");
  else if (ORDER_STATUS[st]) { where.push('o.status=?'); args.push(st); }
  if (qs) { where.push('(o.code LIKE ? OR o.customer_name LIKE ? OR o.customer_phone LIKE ?)'); const l = `%${qs}%`; args.push(l, l, l); }
  const rows = db.prepare(`SELECT o.*, f.name family_name, f.city family_city FROM orders o JOIN families f ON f.id=o.family_id
    WHERE ${where.join(' AND ')} ORDER BY o.id DESC LIMIT 200`).all(...args);
  return { orders: rows.map(orderWithItems), statuses: ORDER_STATUS };
}, { auth: 'admin' });
route('PATCH', '/api/admin/orders/:id', (c) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(c.params.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  const b = c.body;
  if (b.driver_id !== undefined) {
    if (!b.driver_id) db.prepare('UPDATE orders SET driver_id=NULL WHERE id=?').run(o.id);
    else {
      const d = db.prepare("SELECT id FROM drivers WHERE id=? AND status='approved'").get(intIn(b.driver_id, 1, 1e9) ?? 0);
      if (!d) throw bad('المندوب غير موجود أو غير مفعّل');
      db.prepare('UPDATE orders SET driver_id=? WHERE id=?').run(d.id, o.id);
    }
  }
  if (b.status !== undefined) {
    const s = str(b.status, 12);
    if (!ORDER_STATUS[s]) throw bad('حالة غير صحيحة');
    if (s !== o.status) setStatus(o, s);
  }
  return { ok: true };
}, { auth: 'admin' });

// --- إدارة الأسر: قبول/رفض/إيقاف/فتح وإغلاق + الوجبات ---
route('GET', '/api/admin/families', () => ({
  families: db.prepare(`SELECT f.id,f.email,f.name,f.owner,f.category,f.city,f.phone,f.approval,f.suspended,f.is_open,f.verified,f.created_at,
    (SELECT COUNT(*) FROM orders WHERE family_id=f.id) orders_count FROM families f ORDER BY (f.approval='pending') DESC, f.id DESC`).all(),
}), { auth: 'admin' });
route('PATCH', '/api/admin/families/:id', (c) => {
  const f = db.prepare('SELECT id FROM families WHERE id=?').get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const sets = [], args = [], b = c.body;
  if (b.approval !== undefined) { if (!['pending', 'approved', 'rejected'].includes(b.approval)) throw bad('حالة غير صحيحة'); sets.push('approval=?'); args.push(b.approval); }
  if (b.suspended !== undefined) { sets.push('suspended=?'); args.push(b.suspended ? 1 : 0); }
  if (b.is_open !== undefined) { sets.push('is_open=?'); args.push(b.is_open ? 1 : 0); }
  if (b.verified !== undefined) { sets.push('verified=?'); args.push(b.verified ? 1 : 0); }
  if (!sets.length) throw bad('لا يوجد تغيير');
  db.prepare(`UPDATE families SET ${sets.join(',')} WHERE id=?`).run(...args, f.id);
  return { ok: true };
}, { auth: 'admin' });
route('GET', '/api/admin/families/:id/products', (c) => ({ products: db.prepare('SELECT * FROM products WHERE family_id=? ORDER BY id DESC').all(c.params.id) }), { auth: 'admin' });
route('POST', '/api/admin/families/:id/products', (c) => {
  if (!db.prepare('SELECT 1 FROM families WHERE id=?').get(c.params.id)) throw bad('الأسرة غير موجودة', 404);
  const p = productInput(c.body);
  const r = db.prepare('INSERT INTO products (family_id,name,description,price,emoji,prep_hours,available,stock,old_price,options,category) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(c.params.id, p.name, p.description, p.price, p.emoji, p.prep, p.available, p.stock, p.old_price, p.options, p.category);
  return { ok: true, id: Number(r.lastInsertRowid) };
}, { auth: 'admin' });
route('PUT', '/api/admin/products/:id', (c) => {
  const cur = db.prepare('SELECT * FROM products WHERE id=?').get(c.params.id);
  if (!cur) throw bad('الوجبة غير موجودة', 404);
  const p = productInput({ ...cur, ...c.body, available: c.body.available ?? !!cur.available });
  db.prepare('UPDATE products SET name=?,description=?,price=?,emoji=?,prep_hours=?,available=?,stock=?,old_price=?,options=?,category=? WHERE id=?').run(p.name, p.description, p.price, p.emoji, p.prep, p.available, p.stock, p.old_price, p.options, p.category, cur.id);
  return { ok: true };
}, { auth: 'admin' });
route('DELETE', '/api/admin/products/:id', (c) => {
  const r = db.prepare('DELETE FROM products WHERE id=?').run(c.params.id);
  if (!r.changes) throw bad('الوجبة غير موجودة', 404);
  return { ok: true };
}, { auth: 'admin' });

// --- إدارة المناديب: قبول/رفض/حظر/إلغاء الحظر + متابعة توصيلاتهم ---
route('GET', '/api/admin/drivers', () => ({
  drivers: db.prepare(`SELECT d.id,d.name,d.phone,d.vehicle,d.city,d.status,d.available,d.created_at,
    (SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status='delivered') delivered,
    (SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status IN ('ready','on_the_way')) active
    FROM drivers d ORDER BY (d.status='pending') DESC, d.id DESC`).all(),
}), { auth: 'admin' });
route('PATCH', '/api/admin/drivers/:id', (c) => {
  const d = db.prepare('SELECT id FROM drivers WHERE id=?').get(c.params.id);
  if (!d) throw bad('المندوب غير موجود', 404);
  const st = str(c.body.status, 10);
  if (!['pending', 'approved', 'rejected', 'blocked'].includes(st)) throw bad('حالة غير صحيحة');
  db.prepare('UPDATE drivers SET status=?, available=CASE WHEN ?=\'approved\' THEN available ELSE 0 END WHERE id=?').run(st, st, d.id);
  if (st === 'blocked') db.prepare("DELETE FROM auth_sessions WHERE role='driver' AND ref_id=?").run(d.id);
  return { ok: true };
}, { auth: 'admin' });

// --- العملاء (يُستخرجون من الطلبات) والشكاوى ---
route('GET', '/api/admin/customers', () => ({
  customers: db.prepare(`SELECT customer_phone phone, MAX(customer_name) name, COUNT(*) orders,
    COALESCE(SUM(CASE WHEN status='delivered' THEN total END),0) spent, MAX(created_at) last_order
    FROM orders GROUP BY customer_phone ORDER BY last_order DESC LIMIT 300`).all(),
}), { auth: 'admin' });
route('GET', '/api/admin/complaints', () => ({ complaints: db.prepare('SELECT * FROM complaints ORDER BY (status=\'open\') DESC, id DESC LIMIT 200').all() }), { auth: 'admin' });
route('PATCH', '/api/admin/complaints/:id', (c) => {
  const st = str(c.body.status, 10);
  if (!['open', 'resolved'].includes(st)) throw bad('حالة غير صحيحة');
  const r = db.prepare('UPDATE complaints SET status=? WHERE id=?').run(st, c.params.id);
  if (!r.changes) throw bad('غير موجود', 404);
  return { ok: true };
}, { auth: 'admin' });

// ---------------- الخادم ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (ch) => { size += ch.length; if (size > 1e6) { reject(bad('الطلب كبير جداً', 413)); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(bad('صيغة البيانات غير صحيحة')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('غير موجود'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

// ---------------- رؤوس الحماية (تُضاف لكل رد) ----------------
function secureHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');                       // يمنع تضمين الموقع في إطارات (Clickjacking)
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // السكربتات من موقعنا فقط، والخطوط من Google Fonts فقط
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://*.tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

export const server = http.createServer(async (req, res) => {
  secureHeaders(req, res);
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/pay/return' && req.method === 'GET') {
      rateLimit(req, 'payret', 120, 3600e3);
      const po = db.prepare('SELECT * FROM orders WHERE code=?').get(str(url.searchParams.get('c'), 12).toUpperCase());
      if (po) await syncPayment(po);
      res.writeHead(302, { Location: po ? `/#/track?code=${po.code}&phone=${po.customer_phone}` : '/' });
      return res.end();
    }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url.pathname);
    }
    // عرض صورة المنتج (ملف ثابت يُخزَّن في المتصفح لأن الرابط فيه رقم النسخة)
    const fim = req.method === 'GET' && url.pathname.match(/^\/api\/families\/(\d+)\/image\/(logo|cover)$/);
    if (fim) {
      const row = db.prepare('SELECT mime,data FROM family_images WHERE family_id=? AND kind=?').get(fim[1], fim[2]);
      if (!row) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': row.mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(Buffer.from(row.data, 'base64'));
    }
    const im = req.method === 'GET' && url.pathname.match(/^\/api\/products\/(\d+)\/image$/);
    if (im) {
      const row = db.prepare('SELECT mime,data FROM product_images WHERE product_id=?').get(im[1]);
      if (!row) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': row.mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(Buffer.from(row.data, 'base64'));
    }
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw bad('المسار غير موجود', 404);

    res.setHeader('Cache-Control', 'no-store');
    const mutating = req.method !== 'GET';
    const origin = req.headers.origin;
    if (mutating && origin && new URL(origin).host !== req.headers.host) throw bad('طلب مرفوض', 403);
    if (mutating && !(req.headers['content-type'] || '').includes('application/json')) throw bad('نوع المحتوى غير مدعوم', 415);
    const body = mutating ? await readBody(req) : {};
    const family = getFamily(req);
    const driver = r.auth === 'driver' ? getDriver(req) : null;
    const admin = r.auth === 'admin' ? getAdmin(req) : null;
    if (r.auth === true && !family) throw bad('سجّل دخولك أولاً', 401);
    if (r.auth === 'driver' && !driver) throw bad('سجّل دخولك كمندوب أولاً', 401);
    if (r.auth === 'admin' && !admin) throw bad('غير مصرّح', 401);
    if (r.auth === 'admin' && admin.role !== 'owner' && !staffCan(admin.role, req.method, url.pathname)) throw bad('لا تملك صلاحية لهذا القسم', 403);

    const params = url.pathname.match(r.re).groups || {};
    const result = await r.handler({ req, res, params, query: Object.fromEntries(url.searchParams), body, family, driver, admin });
    if (r.auth === 'admin' && req.method !== 'GET') audit(admin, req.method, url.pathname, body); // سجل العمليات
    send(res, 200, result);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'صار خطأ في الخادم' });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`سفرة تعمل على http://localhost:${PORT}`));
}
