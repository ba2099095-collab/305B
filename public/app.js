"use strict";
/* سفرة بيت — الواجهة (نفس التصميم). كل البيانات من الخادم الحقيقي: قاعدة بيانات + تسجيل دخول لكل دور. */
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const money = (n) => `${Number(n || 0).toFixed(Number(n) % 1 ? 2 : 0)} ريال`;

// تصنيفات الواجهة ↔ مفاتيح الخادم
const CAT_KEY = { "شعبي": "popular", "حلويات": "desserts", "معجنات": "pastry", "مشاوي": "grills" };
const CAT_MATCH = { "شعبي": ["popular", "food"], "حلويات": ["desserts", "sweets"], "معجنات": ["pastry", "sweets"], "مشاوي": ["grills"] };
const STATUS = { new: "قيد المراجعة", accepted: "تم قبول الطلب", preparing: "جاري التجهيز", ready: "جاهز للاستلام", on_the_way: "خرج للتوصيل", delivered: "تم التوصيل", rejected: "مرفوض", cancelled: "ملغي" };
const FLOW = ["new", "accepted", "preparing", "ready", "delivered"];
const PAYLBL = { cod: "دفع عند الاستلام", online: "دفع إلكتروني" };

const S = {
  role: "customer", meta: { online_payments: false }, stores: [],
  cart: load("sufra_cart2", { family_id: null, items: [] }),
  orderRefs: load("sufra_orders2", []), ticketRefs: load("sufra_tickets2", []),
  orders: [], tickets: [],
  m: { fam: null, products: [], orders: [] }, d: { me: null, avail: [], mine: [], done: 0, fees: 0 },
  a: { ok: false, stats: null, families: [], drivers: [], tickets: [], orders: [] },
};

async function api(path, method = "GET", body) {
  const write = method !== "GET"; // الخادم يشترط JSON في كل طلب غير القراءة
  const r = await fetch(path, { method, credentials: "same-origin", headers: write ? { "Content-Type": "application/json" } : {}, body: write ? JSON.stringify(body || {}) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || "حدث خطأ، حاول مرة أخرى"); e.status = r.status; throw e; }
  return j;
}
function showToast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(showToast.t); showToast.t = setTimeout(() => t.classList.remove("show"), 2800);
}
const fail = (e) => showToast(e.message || "حدث خطأ");
function statusBadge(st, label) {
  const l = label || STATUS[st] || st;
  if (["delivered", "closed"].includes(st)) return `<span class="badge badge-open">${esc(l)}</span>`;
  if (["on_the_way", "ready"].includes(st)) return `<span class="badge badge-info">${esc(l)}</span>`;
  if (["rejected", "cancelled"].includes(st)) return `<span class="badge badge-closed">${esc(l)}</span>`;
  return `<span class="badge badge-warn">${esc(l)}</span>`;
}
const lockedCard = (role, text) => `<div class="card"><p class="muted">${text}</p><button class="btn btn-primary" data-act="login" data-r="${role}">تسجيل الدخول</button></div>`;

/* ===================== التبويبات والأدراج ===================== */
document.querySelectorAll(".tab-btn").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  btn.classList.add("active"); $("view-" + btn.dataset.role).classList.add("active");
  S.role = btn.dataset.role; refreshRole(true);
}));
document.querySelectorAll(".subtab-btn").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".subtab-btn").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".csub").forEach((v) => v.classList.remove("active"));
  btn.classList.add("active"); $("csub-" + btn.dataset.csub).classList.add("active");
}));
const cartDrawer = $("cartDrawer"), backdrop = $("backdrop");
$("cartToggleBtn").addEventListener("click", () => { cartDrawer.classList.add("open"); backdrop.classList.add("open"); });
const closeCart = () => { cartDrawer.classList.remove("open"); backdrop.classList.remove("open"); };
$("closeCartBtn").addEventListener("click", closeCart); backdrop.addEventListener("click", closeCart);
$("closeInvoiceBtn").addEventListener("click", () => $("invoiceModal").classList.remove("open"));
$("closeAuthBtn").addEventListener("click", () => $("authModal").classList.remove("open"));
$("searchInput").addEventListener("input", renderCustomerStores);
$("categoryFilter").addEventListener("change", renderCustomerStores);

