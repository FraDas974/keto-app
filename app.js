// ===== Céto Tracker — logique applicative =====

const MEALS = [
  { id: "breakfast", name: "🌅 Petit-déjeuner" },
  { id: "lunch",     name: "🍽️ Déjeuner" },
  { id: "snack",     name: "🥜 Collation" },
  { id: "dinner",    name: "🌙 Dîner" },
];

// Cibles micros par profil
// K/M/Na/Ca/Fe/Zn en mg | f/w3 en g | VD en µg
const MICRO_TARGETS = {
  keto:    { K: 3500, M: 400, Na: 4000, Ca: 1000, f: 25, Fe: 8, Zn: 11, VD: 15, w3: 1.6 },
  lowcarb: { K: 3500, M: 400, Na: 2300, Ca: 1000, f: 30, Fe: 8, Zn: 11, VD: 15, w3: 1.6 },
  balanced:{ K: 3500, M: 400, Na: 2300, Ca: 1000, f: 35, Fe: 8, Zn: 11, VD: 15, w3: 1.6 },
};

const PROFILES = {
  keto:   { name: "Céto strict",     macros: { g: 5,  p: 25, l: 70 }, carbCap: 30,
            tip: "Glucides nets <30g/j. Lipides comme variable d'ajustement. Surveille les électrolytes." },
  lowcarb:{ name: "Low-carb modéré", macros: { g: 25, p: 30, l: 45 }, carbCap: 130,
            tip: "Bon compromis sport/perfs. Glucides autour des séances intenses." },
  balanced:{ name: "Équilibré sport", macros: { g: 45, p: 30, l: 25 }, carbCap: 350,
            tip: "Adapté endurance + renfo. Privilégier glucides complexes et oméga-3." },
};

// ====== State & persistance ======
const KEY = "ketoTracker.v2";
const todayISO = () => new Date().toISOString().slice(0, 10);

const defaultState = {
  profile: "keto",
  user: { weight: 87, height: 187, age: 49, activity: 1.55 },
  targets: null,
  days: {},
  customFoods: [],
  _settingsMod: 0,
  sync: { enabled: false, token: null, gistId: null, lastPull: 0, lastError: null },
};

function computeTargets(user, profile) {
  const bmr = 10 * user.weight + 6.25 * user.height - 5 * user.age + 5;
  const tdee = Math.round(bmr * user.activity);
  const p = PROFILES[profile].macros;
  const carbsKcal = tdee * (p.g / 100);
  const protKcal  = tdee * (p.p / 100);
  const fatKcal   = tdee * (p.l / 100);
  let carbsG = Math.round(carbsKcal / 4);
  if (profile === "keto") carbsG = Math.min(carbsG, 30);
  const protG = Math.round(protKcal / 4);
  const fatG  = Math.round(fatKcal / 9);
  return { kcal: tdee, g: carbsG, p: protG, l: fatG, carbCap: PROFILES[profile].carbCap, ...MICRO_TARGETS[profile] };
}

let state = load();

function load() {
  try {
    // Migration depuis v1
    const v1 = localStorage.getItem("ketoTracker.v1");
    const raw = localStorage.getItem(KEY) || v1;
    if (!raw) {
      const s = structuredClone(defaultState);
      s.targets = computeTargets(s.user, s.profile);
      return s;
    }
    const parsed = JSON.parse(raw);
    parsed.targets = computeTargets(parsed.user, parsed.profile);
    if (!parsed.customFoods) parsed.customFoods = [];
    if (!parsed._settingsMod) parsed._settingsMod = 0;
    if (!parsed.sync) parsed.sync = { enabled: false, token: null, gistId: null, lastPull: 0, lastError: null };
    return parsed;
  } catch (e) {
    const s = structuredClone(defaultState);
    s.targets = computeTargets(s.user, s.profile);
    return s;
  }
}
function save() {
  localStorage.setItem(KEY, JSON.stringify(state));
  schedulePush();
}

// Wrappers qui timestament avant d'écrire
function saveDay() {
  if (state.days[currentDate]) state.days[currentDate]._mod = Date.now();
  save();
}
function saveSettings() {
  state._settingsMod = Date.now();
  save();
}

// Migration : enrichir les anciens repas avec les micros depuis la base FOODS (par nom)
function enrichExistingMeals(force = false) {
  let enriched = 0;
  let unmatched = [];
  const microFields = ["f", "K", "M", "Na", "Ca"];
  for (const dateKey in state.days) {
    const day = state.days[dateKey];
    if (!day.meals) continue;
    for (const mealId in day.meals) {
      day.meals[mealId].forEach(item => {
        const hasAllMicros = microFields.every(k => typeof item[k] === "number");
        if (hasAllMicros && !force) return;
        // Recherche dans base locale (insensible à la casse)
        const match = FOODS.find(f => f.n.toLowerCase() === (item.name || "").toLowerCase());
        // Recherche aussi dans aliments perso
        const matchCustom = !match && (state.customFoods || []).find(f => f.n.toLowerCase() === (item.name || "").toLowerCase());
        const src = match || matchCustom;
        if (src) {
          microFields.forEach(k => {
            if (force || typeof item[k] !== "number") item[k] = src[k] || 0;
          });
          enriched++;
        } else {
          // Aliment introuvable (OFF sans micros, ou custom supprimé)
          microFields.forEach(k => { if (typeof item[k] !== "number") item[k] = 0; });
          if (item.name && !unmatched.includes(item.name)) unmatched.push(item.name);
        }
      });
    }
  }
  if (enriched > 0) save();
  return { enriched, unmatched };
}

function getDay(date) {
  if (!state.days[date]) {
    state.days[date] = { meals: { breakfast: [], lunch: [], snack: [], dinner: [] }, creatine: false };
  }
  if (state.days[date].creatine === undefined) state.days[date].creatine = false;
  return state.days[date];
}

// ====== Synchronisation GitHub Gist ======
const GIST_FILENAME = "keto-tracker-state.json";
const GIST_DESCRIPTION = "Céto Tracker — sync state (auto)";
let pushTimer = null;
let lastPushedSnapshot = "";