/* ===================== العميل: المتاجر والسلة والطلب ===================== */
async function loadStores() { S.stores = (await api("/api/catalog")).families; renderCustomerStores(); renderCart(); }
function renderCustomerStores() {
  const q = $("searchInput").value.trim().toLowerCase(), cat = $("categoryFilter").value;
  const list = S.stores.filter((st) => (cat === "all" || (CAT_MATCH[cat] || []).includes(st.category)) && (!q || st.name.toLowerCase().includes(q) || st.products.some((p) => p.name.toLowerCase().includes(q))));
  $("storesGrid").innerHTML = !list.length ? `<div class="card"><p class="muted">لا توجد نتائج مطابقة.</p></div>` : list.map((st) => `
    <div class="card">
      <div class="row-top"><h3 style="margin:0;">${esc(st.name)}</h3><span class="badge ${st.is_open ? "badge-open" : "badge-closed"}">${st.is_open ? "مفتوح" : "مغلق"}</span></div>
      <p class="muted" style="margin:4px 0 12px;">${esc(st.category_label)} • ${esc(st.city)}${st.rating_count ? ` • ★ ${esc(st.rating_avg)}` : ""}</p>
      <div class="stack">${st.products.map((p) => `
        <div class="product-row">
          <div class="row-top"><strong>${esc(p.name)}</strong><span><strong>${money(p.price)}</strong></span></div>
          <div class="muted">${esc(p.description)}${p.stock != null ? ` • المتبقي ${p.stock}` : ""}</div>
          <div class="row-actions"><button class="btn btn-primary btn-sm" ${st.is_open && p.stock !== 0 ? "" : "disabled"} data-act="add" data-s="${st.id}" data-p="${p.id}">${!st.is_open ? "المتجر مغلق" : p.stock === 0 ? "نفدت الكمية" : "إضافة للسلة"}</button></div>
        </div>`).join("") || `<p class="muted">لا توجد أصناف بعد.</p>`}</div>
    </div>`).join("");
}
function addToCart(sid, pid) {
  const st = S.stores.find((s) => s.id === sid); if (!st || !st.is_open) return showToast("المتجر مغلق حالياً");
  const p = st.products.find((x) => x.id === pid); if (!p) return;
  if (S.cart.items.length && S.cart.family_id !== sid) { if (!confirm("السلة تحتوي على أصناف من متجر آخر. هل تريد تفريغها؟")) return; S.cart = { family_id: null, items: [] }; }
  S.cart.family_id = sid;
  const ex = S.cart.items.find((i) => i.id === pid);
  if (ex) ex.qty = Math.min(50, ex.qty + 1); else S.cart.items.push({ id: pid, name: p.name, price: p.price, prep: p.prep_hours, qty: 1 });
  save("sufra_cart2", S.cart); renderCart(); showToast("تمت إضافة الصنف للسلة");
}
function changeQty(pid, d) {
  const i = S.cart.items.find((x) => x.id === pid); if (!i) return;
  i.qty += d; if (i.qty <= 0) S.cart.items = S.cart.items.filter((x) => x.id !== pid);
  if (!S.cart.items.length) S.cart.family_id = null;
  save("sufra_cart2", S.cart); renderCart();
}
function renderCart() {
  const st = S.stores.find((s) => s.id === S.cart.family_id), count = S.cart.items.reduce((a, i) => a + i.qty, 0), sub = S.cart.items.reduce((a, i) => a + i.price * i.qty, 0);
  const fee = st && st.allows_delivery ? st.delivery_fee : 0;
  $("cartCount").textContent = count;
  $("cartTotal").textContent = count ? `${money(sub + fee)}${fee ? ` (شامل التوصيل ${money(fee)})` : ""}` : "0 ريال";
  $("cartItems").innerHTML = !count ? `<p class="muted">السلة فارغة حالياً.</p>` : S.cart.items.map((i) => `
    <div class="product-row">
      <div class="row-top"><strong>${esc(i.name)}</strong><span>${money(i.price * i.qty)}</span></div>
      <div class="muted">${esc(st ? st.name : "")}</div>
      <div class="row-actions"><button class="btn btn-outline btn-sm" data-act="qty" data-p="${i.id}" data-d="-1">-</button><span>${i.qty}</span><button class="btn btn-outline btn-sm" data-act="qty" data-p="${i.id}" data-d="1">+</button></div>
    </div>`).join("");
}
$("checkoutForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector("button[type=submit]"); if (!S.cart.items.length) return showToast("أضف أصنافاً للسلة أولاً");
  const st = S.stores.find((s) => s.id === S.cart.family_id); if (!st) return showToast("هذا المتجر لم يعد متاحاً");
  const name = $("custName").value.trim(), phone = $("custPhone").value.trim(), address = $("custAddress").value.trim();
  btn.disabled = true;
  try {
    // نختار أقرب موعد متاح تلقائياً حسب ساعات التجهيز وأوقات دوام الأسرة
    const hours = Math.max(0, ...S.cart.items.map((i) => i.prep || 0));
    const av = await api(`/api/families/${st.id}/availability?hours=${hours}`);
    const day = av.days.find((d) => d.slots.some((s) => s.ok));
    if (!day) throw new Error("لا توجد مواعيد متاحة حالياً لهذا المتجر، جرّب لاحقاً");
    const online = $("custPayment").value !== "دفع عند الاستلام";
    const r = await api("/api/orders", "POST", {
      family_id: st.id, customer_name: name, customer_phone: phone, customer_address: address,
      method: st.allows_delivery ? "delivery" : "pickup", scheduled_date: day.date, slot: day.slots.find((s) => s.ok).value,
      pay_method: online ? "online" : "cod", items: S.cart.items.map((i) => ({ product_id: i.id, qty: i.qty, size: 0 })),
    });
    save("sufra_cust2", { name, phone, address });
    S.orderRefs.unshift({ code: r.code, phone }); save("sufra_orders2", S.orderRefs);
    S.cart = { family_id: null, items: [] }; save("sufra_cart2", S.cart); e.target.reset(); closeCart(); renderCart();
    if (r.pay_url) { showToast("جاري تحويلك لصفحة الدفع الآمنة..."); location.href = r.pay_url; return; }
    showToast("تم إرسال طلبك: " + r.code); await loadCustomerOrders();
  } catch (err) { fail(err); } finally { btn.disabled = false; }
});
const cust = load("sufra_cust2", {}); if (cust.name) { $("custName").value = cust.name; $("custPhone").value = cust.phone; $("custAddress").value = cust.address || ""; }

async function loadCustomerOrders() {
  const rs = await Promise.allSettled(S.orderRefs.map((r) => api(`/api/orders/track?code=${enc(r.code)}&phone=${enc(r.phone)}`)));
  S.orders = rs.filter((x) => x.status === "fulfilled").map((x) => x.value); renderCustomerOrders();
}
function renderCustomerOrders() {
  $("customerOrdersList").innerHTML = !S.orders.length ? `<div class="card"><p class="muted">لا توجد طلبات حتى الآن.</p></div>` : S.orders.map((d) => {
    const o = d.order, steps = d.timeline.map((s) => `${s.done ? "✅" : s.current ? "🟡" : "⚪"} ${esc(s.label)}`).join(" ← ");
    return `<div class="card">
      <div class="row-top"><strong>طلب #${esc(o.code)} — ${esc(d.family.name)}</strong>${statusBadge(o.status)}</div>
      <p class="muted" style="margin:6px 0;">التاريخ: ${esc(o.created_at)} • الإجمالي: <strong>${money(o.total)}</strong> • ${PAYLBL[d.payment.method] || ""}</p>
      <p class="muted" style="margin:0;">${o.method === "delivery" ? "العنوان: " + esc(o.customer_address) : "استلام من الأسرة"} • الموعد: ${esc(o.scheduled_date)} ${esc(o.slot)}</p>
      <p class="muted" style="margin:6px 0;">${steps}</p>
      ${d.eta_minutes ? `<p class="muted" style="margin:0;">الوقت المتوقع للوصول: ${d.eta_minutes} دقيقة تقريباً</p>` : ""}
      ${d.driver ? `<p class="muted" style="margin:0;">المندوب: ${esc(d.driver.name)} (${esc(d.driver.phone)})</p>` : ""}
      <div class="row-actions">
        <button class="btn btn-outline btn-sm" data-act="invoice" data-w="c" data-i="${esc(o.code)}">عرض الفاتورة</button>
        ${d.payment.status === "pending" && d.payment.url ? `<a class="btn btn-primary btn-sm" href="${esc(d.payment.url)}">أكمل الدفع</a>` : ""}
      </div></div>`;
  }).join("");
}
function openInvoice(o, storeName) {
  $("invoiceBody").innerHTML = `
    <p><strong>رقم الطلب:</strong> ${esc(o.code)}</p><p><strong>الأسرة المنتجة:</strong> ${esc(storeName)}</p>
    <p><strong>العميل:</strong> ${esc(o.customer_name)} (${esc(o.customer_phone)})</p><p><strong>العنوان:</strong> ${esc(o.customer_address)}</p>
    <p><strong>الموعد:</strong> ${esc(o.scheduled_date)} ${esc(o.slot)}</p><p><strong>طريقة الدفع:</strong> ${PAYLBL[o.payment_method] || "دفع عند الاستلام"}</p><p><strong>الحالة:</strong> ${esc(STATUS[o.status] || o.status)}</p>
    <hr class="divider" />
    ${o.items.map((i) => `<div class="row-top" style="margin-bottom:6px;"><span>${esc(i.name)} × ${i.qty}</span><strong>${money(i.price * i.qty)}</strong></div>`).join("")}
    <hr class="divider" />
    <div class="row-top"><span>المنتجات</span><span>${money(o.subtotal)}</span></div>
    ${o.delivery_fee ? `<div class="row-top"><span>التوصيل</span><span>${money(o.delivery_fee)}</span></div>` : ""}
    ${o.discount ? `<div class="row-top"><span>الخصم</span><span>-${money(o.discount)}</span></div>` : ""}
    <div class="row-top"><strong>الإجمالي النهائي</strong><strong>${money(o.total)}</strong></div>`;
  $("invoiceModal").classList.add("open");
}