function syncEnabled() {
  return state.sync && state.sync.enabled && state.sync.token;
}

function setSyncStatus(status, msg) {
  const map = {
    off:    { i: "○",  c: "off",   t: msg || "Désactivée" },
    sync:   { i: "↻",  c: "sync",  t: msg || "Synchronisation…" },
    ok:     { i: "✓",  c: "ok",    t: msg || "À jour" },
    err:    { i: "!",  c: "err",   t: msg || "Erreur" },
  };
  const s = map[status] || map.off;
  ["syncIcon", "syncIconBig"].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = s.i;
      el.className = "sync-icon " + s.c;
    }
  });
  const text = document.getElementById("syncStatusText");
  if (text) text.textContent = s.t;
}

function snapshotForSync() {
  // Ne pas inclure le bloc "sync" dans la donnée poussée (sécurité)
  const { sync, ...rest } = state;
  return rest;
}

function schedulePush() {
  if (!syncEnabled()) return;
  const snap = JSON.stringify(snapshotForSync());
  if (snap === lastPushedSnapshot) return;
  clearTimeout(pushTimer);
  setSyncStatus("sync", "Modif → sync dans 2s…");
  pushTimer = setTimeout(() => runPush(), 2000);
}

async function findOrCreateGist() {
  // Cherche un gist existant avec notre description
  const r = await fetch("https://api.github.com/gists?per_page=100", {
    headers: { Authorization: `token ${state.sync.token}`, Accept: "application/vnd.github+json" }
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const gists = await r.json();
  const existing = gists.find(g => g.description === GIST_DESCRIPTION && g.files && g.files[GIST_FILENAME]);
  if (existing) return existing.id;
  // Crée
  const cr = await fetch("https://api.github.com/gists", {
    method: "POST",
    headers: {
      Authorization: `token ${state.sync.token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
    },
    body: JSON.stringify({
      description: GIST_DESCRIPTION,
      public: false,
      files: { [GIST_FILENAME]: { content: JSON.stringify(snapshotForSync(), null, 2) } }
    })
  });
  if (!cr.ok) throw new Error("HTTP " + cr.status);
  const created = await cr.json();
  return created.id;
}

async function runPush() {
  if (!syncEnabled()) return;
  setSyncStatus("sync", "Envoi en cours…");
  try {
    if (!state.sync.gistId) {
      state.sync.gistId = await findOrCreateGist();
      localStorage.setItem(KEY, JSON.stringify(state));
    }
    const content = JSON.stringify(snapshotForSync(), null, 2);
    const r = await fetch(`https://api.github.com/gists/${state.sync.gistId}`, {
      method: "PATCH",
      headers: {
        Authorization: `token ${state.sync.token}`,
        "Content-Type": "application/json",
        Accept: "application/vnd.github+json",
      },
      body: JSON.stringify({ files: { [GIST_FILENAME]: { content } } })
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    lastPushedSnapshot = JSON.stringify(snapshotForSync());
    state.sync.lastError = null;
    localStorage.setItem(KEY, JSON.stringify(state));
    setSyncStatus("ok", "Synchronisé " + new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }));
  } catch (e) {
    state.sync.lastError = String(e);
    localStorage.setItem(KEY, JSON.stringify(state));
    setSyncStatus("err", "Échec : " + e.message);
  }
}

async function runPull(opts = { announce: true }) {
  if (!syncEnabled()) return;
  if (opts.announce) setSyncStatus("sync", "Récupération…");
  try {
    if (!state.sync.gistId) {
      state.sync.gistId = await findOrCreateGist();
      localStorage.setItem(KEY, JSON.stringify(state));
    }
    const r = await fetch(`https://api.github.com/gists/${state.sync.gistId}`, {
      headers: { Authorization: `token ${state.sync.token}`, Accept: "application/vnd.github+json" }
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const gist = await r.json();
    const file = gist.files && gist.files[GIST_FILENAME];
    if (!file) {
      setSyncStatus("ok", "Aucune donnée distante");
      return;
    }
    const remote = JSON.parse(file.content);
    const merged = mergeStates(snapshotForSync(), remote);
    const before = JSON.stringify(snapshotForSync());
    // Applique le merge dans state (sauf sync)
    state.profile = merged.profile;
    state.user = merged.user;
    state.targets = merged.targets || computeTargets(state.user, state.profile);
    state.days = merged.days;
    state.customFoods = merged.customFoods;
    state._settingsMod = merged._settingsMod;
    state.sync.lastPull = Date.now();
    state.sync.lastError = null;
    localStorage.setItem(KEY, JSON.stringify(state));
    lastPushedSnapshot = JSON.stringify(snapshotForSync());

    const after = JSON.stringify(snapshotForSync());
    if (after !== before) {
      // Si le merge a changé l'état, on doit aussi pousser le merge pour propager
      setSyncStatus("sync", "Fusion → renvoi…");
      await runPush();
    } else {
      setSyncStatus("ok", "À jour " + new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }));
    }
    render();
  } catch (e) {
    state.sync.lastError = String(e);
    localStorage.setItem(KEY, JSON.stringify(state));
    setSyncStatus("err", "Échec : " + e.message);
  }
}

function mergeStates(local, remote) {
  // Jours : prend la version la plus récente par jour
  const merged = {};
  const allDates = new Set([...Object.keys(local.days || {}), ...Object.keys(remote.days || {})]);
  merged.days = {};
  for (const d of allDates) {
    const l = local.days && local.days[d];
    const r = remote.days && remote.days[d];
    if (!l) { merged.days[d] = r; continue; }
    if (!r) { merged.days[d] = l; continue; }
    const lm = l._mod || 0;
    const rm = r._mod || 0;
    merged.days[d] = (rm > lm) ? r : l;
  }
  // Réglages : prend le plus récent
  const remoteWins = (remote._settingsMod || 0) > (local._settingsMod || 0);
  const winner = remoteWins ? remote : local;
  merged.profile = winner.profile || "keto";
  merged.user = winner.user || local.user;
  merged.targets = winner.targets || local.targets;
  merged._settingsMod = winner._settingsMod || 0;
  // customFoods : union par nom (insensible à la casse)
  const byName = new Map();
  for (const f of (local.customFoods || [])) byName.set(f.n.toLowerCase(), f);
  for (const f of (remote.customFoods || [])) if (!byName.has(f.n.toLowerCase())) byName.set(f.n.toLowerCase(), f);
  merged.customFoods = Array.from(byName.values());
  return merged;
}

async function enableSync(token) {
  state.sync.token = token.trim();
  state.sync.enabled = true;
  state.sync.lastError = null;
  state.sync.gistId = null; // forcera findOrCreateGist
  localStorage.setItem(KEY, JSON.stringify(state));
  setSyncStatus("sync", "Initialisation…");
  // Test : vérif token via /user
  try {
    const r = await fetch("https://api.github.com/user", {
      headers: { Authorization: `token ${state.sync.token}`, Accept: "application/vnd.github+json" }
    });
    if (!r.ok) throw new Error("Token invalide (HTTP " + r.status + ")");
    const user = await r.json();
    console.log(`[Céto] Sync activée pour @${user.login}`);
    // Pull initial qui fusionne et push
    await runPull({ announce: true });
    return true;
  } catch (e) {
    state.sync.enabled = false;
    state.sync.token = null;
    state.sync.lastError = String(e);
    localStorage.setItem(KEY, JSON.stringify(state));
    setSyncStatus("err", "Échec : " + e.message);
    return false;
  }
}

function disableSync() {
  state.sync = { enabled: false, token: null, gistId: null, lastPull: 0, lastError: null };
  localStorage.setItem(KEY, JSON.stringify(state));
  setSyncStatus("off");
}

// ====== Navigation date ======
let currentDate = todayISO();

function fmtDate(iso) {
  const d = new Date(iso + "T12:00:00");
  if (iso === todayISO()) return "Aujourd'hui";
  const opts = { weekday: "short", day: "numeric", month: "short" };
  return d.toLocaleDateString("fr-FR", opts);
}
function shiftDate(delta) {
  const d = new Date(currentDate + "T12:00:00");
  d.setDate(d.getDate() + delta);
  currentDate = d.toISOString().slice(0, 10);
  render();
}

// ====== Calculs ======
const MICRO_KEYS = ["f", "K", "M", "Na", "Ca", "Fe", "Zn", "VD", "w3"];

function macroFor(item) {
  const factor = item.qty / 100;
  const out = {
    g: (item.g || 0) * factor,
    p: (item.p || 0) * factor,
    l: (item.l || 0) * factor,
  };
  out.kcal = out.g * 4 + out.p * 4 + out.l * 9;
  for (const k of MICRO_KEYS) out[k] = (item[k] || 0) * factor;
  return out;
}
function sumMeal(items) {
  const tot = { g: 0, p: 0, l: 0, kcal: 0 };
  for (const k of MICRO_KEYS) tot[k] = 0;
  for (const it of items) {
    const m = macroFor(it);
    tot.g += m.g; tot.p += m.p; tot.l += m.l; tot.kcal += m.kcal;
    for (const k of MICRO_KEYS) tot[k] += m[k];
  }
  return tot;
}
function sumDay(day) {
  const tot = { g: 0, p: 0, l: 0, kcal: 0 };
  for (const k of MICRO_KEYS) tot[k] = 0;
  for (const m of MEALS) {
    const s = sumMeal(day.meals[m.id]);
    tot.g += s.g; tot.p += s.p; tot.l += s.l; tot.kcal += s.kcal;
    for (const k of MICRO_KEYS) tot[k] += s[k];
  }
  return tot;
}

// ====== Streak créatine ======
function creatineStreak() {
  let streak = 0;
  const today = todayISO();
  if (state.days[today] && state.days[today].creatine) streak++;
  const d = new Date(today + "T12:00:00");
  d.setDate(d.getDate() - 1);
  while (true) {
    const iso = d.toISOString().slice(0, 10);
    if (state.days[iso] && state.days[iso].creatine) {
      streak++;
      d.setDate(d.getDate() - 1);
    } else break;
  }
  return streak;
}

// ====== Render ======
function render() {
  renderHeader();
  renderDashboard();
  renderMicros();
  renderCreatine();
  renderMeals();
}

function renderHeader() {
  document.getElementById("dateLabel").textContent = fmtDate(currentDate);
}

function renderDashboard() {
  const day = getDay(currentDate);
  const tot = sumDay(day);
  const t = state.targets;

  document.getElementById("kcalNow").textContent = Math.round(tot.kcal);
  document.getElementById("kcalTarget").textContent = t.kcal;
  document.getElementById("kcalPct").textContent = Math.round((tot.kcal / t.kcal) * 100) + "%";

  function setBar(id, now, target, isCarb) {
    const pct = Math.min(100, (now / target) * 100);
    const el = document.getElementById(id + "Bar");
    el.style.width = pct + "%";
    el.classList.toggle("over", isCarb && now > target);
    document.getElementById(id + "Now").textContent = now.toFixed(now < 10 ? 1 : 0);
    document.getElementById(id + "Target").textContent = target;
  }
  setBar("carb", tot.g, t.g, true);
  setBar("prot", tot.p, t.p, false);
  setBar("fat",  tot.l, t.l, false);

  const warn = document.getElementById("carbWarn");
  warn.classList.toggle("show", state.profile === "keto" && tot.g > t.g);
}

function renderMicros() {
  const day = getDay(currentDate);
  const tot = sumDay(day);
  const t = state.targets;
  // Formatage : g décimal pour fibres + oméga-3 ; µg décimal pour VD ; mg arrondi pour le reste
  const decimal = { f: true, w3: true, VD: true, Fe: true, Zn: true };
  document.querySelectorAll(".micro").forEach(el => {
    const key = el.dataset.key;
    const target = t[key];
    const now = tot[key] || 0;
    const pct = Math.min(100, (now / target) * 100);
    el.querySelector(".bar-fill").style.width = pct + "%";
    el.querySelector(".now").textContent = decimal[key] ? now.toFixed(1) : Math.round(now);
    el.querySelector(".tgt").textContent = target;
    el.classList.remove("low", "mid", "high", "over");
    if (key === "Na") {
      if (now > target * 1.5) el.classList.add("over");
      else if (now < target * 0.5) el.classList.add("low");
      else if (now < target * 0.8) el.classList.add("mid");
      else el.classList.add("high");
    } else {
      if (pct < 50) el.classList.add("low");
      else if (pct < 80) el.classList.add("mid");
      else el.classList.add("high");
    }
  });
}

function renderCreatine() {
  const day = getDay(currentDate);
  const btn = document.getElementById("creatineBtn");
  btn.textContent = day.creatine ? "✓ Prise" : "Pas prise";
  btn.classList.toggle("taken", day.creatine);
  const streak = creatineStreak();
  const line = document.getElementById("streakLine");
  if (streak > 0) line.innerHTML = `🔥 <strong>${streak} jour${streak > 1 ? "s" : ""}</strong> d'affilée`;
  else line.textContent = "Aucune série en cours";
}

function renderMeals() {
  const day = getDay(currentDate);
  const container = document.getElementById("meals");
  container.innerHTML = "";
  for (const meal of MEALS) {
    const items = day.meals[meal.id];
    const s = sumMeal(items);
    const div = document.createElement("div");
    div.className = "meal";
    div.innerHTML = `
      <div class="meal-head">
        <div>
          <div class="meal-name">${meal.name}</div>
          <div class="meal-totals">${items.length} aliment${items.length > 1 ? "s" : ""} · ${Math.round(s.kcal)} kcal · G ${s.g.toFixed(1)} · P ${s.p.toFixed(1)} · L ${s.l.toFixed(1)}</div>
        </div>
      </div>
      <div class="meal-items"></div>
    `;
    const itemsBox = div.querySelector(".meal-items");
    if (items.length === 0) {
      itemsBox.innerHTML = `<div class="empty">Aucun aliment</div>`;
    } else {
      items.forEach((it, idx) => {
        const m = macroFor(it);
        const row = document.createElement("div");
        row.className = "item";
        const src = it.src === "off" ? `<span class="off-source">OFF</span>`
                  : it.src === "ciqual" ? `<span class="off-source" style="background:var(--ok)">CIQUAL</span>`
                  : "";
        row.innerHTML = `
          <div class="item-info">
            <div class="item-name">${escapeHTML(it.name)}${src}</div>
            <div class="item-qty">${it.qty} g · ${Math.round(m.kcal)} kcal</div>
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <div class="item-macros">G ${m.g.toFixed(1)}<br>P ${m.p.toFixed(1)}<br>L ${m.l.toFixed(1)}</div>
            <button class="item-del" aria-label="Supprimer">🗑</button>
          </div>
        `;
        row.querySelector(".item-del").onclick = () => {
          items.splice(idx, 1);
          saveDay(); render();
        };
        itemsBox.appendChild(row);
      });
    }
    const addBtn = document.createElement("button");
    addBtn.className = "add-btn";
    addBtn.textContent = "+ Ajouter un aliment";
    addBtn.onclick = () => openAddModal(meal.id);
    itemsBox.appendChild(addBtn);
    container.appendChild(div);
  }
}

function escapeHTML(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ====== Modal ajout aliment ======
let pendingMeal = null;
let selectedFood = null;

function openAddModal(mealId) {
  pendingMeal = mealId;
  selectedFood = null;
  document.getElementById("searchInput").value = "";
  document.getElementById("ciqualSearchInput").value = "";
  document.getElementById("ciqualList").innerHTML = "";
  document.getElementById("ciqualStatus").className = "off-status";
  document.getElementById("offSearchInput").value = "";
  document.getElementById("offBarcode").value = "";
  document.getElementById("offList").innerHTML = "";
  document.getElementById("offStatus").className = "off-status";
  ["cName","cG","cP","cL","cF","cK","cM","cNa","cCa"].forEach(id => document.getElementById(id).value = "");
  document.getElementById("cSave").checked = true;
  document.getElementById("qty").value = 100;
  document.getElementById("qtyBlock").style.display = "none";
  switchTab("search");
  renderFoodList("");
  document.getElementById("addModal").classList.add("show");
  setTimeout(() => document.getElementById("searchInput").focus(), 100);
}
function closeAddModal() { document.getElementById("addModal").classList.remove("show"); }

function switchTab(tab) {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === tab));
  document.getElementById("tabSearch").style.display = tab === "search" ? "" : "none";
  document.getElementById("tabCiqual").style.display = tab === "ciqual" ? "" : "none";
  document.getElementById("tabOff").style.display = tab === "off" ? "" : "none";
  document.getElementById("tabCustom").style.display = tab === "custom" ? "" : "none";
  document.getElementById("qtyBlock").style.display = "none";
  selectedFood = null;
  // Pré-charge Ciqual au premier affichage
  if (tab === "ciqual") {
    loadCiqual();
    setTimeout(() => document.getElementById("ciqualSearchInput").focus(), 50);
  }
}

function renderFoodList(query) {
  const q = query.toLowerCase().trim();
  const list = document.getElementById("foodList");
  list.innerHTML = "";

  // Aliments perso d'abord
  const customMatches = (state.customFoods || []).filter(f =>
    !q || f.n.toLowerCase().includes(q)
  );
  customMatches.forEach((f, idx) => {
    const row = document.createElement("div");
    row.className = "food-item custom";
    const microInfo = (f.K || f.M || f.Na) ? `<div class="food-micro">K ${f.K||0} · Mg ${f.M||0} · Na ${f.Na||0} mg · F ${f.f||0}g</div>` : "";
    row.innerHTML = `
      <div style="flex:1;min-width:0">
        <div class="food-name"><span class="star">★</span>${escapeHTML(f.n)}</div>
        <div class="food-cat">Mes aliments</div>
        ${microInfo}
      </div>
      <div style="display:flex;align-items:center;gap:4px">
        <div class="food-macros">G ${f.g} · P ${f.p} · L ${f.l}</div>
        <button class="food-item-del" data-idx="${idx}" aria-label="Supprimer">×</button>
      </div>
    `;
    row.querySelector(".food-item-del").onclick = (e) => {
      e.stopPropagation();
      if (confirm(`Retirer "${f.n}" de tes aliments perso ?`)) {
        const realIdx = state.customFoods.indexOf(f);
        if (realIdx >= 0) state.customFoods.splice(realIdx, 1);
        saveSettings();
        renderFoodList(query);
      }
    };
    row.onclick = () => selectFood({ name: f.n, g: f.g, p: f.p, l: f.l, f: f.f, K: f.K, M: f.M, Na: f.Na, Ca: f.Ca });
    list.appendChild(row);
  });

  // Base locale ensuite
  const filtered = q
    ? FOODS.filter(f => f.n.toLowerCase().includes(q) || f.c.toLowerCase().includes(q))
    : FOODS;
  filtered.slice(0, 80).forEach(f => {
    const row = document.createElement("div");
    row.className = "food-item";
    const microInfo = (f.K || f.M || f.Na) ? `<div class="food-micro">K ${f.K||0} · Mg ${f.M||0} · Na ${f.Na||0} mg · F ${f.f||0}g</div>` : "";
    row.innerHTML = `
      <div>
        <div class="food-name">${escapeHTML(f.n)}</div>
        <div class="food-cat">${escapeHTML(f.c)}</div>
        ${microInfo}
      </div>
      <div class="food-macros">G ${f.g} · P ${f.p} · L ${f.l}</div>
    `;
    row.onclick = () => selectFood({ name: f.n, g: f.g, p: f.p, l: f.l, f: f.f, K: f.K, M: f.M, Na: f.Na, Ca: f.Ca });
    list.appendChild(row);
  });

  if (filtered.length === 0 && customMatches.length === 0) {
    list.innerHTML = `<div class="empty" style="padding:20px;text-align:center">Aucun résultat.<br><br>Essaie l'onglet <strong>OpenFoodFacts</strong> ou <strong>Saisie libre</strong>.</div>`;
  }
}

function selectFood(f) {
  selectedFood = f;
  document.getElementById("qtyBlock").style.display = "";
  document.getElementById("qty").focus();
  document.getElementById("qty").select();
  updatePreview();
}

function updatePreview() {
  if (!selectedFood) return;
  const qty = parseFloat(document.getElementById("qty").value) || 0;
  const factor = qty / 100;
  const g = (selectedFood.g || 0) * factor;
  const p = (selectedFood.p || 0) * factor;
  const l = (selectedFood.l || 0) * factor;
  const kcal = g * 4 + p * 4 + l * 9;
  const f = (selectedFood.f || 0) * factor;
  const K = (selectedFood.K || 0) * factor;
  const M = (selectedFood.M || 0) * factor;
  const Na = (selectedFood.Na || 0) * factor;
  const Ca = (selectedFood.Ca || 0) * factor;
  const Fe = (selectedFood.Fe || 0) * factor;
  const Zn = (selectedFood.Zn || 0) * factor;
  const VD = (selectedFood.VD || 0) * factor;
  const w3 = (selectedFood.w3 || 0) * factor;
  const hasMicro = K || M || Na || Ca || f || Fe || Zn || VD || w3;
  document.getElementById("preview").innerHTML = `
    <div class="pv-row"><span>${escapeHTML(selectedFood.name)} (${qty} g)</span><span>${Math.round(kcal)} kcal</span></div>
    <div class="pv-row"><span>Glucides nets</span><span style="color:var(--carb)">${g.toFixed(1)} g</span></div>
    <div class="pv-row"><span>Protéines</span><span style="color:var(--prot)">${p.toFixed(1)} g</span></div>
    <div class="pv-row"><span>Lipides</span><span style="color:var(--fat)">${l.toFixed(1)} g</span></div>
    ${hasMicro ? `
      <div class="pv-section">Micros</div>
      <div class="pv-row"><span>Fibres</span><span>${f.toFixed(1)} g</span></div>
      <div class="pv-row"><span>Potassium</span><span>${Math.round(K)} mg</span></div>
      <div class="pv-row"><span>Magnésium</span><span>${Math.round(M)} mg</span></div>
      <div class="pv-row"><span>Sodium</span><span>${Math.round(Na)} mg</span></div>
      <div class="pv-row"><span>Calcium</span><span>${Math.round(Ca)} mg</span></div>
      <div class="pv-row"><span>Fer</span><span>${Fe.toFixed(1)} mg</span></div>
      <div class="pv-row"><span>Zinc</span><span>${Zn.toFixed(1)} mg</span></div>
      <div class="pv-row"><span>Vit. D</span><span>${VD.toFixed(1)} µg</span></div>
      <div class="pv-row"><span>Oméga-3</span><span>${w3.toFixed(2)} g</span></div>
    ` : ""}
  `;
}

function confirmAdd() {
  // Détecter si on est en mode "saisie libre" — utiliser les champs si selectedFood n'est pas défini
  // OU si selectedFood vient du custom tab (pas de src)
  const customTabActive = document.getElementById("tabCustom").style.display !== "none";

  if (customTabActive || !selectedFood) {
    const name = document.getElementById("cName").value.trim();
    if (!name) { alert("Nom requis"); return; }
    const g = parseFloat(document.getElementById("cG").value) || 0;
    const p = parseFloat(document.getElementById("cP").value) || 0;
    const l = parseFloat(document.getElementById("cL").value) || 0;
    const f = parseFloat(document.getElementById("cF").value) || 0;
    const K = parseFloat(document.getElementById("cK").value) || 0;
    const M = parseFloat(document.getElementById("cM").value) || 0;
    const Na = parseFloat(document.getElementById("cNa").value) || 0;
    const Ca = parseFloat(document.getElementById("cCa").value) || 0;
    selectedFood = { name, g, p, l, f, K, M, Na, Ca };

    // Sauver dans base perso si demandé
    if (customTabActive && document.getElementById("cSave").checked) {
      saveCustomFood({ n: name, g, p, l, f, K, M, Na, Ca });
      state._settingsMod = Date.now();
    }
  }

  const qty = parseFloat(document.getElementById("qty").value);
  if (!qty || qty <= 0) { alert("Quantité invalide"); return; }
  const day = getDay(currentDate);
  day.meals[pendingMeal].push({ ...selectedFood, qty });
  saveDay();
  closeAddModal();
  render();
}

function saveCustomFood(food) {
  if (!state.customFoods) state.customFoods = [];
  // Évite les doublons par nom (insensible à la casse) — màj si existant
  const existingIdx = state.customFoods.findIndex(f => f.n.toLowerCase() === food.n.toLowerCase());
  if (existingIdx >= 0) {
    state.customFoods[existingIdx] = food;
  } else {
    state.customFoods.push(food);
  }
}

// ====== Ciqual (base ANSES 3484 aliments) ======
let CIQUAL = null;          // { v, src, k, d }
let CIQUAL_INDEX = null;    // tableau [{ name_lower, row }] pour recherche rapide
let ciqualLoading = false;

async function loadCiqual() {
  if (CIQUAL || ciqualLoading) return CIQUAL;
  ciqualLoading = true;
  try {
    const r = await fetch("ciqual.json");
    if (!r.ok) throw new Error("HTTP " + r.status);
    CIQUAL = await r.json();
    // Pré-construit l'index lowercase pour la recherche
    const nIdx = CIQUAL.k.indexOf("n");
    CIQUAL_INDEX = CIQUAL.d.map(row => ({
      nl: (row[nIdx] || "").toLowerCase(),
      row,
    }));
    console.log(`[Céto] Ciqual chargé : ${CIQUAL.d.length} aliments (${CIQUAL.v})`);
  } catch (e) {
    console.error("Échec chargement Ciqual:", e);
  }
  ciqualLoading = false;
  return CIQUAL;
}

function ciqualRowToFood(row) {
  if (!CIQUAL) return null;
  const e = {};
  CIQUAL.k.forEach((k, i) => e[k] = row[i]);
  const w3 = (e.ala || 0) + (e.epa || 0) + (e.dha || 0);
  return {
    name: e.n,
    g: e.g, p: e.p, l: e.l,
    f: e.f, K: e.K, M: e.M, Na: e.Na, Ca: e.Ca,
    Fe: e.Fe, Zn: e.Zn, VD: e.VD,
    w3: parseFloat(w3.toFixed(2)),
    src: "ciqual",
  };
}

async function renderCiqualList(query) {
  const list = document.getElementById("ciqualList");
  const status = document.getElementById("ciqualStatus");

  if (!CIQUAL) {
    status.className = "off-status show";
    status.innerHTML = `<span class="spinner"></span>Chargement de Ciqual (3484 aliments)…`;
    list.innerHTML = "";
    await loadCiqual();
    if (!CIQUAL) {
      status.className = "off-status show err";
      status.textContent = "Échec du chargement Ciqual.";
      return;
    }
  }

  const q = (query || "").toLowerCase().trim();
  status.className = "off-status";
  list.innerHTML = "";

  if (q.length < 2) {
    status.className = "off-status show";
    status.textContent = "Tape au moins 2 lettres (ex: avocat, saumon, brocoli)";
    return;
  }

  // Recherche : tous les termes doivent être présents
  const terms = q.split(/\s+/);
  const matches = CIQUAL_INDEX.filter(e => terms.every(t => e.nl.includes(t)));

  status.className = "off-status show";
  status.textContent = `${matches.length} aliment${matches.length > 1 ? "s" : ""} (Ciqual 2025, ANSES)`;

  matches.slice(0, 100).forEach(({ row }) => {
    const food = ciqualRowToFood(row);
    if (!food) return;
    const div = document.createElement("div");
    div.className = "food-item";
    const microInfo = `<div class="food-micro">K ${food.K||0} · Mg ${food.M||0} · Na ${food.Na||0} · Ca ${food.Ca||0} · Fe ${food.Fe||0} mg · VD ${food.VD||0}µg</div>`;
    const cat = CIQUAL.k.indexOf("c") >= 0 ? row[CIQUAL.k.indexOf("c")] : "";
    div.innerHTML = `
      <div style="flex:1;min-width:0">
        <div class="food-name">${escapeHTML(food.name)}</div>
        <div class="food-cat">${escapeHTML(cat)}</div>
        ${microInfo}
      </div>
      <div class="food-macros">G ${(food.g||0).toFixed(1)} · P ${(food.p||0).toFixed(1)} · L ${(food.l||0).toFixed(1)}</div>
    `;
    div.onclick = () => selectFood(food);
    list.appendChild(div);
  });
}

// Debounce pour la recherche Ciqual
let ciqualDebounce = null;

// ====== OpenFoodFacts ======
async function searchOFF() {
  const status = document.getElementById("offStatus");
  const list = document.getElementById("offList");
  const barcode = document.getElementById("offBarcode").value.trim();
  const query = document.getElementById("offSearchInput").value.trim();
  list.innerHTML = "";

  if (!barcode && !query) {
    status.className = "off-status show err";
    status.textContent = "Entre un nom de produit ou un code-barres";
    return;
  }

  status.className = "off-status show";
  status.innerHTML = `<span class="spinner"></span>Recherche…`;

  try {
    let products = [];
    if (barcode) {
      const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?fields=product_name,product_name_fr,brands,nutriments,code,image_small_url`;
      const r = await fetch(url);
      const data = await r.json();
      if (data.status === 1 && data.product) products = [data.product];
    } else {
      const url = `https://fr.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=25&fields=product_name,product_name_fr,brands,nutriments,code,image_small_url`;
      const r = await fetch(url);
      const data = await r.json();
      products = data.products || [];
    }

    if (products.length === 0) {
      status.className = "off-status show err";
      status.textContent = "Aucun produit trouvé.";
      return;
    }

    status.className = "off-status show";
    status.textContent = `${products.length} résultat${products.length > 1 ? "s" : ""}`;

    products.forEach(p => {
      const food = offToFood(p);
      if (!food) return;
      const row = document.createElement("div");
      row.className = "food-item";
      const microInfo = (food.K || food.M || food.Na) ? `<div class="food-micro">K ${food.K||0} · Mg ${food.M||0} · Na ${food.Na||0} mg · F ${food.f||0}g</div>` : `<div class="food-micro" style="color:var(--warn)">micros non renseignés</div>`;
      row.innerHTML = `
        <div style="flex:1;min-width:0">
          <div class="food-name">${escapeHTML(food.name)}</div>
          ${food.brand ? `<div class="food-brand">${escapeHTML(food.brand)}</div>` : ""}
          ${microInfo}
        </div>
        <div class="food-macros">G ${food.g.toFixed(1)} · P ${food.p.toFixed(1)} · L ${food.l.toFixed(1)}</div>
      `;
      row.onclick = () => selectFood(food);
      list.appendChild(row);
    });
  } catch (err) {
    status.className = "off-status show err";
    status.textContent = "Erreur réseau — vérifie ta connexion.";
  }
}

function offToFood(p) {
  const n = p.nutriments || {};
  const name = (p.product_name_fr || p.product_name || "").trim();
  if (!name) return null;
  // Macros — toujours en g/100g dans OFF
  const carbs = parseFloat(n.carbohydrates_100g) || 0;
  const fiber = parseFloat(n.fiber_100g) || 0;
  const netCarbs = Math.max(0, carbs - fiber); // glucides nets
  const food = {
    name: name + (p.brands ? ` (${p.brands.split(",")[0].trim()})` : ""),
    brand: p.brands ? p.brands.split(",")[0].trim() : "",
    g: parseFloat(netCarbs.toFixed(2)),
    p: parseFloat((parseFloat(n.proteins_100g) || 0).toFixed(2)),
    l: parseFloat((parseFloat(n.fat_100g) || 0).toFixed(2)),
    f: parseFloat(fiber.toFixed(2)),
    src: "off",
  };
  // Micros — OFF stocke en g (élément) ; on convertit en mg
  // Mais certains entrées sont déjà en mg dans le champ _100g si _unit = "mg"
  function readMineral(base) {
    const val = parseFloat(n[base + "_100g"]);
    if (isNaN(val)) return 0;
    const unit = (n[base + "_unit"] || "g").toLowerCase();
    if (unit === "mg") return Math.round(val);
    if (unit === "µg" || unit === "ug" || unit === "mcg") return Math.round(val / 1000);
    return Math.round(val * 1000); // g → mg
  }
  food.K = readMineral("potassium");
  food.M = readMineral("magnesium");
  food.Na = readMineral("sodium");
  food.Ca = readMineral("calcium");
  return food;
}

// ====== Modal réglages ======
function openSettings() {
  document.getElementById("sWeight").value = state.user.weight;
  document.getElementById("sHeight").value = state.user.height;
  document.getElementById("sAge").value = state.user.age;
  document.getElementById("sActivity").value = state.user.activity;
  renderProfilePicker();
  renderSyncSection();
  document.getElementById("settingsModal").classList.add("show");
}

function renderSyncSection() {
  const enabled = syncEnabled();
  document.getElementById("syncEnableBtn").style.display = enabled ? "none" : "";
  document.getElementById("syncPullBtn").style.display = enabled ? "" : "none";
  document.getElementById("syncDisableBtn").style.display = enabled ? "" : "none";
  document.getElementById("syncTokenInput").style.display = enabled ? "none" : "";
  // Met à jour l'icône large dans le modal en fonction de l'état header
  const big = document.getElementById("syncIconBig");
  const small = document.getElementById("syncIcon");
  if (big && small) {
    big.textContent = small.textContent;
    big.className = "sync-icon " + (small.className.replace("sync-icon", "").trim() || "off");
  }
}
function closeSettings() { document.getElementById("settingsModal").classList.remove("show"); }

function renderProfilePicker() {
  const box = document.getElementById("profilePick");
  box.innerHTML = "";
  for (const key of Object.keys(PROFILES)) {
    const p = PROFILES[key];
    const el = document.createElement("div");
    el.className = "pp" + (state.profile === key ? " active" : "");
    el.innerHTML = `<span class="pp-name">${p.name}</span><span class="pp-macro">${p.macros.g}/${p.macros.p}/${p.macros.l}</span>`;
    el.onclick = () => {
      state.profile = key;
      state.targets = computeTargets(state.user, state.profile);
      saveSettings();
      renderProfilePicker();
      render();
    };
    box.appendChild(el);
  }
  document.getElementById("profileTip").textContent = PROFILES[state.profile].tip;
}

function recalcTargets() {
  state.user.weight = parseFloat(document.getElementById("sWeight").value) || state.user.weight;
  state.user.height = parseFloat(document.getElementById("sHeight").value) || state.user.height;
  state.user.age = parseInt(document.getElementById("sAge").value, 10) || state.user.age;
  state.user.activity = parseFloat(document.getElementById("sActivity").value) || state.user.activity;
  state.targets = computeTargets(state.user, state.profile);
  saveSettings();
  render();
  closeSettings();
}

function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `keto-tracker-${todayISO()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function resetDay() {
  if (!confirm("Effacer tous les aliments du jour affiché ?")) return;
  if (state.days[currentDate]) {
    state.days[currentDate].meals = { breakfast: [], lunch: [], snack: [], dinner: [] };
    saveDay();
    render();
  }
}

// ====== Listeners ======
document.getElementById("prevDay").onclick = () => shiftDate(-1);
document.getElementById("nextDay").onclick = () => shiftDate(1);
document.getElementById("openSettings").onclick = openSettings;
document.getElementById("closeSettings").onclick = closeSettings;
document.getElementById("closeAdd").onclick = closeAddModal;
document.getElementById("recalcBtn").onclick = recalcTargets;
document.getElementById("enrichBtn").onclick = () => {
  const res = enrichExistingMeals(true);
  const box = document.getElementById("enrichResult");
  let msg = `✓ ${res.enriched} aliment(s) mis à jour depuis la base.`;
  if (res.unmatched.length > 0) {
    msg += `<br><br><strong>Sans micros (introuvables) :</strong> ${res.unmatched.slice(0, 10).join(", ")}${res.unmatched.length > 10 ? "…" : ""}<br><em>→ Ajoute-les en saisie libre avec leurs micros pour les enregistrer.</em>`;
  }
  box.innerHTML = msg;
  box.style.display = "block";
  render();
};
document.getElementById("exportBtn").onclick = exportData;
document.getElementById("resetDayBtn").onclick = resetDay;

// Sync handlers
document.getElementById("syncEnableBtn").onclick = async () => {
  const token = document.getElementById("syncTokenInput").value.trim();
  if (!token) { alert("Colle d'abord ton token GitHub"); return; }
  const btn = document.getElementById("syncEnableBtn");
  btn.disabled = true;
  btn.textContent = "Activation…";
  const ok = await enableSync(token);
  btn.disabled = false;
  btn.textContent = "Activer la synchronisation";
  if (ok) {
    document.getElementById("syncTokenInput").value = "";
    renderSyncSection();
    alert("✓ Sync activée. Tes données sont sauvegardées dans un gist GitHub privé.");
  } else {
    alert("Échec : vérifie que le token a bien le scope « gist » et qu'il n'est pas expiré.");
  }
};
document.getElementById("syncPullBtn").onclick = async () => {
  await runPull({ announce: true });
};
document.getElementById("syncDisableBtn").onclick = () => {
  if (!confirm("Désactiver la sync et oublier le token ? Le gist GitHub reste, tu peux le supprimer manuellement sur gist.github.com.")) return;
  disableSync();
  renderSyncSection();
};
document.getElementById("openSyncStatus").onclick = () => {
  if (syncEnabled()) {
    runPull({ announce: true });
  } else {
    openSettings();
  }
};
document.getElementById("confirmAdd").onclick = confirmAdd;
document.getElementById("searchInput").addEventListener("input", e => renderFoodList(e.target.value));
document.getElementById("qty").addEventListener("input", updatePreview);
document.querySelectorAll(".tab").forEach(t => t.onclick = () => switchTab(t.dataset.tab));

document.getElementById("ciqualSearchInput").addEventListener("input", e => {
  clearTimeout(ciqualDebounce);
  const val = e.target.value;
  ciqualDebounce = setTimeout(() => renderCiqualList(val), 120);
});

document.getElementById("offSearchBtn").onclick = searchOFF;
document.getElementById("offSearchInput").addEventListener("keydown", e => { if (e.key === "Enter") searchOFF(); });
document.getElementById("offBarcode").addEventListener("keydown", e => { if (e.key === "Enter") searchOFF(); });

["cName", "cG", "cP", "cL", "cF", "cK", "cM", "cNa", "cCa"].forEach(id => {
  document.getElementById(id).addEventListener("input", () => {
    const name = document.getElementById("cName").value.trim();
    const g = parseFloat(document.getElementById("cG").value);
    const p = parseFloat(document.getElementById("cP").value);
    const l = parseFloat(document.getElementById("cL").value);
    if (name && (!isNaN(g) || !isNaN(p) || !isNaN(l))) {
      selectedFood = {
        name,
        g: g || 0, p: p || 0, l: l || 0,
        f: parseFloat(document.getElementById("cF").value) || 0,
        K: parseFloat(document.getElementById("cK").value) || 0,
        M: parseFloat(document.getElementById("cM").value) || 0,
        Na: parseFloat(document.getElementById("cNa").value) || 0,
        Ca: parseFloat(document.getElementById("cCa").value) || 0,
      };
      document.getElementById("qtyBlock").style.display = "";
      updatePreview();
    }
  });
});

document.getElementById("creatineBtn").onclick = () => {
  const day = getDay(currentDate);
  day.creatine = !day.creatine;
  saveDay();
  render();
};

document.getElementById("addModal").addEventListener("click", e => {
  if (e.target.id === "addModal") closeAddModal();
});
document.getElementById("settingsModal").addEventListener("click", e => {
  if (e.target.id === "settingsModal") closeSettings();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Précharge Ciqual en arrière-plan
setTimeout(() => loadCiqual(), 500);

// Backup de sécurité : sauvegarde l'état actuel sous une clé séparée à chaque chargement
// (rotation des 5 derniers backups)
function snapshotBackup() {
  try {
    const now = Date.now();
    const key = `${KEY}.backup.${now}`;
    localStorage.setItem(key, localStorage.getItem(KEY) || "");
    // Garder les 5 plus récents seulement
    const backups = Object.keys(localStorage)
      .filter(k => k.startsWith(KEY + ".backup."))
      .sort()
      .reverse();
    backups.slice(5).forEach(k => localStorage.removeItem(k));
  } catch (e) { console.warn("Backup failed:", e); }
}
snapshotBackup();

// Init sync : N'AUTO-PULL PAS au chargement (sécurité après incident).
// L'utilisateur doit utiliser "↓ Forcer récupération" manuellement.
if (syncEnabled()) {
  lastPushedSnapshot = JSON.stringify(snapshotForSync());
  setSyncStatus("ok", "Activée — utilise ↓ pour récupérer");
} else {
  setTimeout(() => setSyncStatus("off"), 100);
}

// Migration silencieuse au chargement
const migrated = enrichExistingMeals(false);
if (migrated.enriched > 0) {
  console.log(`[Céto] ${migrated.enriched} aliment(s) enrichi(s) avec micros depuis la base.`);
}
if (migrated.unmatched.length > 0) {
  console.log("[Céto] Aliments sans micros (introuvables dans la base) :", migrated.unmatched);
}

render();