/* ----- التذاكر (محادثات الدعم الحقيقية) ----- */
$("ticketForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const c = load("sufra_cust2", {});
  const name = c.name || prompt("اسمك:") || "", phone = c.phone || prompt("رقم جوالك (05xxxxxxxx):") || "";
  try {
    const r = await api("/api/support/start", "POST", { name, phone, order_code: $("ticketOrderId").value.trim(), message: `${$("ticketSubject").value.trim()}\n\n${$("ticketMessage").value.trim()}` });
    S.ticketRefs.unshift({ token: r.token }); save("sufra_tickets2", S.ticketRefs); e.target.reset(); showToast("تم إرسال التذكرة"); await loadCustomerTickets();
  } catch (err) { fail(err); }
});
const splitTicket = (t) => { const [subject, ...rest] = String(t).split("\n\n"); return { subject, body: rest.join("\n\n") || subject }; };
async function loadCustomerTickets() {
  const rs = await Promise.allSettled(S.ticketRefs.map((r) => api(`/api/support/messages?t=${enc(r.token)}`)));
  S.tickets = rs.map((x, i) => (x.status === "fulfilled" ? { n: S.ticketRefs.length - i, ...x.value } : null)).filter(Boolean); renderCustomerTickets();
}
function renderCustomerTickets() {
  $("customerTicketsList").innerHTML = S.tickets.map((t) => {
    const first = splitTicket(t.messages[0]?.body || ""), reply = [...t.messages].reverse().find((m) => m.sender === "admin");
    return `<div class="card">
      <div class="row-top"><strong>#TCK-${t.n} — ${esc(first.subject)}</strong>${statusBadge(t.status === "closed" ? "closed" : "open", t.status === "closed" ? "تم الحل" : "مفتوحة")}</div>
      <p style="margin:6px 0 0;">${esc(first.body)}</p>
      ${reply ? `<p style="margin-top:8px; background:#f1f5f9; padding:8px; border-radius:8px;"><strong>رد الإدارة:</strong> ${esc(reply.body)}</p>` : ""}
    </div>`;
  }).join("");
}

/* ===================== الأسرة المنتجة ===================== */
async function loadMerchant() {
  const me = await api("/api/me");
  if (!me.family) { S.m = { fam: null, products: [], orders: [] }; return renderMerchant(); }
  const [p, o] = await Promise.all([api("/api/my/products"), api("/api/my/orders")]);
  S.m = { fam: me.family, products: p.products, orders: o.orders }; renderMerchant();
}
function renderMerchant() {
  const f = S.m.fam, sel = $("merchantSelect");
  if (!f) {
    sel.innerHTML = ""; $("merchantStats").innerHTML = lockedCard("merchant", "سجّل دخول الأسرة المنتجة لإدارة متجرك وأصنافك وطلباتك.");
    $("merchantProductsList").innerHTML = ""; $("merchantOrdersList").innerHTML = ""; return;
  }
  sel.innerHTML = `<option>${esc(f.name)}</option>`; sel.disabled = true;
  const active = S.m.orders.filter((o) => !["rejected", "cancelled"].includes(o.status)), revenue = active.reduce((a, o) => a + o.total, 0);
  $("merchantStats").innerHTML = `
    ${f.approval !== "approved" ? `<div class="card" style="grid-column:1/-1;"><p class="muted">⏳ حسابك قيد المراجعة من الإدارة، ولن يظهر متجرك للعملاء قبل الموافقة.</p></div>` : ""}
    <div class="stat-card"><div class="label">حالة المتجر</div><div class="value">${f.is_open ? "مفتوح" : "مغلق"}</div></div>
    <div class="stat-card"><div class="label">عدد الأصناف</div><div class="value">${S.m.products.length}</div></div>
    <div class="stat-card"><div class="label">الطلبات الواردة</div><div class="value">${S.m.orders.length}</div></div>
    <div class="stat-card"><div class="label">إجمالي المبيعات</div><div class="value">${money(revenue)}</div></div>`;
  $("merchantProductsList").innerHTML = S.m.products.map((p) => `
    <div class="product-row">
      <div class="row-top"><strong>${esc(p.name)} (${money(p.price)})</strong><button class="btn btn-danger btn-sm" data-act="delprod" data-p="${p.id}">حذف</button></div>
      <div class="muted">${esc(p.category || "")} • ${esc(p.description)}</div>
    </div>`).join("") || `<p class="muted">لا توجد أصناف مضافة.</p>`;
  $("merchantOrdersList").innerHTML = S.m.orders.map((o) => `
    <div class="order-row">
      <div class="row-top"><strong>#${esc(o.code)} — ${esc(o.customer_name)}</strong>${statusBadge(o.status)}</div>
      <div class="muted">${o.items.map((i) => `${esc(i.name)} × ${i.qty}`).join("، ")} | الإجمالي: ${money(o.total)} | ${o.payment_status === "paid" ? "✅ مدفوع إلكترونياً" : "💵 يُدفع عند الاستلام"}</div>
      <div class="muted">الموعد: ${esc(o.scheduled_date)} ${esc(o.slot)} • ${o.method === "delivery" ? "توصيل" : "استلام من المتجر"}${o.driver ? ` • المندوب: ${esc(o.driver.name)}` : ""}</div>
      <div class="row-actions">
        ${["new", "accepted"].includes(o.status) ? `<button class="btn btn-outline btn-sm" data-act="ord" data-i="${o.id}" data-to="preparing">جاري التجهيز</button>` : ""}
        ${["new", "accepted", "preparing"].includes(o.status) ? `<button class="btn btn-secondary btn-sm" data-act="ord" data-i="${o.id}" data-to="ready">جاهز للاستلام</button><button class="btn btn-danger btn-sm" data-act="ord" data-i="${o.id}" data-to="rejected">رفض</button>` : ""}
        ${o.status === "ready" && o.method === "pickup" ? `<button class="btn btn-secondary btn-sm" data-act="ord" data-i="${o.id}" data-to="delivered">تم تسليمه للعميل</button>` : ""}
      </div>
    </div>`).join("") || `<p class="muted">لا توجد طلبات لهذا المتجر حالياً.</p>`;
}
async function setOrderStatus(id, to) {
  const o = S.m.orders.find((x) => x.id === id); if (!o) return;
  if (to === "rejected") { if (!confirm("رفض هذا الطلب؟")) return; await api(`/api/my/orders/${id}`, "PATCH", { status: "rejected" }); }
  else { let i = FLOW.indexOf(o.status); const j = FLOW.indexOf(to); while (i < j) { i++; await api(`/api/my/orders/${id}`, "PATCH", { status: FLOW[i] }); } }
  showToast("تم تحديث الحالة"); await loadMerchant();
}
$("toggleStoreStatusBtn").addEventListener("click", async () => {
  if (!S.m.fam) return openAuth("merchant");
  try { await api("/api/my/open", "PATCH", { is_open: !S.m.fam.is_open }); showToast(S.m.fam.is_open ? "تم إغلاق المتجر" : "تم فتح المتجر"); await loadMerchant(); } catch (e) { fail(e); }
});
$("addProductForm").addEventListener("submit", async (e) => {
  e.preventDefault(); if (!S.m.fam) return openAuth("merchant");
  try {
    await api("/api/my/products", "POST", { name: $("prodName").value.trim(), price: Number($("prodPrice").value), category: $("prodCategory").value, description: $("prodDesc").value.trim(), prep_hours: 2 });
    e.target.reset(); showToast("تمت إضافة الصنف"); await loadMerchant();
  } catch (err) { fail(err); }
});

/* ===================== المندوب ===================== */
async function loadDriver() {
  const me = (await api("/api/driver/me")).driver;
  S.d = { me, avail: [], mine: [], done: 0, fees: 0 };
  if (me && me.status === "approved") {
    if (!me.available) { await api("/api/driver/availability", "PATCH", { available: true }).catch(() => {}); me.available = true; }
    const r = await api("/api/driver/orders"); S.d = { me, avail: r.available_orders, mine: r.my_orders, done: r.delivered_count, fees: r.delivered_fees };
  }
  renderDriver();
}
function renderDriver() {
  const me = S.d.me;
  if (!me) { $("driverStats").innerHTML = lockedCard("driver", "سجّل دخول المندوب (أو سجّل كمندوب جديد) لاستلام الطلبات."); $("driverAvailableList").innerHTML = ""; $("driverMyOrdersList").innerHTML = ""; return; }
  if (me.status !== "approved") { $("driverStats").innerHTML = `<div class="card"><p class="muted">${me.status === "pending" ? "⏳ حسابك قيد المراجعة من الإدارة، وستستقبل الطلبات بعد الموافقة." : "حسابك غير مفعّل، تواصل مع الإدارة."}</p></div>`; $("driverAvailableList").innerHTML = ""; $("driverMyOrdersList").innerHTML = ""; return; }
  $("driverStats").innerHTML = `
    <div class="stat-card"><div class="label">طلبات جاهزة للاستلام</div><div class="value">${S.d.avail.length}</div></div>
    <div class="stat-card"><div class="label">طلباتي قيد التوصيل</div><div class="value">${S.d.mine.length}</div></div>
    <div class="stat-card"><div class="label">توصيلات مكتملة</div><div class="value">${S.d.done}</div></div>
    <div class="stat-card"><div class="label">أرباح التوصيل المحصّلة</div><div class="value">${money(S.d.fees)}</div></div>`;
  $("driverAvailableList").innerHTML = S.d.avail.map((o) => `
    <div class="order-row">
      <div class="row-top"><strong>#${esc(o.code)} — ${esc(o.family.name)}</strong><span>أجرة التوصيل ${money(o.delivery_fee)}</span></div>
      <div class="muted">الاستلام من: ${esc(o.family.city)} • الإجمالي: ${money(o.total)}</div>
      <div class="row-actions"><button class="btn btn-primary btn-sm" data-act="take" data-i="${o.id}">استلام وبدء التوصيل</button></div>
    </div>`).join("") || `<p class="muted">لا توجد طلبات جاهزة للاستلام حالياً.</p>`;
  $("driverMyOrdersList").innerHTML = S.d.mine.map((o) => `
    <div class="order-row">
      <div class="row-top"><strong>#${esc(o.code)} — ${esc(o.gift_to || o.customer_name)}</strong>${statusBadge(o.status)}</div>
      <div class="muted">الجوال: ${esc(o.gift_phone || o.customer_phone)} | العنوان: ${esc(o.customer_address)}</div>
      <div class="muted">${o.payment_status === "paid" ? "✅ مدفوع إلكترونياً — لا تحصّل مبلغاً" : "💵 تحصّل " + money(o.total)}</div>
      <div class="row-actions">
        ${o.status === "ready" ? `<button class="btn btn-primary btn-sm" data-act="go" data-i="${o.id}">بدء التوصيل</button>` : `<button class="btn btn-secondary btn-sm" data-act="done" data-i="${o.id}">تأكيد التسليم للعميل</button>`}
        <a class="btn btn-outline btn-sm" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${enc(o.customer_address)}">فتح الخريطة</a>
      </div>
    </div>`).join("") || `<p class="muted">لا توجد طلبات حالية.</p>`;
}

/* ===================== الإدارة ===================== */
async function loadAdmin() {
  const ok = (await api("/api/admin/me")).admin; S.a.ok = ok;
  if (!ok) return renderAdmin();
  const [stats, fam, drv, th, ord] = await Promise.all([api("/api/admin/stats"), api("/api/admin/families"), api("/api/admin/drivers"), api("/api/admin/support"), api("/api/admin/orders")]);
  const details = await Promise.all(th.threads.slice(0, 20).map((t) => api("/api/admin/support/" + t.id).catch(() => null)));
  S.a = { ok, stats, families: fam.families, drivers: drv.drivers, tickets: details.filter(Boolean), orders: ord.orders }; renderAdmin();
}
function renderAdmin() {
  if (!S.a.ok) {
    $("adminStats").innerHTML = lockedCard("admin", "سجّل دخول الإدارة لعرض الإحصائيات وإدارة المنصة.");
    for (const id of ["adminStoresList", "adminTicketsList", "adminOrdersTableWrap", "adminDriversList"]) $(id).innerHTML = ""; return;
  }
  const st = S.a.stats, openTickets = S.a.tickets.filter((t) => t.thread.status === "open").length;
  $("adminStats").innerHTML = `
    <div class="stat-card"><div class="label">إجمالي المبيعات (المسلَّمة)</div><div class="value">${money(st.sales_total)}</div></div>
    <div class="stat-card"><div class="label">عدد الطلبات</div><div class="value">${st.orders_total}</div></div>
    <div class="stat-card"><div class="label">الأسر المنتجة</div><div class="value">${st.families_active}</div></div>
    <div class="stat-card"><div class="label">تذاكر مفتوحة</div><div class="value">${openTickets}</div></div>`;
  $("adminStoresList").innerHTML = S.a.families.map((s) => `
    <div class="product-row">
      <div class="row-top"><strong>${esc(s.name)}</strong><span class="badge ${s.approval !== "approved" ? "badge-warn" : s.is_open ? "badge-open" : "badge-closed"}">${s.approval === "pending" ? "قيد المراجعة" : s.approval === "rejected" ? "مرفوض" : s.is_open ? "مفتوح" : "مغلق"}</span></div>
      <div class="muted">${esc(s.owner || "")} • ${esc(s.phone)} • ${esc(s.city)} • ${s.orders_count} طلب</div>
      <div class="row-actions">
        ${s.approval !== "approved" ? `<button class="btn btn-primary btn-sm" data-act="famset" data-i="${s.id}" data-k="approval" data-v="approved">قبول</button>` : ""}
        ${s.approval === "pending" ? `<button class="btn btn-danger btn-sm" data-act="famset" data-i="${s.id}" data-k="approval" data-v="rejected">رفض</button>` : ""}
        ${s.approval === "approved" ? `<button class="btn btn-outline btn-sm" data-act="famset" data-i="${s.id}" data-k="is_open" data-v="${s.is_open ? 0 : 1}">${s.is_open ? "إيقاف المتجر" : "تفعيل المتجر"}</button>` : ""}
      </div>
    </div>`).join("");
  $("adminDriversList").innerHTML = S.a.drivers.map((d) => `
    <div class="product-row">
      <div class="row-top"><strong>${esc(d.name)}</strong><span class="badge ${d.status === "approved" ? "badge-open" : d.status === "pending" ? "badge-warn" : "badge-closed"}">${d.status === "approved" ? "معتمد" : d.status === "pending" ? "قيد المراجعة" : d.status === "blocked" ? "محظور" : "مرفوض"}</span></div>
      <div class="muted">${esc(d.phone)} • ${esc(d.vehicle)} • ${esc(d.city)} • توصيلات: ${d.delivered}</div>
      <div class="row-actions">
        ${d.status !== "approved" ? `<button class="btn btn-primary btn-sm" data-act="drvset" data-i="${d.id}" data-v="approved">اعتماد</button>` : `<button class="btn btn-danger btn-sm" data-act="drvset" data-i="${d.id}" data-v="blocked">حظر</button>`}
        ${d.status === "pending" ? `<button class="btn btn-outline btn-sm" data-act="drvset" data-i="${d.id}" data-v="rejected">رفض</button>` : ""}
      </div>
    </div>`).join("") || `<p class="muted">لا يوجد مناديب مسجلون.</p>`;
  $("adminTicketsList").innerHTML = S.a.tickets.map((t) => {
    const first = splitTicket(t.messages[0]?.body || ""), replies = t.messages.filter((m) => m.sender === "admin");
    return `<div class="ticket-row">
      <div class="row-top"><strong>#TCK-${t.thread.id} — ${esc(first.subject)}</strong>${statusBadge(t.thread.status === "closed" ? "closed" : "open", t.thread.status === "closed" ? "تم الحل" : "مفتوحة")}</div>
      <div class="muted">${esc(t.thread.name)} • ${esc(t.thread.phone)}${t.thread.order_code ? " • الطلب: " + esc(t.thread.order_code) : ""}</div>
      <p style="margin:6px 0;">${esc(first.body)}</p>
      ${replies.map((m) => `<p class="muted"><strong>الرد:</strong> ${esc(m.body)}</p>`).join("")}
      <div class="row-actions"><button class="btn btn-secondary btn-sm" data-act="reply" data-i="${t.thread.id}">رد / حل التذكرة</button></div>
    </div>`;
  }).join("") || `<p class="muted">لا توجد تذاكر دعم.</p>`;
  $("adminOrdersTableWrap").innerHTML = `
    <table><thead><tr><th>رقم الطلب</th><th>الأسرة</th><th>العميل</th><th>الإجمالي</th><th>الحالة</th><th>فاتورة</th></tr></thead><tbody>
    ${S.a.orders.map((o) => `<tr><td>${esc(o.code)}</td><td>${esc(o.family_name)}</td><td>${esc(o.customer_name)}</td><td>${money(o.total)}</td><td>${statusBadge(o.status)}</td><td><button class="btn btn-outline btn-sm" data-act="invoice" data-w="a" data-i="${o.id}">عرض</button></td></tr>`).join("")}
    </tbody></table>`;
}
$("addStoreForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/admin/families", "POST", { name: $("storeName").value.trim(), owner: $("storeOwner").value.trim(), category: CAT_KEY[$("storeCat").value], city: $("storeCity").value.trim(), phone: $("storePhone").value.trim(), password: $("storePass").value });
    e.target.reset(); $("storeCity").value = "الدمام"; showToast("تمت إضافة الأسرة، سلّمها الجوال وكلمة المرور للدخول"); await loadAdmin();
  } catch (err) { fail(err); }
});

/* ===================== تسجيل الدخول والخروج ===================== */
function openAuth(role) {
  $("authTitle").textContent = { merchant: "دخول الأسرة المنتجة", driver: "دخول المندوب", admin: "دخول الإدارة" }[role];
  const err = `<div id="aErr" class="muted"></div>`;
  $("authBody").innerHTML = role === "merchant"
    ? `<form id="authForm" data-r="merchant" class="form-grid"><input id="aU" type="tel" placeholder="رقم الجوال أو البريد" required autocomplete="username" /><input id="aP" type="password" placeholder="كلمة المرور" required autocomplete="current-password" />${err}<button class="btn btn-primary" type="submit">دخول</button></form>`
    : role === "admin"
    ? `<form id="authForm" data-r="admin" class="form-grid"><input id="aU" type="text" placeholder="اسم المستخدم (للموظفين فقط، اتركه فارغاً للمالك)" autocomplete="username" autocapitalize="off" /><input id="aP" type="password" placeholder="كلمة المرور" required autocomplete="current-password" />${err}<button class="btn btn-primary" type="submit">دخول</button></form>`
    : `<form id="authForm" data-r="driver" class="form-grid"><input id="aU" type="tel" placeholder="رقم الجوال" required autocomplete="username" /><input id="aP" type="password" placeholder="كلمة المرور" required autocomplete="current-password" />${err}<button class="btn btn-primary" type="submit">دخول</button></form>
       <hr class="divider" /><h3>تسجيل مندوب جديد</h3>
       <form id="drvRegForm" class="form-grid"><input id="rN" type="text" placeholder="الاسم الكامل" required /><input id="rP" type="tel" placeholder="رقم الجوال (05xxxxxxxx)" required /><input id="rC" type="text" placeholder="المدينة" required /><select id="rV"><option>سيارة</option><option>دراجة نارية</option><option>دراجة هوائية</option></select><input id="rW" type="password" placeholder="كلمة مرور (8 خانات+)" minlength="8" required /><button class="btn btn-secondary" type="submit">إرسال طلب التسجيل</button></form>`;
  $("authModal").classList.add("open");
}
document.addEventListener("submit", async (e) => {
  const f = e.target;
  if (f.id === "authForm") {
    e.preventDefault(); const r = f.dataset.r, u = $("aU").value.trim(), p = $("aP").value;
    try {
      if (r === "merchant") await api("/api/auth/login", "POST", { email: u, password: p });
      else if (r === "driver") await api("/api/driver/login", "POST", { phone: u, password: p });
      else await api("/api/admin/login", "POST", { username: u, password: p });
      $("authModal").classList.remove("open"); showToast("تم تسجيل الدخول"); refreshRole(true);
    } catch (err) { $("aErr").textContent = err.message; }
  } else if (f.id === "drvRegForm") {
    e.preventDefault();
    try { await api("/api/driver/register", "POST", { name: $("rN").value.trim(), phone: $("rP").value.trim(), city: $("rC").value.trim(), vehicle: $("rV").value, password: $("rW").value }); $("authModal").classList.remove("open"); showToast("تم إرسال طلبك، بانتظار موافقة الإدارة"); refreshRole(true); } catch (err) { fail(err); }
  }
});

/* ===================== أحداث الأزرار (بدون onclick داخل الصفحة لأسباب أمنية) ===================== */
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]"); if (!el) return;
  const a = el.dataset.act, id = Number(el.dataset.i), pid = Number(el.dataset.p);
  try {
    if (a === "add") addToCart(Number(el.dataset.s), pid);
    else if (a === "qty") changeQty(pid, Number(el.dataset.d));
    else if (a === "invoice") { if (el.dataset.w === "c") { const d = S.orders.find((x) => x.order.code === el.dataset.i); if (d) openInvoice({ ...d.order, payment_method: d.payment.method }, d.family.name); } else { const o = S.a.orders.find((x) => x.id === id); if (o) openInvoice(o, o.family_name); } }
    else if (a === "login") openAuth(el.dataset.r);
    else if (a === "logout") { await api({ merchant: "/api/auth/logout", driver: "/api/driver/logout", admin: "/api/admin/logout" }[el.dataset.r], "POST"); showToast("تم تسجيل الخروج"); refreshRole(true); }
    else if (a === "delprod") { if (confirm("حذف الصنف؟")) { await api(`/api/my/products/${pid}`, "DELETE"); showToast("تم حذف الصنف"); await loadMerchant(); } }
    else if (a === "ord") await setOrderStatus(id, el.dataset.to);
    else if (a === "take") { await api(`/api/driver/orders/${id}/accept`, "POST"); await api(`/api/driver/orders/${id}`, "PATCH", { status: "on_the_way" }); showToast("تم استلام الطلب وبدء التوصيل"); await loadDriver(); }
    else if (a === "go") { await api(`/api/driver/orders/${id}`, "PATCH", { status: "on_the_way" }); await loadDriver(); }
    else if (a === "done") { await api(`/api/driver/orders/${id}`, "PATCH", { status: "delivered" }); showToast("تم تأكيد التسليم"); await loadDriver(); }
    else if (a === "famset") { const k = el.dataset.k, v = k === "is_open" ? Boolean(Number(el.dataset.v)) : el.dataset.v; await api(`/api/admin/families/${id}`, "PATCH", { [k]: v }); showToast("تم التحديث"); await loadAdmin(); }
    else if (a === "drvset") { await api(`/api/admin/drivers/${id}`, "PATCH", { status: el.dataset.v }); showToast("تم التحديث"); await loadAdmin(); }
    else if (a === "reply") {
      const text = prompt("اكتب رد الإدارة على التذكرة:", "تمت المراجعة وحل المشكلة."); if (text === null || !text.trim()) return;
      await api(`/api/admin/support/${id}/reply`, "POST", { body: text.trim() }); await api(`/api/admin/support/${id}`, "PATCH", { status: "closed" }); showToast("تم إرسال الرد وإغلاق التذكرة"); await loadAdmin();
    }
  } catch (err) { fail(err); }
});

/* ===================== التحميل والتحديث التلقائي ===================== */
async function refreshRole(loud) {
  try {
    if (S.role === "customer") { await loadStores(); await Promise.all([loadCustomerOrders(), loadCustomerTickets()]); }
    else if (S.role === "merchant") await loadMerchant();
    else if (S.role === "driver") await loadDriver();
    else await loadAdmin();
  } catch (err) { if (loud) fail(err); }
}
(async function init() {
  try { S.meta = await api("/api/meta"); } catch { /* */ }
  if (!S.meta.online_payments) [...$("custPayment").options].forEach((o) => { if (o.value !== "دفع عند الاستلام") o.remove(); });
  renderCart(); renderMerchant(); renderDriver(); renderAdmin(); await refreshRole(true);
  setInterval(() => { if (!document.hidden && !document.querySelector(".modal.open") && !cartDrawer.classList.contains("open")) refreshRole(false); }, 8000);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
})();
