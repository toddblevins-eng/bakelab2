import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "react";

// ---------------------------------------------------------------------------
// BakeLab Production Gantt  ·  v5
// Recipe library (save / load / new) feeding two production slots,
// baker's-% with a balancing main flour, auto batch count, draggable schedule.
// ---------------------------------------------------------------------------

const STORAGE_KEY = "bakelab-gantt-config-v8";
const PX = 1.7;   // pixels per minute
const SNAP = 5;   // drag snap, minutes

const uid = () => Math.random().toString(36).slice(2, 9);
const mk = (name, pct) => ({ id: uid(), name, pct });
const mkL = (name, pct, factor) => ({ id: uid(), name, pct, factor });
// "When added": stored as `when` on each liquid and inclusion ("" = automatic). A liquid that is in the scald is derived from the scald settings.
const WHEN_VALUES = ["autolyse", "mix", "fold1", "fold2", "fold3"];
const WHEN_LABEL = { autolyse: "Autolyse", mix: "Mix", fold1: "Fold 1", fold2: "Fold 2", fold3: "Fold 3", scald: "Scald", end: "End of mix" };
const cleanWhen = (v) => (WHEN_VALUES.indexOf(v) !== -1 ? v : "");
// An inclusion can also be "Scald": soaked in the scald liquid first (e.g. toasted oats). It is NOT flour, so it never counts toward total flour or baker's %.
const cleanIncWhen = (v) => (v === "scald" ? "scald" : cleanWhen(v));
const incScaldLiqPct = (f) => { const v = f ? f.scaldLiq : undefined; return (v !== undefined && v !== null && v !== "" && Number.isFinite(+v)) ? Math.max(0, +v) : 200; };

// deep-copy a recipe with fresh ingredient ids (so slots never share refs)
const DDT_DEFAULT_C = (76 - 32) * 5 / 9; // 76°F target dough temp, stored internally in °C
const cloneRecipe = (r) => ({
  name: r.name, loafWeight: r.loafWeight, shape: r.shape || "round", water: r.water, salt: r.salt, levain: r.levain,
  levHyd: r.levHyd ?? 80, levInoc: r.levInoc ?? 10, levRefInoc: r.levRefInoc ?? 10, levBuildHrs: r.levBuildHrs ?? 5, levRefTemp: r.levRefTemp ?? 24,
  levWhole: r.levWhole ?? 0, levExpNote: r.levExpNote || "",
  levSugar: r.levSugar ?? 0, levSugarName: r.levSugarName || "",
  levSeedHyd: r.levSeedHyd ?? "", levSeedName: r.levSeedName || "",
  ddt: r.ddt ?? DDT_DEFAULT_C,
  bakeTemp: r.bakeTemp ?? 245, bakeMin: r.bakeMin ?? 45, steamMin: r.steamMin ?? 20,
  autolyse: r.autolyse ?? 45,
  calNote: r.calNote || "",
  bassinage: !!r.bassinage,
  bassinagePct: r.bassinagePct ?? 8,
  notes: r.notes || "",
  price: r.price ?? 0,
  scald: !!r.scald, scaldFlour: r.scaldFlour || "", scaldPct: r.scaldPct ?? 10, scaldHyd: r.scaldHyd ?? 500, scaldLiquid: r.scaldLiquid || "", scaldMethod: r.scaldMethod === "poured" ? "poured" : "cooked",
  flours: r.flours.map((f) => mk(f.name, f.pct)),
  inclusions: r.inclusions.map((f) => ({ ...mk(f.name, f.pct), when: cleanIncWhen(f.when), ...((f.waterPct !== undefined && f.waterPct !== null && f.waterPct !== "") ? { waterPct: f.waterPct } : {}), ...((f.scaldLiq !== undefined && f.scaldLiq !== null && f.scaldLiq !== "") ? { scaldLiq: f.scaldLiq } : {}) })),
  liquids: (r.liquids || []).map((l) => ({ ...mkL(l.name, l.pct, l.factor ?? 100), when: cleanWhen(l.when) })),
});
const blankRecipe = () => ({ name: "New recipe", loafWeight: 850, shape: "round", flours: [mk("Bread flour", 100)], water: 75, salt: 2, levain: 20, levHyd: 80, levInoc: 10, levRefInoc: 10, levBuildHrs: 5, levRefTemp: 24, levWhole: 0, levExpNote: "", levSugar: 0, levSugarName: "", levSeedHyd: "", levSeedName: "", ddt: DDT_DEFAULT_C, bakeTemp: 245, bakeMin: 45, steamMin: 20, autolyse: 45, calNote: "", bassinage: false, bassinagePct: 8, notes: "", price: 0, scald: false, scaldFlour: "", scaldPct: 10, scaldHyd: 500, scaldLiquid: "", scaldMethod: "cooked", inclusions: [], liquids: [] });

// ---- Library recipes remember when they were last saved, and the version from before that save (one step back) ----
const CORE_META = ["updatedAt", "updateKind", "prev", "prevAt", "log"];
const coreContent = (r) => { const o = { ...r }; CORE_META.forEach((k) => { delete o[k]; }); return o; };
const stripIds = (x) => (Array.isArray(x) ? x.map(stripIds) : (x && typeof x === "object" ? Object.fromEntries(Object.keys(x).filter((k) => k !== "id").sort().map((k) => [k, stripIds(x[k])])) : x));
// "did anything change?" ignores row ids and the stamp itself; a legacy recipe is normalised the same way a save would
const sameCoreContent = (a, b) => JSON.stringify(stripIds(cloneRecipe(coreContent(a)))) === JSON.stringify(stripIds(cloneRecipe(coreContent(b))));
const stampCore = (old, next, kind) => {
  const now = new Date().toISOString();
  if (!old) return { ...coreContent(next), id: next.id, updatedAt: now, updateKind: "created", log: [{ at: now, kind: "created", changes: ["Recipe created"] }] };
  if (sameCoreContent(old, next)) return { ...coreContent(next), id: next.id, ...(old.updatedAt ? { updatedAt: old.updatedAt, updateKind: old.updateKind || "saved" } : {}), ...(old.prev ? { prev: old.prev, prevAt: old.prevAt || "" } : {}), ...(old.log ? { log: old.log } : {}) };
  const entry = { at: now, kind: kind || "saved", changes: diffCore(old, next) };
  return { ...coreContent(next), id: next.id, updatedAt: now, updateKind: kind || "saved", prev: coreContent(old), prevAt: old.updatedAt || "", log: [entry, ...(Array.isArray(old.log) ? old.log : (old.updatedAt && old.prev ? logEntries(old) : []))].slice(0, LOG_MAX) };
};
// Revert = go back to the snapshot. It is deliberately one-way: the snapshot is consumed, so there is nothing further back. Bake notes are a log, so they stay.
const revertCore = (cur) => {
  if (!cur || !cur.prev) return cur;
  const now = new Date().toISOString(), entry = { at: now, kind: "reverted", changes: ["Reverted to the version from " + (cur.prevAt ? fmtStamp(cur.prevAt) : "before the last save")].concat(diffCore(cur, cur.prev)) };
  return { ...cur.prev, id: cur.id, notes: cur.notes ?? cur.prev.notes ?? "", updatedAt: now, updateKind: "reverted", log: [entry, ...logEntries(cur)].slice(0, LOG_MAX) };
};
// ---- Change log: a plain-English summary of what a save changed, kept per recipe (newest first, capped) ----
const LOG_MAX = 30;
const nz = (v) => { const n = Math.round((+v || 0) * 100) / 100; return String(n); };
const DIFF_SCALARS = [["name", "Name", ""], ["loafWeight", "Loaf weight", " g"], ["water", "Water", "%"], ["salt", "Salt", "%"], ["levain", "Levain", "%"], ["levHyd", "Levain hydration", "%"], ["levInoc", "Levain inoculation", "%"], ["levBuildHrs", "Levain build time", " h"], ["levSugar", "Levain sugar", "%"], ["autolyse", "Autolyse", " min"], ["price", "Price", ""], ["scaldPct", "Scald flour", "%"], ["scaldHyd", "Scald hydration", "%"]];
const diffCore = (a, b) => {
  const A = cloneRecipe(coreContent(a)), B = cloneRecipe(coreContent(b)), out = [];
  const shapeName = (k) => (typeof proofInfo === "function" ? (proofInfo(k).label || k) : k);
  DIFF_SCALARS.forEach(([k, label, u]) => {
    const x = A[k], y = B[k];
    if (JSON.stringify(x ?? "") === JSON.stringify(y ?? "")) return;
    if (k === "name") out.push("Renamed from “" + x + "” to “" + y + "”");
    else out.push(label + " " + (x === "" || x == null ? "set" : nz(x) + u + " →") + " " + (x === "" || x == null ? "" : "") + nz(y) + u);
  });
  if (A.shape !== B.shape) out.push("Container " + shapeName(A.shape) + " → " + shapeName(B.shape));
  if (!!A.scald !== !!B.scald) out.push(B.scald ? "Scald turned on" : "Scald turned off");
  const rows = (label, xs, ys, main) => {
    const mx = new Map(xs.map((r, i) => [String(r.name || "").toLowerCase(), { r, i }])), my = new Map(ys.map((r, i) => [String(r.name || "").toLowerCase(), { r, i }]));
    ys.forEach((r, i) => { const k = String(r.name || "").toLowerCase(); if (!mx.has(k)) out.push((main && i === 0 ? "Main " + label + " is now " : "Added " + label + " ") + (r.name || "unnamed") + (main && i === 0 ? "" : " " + nz(r.pct) + "%")); else { const o = mx.get(k).r; if (!(main && i === 0) && nz(o.pct) !== nz(r.pct)) out.push((r.name || "unnamed") + " " + nz(o.pct) + "% → " + nz(r.pct) + "%"); if (JSON.stringify(o.when || "") !== JSON.stringify(r.when || "")) out.push((r.name || "unnamed") + " now goes in at a different point"); } });
    xs.forEach((r) => { const k = String(r.name || "").toLowerCase(); if (!my.has(k)) out.push("Removed " + (r.name || "unnamed")); });
  };
  rows("flour", A.flours || [], B.flours || [], true);
  rows("inclusion", A.inclusions || [], B.inclusions || [], false);
  rows("liquid", A.liquids || [], B.liquids || [], false);
  if (!out.length) out.push("Other settings adjusted");
  return out;
};
const logEntries = (r) => (r && Array.isArray(r.log) && r.log.length ? r.log : (r && r.prev && r.updatedAt ? [{ at: r.updatedAt, kind: r.updateKind || "saved", changes: diffCore(r.prev, r) }] : (r && r.updatedAt ? [{ at: r.updatedAt, kind: r.updateKind || "saved", changes: r.updateKind === "created" ? ["Recipe created"] : [] }] : [])));
const fmtStamp = (iso) => { try { return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } };
const coreStampText = (r) => (r && r.updatedAt ? ({ created: "Created", reverted: "Reverted" }[r.updateKind] || "Updated") + " " + fmtStamp(r.updatedAt) : "Last updated: not recorded");

// date helpers — defined early because DEFAULT_SLOTS uses them at module-eval time
const todayISO = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const addDaysISO = (iso, n) => { try { const d = new Date((iso || todayISO()) + "T00:00:00"); d.setDate(d.getDate() + n); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); } catch (e) { return todayISO(); } };
const dateDiffDays = (a, b) => { try { return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000); } catch (e) { return 0; } };
const RUN_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Builds "June 19, 20, 21" from a mix day + N bake days (mix+1..mix+N). Re-prefixes month if dates cross a boundary.
const buildRunName = (mixISO, nBakeDays) => {
  if (!mixISO) return "New run";
  const list = [mixISO];
  for (let i = 1; i <= Math.max(1, nBakeDays); i++) list.push(addDaysISO(mixISO, i));
  let out = "", lastM = null;
  list.forEach((iso, idx) => { const p = (iso || "").split("-"); const m = +p[1], d = +p[2]; if (m !== lastM) { out += (idx === 0 ? "" : ", ") + (RUN_MONTHS[m - 1] || "") + " " + d; lastM = m; } else { out += ", " + d; } });
  return out.trim();
};
const fmtShortDay = (iso) => { try { if (!iso) return "—"; const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }); } catch (e) { return iso; } };
const fmtMixDay = (iso) => { try { if (!iso) return ""; const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" }); } catch (e) { return ""; } };
const sessionLoaves = (slot, si) => { const ss = slot.sessions || []; if (si === 0) return Math.max(0, (slot.loaves || 0) - ss.slice(1).reduce((a, s) => a + Math.max(0, +(s.loaves) || 0), 0)); return Math.max(0, +(ss[si] && ss[si].loaves) || 0); };
const remixName = (base, iso) => { const [y, m, d] = (iso || todayISO()).split("-"); return `${(base || "Recipe").replace(/\s+/g, "_")}_remix_${d}${m}${y.slice(2)}`; };
// ===========================================================================
// Pantry: ingredient prices + stock  ->  cost per loaf, shortage flags, run profit
// ===========================================================================
// Everything is converted to a BASE unit: grams (mass and volume, volume via density) or "each".
// Stock and reorder points are stored in base units and shown in the item's own pack unit.
// Proofing containers. Stored on the recipe as `shape`; "round" and "oval" keep their old keys so existing recipes are untouched.
const PROOF_CONTAINERS = [
  { key: "round", label: "Round", count: "Round bannetons" },
  { key: "oval", label: "Oval", count: "Oval bannetons" },
  { key: "pullman1", label: "1 lb Pullman", count: "1 lb Pullman pans" },
  { key: "pullman2", label: "2 lb Pullman", count: "2 lb Pullman pans" },
];
const proofInfo = (k) => PROOF_CONTAINERS.find((c) => c.key === k) || PROOF_CONTAINERS[0];
// ---- Equipment (shared by every run). A mixer is limited by the GROSS FLOUR in a mix; an oven holds a different number of each pan type. ----
const DEFAULT_EQUIPMENT = {
  mixers: [{ id: "mx_spiral", name: "Large spiral mixer", flourKg: 0 }],
  fridges: [{ id: "fr_walkin", name: "Walk-in fridge" }, { id: "fr_reachin", name: "Reach-in fridge" }],
  ovens: [
    { id: "ov_icombi", name: "Rational iCombi Pro", boule: 12, pullman1: 0, pullman2: 0, preheatMin: 45, recoverMin: 7 },
    { id: "ov_dutch4", name: "Dutch oven oven (holds 4)", boule: 4, pullman1: 0, pullman2: 0, preheatMin: 45, recoverMin: 7 },
    { id: "ov_dutch2", name: "Dutch oven oven (holds 2)", boule: 2, pullman1: 0, pullman2: 0, preheatMin: 45, recoverMin: 7 },
  ],
};
const eqNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const cleanEquipment = (e) => {
  const mixers = (Array.isArray(e && e.mixers) ? e.mixers : []).filter((x) => x && typeof x === "object" && x.id).map((x) => ({ id: String(x.id), name: String(x.name || "Mixer"), flourKg: eqNum(x.flourKg) }));
  const ovens = (Array.isArray(e && e.ovens) ? e.ovens : []).filter((x) => x && typeof x === "object" && x.id).map((x) => ({ id: String(x.id), name: String(x.name || "Oven"), boule: Math.floor(eqNum(x.boule)), pullman1: Math.floor(eqNum(x.pullman1)), pullman2: Math.floor(eqNum(x.pullman2)), preheatMin: Number.isFinite(+x.preheatMin) && x.preheatMin !== "" && x.preheatMin !== null ? Math.max(0, Math.round(+x.preheatMin)) : 45, recoverMin: Number.isFinite(+x.recoverMin) && x.recoverMin !== "" && x.recoverMin !== null ? Math.max(0, Math.round(+x.recoverMin)) : 7 }));
  const fridges = Array.isArray(e && e.fridges) ? e.fridges.filter((x) => x && typeof x === "object" && x.id).map((x) => ({ id: String(x.id), name: String(x.name || "Refrigerator") })) : DEFAULT_EQUIPMENT.fridges.map((x) => ({ ...x }));
  return { mixers, ovens, fridges };
};
// round and oval share the "boule" number; each Pullman size has its own
const ovenKey = (shape) => (shape === "pullman1" || shape === "pullman2" ? shape : "boule");
const ovenShapeCap = (oven, shape) => (oven ? Math.max(0, Math.floor(+oven[ovenKey(shape)] || 0)) : 0);
// Flour physically in the mixer, in recipe-% units: every flour line (scald flour included) plus the flour inside the levain build (feed flour and the flour in the seed, same maths as costing).
const grossFlourUnits = (t, refH) => {
  let f = 0; ingLines(t).forEach((l) => { if (l.key.indexOf("fl_") === 0 || l.key === "scf") f += l.pct; });
  const lev = +t.levain || 0, H = +t.levHyd || 80, I = Math.max(0.1, +t.levInoc || 10);
  return f + levainSplit(lev, H, I, seedHydOf(t, refH)).flourTot;
};
const MASS_G = { g: 1, kg: 1000, lb: 453.592, oz: 28.3495 };
const VOL_ML = { mL: 1, L: 1000 };
const PACK_UNITS = ["kg", "g", "lb", "oz", "L", "mL", "each"];
const normName = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Ingredient groups. Stored on each pantry item as `group` ("" = Ungrouped); the Plan / Recipe dropdowns read the Pantry by group.
const ING_GROUPS = [
  { key: "flour", label: "Flour" },
  { key: "dry", label: "Dry ingredients" },
  { key: "wet", label: "Wet ingredients" },
  { key: "dryinc", label: "Dry inclusions" },
  { key: "freshinc", label: "Fresh inclusions" },
  { key: "cheese", label: "Cheeses" },
];
const groupLabel = (k) => (ING_GROUPS.find((g) => g.key === k) || { label: "Ungrouped" }).label;
const validGroup = (k) => (ING_GROUPS.some((g) => g.key === k) ? k : "");
// Which groups each kind of dropdown offers. Inclusions take everything that is not a flour (sugar, butter and cheese are all added post-mix).
const KIND_GROUPS = { flour: ["flour"], liquid: ["wet"], inclusion: ["dry", "wet", "dryinc", "freshinc", "cheese", ""] };
// Best-guess grouping by name, first match wins; anything unmatched stays Ungrouped for the baker to sort.
const GROUP_RULES = [
  ["cheese", /cheese|cheddar|gruy[eè]re|asiago|parmesan|parmigiano|mozzarella|\bfeta\b|gouda|havarti|\bbrie\b|manchego|pecorino|romano|provolone|monterey|emmental|comt[eé]|fontina|ricotta|mascarpone|gorgonzola|\bswiss\b/],
  ["flour", /flour|semolina|durum|\bspelt\b|kamut|einkorn|emmer|farina|\batta\b/],
  ["dry", /powder|powdered/],
  ["dry", /(dried|dehydrated)\s+(rosemary|thyme|basil|oregano|sage|parsley|dill|chives?|mint|tarragon|marjoram|herbs?)/],
  ["dryinc", /\bdried\b|dehydrated|freeze.?dried/],
  ["freshinc", /\bfresh\b|zest|scallion|green onion|\bonions?\b|\bgarlic\b|jalape|bell pepper|tomato|zucchini|carrot|spinach|\bkale\b|mushroom|potato|shallot|\bleeks?\b|cucumber|beet|squash|\bchives?\b/],
  ["wet", /\bmilk\b|buttermilk|\beggs?\b|molasses|honey|\boil\b|butter|\bcream\b|yogh?urt|kefir|syrup|\bwater\b|vanilla|juice|vinegar|\blard\b|shortening|ghee|brandy|\brum\b|\bbeer\b|\bwine\b|puree|purée|\bmaple\b|agave/],
  ["dryinc", /raisin|currant|cranberr|cherr|apricot|\bfigs?\b|\bdates?\b|prune|walnut|pecan|almond|hazelnut|pistachio|cashew|peanut|\bnuts?\b|seeds?\b|sunflower|pepita|sesame|poppy|\bflax|\bchia\b|chocolate|\bchips?\b|coconut|\boats?\b|cacao/],
  ["dry", /\bsalt\b|sugar|spice|pepper|cinnamon|nutmeg|ginger|cumin|paprika|cardamom|cloves?\b|allspice|coriander|turmeric|yeast|baking|\bmalt\b|cornstarch|starch|gluten|lecithin|fennel|caraway|\banise?\b|cayenne|chil[ie]|cocoa|za.?atar/],
];
const guessGroup = (name) => { const n = String(name || "").toLowerCase(); if (!n.trim()) return ""; for (const [g, re] of GROUP_RULES) if (re.test(n)) return g; return ""; };
const blankPantryItem = (name, group) => ({ id: uid(), name: name || "New item", aliases: "", packSize: 0, packUnit: "kg", packPrice: 0, density: 1, onHandBase: 0, reorderBase: 0, leadDays: 0, supplier: "", usage: "recipe", perLoafQty: 0, perRunQty: 0, group: group === undefined ? guessGroup(name) : group });
const unitBase = (it) => (it.packUnit === "each" ? 1 : MASS_G[it.packUnit] ? MASS_G[it.packUnit] : VOL_ML[it.packUnit] ? VOL_ML[it.packUnit] * (+it.density || 1) : 0);
const packBase = (it) => (+it.packSize || 0) * unitBase(it);
const costPerBase = (it) => { const pb = packBase(it); return pb > 0 && +it.packPrice > 0 ? (+it.packPrice) / pb : 0; };
const pantryFind = (pantry, name) => {
  const n = normName(name); if (!n) return null;
  return pantry.find((it) => normName(it.name) === n || String(it.aliases || "").split(/[,;]/).some((a) => normName(a) === n)) || null;
};
const money = (x) => { const v = Math.round((+x || 0) * 100) / 100; return (v < 0 ? "−" : "") + "$" + Math.abs(v).toFixed(2); };
// Show a quantity in the item's pack unit, but drop to the finer unit under one pack unit (0.05 kg of salt is "52 g").
const qtyText = (base, it) => {
  if (it.packUnit === "each") return (Math.round(base * 10) / 10) + " ea";
  const u = unitBase(it) || 1, v = base / u;
  if (v >= 1 || !(base > 0)) return (v >= 100 ? Math.round(v) : Math.round(v * 100) / 100) + " " + it.packUnit;
  if (it.packUnit === "kg") return Math.round(base) + " g";
  if (it.packUnit === "L") return Math.round(v * 1000) + " mL";
  if (it.packUnit === "lb") return (Math.round(v * 16 * 10) / 10) + " oz";
  return (Math.round(v * 100) / 100) + " " + it.packUnit;
};

// Cost + demand for the open run. Pure: everything it needs is an argument.
//  - dough lines (flours, liquids, salt, inclusions) come from the batch weigh-outs (buffers included, so waste is costed)
//  - the "Levain" line is NOT an ingredient: the flour in the levain BUILD (plus the starter seed's flour) is, and it is
//    assigned to the pantry items chosen in settings (white / whole-grain), split across recipes by their levain share
//  - water is free; packaging is per-loaf or per-run; kitchen rental is spread per loaf
//  - anything not in the pantry, or without a price, is reported as missing and lowers the coverage figure
const computeRunCosts = ({ plan, types, builds, pantry, settings, refHyd, rentalHours, rentalRate, sold }) => {
  const per = types.map(() => ({ use: {}, unmatched: {} }));
  const loavesOf = (ti) => (plan.summaries[ti] ? plan.summaries[ti].loaves : 0);
  const byId = {}; pantry.forEach((it) => { byId[it.id] = it; });
  const addUse = (ti, name, g) => {
    if (!(g > 0) || normName(name) === "water") return;
    const it = pantryFind(pantry, name);
    if (it) per[ti].use[it.id] = (per[ti].use[it.id] || 0) + g;
    else per[ti].unmatched[name] = (per[ti].unmatched[name] || 0) + g;
  };
  plan.list.forEach((b) => {
    const t = types[b.ti]; if (!t) return;
    ingLines(t).forEach((l) => {
      const g = (b.weights[l.key] || 0) * scaldBufFor(t, l.key, false);
      if (l.key.indexOf("fl_") === 0 || l.key.indexOf("in_") === 0 || l.key.indexOf("lq_") === 0 || l.key === "salt" || l.key === "scf" || l.key === "scl" || l.key === "scx" || l.key === "lsg") addUse(b.ti, l.matchName || l.name, g);
    });
  });
  (builds || []).forEach((bd) => {
    const sumLev = bd.items.reduce((a, x) => a + x.levW, 0);
    if (!(sumLev > 0)) return;
    const flour = bd.flourL + bd.seedL * 100 / (100 + (+bd.seedHyd || +refHyd || 80));
    const w = Math.max(0, Math.min(100, +bd.whole || 0)) / 100;
    bd.items.forEach((x) => {
      const b = plan.list[x.gi]; if (!b) return;
      const share = x.levW / sumLev;
      [[flour * (1 - w) * share, settings.levainWhiteId, "Levain flour"], [flour * w * share, settings.levainWholeId, "Levain flour (whole grain)"]].forEach(([g, id, label]) => {
        if (!(g > 0)) return;
        const it = id ? byId[id] : null;
        if (it) per[b.ti].use[it.id] = (per[b.ti].use[it.id] || 0) + g;
        else per[b.ti].unmatched[label] = (per[b.ti].unmatched[label] || 0) + g;
      });
    });
  });
  const totalLoaves = types.reduce((a, _, ti) => a + loavesOf(ti), 0);
  pantry.forEach((it) => {
    if (it.usage === "perLoaf" && +it.perLoafQty > 0) types.forEach((_, ti) => { const lv = loavesOf(ti); if (lv > 0) per[ti].use[it.id] = (per[ti].use[it.id] || 0) + it.perLoafQty * lv; });
    else if (it.usage === "perRun" && +it.perRunQty > 0 && totalLoaves > 0) types.forEach((_, ti) => { const lv = loavesOf(ti); if (lv > 0) per[ti].use[it.id] = (per[ti].use[it.id] || 0) + it.perRunQty * lv / totalLoaves; });
  });
  const rate = +rentalRate || 0, hours = +rentalHours || 0, rentalTotal = rate * hours;
  const items = {}, missing = {}; let totalG = 0, pricedG = 0;
  const noteMissing = (name, g, reason) => { const m = missing[name] || (missing[name] = { name, grams: 0, reason }); m.grams += g; };
  const recipes = types.map((t, ti) => {
    const loaves = loavesOf(ti);
    let ing = 0, pkg = 0;
    Object.keys(per[ti].use).forEach((id) => {
      const it = byId[id], q = per[ti].use[id], cpb = costPerBase(it), c = q * cpb;
      if (it.usage === "recipe") { ing += c; totalG += q; if (cpb > 0) pricedG += q; else noteMissing(it.name, q, "no price"); }
      else { pkg += c; if (!(cpb > 0)) noteMissing(it.name, q, "no price"); }
      const a = items[id] || (items[id] = { id, name: it.name, base: it.packUnit === "each" ? "each" : "g", qty: 0, cost: 0 });
      a.qty += q; a.cost += c;
    });
    Object.keys(per[ti].unmatched).forEach((name) => { const g = per[ti].unmatched[name]; totalG += g; noteMissing(name, g, "not in Pantry"); });
    const rental = totalLoaves > 0 ? rentalTotal * loaves / totalLoaves : 0;
    const cost = ing + pkg + rental;
    const hasSold = sold && sold[ti] !== undefined && sold[ti] !== null && sold[ti] !== "";
    const soldN = hasSold ? Math.max(0, +sold[ti] || 0) : loaves;
    const price = +(t && t.price) || 0;
    const revenue = soldN * price;
    const pl = loaves > 0 ? loaves : 1;
    return { ti, name: t.name, loaves, sold: soldN, price, ing, pkg, rental, cost, perLoaf: cost / pl, ingPerLoaf: ing / pl, pkgPerLoaf: pkg / pl, rentalPerLoaf: rental / pl, revenue, margin: revenue - cost };
  }).filter((r) => r.loaves > 0);
  const sum = (k) => recipes.reduce((a, r) => a + r[k], 0);
  const totals = { ing: sum("ing"), pkg: sum("pkg"), rental: sum("rental"), cost: sum("cost"), revenue: sum("revenue"), margin: sum("margin"), loaves: sum("loaves"), sold: sum("sold") };
  const demand = {}; Object.keys(items).forEach((id) => { demand[id] = items[id].qty; });
  return { recipes, items: Object.keys(items).map((id) => items[id]), missing: Object.keys(missing).map((k) => missing[k]), coverage: totalG > 0 ? pricedG / totalG : 1, totals, demand, inputs: { rentalHours: hours, rate }, rentalTotal };
};

// Shortage flags: need (run demand) vs have (counted stock). short = can't cover the run; low = covers it but ends below the
// reorder point. buy = enough packs to cover the run AND restore the reorder point. orderBy = mix day minus supplier lead time.
const stockCheck = (demand, pantry, mixISO, nowISO) => {
  const rows = [];
  pantry.forEach((it) => {
    const need = demand[it.id] || 0; if (!(need > 0)) return;
    const have = +it.onHandBase || 0, reorder = +it.reorderBase || 0, after = have - need;
    const status = need > have + 1e-9 ? "short" : (after < reorder - 1e-9 ? "low" : "ok");
    const buyBase = status === "ok" ? 0 : need + reorder - have;
    const pb = packBase(it);
    const packs = buyBase > 0 && pb > 0 ? Math.ceil(buyBase / pb - 1e-9) : 0;
    const orderBy = (status === "ok" || !mixISO) ? "" : addDaysISO(mixISO, -(+it.leadDays || 0));
    rows.push({ id: it.id, item: it, need, have, after, status, buyBase, packs, orderBy, overdue: !!orderBy && orderBy < nowISO });
  });
  const rank = { short: 0, low: 1, ok: 2 };
  return rows.sort((a, b) => (rank[a.status] - rank[b.status]) || String(a.item.name).localeCompare(String(b.item.name)));
};

function PantryTab({ pantry, setPantry, costSettings, setCostSettings, coreRecipes }) {
  const patch = (id, p) => setPantry((ps) => ps.map((it) => (it.id === id ? { ...it, ...p } : it)));
  const remove = (id) => setPantry((ps) => ps.filter((it) => it.id !== id));
  const num = (v) => Math.max(0, Number(v) || 0);
  const sel = (e) => e.target.select();
  const disp = (base, it) => { const u = unitBase(it) || 1; return Math.round((base / u) * 1000) / 1000; };
  const recipeItems = pantry.filter((it) => it.usage === "recipe");
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [pinId, setPinId] = useState(null);
  const isRecipe = (it) => (it.usage || "recipe") === "recipe";
  const gOrder = (it) => { if (!isRecipe(it)) return 99; const i = ING_GROUPS.findIndex((g) => g.key === validGroup(it.group)); return i === -1 ? 98 : i; };
  const counts = useMemo(() => { const c = { all: pantry.length, ungrouped: 0, packaging: 0 }; ING_GROUPS.forEach((g) => { c[g.key] = 0; }); pantry.forEach((it) => { if (!isRecipe(it)) c.packaging++; else if (!validGroup(it.group)) c.ungrouped++; else c[it.group]++; }); return c; }, [pantry]);
  const matches = (it) => {
    const t = q.trim().toLowerCase();
    if (t && !(String(it.name).toLowerCase().includes(t) || String(it.aliases || "").toLowerCase().includes(t))) return false;
    if (filter === "all") return true;
    if (filter === "packaging") return !isRecipe(it);
    if (filter === "ungrouped") return isRecipe(it) && !validGroup(it.group);
    return isRecipe(it) && validGroup(it.group) === filter;
  };
  const shown = pantry.filter(matches).sort((a, b) => gOrder(a) - gOrder(b) || String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" }));
  const list = pinId && pantry.some((it) => it.id === pinId) ? [...pantry.filter((it) => it.id === pinId), ...shown.filter((it) => it.id !== pinId)] : shown;
  const chips = [{ key: "all", label: "All" }, ...ING_GROUPS, ...(counts.ungrouped > 0 || filter === "ungrouped" ? [{ key: "ungrouped", label: "Ungrouped" }] : []), ...(counts.packaging > 0 || filter === "packaging" ? [{ key: "packaging", label: "Packaging" }] : [])];
  const fromRecipes = useMemo(() => {
    const names = {}; const add = (n) => { const k = normName(n); if (k && k !== "water" && !names[k]) names[k] = String(n).trim(); };
    add("Salt");
    (coreRecipes || []).forEach((r) => { (r.flours || []).forEach((x) => add(x.name)); (r.inclusions || []).forEach((x) => add(x.name)); (r.liquids || []).forEach((x) => add(x.name)); });
    return Object.keys(names).filter((k) => !pantryFind(pantry, names[k])).map((k) => names[k]);
  }, [coreRecipes, pantry]);
  const setSetting = (p) => setCostSettings((cs) => ({ ...cs, ...p }));
  return (
    <div className="bl-panel">
      <h3>Pantry — ingredient prices &amp; stock</h3>
      <div className="pt-card">
        <div className="pt-h">Kitchen &amp; levain</div>
        <div className="pt-row">
          <label className="pt-f"><span>Kitchen rental ($ / hour)</span><input data-f="rentalRate" type="number" min="0" step="0.5" value={costSettings.rentalRate ?? 0} onFocus={sel} onChange={(e) => setSetting({ rentalRate: num(e.target.value) })} /></label>
          <label className="pt-f"><span>Levain fed with (white)</span>
            <select data-f="levainWhite" value={costSettings.levainWhiteId || ""} onChange={(e) => setSetting({ levainWhiteId: e.target.value })}>
              <option value="">— not set —</option>{recipeItems.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
            </select></label>
          <label className="pt-f"><span>Levain fed with (whole grain)</span>
            <select data-f="levainWhole" value={costSettings.levainWholeId || ""} onChange={(e) => setSetting({ levainWholeId: e.target.value })}>
              <option value="">— not set —</option>{recipeItems.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
            </select></label>
        </div>
        <div className="pt-hint">The levain you build is real flour. Pick what it is fed with so costs and stock include it. Water is treated as free.</div>
      </div>
      <div className="pt-bar">
        <button className="bl-add" data-f="addItem" onClick={() => { const ni = blankPantryItem("New item"); setPantry((ps) => [...ps, ni]); setFilter("all"); setQ(""); setPinId(ni.id); }}>+ Item</button>
        {fromRecipes.length > 0 && <button className="bl-add" data-f="addFromRecipes" onClick={() => setPantry((ps) => [...ps, ...fromRecipes.map((n) => blankPantryItem(n))])}>Add {fromRecipes.length} from my recipes</button>}
      </div>
      {pantry.length > 0 && (<>
        <div className="pt-groups" data-k="ptGroups">
          {chips.map((c) => <button key={c.key} data-f={"grp-" + c.key} className={"pt-chip" + (filter === c.key ? " on" : "")} onClick={() => { setFilter(c.key); setPinId(null); }}>{c.label}<em>{counts[c.key]}</em></button>)}
        </div>
        <input className="pt-search" data-f="ptSearch" type="search" placeholder="Search ingredients" value={q} onChange={(e) => { setQ(e.target.value); setPinId(null); }} />
        {list.length === 0 && <div className="pt-empty">Nothing matches{q.trim() ? " “" + q.trim() + "”" : ""}{filter !== "all" ? " in " + (filter === "ungrouped" ? "Ungrouped" : filter === "packaging" ? "Packaging" : groupLabel(filter)) : ""}.</div>}
      </>)}
      {pantry.length === 0 && <div className="pt-empty">Nothing here yet. “Add from my recipes” creates an item for every flour, liquid and inclusion you already use. Then fill in pack size and price.</div>}
      {list.map((it, li) => {
        const showHd = filter === "all" && !pinId && (li === 0 || gOrder(list[li - 1]) !== gOrder(it));
        const hdLabel = !isRecipe(it) ? "Packaging & consumables" : groupLabel(validGroup(it.group));
        const cpb = costPerBase(it);
        const perTxt = cpb > 0 ? money(cpb * (it.packUnit === "each" ? 1 : 1000)) + (it.packUnit === "each" ? " each" : " / kg") : "no price yet";
        const isVol = !!VOL_ML[it.packUnit];
        const bl = it.packUnit === "each" ? "ea" : "g";
        return (
          <React.Fragment key={it.id}>
          {showHd && <div className="pt-grp" data-grp={isRecipe(it) ? (validGroup(it.group) || "ungrouped") : "packaging"}>{hdLabel}</div>}
          <div className={"pt-card item" + (cpb > 0 || it.usage !== "recipe" ? "" : " nopr")} data-item={it.name}>
            <div className="pt-top">
              <BufferedInput className="pt-name" value={it.name} onCommit={(v) => patch(it.id, { name: v })} placeholder="Ingredient name" />
              <span className={"pt-per" + (cpb > 0 ? "" : " bad")}>{perTxt}</span>
              <button className="ing-x" title="Remove" onClick={() => remove(it.id)}>×</button>
            </div>
            <div className="pt-row">
              <label className="pt-f sm"><span>Pack size</span><input data-f="packSize" type="number" min="0" step="any" value={it.packSize} onFocus={sel} onChange={(e) => patch(it.id, { packSize: num(e.target.value) })} /></label>
              <label className="pt-f sm"><span>Unit</span><select data-f="packUnit" value={it.packUnit} onChange={(e) => patch(it.id, { packUnit: e.target.value })}>{PACK_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}</select></label>
              <label className="pt-f sm"><span>Pack price ($)</span><input data-f="packPrice" type="number" min="0" step="any" value={it.packPrice} onFocus={sel} onChange={(e) => patch(it.id, { packPrice: num(e.target.value) })} /></label>
              {isVol && <label className="pt-f sm"><span>Density g/mL</span><input data-f="density" type="number" min="0" step="0.01" value={it.density} onFocus={sel} onChange={(e) => patch(it.id, { density: num(e.target.value) })} /></label>}
            </div>
            <div className="pt-row">
              <label className="pt-f sm"><span>On hand ({it.packUnit})</span><input data-f="onHand" type="number" min="0" step="any" value={disp(it.onHandBase, it)} onFocus={sel} onChange={(e) => patch(it.id, { onHandBase: num(e.target.value) * (unitBase(it) || 1) })} /></label>
              <label className="pt-f sm"><span>Reorder at ({it.packUnit})</span><input data-f="reorder" type="number" min="0" step="any" value={disp(it.reorderBase, it)} onFocus={sel} onChange={(e) => patch(it.id, { reorderBase: num(e.target.value) * (unitBase(it) || 1) })} /></label>
              <label className="pt-f sm"><span>Lead time (days)</span><input data-f="lead" type="number" min="0" step="1" value={it.leadDays} onFocus={sel} onChange={(e) => patch(it.id, { leadDays: num(e.target.value) })} /></label>
              <label className="pt-f"><span>Supplier</span><input data-f="supplier" type="text" value={it.supplier || ""} onChange={(e) => patch(it.id, { supplier: e.target.value })} /></label>
            </div>
            <div className="pt-row">
              {isRecipe(it) && <label className="pt-f sm"><span>Group</span><select data-f="group" value={validGroup(it.group)} onChange={(e) => patch(it.id, { group: e.target.value })}><option value="">Ungrouped</option>{ING_GROUPS.map((g) => <option key={g.key} value={g.key}>{g.label}</option>)}</select></label>}
              <label className="pt-f sm"><span>Used as</span>
                <select data-f="usage" value={it.usage} onChange={(e) => patch(it.id, { usage: e.target.value })}>
                  <option value="recipe">Recipe ingredient</option><option value="perLoaf">Per loaf (packaging)</option><option value="perRun">Per run (consumable)</option>
                </select></label>
              {it.usage === "perLoaf" && <label className="pt-f sm"><span>Per loaf ({bl})</span><input data-f="perLoaf" type="number" min="0" step="any" value={it.perLoafQty} onFocus={sel} onChange={(e) => patch(it.id, { perLoafQty: num(e.target.value) })} /></label>}
              {it.usage === "perRun" && <label className="pt-f sm"><span>Per run ({bl})</span><input data-f="perRun" type="number" min="0" step="any" value={it.perRunQty} onFocus={sel} onChange={(e) => patch(it.id, { perRunQty: num(e.target.value) })} /></label>}
              <label className="pt-f"><span>Also matches (recipe names)</span><input data-f="aliases" type="text" value={it.aliases || ""} placeholder="e.g. AP flour, unbleached" onChange={(e) => patch(it.id, { aliases: e.target.value })} /></label>
            </div>
          </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}

function CostsTab({ res, locked, lockedAt, hours, setHours, rate, setRate, defaultRate, setSold, setPrice, onLock, onUnlock, deduction, onDeduct, onUndo, onOpenPantry, pantryCount }) {
  const [confirm, setConfirm] = useState(false);
  const T = res.totals, cov = Math.round(res.coverage * 100);
  const marginPct = T.revenue > 0 ? (T.margin / T.revenue) * 100 : null;
  const qty = (a) => a.base === "each" ? (Math.round(a.qty * 10) / 10) + " ea" : (a.qty >= 1000 ? (a.qty / 1000).toFixed(2) + " kg" : Math.round(a.qty) + " g");
  return (
    <div className="bl-panel">
      <h3>Run costs &amp; profit</h3>
      {locked && <div className="cs-lock">Locked {new Date(lockedAt).toLocaleDateString()} — prices and numbers are frozen for this run. <button data-f="unlock" onClick={onUnlock}>Unlock</button></div>}
      {res.recipes.length === 0 ? <div className="cs-empty">No loaves in this run yet.</div> : (<>
        <div className="cs-stats">
          <div className="cs-stat"><div className="v" data-k="revenue">{money(T.revenue)}</div><div className="l">Revenue</div></div>
          <div className="cs-stat"><div className="v" data-k="cost">{money(T.cost)}</div><div className="l">Total cost</div></div>
          <div className={"cs-stat" + (T.margin < 0 ? " neg" : "")}><div className="v" data-k="margin">{money(T.margin)}</div><div className="l">Margin</div></div>
          <div className="cs-stat"><div className="v" data-k="marginPct">{marginPct === null ? "—" : Math.round(marginPct * 10) / 10 + "%"}</div><div className="l">Margin %</div></div>
        </div>
        <div className="cs-note">Margin is after kitchen rental, before your own time. Cost per loaf is across all {T.loaves} loaves in the run ({money(T.cost / Math.max(1, T.loaves))} blended).</div>
        {(res.missing.length > 0 || cov < 100) && (
          <div className="cs-warn" data-k="coverage">
            Costs cover {cov}% of ingredient weight. Not counted: {res.missing.map((m) => m.name + " (" + m.reason + ")").join(", ")}.
            <button onClick={onOpenPantry}>Open Pantry</button>
          </div>
        )}
        <div className="cs-inputs">
          <label className="pt-f sm"><span>Kitchen hours</span><input data-f="hours" type="number" min="0" step="0.25" value={hours} disabled={locked} onFocus={(e) => e.target.select()} onChange={(e) => setHours(Math.max(0, Number(e.target.value) || 0))} /></label>
          <label className="pt-f sm"><span>Rate ($/h)</span><input data-f="rate" type="number" min="0" step="0.5" value={rate == null ? "" : rate} placeholder={String(defaultRate || 0)} disabled={locked} onFocus={(e) => e.target.select()} onChange={(e) => setRate(e.target.value === "" ? null : Math.max(0, Number(e.target.value) || 0))} /></label>
          <div className="cs-rental">Rental {money(res.rentalTotal)}</div>
        </div>
        {res.recipes.map((r) => (
          <div className="cs-recipe" key={r.ti} data-recipe={r.name}>
            <div className="cs-rhead"><span className="cs-rname">{r.name}</span><span className="cs-rloaves">{r.loaves} loaves</span></div>
            <div className="cs-rin">
              <label className="pt-f sm"><span>Sold</span><input data-f="sold" type="number" min="0" value={r.sold} disabled={locked} onFocus={(e) => e.target.select()} onChange={(e) => setSold(r.ti, Math.max(0, Number(e.target.value) || 0))} /></label>
              <label className="pt-f sm"><span>Wholesale $ / loaf</span><input data-f="price" type="number" min="0" step="0.25" value={r.price} disabled={locked} onFocus={(e) => e.target.select()} onChange={(e) => setPrice(r.ti, Math.max(0, Number(e.target.value) || 0))} /></label>
            </div>
            <div className="cs-lines">
              <div><span>Ingredients</span><b data-k="ingPerLoaf">{money(r.ingPerLoaf)}</b></div>
              {r.pkg > 0 && <div><span>Packaging</span><b>{money(r.pkgPerLoaf)}</b></div>}
              {r.rental > 0 && <div><span>Kitchen rental</span><b>{money(r.rentalPerLoaf)}</b></div>}
              <div className="tot"><span>Cost / loaf</span><b data-k="perLoaf">{money(r.perLoaf)}</b></div>
              <div className="m"><span>Margin / loaf at this price</span><b>{money(r.price - r.perLoaf)}</b></div>
            </div>
            <div className="cs-rfoot">Revenue {money(r.revenue)} · cost {money(r.cost)} · margin <b data-k="rmargin">{money(r.margin)}</b></div>
          </div>
        ))}
        {res.items.length > 0 && (
          <details className="cs-items"><summary>Where the cost goes</summary>
            {res.items.slice().sort((a, b) => b.cost - a.cost).map((a) => <div className="cs-item" key={a.id}><span>{a.name}</span><span>{qty(a)}</span><b>{money(a.cost)}</b></div>)}
          </details>
        )}
      </>)}
      <div className="cs-actions">
        {!locked ? <button className="cs-btn" data-f="lock" onClick={onLock}>Lock this analysis</button> : null}
        {!deduction ? (
          confirm
            ? <><span className="cs-confirm">Subtract this run’s ingredients from your counts?</span><button className="cs-btn" data-f="deductYes" onClick={() => { onDeduct(); setConfirm(false); }}>Yes, deduct</button><button className="cs-btn ghost" onClick={() => setConfirm(false)}>Cancel</button></>
            : <button className="cs-btn alt" data-f="deduct" disabled={pantryCount === 0 || res.recipes.length === 0} onClick={() => setConfirm(true)}>Deduct this run from stock</button>
        ) : <span className="cs-deducted" data-k="deducted">Deducted from stock {new Date(deduction.at).toLocaleDateString()} <button data-f="undo" onClick={onUndo}>Undo</button></span>}
      </div>
    </div>
  );
}

// Scald editor, shared by the recipe editor and each Plan card. `onPatch(partial)` writes recipe fields.
const SCALD_PCT_PRESETS = [10, 20, 30];
// Quick scald flour % (of total flour). A value that is not one of the presets shows as "x% (custom)" so nothing is lost.
function ScaldPctSelect({ value, onChange, dataF }) {
  const v = Math.round((+value || 0) * 100) / 100, inList = SCALD_PCT_PRESETS.indexOf(v) >= 0;
  return (
    <select data-f={dataF} value={inList ? String(v) : "custom"} onChange={(e) => { if (e.target.value !== "custom") onChange(+e.target.value); }}>
      {SCALD_PCT_PRESETS.map((q) => <option key={q} value={String(q)}>{q}%</option>)}
      {!inList && <option value="custom">{v}% (custom)</option>}
    </select>
  );
}
function ScaldEditor({ t, onPatch, buf }) {
  const sc = scaldInfo(t);
  const on = !!t.scald;
  const flours = t.flours || [], liquids = t.liquids || [];
  const num = (v) => Math.max(0, Number(v) || 0);
  const rd = (x) => Math.round(x * 10) / 10;
  const flourVal = t.scaldFlour || (flours[0] ? flours[0].name : "");
  const flourKnown = flours.some((f) => normName(f.name) === normName(flourVal));
  const liquidVal = t.scaldLiquid || "water";
  const liquidKnown = normName(liquidVal) === "water" || liquids.some((l) => normName(l.name) === normName(liquidVal));
  return (
    <div className="sd-box" data-k="scaldbox">
      <label className="sd-tog"><input data-f="scaldOn" type="checkbox" checked={on} onChange={(e) => onPatch({ scald: e.target.checked })} /><span>Scald / tangzhong — cook part of the flour first</span></label>
      {on && (<>
        <div className="sd-presets">
          {(() => {
            // the preset that matches the current ratio + method is highlighted; anything else is "custom"
            const hyd = +t.scaldHyd, poured = t.scaldMethod === "poured";
            const isTz = hyd === 500 && !poured, isYu = hyd === 200 && poured;
            return (<>
              <button data-f="presetTz" className={isTz ? "on" : ""} aria-pressed={isTz} onClick={() => onPatch({ scaldHyd: 500, scaldMethod: "cooked" })}>Tangzhong 1:5</button>
              <button data-f="presetYu" className={isYu ? "on" : ""} aria-pressed={isYu} onClick={() => onPatch({ scaldHyd: 200, scaldMethod: "poured" })}>Yudane 1:2</button>
              {!isTz && !isYu && <span className="sd-custom" data-k="scaldcustom">Custom ratio</span>}
            </>);
          })()}
        </div>
        <div className="sd-row">
          <label className="sd-f"><span>Scald flour (% of total flour)</span><input data-f="scaldPct" type="number" min="0" step="0.5" value={t.scaldPct ?? 10} onFocus={(e) => e.target.select()} onChange={(e) => onPatch({ scaldPct: num(e.target.value) })} /></label>
          <label className="sd-f"><span>Quick %</span><ScaldPctSelect dataF="scaldPctPreset" value={t.scaldPct ?? 10} onChange={(v) => onPatch({ scaldPct: v })} /></label>
          <label className="sd-f"><span>Taken from</span>
            <select data-f="scaldFlour" value={flourVal} onChange={(e) => onPatch({ scaldFlour: e.target.value })}>
              {flours.map((f) => <option key={f.id} value={f.name}>{f.name}</option>)}
              {!flourKnown && <option value={flourVal}>{flourVal} (missing)</option>}
            </select></label>
          <label className="sd-f"><span>Liquid per 100 flour (%)</span><input data-f="scaldHyd" type="number" min="0" step="10" value={t.scaldHyd ?? 500} onFocus={(e) => e.target.select()} onChange={(e) => onPatch({ scaldHyd: num(e.target.value) })} /></label>
          <label className="sd-f"><span>Liquid</span>
            <select data-f="scaldLiquid" value={liquidVal} onChange={(e) => onPatch({ scaldLiquid: e.target.value === "water" ? "" : e.target.value })}>
              <option value="water">Water</option>
              {liquids.map((l) => <option key={l.id} value={l.name}>{l.name}</option>)}
              {!liquidKnown && <option value={liquidVal}>{liquidVal} (missing)</option>}
            </select></label>
          <label className="sd-f"><span>Method</span>
            <select data-f="scaldMethod" value={t.scaldMethod === "poured" ? "poured" : "cooked"} onChange={(e) => onPatch({ scaldMethod: e.target.value })}>
              <option value="cooked">Cooked paste (tangzhong)</option><option value="poured">Poured boiling (yudane)</option>
            </select></label>
        </div>
        {sc.on && <div className="sd-read" data-k="scaldRead">Scald = {sc.flourOn ? rd(sc.sf) + "% flour + " + rd(sc.Sf) + "% " + sc.liquidName.toLowerCase() : "no flour"}{sc.extras.length > 0 ? (sc.flourOn ? " + " : " · ") + joinAnd(sc.extras.map((x) => x.name + " (" + rd(x.pct) + "%) soaked in " + rd(x.liqPct) + "% " + sc.liquidName.toLowerCase())) : ""}. {sc.flourOn ? "Main mix keeps " + rd(sc.flourPct - sc.sf) + "% " + sc.flourName + " and " + rd(sc.avail - sc.S) + "% " + sc.liquidName.toLowerCase() + ". Total flour and hydration are unchanged." : "The recipe keeps all " + rd(sc.avail) + "% " + sc.liquidName.toLowerCase() + " for the dough."}{sc.extras.length > 0 ? " The soak liquid is on top of that (the soaked items keep it), and " + joinAnd(sc.extras.map((x) => x.name)) + (sc.extras.length > 1 ? " are" : " is") + " not flour." : ""}</div>}
        {!sc.flourOn && sc.extras.length > 0 && <div className="sd-warn" data-k="scaldhint">Scald flour is 0%, so the ratio and method above only apply to flour. Each soaked item has its own “% liquid” in the inclusions list.</div>}
        {buf && sc.on && (
          <label className="sc-buf sd-buf" data-k="scaldbufplan">
            <input type="checkbox" data-f="scaldBufPlan" checked={!!buf.on} onChange={buf.onToggle} />
            <span>Buffer — pot loss (cook extra; the dough still gets the exact amount)</span>
            {buf.on && <span className="lbuffer-pct"><input type="number" data-f="scaldBufPctPlan" min="0" step="0.5" value={buf.pct} onChange={(e) => buf.onPct(e.target.value)} /><span>%</span></span>}
          </label>
        )}
        {sc.warns.map((w, i) => <div className="sd-warn" key={i}>{w}</div>)}
      </>)}
    </div>
  );
}

// Where an ingredient goes in the mix. Fixed rules first (flours and water in the autolyse, salt and levain in the mix, bassinage at the very end of the mix,
// scald ingredients in the scald), then the ingredient's own "When added" setting, then the defaults: liquids with the autolyse, dry-group inclusions
// (sugar, spices) in the mix, every other inclusion at fold 2. A fold the run does not have goes to the last fold (or the end of the mix when there are none).
const isScaldLiquid = (t, l) => !!t && !!t.scald && !!t.scaldLiquid && normName(t.scaldLiquid) !== "water" && normName(t.scaldLiquid) === normName(l.name);
const defaultWhen = (kind, name, groupOf) => (kind === "liquid" ? "autolyse" : (groupOf(name) === "dry" ? "mix" : "fold2"));
const placeLine = (t, l, groupOf, nF) => {
  const k = l.key;
  if (k === "scf" || k === "scw" || k === "scl" || k === "scx" || k === "scald") return { w: "scald", asked: "scald" };
  if (k === "bassinage") return { w: "end", asked: "end" };
  if (k === "salt" || k === "levain") return { w: "mix", asked: "mix" };
  if (k.indexOf("fl_") === 0 || k === "water") return { w: "autolyse", asked: "autolyse" };
  let item = null, kind = "inclusion";
  if (k.indexOf("lq_") === 0) { kind = "liquid"; item = (t.liquids || []).find((x) => "lq_" + x.id === k); }
  else if (k.indexOf("in_") === 0) item = (t.inclusions || []).find((x) => "in_" + x.id === k);
  if (kind === "inclusion" && item && item.when === "scald" && scaldInfo(t).exKeys["in_" + item.id]) return { w: "scald", asked: "scald" };
  const asked = cleanWhen(item && item.when) || defaultWhen(kind, l.name, groupOf);
  const fm = /^fold(\d)$/.exec(asked);
  const w = fm ? (nF <= 0 ? "mix" : "fold" + Math.min(+fm[1], nF)) : asked;
  return { w, asked };
};
// Choosing "Scald" on a liquid makes it the scald's liquid (amounts stay in the scald editor); choosing anything else on that liquid hands the scald back to water.
const applyLiqWhen = (d, idx, v) => {
  const liq = (d.liquids || [])[idx]; if (!liq) return d;
  const wasScald = isScaldLiquid(d, liq);
  let next = { ...d, liquids: d.liquids.map((l, j) => (j === idx ? { ...l, when: v === "scald" ? "" : cleanWhen(v) } : l)) };
  if (v === "scald") next = { ...next, scald: true, scaldLiquid: liq.name, scaldPct: +d.scaldPct > 0 ? d.scaldPct : 10, scaldHyd: +d.scaldHyd > 0 ? d.scaldHyd : 500 };
  else if (wasScald) next = { ...next, scaldLiquid: "" };
  return next;
};
// Choosing "Scald" on an inclusion soaks it in the scald liquid. If the scald is not switched on yet it is switched on with NO scald flour (the soaked item alone).
const applyIncWhen = (d, idx, v) => {
  const inc = (d.inclusions || [])[idx]; if (!inc) return d;
  let next = { ...d, inclusions: d.inclusions.map((f, j) => (j === idx ? { ...f, when: cleanIncWhen(v) } : f)) };
  if (v === "scald" && !d.scald) next = { ...next, scald: true, scaldPct: 0, scaldHyd: +d.scaldHyd > 0 ? d.scaldHyd : 500 };
  return next;
};
function WhenSelect({ kind, value, def, folds, onChange }) {
  return (
    <select className="when-sel" data-f="when" title="When this goes in" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Auto ({WHEN_LABEL[def]})</option>
      {WHEN_VALUES.map((v) => { const n = /^fold(\d)$/.exec(v); const over = n && folds != null && +n[1] > folds; return <option key={v} value={v}>{WHEN_LABEL[v]}{over ? " (run has " + folds + ")" : ""}</option>; })}
      {(kind === "liquid" || kind === "inclusion") && <option value="scald">{kind === "inclusion" ? "Scald (soaked first)" : "Scald"}</option>}
    </select>
  );
}

// ---- Mix sheets: 4" x 6.5" portrait bench sheet per batch, one per Letter page with crop marks ----
const MS_FORM = { w: 4, h: 6.5 }, MS_PAGE = { w: 8.5, h: 11 }, MS_PAGE2 = { w: 11, h: 8.5, gap: 0 }; // 2-up: Letter landscape, two sheets butted together so the middle is ONE cut line (one shared pair of crop marks)
// Eight hairline ticks that sit just OUTSIDE the form's four corners, each extending an edge line, so cutting through matching ticks gives exactly 4" x 6.5".
// opt.dropLeft leaves out this sheet's left-hand marks, and opt.dropRightH leaves out the sideways ticks on its right, because a neighbouring sheet butts up there and shares that cut line.
const cropMarkRects = (x, y, w, h, gap = 0.07, len = 0.28, th = 0.011, opt = {}) => {
  const r = [];
  [[x, y, -1, -1], [x + w, y, 1, -1], [x, y + h, -1, 1], [x + w, y + h, 1, 1]].forEach(([cx, cy, sx, sy]) => {
    if (sx < 0 && opt.dropLeft) return;
    if (!(sx > 0 && opt.dropRightH)) r.push({ left: sx < 0 ? cx - gap - len : cx + gap, top: cy - th / 2, width: len, height: th });
    r.push({ left: cx - th / 2, top: sy < 0 ? cy - gap - len : cy + gap, width: th, height: len });
  });
  return r;
};
const joinAnd = (xs) => (xs.length <= 1 ? (xs[0] || "") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1]);
// What goes on a mix sheet for one batch. Each line is placed by placeLine(): scald ingredients in a make-ahead scald band, flours and water in the autolyse,
// salt and levain (plus anything set to Mix) in the final mix, bassinage last in the mix, and anything set to a fold in a band for that fold.
function mixSheetData({ b, i, total, t, params, groupOf, showTemp, waterTemp, mixDay }) {
  const sc = scaldInfo(t);
  const aMin = Math.max(0, Math.round((t && t.autolyse != null ? +t.autolyse : +params.autolyse) || 0));
  const nF = Math.max(0, Math.floor(+params.folds || 0));
  const rest = Math.round(+params.restBetween || 0);
  const lines = benchLines(t, b);
  const oneFlour = (t.flours || []).length === 1; // with a single flour, "Scald flour" is unambiguous
  const slots = { scald: [], autolyse: [], mix: [], fold1: [], fold2: [], fold3: [], end: [] };
  const warns = [];
  lines.forEach((l) => {
    const sk = scaldBufFor(t, l.key, true), isSc = sk > 1 || l.key === "scf" || l.key === "scw" || l.key === "scl" || l.key === "scx" || !!sc.exKeys[l.key];
    const exI = sc.exKeys[l.key] ? sc.extras.find((x) => "in_" + x.id === l.key) : null;
    const exLiqG = exI && sc.E > 0 ? (b.weights.scx || 0) * exI.liqPct / sc.E * sk : 0;
    const subParts = [];
    if (l.sugarG) subParts.push("incl. " + fmtG(l.sugarG) + " g sugar");
    if (exI) subParts.push("soak in " + fmtG(exLiqG) + " g " + sc.liquidName.toLowerCase());
    if (isSc && sk > 1) subParts.push("incl. " + Math.round((sk - 1) * 1000) / 10 + "% buffer");
    const row = { key: l.key, name: oneFlour && l.key === "scf" ? "Scald flour" : l.name, g: l.g * sk, note: l.key === "water" && waterTemp != null ? showTemp(waterTemp) : "", sub: subParts.join(" · ") };
    const pl = placeLine(t, l, groupOf, nF);
    slots[pl.w].push(row);
    if (pl.asked !== pl.w && /^fold/.test(pl.asked)) warns.push(l.name + ": " + WHEN_LABEL[pl.asked] + " is more folds than this run has (" + nF + "), so it goes in " + (nF > 0 ? "at " + WHEN_LABEL[pl.w] : "at the end of the mix") + ".");
  });
  { const sa = scaldAmounts(t, b); if (sa && slots.scald.length) slots.autolyse.push({ key: "scald", name: "Scald (cooked)", g: sa.dough, note: "", sub: "pre-made" }); }
  const mixRows = [...slots.mix, ...slots.end];
  const bands = [];
  if (slots.scald.length) bands.push({ label: "Scald · cook first", rows: slots.scald });
  if (aMin > 0) { if (slots.autolyse.length) bands.push({ label: "Autolyse · " + aMin + " min", rows: slots.autolyse }); if (mixRows.length) bands.push({ label: "Final mix", rows: mixRows }); }
  else bands.push({ label: "Main mix", rows: [...slots.autolyse, ...mixRows] });
  [1, 2, 3].forEach((k) => { if (slots["fold" + k].length) bands.push({ label: "Fold " + k, rows: slots["fold" + k] }); });
  const ddt = showTemp(t.ddt ?? DDT_DEFAULT_C);
  const bassTxt = slots.end.length ? " At the end of the mix, work in the bassinage water a little at a time until absorbed." : "";
  const scAdd = slots.scald.length ? " and the cooled scald" : "";
  const steps = [];
  if (slots.scald.length && !sc.flourOn) steps.push("Scald (make ahead): pour the just-boiled " + sc.liquidName.toLowerCase() + " over " + joinAnd(sc.extras.map((x) => x.name.toLowerCase())) + ", stir, cover and let it cool fully.");
  else if (slots.scald.length) steps.push(sc.method === "poured" ? "Scald (make ahead): pour the just-boiled liquid over the scald flour and mix to a paste. Cool fully." : "Scald (make ahead): whisk the scald flour and liquid over medium heat to " + showTemp(65) + " until it thickens like pudding. Cool fully." + (sc.extras.length ? " Soak " + joinAnd(sc.extras.map((x) => x.name.toLowerCase())) + " in the amount of just-boiled " + sc.liquidName.toLowerCase() + " shown, then cool and add to the scald." : ""));
  if (aMin > 0) {
    steps.push("Autolyse: combine the autolyse ingredients" + scAdd + " and mix until no dry flour remains. Rest " + aMin + " min.");
    const mixNames = slots.mix.map((r) => r.name);
    steps.push("Final mix: " + (mixNames.length ? "add " + joinAnd(mixNames) + ", then mix" : "mix") + " to " + ddt + "." + bassTxt);
  } else {
    steps.push("Mix: combine everything under Main mix" + scAdd + " and mix to " + ddt + "." + bassTxt);
  }
  if (nF > 0) {
    steps.push("Stretch & folds × " + nF + (rest ? ", " + rest + " min apart" : "") + ".");
    [1, 2, 3].forEach((k) => { const rows = slots["fold" + k]; if (rows.length) steps.push("Fold " + k + ": add " + joinAnd(rows.map((r) => r.name)) + " and fold gently to distribute."); });
  }
  // Fit: estimate the title, the ingredient column and the step list, and shrink the type for this sheet when the content would not
  // fit the top half (heights scale with the type; characters per line scale the other way). Nothing is ever clipped silently.
  const nl = String(t.name || "").length, nSize = nl > 44 ? 10.8 : nl > 27 ? 12.6 : 14.4, nPer = nl > 44 ? 36 : nl > 27 ? 31 : 27;
  const hdr = Math.ceil(nl / nPer) * nSize * 1.05 / 72 + 0.18;
  const avail = 2.95 - 0.1 - 0.06 - 0.06 - hdr;
  const ROW = 0.16, BAND = 0.175, NCH = 18, SH = 0.161, SG = 0.035, SCH = 27, DDT = 0.36;
  const ingAt = (sc2) => 1.04 * (bands.reduce((a2, bd) => a2 + BAND * sc2 + bd.rows.reduce((x, r) => x + (Math.max(1, Math.ceil(r.name.length / (NCH / sc2))) + (r.sub ? 0.8 : 0)) * ROW * sc2, 0), 0));
  const stepAt = (sc2) => DDT * sc2 + steps.reduce((a2, st) => a2 + Math.ceil(st.length / (SCH / sc2)) * SH * sc2 + SG * sc2, 0);
  const fitDown = (need) => { let v = 1; while (v > 0.5 && need(v) > 0.93 * avail) v = Math.round((v - 0.02) * 100) / 100; return v; };
  const scale = fitDown(ingAt), tscale = fitDown(stepAt);
  return { n: i + 1, total, name: t.name, size: b.size, dough: b.dough, totalFlour: b.totalFlour, totalWater: b.totalWater, shape: proofInfo(t.shape).label, ddt, bands, steps, scale, tscale, warns, dateText: fmtMixDay(mixDay) };
}
const fmtClock12 = (t) => { const x = ((Math.round(t) % 1440) + 1440) % 1440; let h = Math.floor(x / 60); const m = x % 60; const ap = h >= 12 ? "PM" : "AM"; h = h % 12; if (h === 0) h = 12; return h + ":" + String(m).padStart(2, "0") + " " + ap; };
const fmtBakeDay = (iso) => { try { if (!iso) return ""; const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "long" }); } catch (e) { return ""; } };
// The printable bake chart for one delivery day: one row per oven load, one column per bread.
function BakeChart({ d, types, fmtTemp, ovenName, overflowName, overflowN, done, onToggle }) {
  const ovl = d.overflow || [];
  const cols = d.breadTi, colTot = (ti) => d.loads.concat(ovl).reduce((a, l) => a + l.parts.filter((p) => p.ti === ti).reduce((x, p) => x + p.n, 0), 0);
  const title = (d.day ? fmtBakeDay(d.day) + " " : "") + "Bake Schedule";
  const dk = (kind, i) => (d.day || "") + "|" + kind + i, isDone = (k) => !!(done && done[k]);
  const nDone = d.loads.filter((l) => isDone(dk("m", l.i))).length + ovl.filter((l) => isDone(dk("o", l.i))).length;
  const tick = (k, label) => <td className="ck"><button type="button" className={"ob-ck" + (isDone(k) ? " on" : "")} role="checkbox" aria-checked={isDone(k)} aria-label={label} data-f="bakeDone" onClick={() => onToggle && onToggle(k)}>{isDone(k) ? "✓" : ""}</button></td>;
  return (
    <div className="ob-chart" data-k="bakechart" data-day={d.day}>
      <table>
        <thead>
          <tr className="ob-title"><th colSpan={cols.length + 5}>{title}{d.day ? <span> · {fmtShortDay(d.day)}</span> : null}</th></tr>
          <tr><th className="l">Oven on at:</th><th className="t" data-k="ovenon">{d.ovenOn == null ? "–" : fmtClock12(d.ovenOn)}</th>{cols.map((ti) => <th key={ti} className="b">{types[ti].name}</th>)}<th className="b">Bake total</th><th className="l">For</th><th className="b">Done</th></tr>
        </thead>
        <tbody>
          {d.loads.map((l) => (
            <tr key={l.i} data-k="bakeload" className={isDone(dk("m", l.i)) ? "ob-done" : ""}>
              <th className="l">Bake {l.i + 1}<small>{l.bakeMin} min · {fmtTemp(l.temp)}</small></th>
              <td className="t">{fmtClock12(l.start)}</td>
              {cols.map((ti) => { const n = l.parts.filter((p) => p.ti === ti).reduce((a, p) => a + p.n, 0); return <td key={ti} className="n">{n || ""}</td>; })}
              <td className="n tot">{l.n}</td>
              <td className="for">{l.parts.reduce((a, p) => { const x = a.find((c) => c.name === p.customer); if (x) x.n += p.n; else a.push({ name: p.customer, n: p.n }); return a; }, []).map((c) => c.name + " " + c.n).join(" · ")}</td>
              {tick(dk("m", l.i), "Bake " + (l.i + 1) + " done")}
            </tr>
          ))}
          {ovl.map((l) => (
            <tr key={"o" + l.i} data-k="bakeovf" className={"ob-ovf" + (isDone(dk("o", l.i)) ? " ob-done" : "")}>
              <th className="l">{overflowName || "Dutch oven"} {l.i + 1}<span className="ob-ovtag">Overflow</span><small>{l.bakeMin} min · {fmtTemp(l.temp)}</small></th>
              <td className="t">your timing</td>
              {cols.map((ti) => { const n = l.parts.filter((p) => p.ti === ti).reduce((a, p) => a + p.n, 0); return <td key={ti} className="n">{n || ""}</td>; })}
              <td className="n tot">{l.n}</td>
              <td className="for">{l.parts.reduce((a, p) => { const x = a.find((c) => c.name === p.customer); if (x) x.n += p.n; else a.push({ name: p.customer, n: p.n }); return a; }, []).map((c) => c.name + " " + c.n).join(" · ")}</td>
              {tick(dk("o", l.i), (overflowName || "Dutch oven") + " " + (l.i + 1) + " done")}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr><th className="l">Last bake out</th><td className="t" data-k="lastout">{d.lastOut == null ? "–" : fmtClock12(d.lastOut)}</td>{cols.map((ti) => <td key={ti} className="n">{colTot(ti)}</td>)}<td className="n tot">{d.total}</td><td className="for" /><td className="n" data-k="bakedonecount">{nDone}/{d.loads.length + ovl.length}</td></tr>
        </tfoot>
      </table>
      <p className="ob-deliv" data-k="deliveries"><b>Deliveries:</b> {d.customers.map((c) => c.name + " " + c.n + (c.tm != null ? " by " + fmtClock12(c.tm) : "")).join("  ·  ")}{ovenName ? "  ·  " + ovenName : ""}</p>
      {d.loads.filter((l) => l.temps.length > 1).map((l) => <p className="ob-warn" data-k="mixtemp" key={l.i}>Bake {l.i + 1} mixes breads baked at different temperatures ({l.temps.map((x) => fmtTemp(x)).join(" and ")}). It is set to the hottest and the longest time.</p>)}
      {overflowName && !ovl.length && <p className="ob-note" data-k="ovfnone"><b>Overflow oven:</b> {overflowName}{overflowN > 0 ? " takes loads of " + overflowN + " or fewer, and none of today's loads are that small, so nothing moved." : " has no boule number set on the Equipment tab, so nothing moves to it."}</p>}
      {d.startsEarly && <p className="ob-warn" data-k="earlywarn">The oven would need to go on before midnight, the evening before. Move the final bake out later or split the orders over two days.</p>}
    </div>
  );
}
function MixSheetForm({ L, tempUnit, onFit }) {
  const ref = useRef(null);
  const sig = JSON.stringify([L.name, L.bands, L.steps, L.size, L.ddt, tempUnit]);
  // Fit: where the browser can lay the sheet out, measure it. The ingredient table and the steps are fitted separately: each starts at full
  // size and shrinks until its content clears the box with a little room to spare. Without layout (tests) the estimated scales stay in force.
  useLayoutEffect(() => {
    const f = ref.current; if (!f) return;
    let dead = false;
    const q = (c) => f.querySelector("." + c);
    const bb = (el) => el.getBoundingClientRect();
    const ingFits = () => { const ing = q("ms-ing"), bands = ing.querySelectorAll(".ms-band"); if (!bands.length) return true; return bb(bands[bands.length - 1]).bottom - bb(ing).top <= bb(ing).height - 3; };
    const stepsFit = () => bb(q("ms-steps")).bottom <= bb(q("ms-right")).bottom - 3;
    const botOver = () => { const e = q("ms-bot"); return e.scrollHeight > e.clientHeight + 1; };
    const run = () => {
      if (dead || !f.clientHeight) return;
      const down = (fits, prop) => { let v = 1; f.style.setProperty(prop, v); while (!fits() && v > 0.5) { v = Math.round((v - 0.02) * 100) / 100; f.style.setProperty(prop, v); } return v; };
      const si = down(ingFits, "--ms-s"), st = down(stepsFit, "--ms-t");
      f.setAttribute("data-fit", String(si)); f.setAttribute("data-fit-t", String(st));
      if (onFit) onFit(L.n, !ingFits() || !stepsFit() || botOver());
    };
    run();
    if (typeof document !== "undefined" && document.fonts && document.fonts.ready) document.fonts.ready.then(run);
    return () => { dead = true; };
  }, [sig]);
  const field = (label, val) => <div className="ms-f"><span>{label}</span><i>{val ? <b data-k="msdate">{val}</b> : null}</i></div>;
  return (
    <div className="ms-form" ref={ref} data-k="msform" data-scale={L.scale} data-scale-t={L.tscale} style={{ "--ms-s": L.scale, "--ms-t": L.tscale }}>
      <div className="ms-clip" data-k="msclip" />
      <div className="ms-top">
        <div className="ms-hd">
          <span className="ms-n">B{L.n}</span>
          <div className="ms-title">
            <div className={"ms-name" + (L.name.length > 44 ? " xs" : L.name.length > 27 ? " sm" : "")}>{L.name}</div>
            <div className="ms-sub">Mix <span className="pnum">{L.n}</span> of <span className="pnum">{L.total}</span> · <span className="pnum">{L.size}</span> loaves · <span className="pnum">{fmtG(L.dough)}</span> g dough · {L.shape}</div>
          </div>
        </div>
        <div className="ms-cols">
          <div className="ms-ing">
            {L.bands.map((bd, bi) => (
              <div className="ms-band" key={bi}>
                <div className="ms-bh">{bd.label}</div>
                {bd.rows.map((r, ri) => <div className={"ms-row" + (r.sub ? " has-sub" : "")} key={ri}><span className="ms-rn">{r.name}</span><span className="ms-rg">{fmtG(r.g)} g{r.note ? <em>{r.note}</em> : null}</span>{r.sub ? <span className="ms-rsub">{r.sub}</span> : null}</div>)}
              </div>
            ))}
          </div>
          <div className="ms-right">
            <div className="ms-ddt"><span>Target dough temp</span><b>{L.ddt}</b></div>
            <ol className="ms-steps">{L.steps.map((st, si) => <li key={si}>{st}</li>)}</ol>
          </div>
        </div>
      </div>
      <div className="ms-bot">
        <div className="ms-fr">{field("Date", L.dateText)}{field("Autolyse mixed (time)")}{field("Final mix (time)")}</div>
        <div className="ms-fr">{field("Actual dough temp (°" + tempUnit + ")")}{field("pH after mix")}</div>
        <table className="ms-prog">
          <colgroup><col /><col style={{ width: "0.7in" }} /><col style={{ width: "0.7in" }} /><col style={{ width: "0.72in" }} /></colgroup>
          <thead><tr><th>Progress notes</th><th>Time</th><th>% rise</th><th>pH (if used)</th></tr></thead>
          <tbody>{["", "", "", "Shaping", "Cold Retard"].map((lab, r) => <tr key={r}><td className={lab ? "lbl" : undefined}>{lab}</td><td /><td /><td /></tr>)}</tbody>
        </table>
        <div className="ms-notes"><span>Bake notes</span><div className="ms-rules">{[0, 1, 2].map((r) => <i key={r} />)}</div></div>
      </div>
    </div>
  );
}

// ---- Equipment tab: mixers (gross flour capacity) and ovens (loaves per load, by pan type) ----
function EquipmentTab({ equipment, setEquipment }) {
  const [arm, setArm] = useState(null); // two taps to delete
  const upd = (kind, id, patch) => setEquipment((e) => ({ ...e, [kind]: (e[kind] || []).map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  const add = (kind) => setEquipment((e) => ({ ...e, [kind]: [...(e[kind] || []), kind === "fridges" ? { id: uid(), name: "New refrigerator" } : kind === "mixers" ? { id: uid(), name: "New mixer", flourKg: 0 } : { id: uid(), name: "New oven", boule: 0, pullman1: 0, pullman2: 0, preheatMin: 45, recoverMin: 7 }] }));
  const del = (kind, id) => { if (arm !== id) { setArm(id); return; } setArm(null); setEquipment((e) => ({ ...e, [kind]: e[kind].filter((x) => x.id !== id) })); };
  const num = (v, set, step, ph) => <input type="number" inputMode="decimal" min="0" step={step || 1} placeholder={ph || "0"} value={v || ""} onChange={(e) => set(e.target.value === "" ? 0 : Math.max(0, Number(e.target.value) || 0))} />;
  const delBtn = (kind, id, f, label) => <button className={"eq-del" + (arm === id ? " armed" : "")} data-f={f} onClick={() => del(kind, id)}>{arm === id ? "Tap again to delete" : label}</button>;
  return (
    <div className="eq-wrap" data-k="equipmenttab">
      <div className="eq-head"><p className="eq-intro">Set these once. Each run picks its mixer and oven on Plan.</p></div>
      <div className="eq-cols">
        <section className="eq-col">
          <h4 className="eq-sub">Mixers</h4>
          {equipment.mixers.map((m) => (
            <div className="eq-card" key={m.id} data-k="mixercard">
              <div className="bl-field eq-name"><label>Name</label><input data-f="mxName" value={m.name} onChange={(e) => upd("mixers", m.id, { name: e.target.value })} /></div>
              <div className="bl-field"><label>Max gross flour per mix (kg)</label>{num(m.flourKg, (v) => upd("mixers", m.id, { flourKg: v }), 0.5, "Not set")}</div>
              <p className="eq-note">Counts your flours, scald flour and the levain's own flour.</p>
              {delBtn("mixers", m.id, "mxDel", "Delete mixer")}
            </div>
          ))}
          <button className="bl-add" data-f="mxAdd" onClick={() => add("mixers")}>+ Add mixer</button>
        </section>
        <section className="eq-col">
          <h4 className="eq-sub">Ovens</h4>
          {equipment.ovens.map((o) => (
            <div className="eq-card" key={o.id} data-k="ovencard">
              <div className="bl-field eq-name"><label>Name</label><input data-f="ovName" value={o.name} onChange={(e) => upd("ovens", o.id, { name: e.target.value })} /></div>
              <div className="eq-trio">
                <div className="bl-field"><label>Boules / ovals per load</label>{num(o.boule, (v) => upd("ovens", o.id, { boule: Math.floor(v) }))}</div>
                <div className="bl-field"><label>1 lb Pullmans per load</label>{num(o.pullman1, (v) => upd("ovens", o.id, { pullman1: Math.floor(v) }), 1, "Same")}</div>
                <div className="bl-field"><label>2 lb Pullmans per load</label>{num(o.pullman2, (v) => upd("ovens", o.id, { pullman2: Math.floor(v) }), 1, "Same")}</div>
              </div>
              <div className="eq-duo">
                <div className="bl-field"><label>Preheat (min)</label><input data-f="ovPreheat" type="number" inputMode="numeric" min="0" value={o.preheatMin ?? 45} onChange={(e) => upd("ovens", o.id, { preheatMin: Math.max(0, Math.round(Number(e.target.value) || 0)) })} /></div>
                <div className="bl-field"><label>Recovery between loads (min)</label><input data-f="ovRecover" type="number" inputMode="numeric" min="0" value={o.recoverMin ?? 7} onChange={(e) => upd("ovens", o.id, { recoverMin: Math.max(0, Math.round(Number(e.target.value) || 0)) })} /></div>
              </div>
              <p className="eq-note">Loaves per load. A Pullman left empty uses the boule number. Different pan types can share a load: a load is full when their shares add up to one oven.</p>
              {delBtn("ovens", o.id, "ovDel", "Delete oven")}
            </div>
          ))}
          <button className="bl-add" data-f="ovAdd" onClick={() => add("ovens")}>+ Add oven</button>
        </section>
        <section className="eq-col">
          <h4 className="eq-sub">Refrigerators</h4>
          {(equipment.fridges || []).map((f) => (
            <div className="eq-card" key={f.id} data-k="fridgecard">
              <div className="bl-field eq-name"><label>Name</label><input data-f="frName" value={f.name} onChange={(e) => upd("fridges", f.id, { name: e.target.value })} /></div>
              <p className="eq-note">Appears in the Refrigerator log on Today. Past readings stay in the log if you delete it.</p>
              {delBtn("fridges", f.id, "frDel", "Delete refrigerator")}
            </div>
          ))}
          <button className="bl-add" data-f="frAdd" onClick={() => add("fridges")}>+ Add refrigerator</button>
        </section>
      </div>
    </div>
  );
}

// ---- Help chat on each mix card: Claude answers with the context of that exact mix ----
const HELP_MAX_MSGS = 40;
const helpKey = (plan, i) => { const b = plan.list[i]; if (!b) return ""; return b.ti + ":" + plan.list.slice(0, i).filter((x) => x.ti === b.ti).length; };
const HELP_CHIPS = [
  ["Dough too slack", "The dough feels too slack. What should I do, and what do you think caused it?"],
  ["Dough too stiff", "The dough feels too stiff. What should I do, and what do you think caused it?"],
  ["Running late", "I'm running behind the schedule on this mix. What can I safely adjust?"],
  ["Swap an ingredient", "I want to swap an ingredient in this mix. What would you change, and by how much?"],
  ["Check my numbers", "Look over the numbers for this mix. Does anything look off or risky?"],
];
// Everything Claude is told about this mix. Temperatures arrive already in the baker's unit.
function mixHelpContext(o) {
  const { b, i, total, t, params, groupOf, showTemp, waterTemp, startMin, base, nowClock, runName, runDate, tempUnit, starterName, ambientTemp, starterTemp, lev, done, active } = o;
  const rd = (x) => Math.round(x * 10) / 10;
  const nF = Math.max(0, Math.floor(+params.folds || 0));
  const aMin = Math.max(0, Math.round((t.autolyse != null ? +t.autolyse : +params.autolyse) || 0));
  const sc = scaldInfo(t);
  const weighed = benchLines(t, b).map((l) => { const pl = placeLine(t, l, groupOf, nF); return { name: l.name, grams: Math.round(l.g), addedAt: WHEN_LABEL[pl.w] || pl.w, ...(l.sugarG ? { includesSugarGrams: Math.round(l.sugarG) } : {}) }; });
  return {
    now: nowClock, runName, runDate,
    units: { temperature: "°" + tempUnit, weight: "grams" },
    batch: { number: "B" + (i + 1), of: total, loaves: b.size, doughGrams: Math.round(b.dough), pan: proofInfo(t.shape).label, status: done ? "marked built" : active ? "in progress" : "not started", totalFlourGrams: Math.round(b.totalFlour), waterLineGrams: Math.round(b.totalWater) },
    weighedForThisBatch: weighed,
    recipe: {
      name: t.name,
      flours: (t.flours || []).map((f, idx) => ({ name: f.name, pct: rd(flourPctOf(t, idx)) })),
      waterPct: rd(+t.water || 0), saltPct: rd(+t.salt || 0), trueHydrationPct: rd(trueHydration(t)),
      levain: { pctOfFlour: rd(+t.levain || 0), hydrationPct: +t.levHyd || 80, seedStarterHydrationPct: seedHydOf(t, 80), ...(t.levSeedName ? { seedStarter: t.levSeedName } : {}), inoculationPct: +t.levInoc || 10, wholeGrainPct: +t.levWhole || 0, ...(levSugarPct(t) > 0 ? { sugar: levSugarName(t), sugarPctOfLevainFlour: +t.levSugar } : {}), note: t.levExpNote || "" },
      bassinagePctOfWater: t.bassinage ? rd(+t.bassinagePct || 0) : 0,
      scald: sc.on ? { flour: sc.flourOn ? sc.flourName : null, flourPctOfTotal: sc.flourOn ? rd(sc.sf) : 0, liquid: sc.liquidName, liquidPct: rd(sc.S), method: sc.method, ...(sc.extras.length ? { soakedNotFlour: sc.extras.map((x) => ({ name: x.name, pctOfFlour: rd(x.pct), liquidPctOfFlour: rd(x.liqPct) })) } : {}), bufferPct: t.scaldBuf ? (+t.scaldBufPct || 0) : 0 } : null,
      liquids: (t.liquids || []).map((l) => ({ name: l.name, pct: rd(+l.pct || 0), waterContentPct: +l.factor || 100 })),
      inclusions: (t.inclusions || []).map((f) => ({ name: f.name, pct: rd(+f.pct || 0), ...(incWaterPct(f) > 0 ? { waterPct: incWaterPct(f) } : {}), ...(sc.exKeys["in_" + f.id] ? { soakedInScald: true } : {}) })),
      bake: { temp: showTemp(t.bakeTemp ?? 245), minutes: +t.bakeMin || 45, steamMinutes: t.steamMin ?? 20 },
      notesFromLastBakes: String(t.notes || "").slice(0, 600),
    },
    targets: { doughTemp: showTemp(t.ddt ?? DDT_DEFAULT_C), mixWaterTemp: waterTemp != null ? showTemp(waterTemp) : "not set", autolyseMinutes: aMin },
    schedule: { autolyseStarts: fmtClock(startMin + base), finalMixStarts: fmtClock(startMin + base + aMin), mixMinutes: +params.mix || 15, stretchAndFolds: nF, restBetweenFoldsMinutes: +params.restBetween || 0, mixDay: runDate },
    levain: { starter: starterName, ...(lev || {}) },
    kitchen: { roomTemp: showTemp(ambientTemp), starterTemp: showTemp(starterTemp) },
  };
}
// Shrinks a photo in the browser so it uploads quickly; falls back to the original when it cannot.
async function helpPhoto(file) {
  const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = () => rej(new Error("Could not read that photo.")); fr.readAsDataURL(file); });
  let small = null;
  try {
    small = await new Promise((res) => {
      const img = new Image(); const tm = setTimeout(() => res(null), 4000);
      img.onload = () => { clearTimeout(tm); try { const k = Math.min(1, 1280 / Math.max(img.width || 1, img.height || 1)); const c = document.createElement("canvas"); c.width = Math.max(1, Math.round((img.width || 1) * k)); c.height = Math.max(1, Math.round((img.height || 1) * k)); const g = c.getContext && c.getContext("2d"); if (!g) return res(null); g.drawImage(img, 0, 0, c.width, c.height); res(c.toDataURL("image/jpeg", 0.82)); } catch (e) { res(null); } };
      img.onerror = () => { clearTimeout(tm); res(null); };
      img.src = url;
    });
  } catch (e) { small = null; }
  const use = small || url;
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/i.exec(use);
  if (!m || m[2].length > 1300000) throw new Error("That photo is too large. Try a smaller one.");
  return { type: m[1].toLowerCase(), data: m[2], url: use };
}
// Plain-text answers: paragraphs, "- " lists and **bold**; nothing is ever treated as HTML.
function renderHelpText(str) {
  const isLi = (l) => /^\s*[-•*]\s+/.test(l);
  const bold = (txt, k) => txt.split(/(\*\*[^*]+\*\*)/g).map((p, j) => (/^\*\*[^*]+\*\*$/.test(p) ? <b key={k + "-" + j}>{p.slice(2, -2)}</b> : p));
  const out = [];
  String(str).split(/\n{2,}/).forEach((blk, bi) => {
    // inside one block, a run of "- " lines becomes a list and any other lines stay a paragraph (so "Do this:" followed by bullets works)
    let run = [], kind = null, n = 0;
    const flush = () => {
      if (!run.length) return;
      const k = bi + "-" + n++;
      if (kind === "li") out.push(<ul key={k}>{run.map((l, li) => <li key={li}>{bold(l.replace(/^\s*[-•*]\s+/, ""), k + "-" + li)}</li>)}</ul>);
      else out.push(<p key={k}>{run.map((l, li) => <React.Fragment key={li}>{li > 0 && <br />}{bold(l, k + "-" + li)}</React.Fragment>)}</p>);
      run = [];
    };
    blk.split("\n").forEach((l) => { const kd = isLi(l) ? "li" : "p"; if (kd !== kind) { flush(); kind = kd; } run.push(l); });
    flush();
  });
  return out;
}
function MixHelpPanel({ title, ctx, messages, onMessages, onClose }) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState("");
  const [error, setError] = useState("");
  const [photo, setPhoto] = useState(null);
  const listRef = useRef(null), alive = useRef(true), abortRef = useRef(null), lastPhoto = useRef(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (abortRef.current) { try { abortRef.current.abort(); } catch (e) {} } }; }, []);
  useEffect(() => { const k = (e) => { if (e.key === "Escape") onClose(); }; document.addEventListener("keydown", k); return () => document.removeEventListener("keydown", k); }, [onClose]);
  useEffect(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }, [messages, live, busy, error]);
  const ask = async (msgs, ph) => {
    setBusy(true); setError(""); setLive("");
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null; abortRef.current = ac;
    const api = msgs.map((m, idx) => {
      const last = idx === msgs.length - 1;
      if (last && ph) return { role: "user", content: [{ type: "image", source: { type: "base64", media_type: ph.type, data: ph.data } }, { type: "text", text: m.content }] };
      return { role: m.role, content: m.photo ? m.content + " [a photo was attached]" : m.content };
    });
    try {
      const resp = await fetch("/api/mix-help", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: api, context: ctx }), ...(ac ? { signal: ac.signal } : {}) });
      if (!resp.ok) { let msg = "Request failed (" + resp.status + ")"; try { const j = await resp.json(); msg = j.error || msg; } catch (e) {} throw new Error(msg); }
      let acc = "";
      if (resp.body && resp.body.getReader) {
        const reader = resp.body.getReader(), dec = new TextDecoder();
        for (;;) { const { done, value } = await reader.read(); if (done) break; acc += dec.decode(value, { stream: true }); if (alive.current) setLive(acc); }
        acc += dec.decode();
      } else acc = await resp.text();
      if (!alive.current) return;
      if (!acc.trim()) throw new Error("Claude sent back nothing. Try again.");
      onMessages([...msgs, { role: "assistant", content: acc, ts: Date.now() }]);
    } catch (e) {
      if (alive.current && !(e && e.name === "AbortError")) setError((e && e.message) || "Something went wrong talking to Claude.");
    } finally { if (alive.current) { setBusy(false); setLive(""); } }
  };
  const send = (text) => {
    const q = String(text == null ? input : text).trim();
    if ((!q && !photo) || busy) return;
    const um = { role: "user", content: q || "What do you make of my dough in this photo?", ts: Date.now(), ...(photo ? { photo: true } : {}) };
    const next = [...messages, um];
    lastPhoto.current = photo; onMessages(next); setInput(""); setPhoto(null);
    ask(next, photo);
  };
  const canRetry = !busy && error && messages.length > 0 && messages[messages.length - 1].role === "user";
  const onFile = async (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ""; if (!f) return; try { setError(""); setPhoto(await helpPhoto(f)); } catch (er) { setError(er.message); } };
  return (
    <div className="help-overlay" data-k="help" role="dialog" aria-modal="true" aria-label={"Help: " + title} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="help-sheet">
        <div className="help-hd">
          <div className="help-title"><b>Help</b><span>{title}</span></div>
          {messages.length > 0 && <button className="help-clear" data-f="help-clear" disabled={busy} onClick={() => onMessages([])}>Clear</button>}
          <button className="help-x" data-f="help-close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <div className="help-list" ref={listRef} data-k="helplist">
          {messages.length === 0 && !busy && (
            <div className="help-empty">
              <p>Ask anything about this mix. I can see the recipe, this batch's weights, your temperatures and your schedule.</p>
              <div className="help-chips">{HELP_CHIPS.map(([label, q]) => <button key={label} data-f="help-chip" onClick={() => send(q)}>{label}</button>)}</div>
            </div>
          )}
          {messages.map((m, i) => <div className={"help-msg " + m.role} key={i} data-k={"help-" + m.role}>{m.role === "assistant" ? renderHelpText(m.content) : <p>{m.content}{m.photo ? " 📷" : ""}</p>}</div>)}
          {busy && <div className="help-msg assistant live" data-k="help-live">{live ? renderHelpText(live) : <p className="help-think">Thinking…</p>}</div>}
          {error && <div className="help-err" data-k="help-err"><span>{error}</span>{canRetry && <button data-f="help-retry" onClick={() => ask(messages, lastPhoto.current)}>Retry</button>}</div>}
        </div>
        <div className="help-foot">
          <div className="help-note">Suggestions only. It can't change your recipe or the app.</div>
          {photo && <div className="help-photochip" data-k="help-photochip"><img src={photo.url} alt="Attached dough" /><button aria-label="Remove photo" onClick={() => setPhoto(null)}>×</button></div>}
          <div className="help-row">
            <label className="help-photo" title="Attach a photo"><input type="file" accept="image/*" data-f="help-photo" onChange={onFile} />📷</label>
            <textarea className="help-input" data-f="help-input" rows={2} placeholder="Ask about this mix…" value={input} disabled={busy} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") send(); }} />
            <button className="help-send ai-btn" data-f="help-send" disabled={busy || (!input.trim() && !photo)} onClick={() => send()}><AiSpark />Send</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DoughTempCalc({ tempUnit, uToC, cToU, initial, current, onApply, onClose }) {
  const seed = tempUnit === "F"
    ? { ddt: 75, lev: 75, flour: 71, room: 75, fric: 2 }
    : { ddt: 24, lev: 24, flour: 22, room: 24, fric: 1 };
  const r1 = (x) => Math.round(x * 10) / 10;
  const start = initial ? {
    ddt: r1(cToU(initial.ddtC)), lev: r1(cToU(initial.levC)), flour: r1(cToU(initial.flourC)),
    room: r1(cToU(initial.roomC)), fric: r1(tempUnit === "F" ? initial.fricC * 9 / 5 : initial.fricC),
  } : seed;
  const [ddt, setDdt] = useState(start.ddt);
  const [lev, setLev] = useState(start.lev);
  const [flour, setFlour] = useState(start.flour);
  const [room, setRoom] = useState(start.room);
  const [fric, setFric] = useState(start.fric);
  const n = (x) => (x === "" || x == null || isNaN(+x) ? 0 : +x);
  const water = n(ddt) * 4 - (n(lev) + n(flour) + n(room) + n(fric));
  const u = "°" + tempUnit;
  const apply = () => {
    const inputsC = {
      ddtC: uToC(n(ddt)), levC: uToC(n(lev)), flourC: uToC(n(flour)), roomC: uToC(n(room)),
      fricC: tempUnit === "F" ? n(fric) * 5 / 9 : n(fric),
    };
    onApply(uToC(water), inputsC); onClose();
  };
  const Field = (label, val, set, hint) => (
    <label className="dtc-field">
      <span className="dtc-lbl">{label}</span>
      <div className="dtc-inwrap"><input type="number" value={val} onChange={(e) => set(e.target.value)} /><em>{u}</em></div>
      {hint ? <small className="dtc-hint">{hint}</small> : null}
    </label>
  );
  return (
    <div className="bl-modal-overlay" onClick={onClose}>
      <div className="bl-modal dtc" onClick={(e) => e.stopPropagation()}>
        <div className="dtc-head">
          <div><h3>Dough temperature</h3><p>Measured day-of — solves the water temp to hit your target.</p></div>
          <button className="dtc-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="dtc-grid">
          {Field("Desired dough temp", ddt, setDdt)}
          {Field("Levain temp", lev, setLev)}
          {Field("Flour temp", flour, setFlour)}
          {Field("Room temp", room, setRoom)}
          {Field("Friction factor", fric, setFric, "Heat added by mixing — 0 if you mix quickly")}
        </div>
        <div className="dtc-result">
          <span className="dtc-rlabel">Mix water temperature</span>
          <span className="dtc-rval">{Math.round(water * 10) / 10}{u}</span>
          <span className="dtc-rformula">(desired × 4) − (levain + flour + room + friction)</span>
        </div>
        <button className="dtc-apply" onClick={apply}>{current != null ? "Update mix cards" : "Add to mix cards"} →</button>
      </div>
    </div>
  );
}

const DEFAULT_LIBRARY = [
  { id: uid(), name: "Country", loafWeight: 850, shape: "round", flours: [mk("Bread flour", 90), mk("Whole wheat", 10)], water: 75, salt: 2, levain: 20, levHyd: 80, levInoc: 10, levRefInoc: 10, levBuildHrs: 5, levRefTemp: 24, levWhole: 0, levExpNote: "", bakeTemp: 245, bakeMin: 45, steamMin: 20, autolyse: 45, inclusions: [] },
  { id: uid(), name: "Seeded", loafWeight: 850, shape: "oval", flours: [mk("Bread flour", 80), mk("Whole wheat", 15), mk("Rye", 5)], water: 78, salt: 2.2, levain: 20, levHyd: 80, levInoc: 10, levRefInoc: 10, levBuildHrs: 4.5, levRefTemp: 24, levWhole: 5, levExpNote: "5% rye pre-ferment — testing for flavour depth", bakeTemp: 235, bakeMin: 42, steamMin: 18, autolyse: 60, inclusions: [mk("Mixed seeds", 12)] },
];
const DEFAULT_SLOTS = [
  { loaves: 50, mixOrder: 1, bakeOrder: 1, coreRecipeId: DEFAULT_LIBRARY[0].id, sessions: [{ id: uid(), date: addDaysISO(todayISO(), 1), loaves: 0 }], draft: cloneRecipe(DEFAULT_LIBRARY[0]) },
  { loaves: 50, mixOrder: 2, bakeOrder: 2, coreRecipeId: DEFAULT_LIBRARY[1].id, sessions: [{ id: uid(), date: addDaysISO(todayISO(), 1), loaves: 0 }], draft: cloneRecipe(DEFAULT_LIBRARY[1]) },
];

const DEFAULTS = { autolyse: 45, mix: 15, folds: 3, fold: 5, restBetween: 50, bulkRest: 40, preShape: 10, benchRest: 25, shape: 15, ovenCap: 15, preheatMin: 45, recoverMin: 7, bakeStart: "08:00" };
const GLOBALS_KEY = "bakelab-globals";

// ---- starter profile: named culture with maintenance protocol + fermentation calibration ----
const DEFAULT_STARTER = {
  name: "Thelma", est: "2020", notes: "After my late grandmother.",
  mFlour: [ { id: uid(), name: "Bread flour", pct: 80 }, { id: uid(), name: "Whole wheat", pct: 10 }, { id: uid(), name: "Rye", pct: 10 } ],
  mSeed: 50, mFlourRatio: 10, mHyd: 80, mWaterTemp: 33, mFridgeAt: 80, mIntervalDays: 7, mStorage: "fridge",
  lastFed: todayISO(),
  refTemp: 24, refInoc: 10, refHyd: 80, refBuildHrs: 5,
  q10: 2, hydDoubleHrs: 1.2, wholeAccelHrs: 1.5,
  hydCal: [ { hyd: 80, hrs: 5 }, { hyd: 100, hrs: 4.2 } ],
  wholeCal: [ { whole: 0, hrs: 5 }, { whole: 25, hrs: 3.5 } ],
};
const DAYS_KEY = "bakelab-days-v1";
const CUST_KEY = "bakelab-customers-v1"; // customers also live under their own key, so a settings save from an older build can never wipe them
const LASTLOC_KEY = "bakelab-lastloc-v1"; // per-DEVICE (localStorage): where this device was last, so a home-screen launch reopens there
const TAB_KEYS = ["plan", "orders", "prep", "levain", "build", "fold", "bake", "timers", "costs"];
const HOME_TAB_KEYS = ["today", "bakedays", "shop", "recipes", "pantry", "equipment", "starter", "prefs"];
const LIB_KEYS = ["recipes", "equipment", "starter", "pantry", "customers"];
// A sliding segmented control: the dark thumb glides to the chosen segment.
function SlideTabs({ options, value, onChange, dataK }) {
  const n = options.length, idx = Math.max(0, options.findIndex((o) => o.key === value));
  return (
    <div className="bl-home-tabs bl-slide" data-k={dataK}>
      <div className="bl-slide-thumb" style={{ width: "calc((100% - 8px) / " + n + ")", left: "calc(4px + " + idx + " * (100% - 8px) / " + n + ")" }} />
      {options.map((o) => <button key={o.key} className={value === o.key ? "on" : ""} data-f={o.f} onClick={() => onChange(o.key)}>{o.label}</button>)}
    </div>
  );
}
const DEST_ICONS = {
  today: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></svg>,
  plan: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 9h6M9 13h6M9 17h3" /></svg>,
  shop: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M5 7h14l-1.5 11h-11z" /><path d="M9 7a3 3 0 016 0" /></svg>,
  library: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M5 5h5v14H5zM12 5h3v14h-3zM17 6l3 .8-3 12" /></svg>,
};
const MOON_ICON = <svg width="24" height="24" viewBox="-1 -1 26 26" fill="none" stroke="currentColor" strokeWidth="2.17" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>;
const SUN_ICON = <svg width="24" height="24" viewBox="-2 -2 28 28" fill="none" stroke="currentColor" strokeWidth="2.33" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>;
const GEAR_ICON = <svg width="24" height="24" viewBox="-4 -4 32 32" fill="none" stroke="currentColor" strokeWidth="2.67" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>;
// Optional modules. Everything in this list is OFF until switched on in Preferences; the data behind a module is kept either way.
const MODULES = [
  { key: "orders", label: "Orders", desc: "Customer orders by bread, delivery day and time. Totals feed the run and the oven bake schedule." },
  { key: "ordersheet", label: "Fetch orders from a sheet", desc: "A button on the Orders tab that reads the week's orders from a published Google Sheet. Needs the Orders module.", needs: "orders" },
  { key: "pantry", label: "Pantry", desc: "Ingredient list with prices and stock on hand, plus the stock check on Prep & Shop." },
  { key: "fold", label: "Bulk/Shape", desc: "Fold and shaping schedule for each batch." },
  { key: "bake", label: "Bake", desc: "Oven loads, bake times and bake settings." },
  { key: "timers", label: "Timers", desc: "Countdown timers and the day timeline." },
  { key: "costs", label: "Costs", desc: "Cost per loaf and run margins. Needs the Pantry module for prices.", needs: "pantry" },
];
const SHOP_SKIP = /^(water|levain|tap water)$/i;
const DEFAULT_MODULES = { orders: true, ordersheet: false, pantry: false, fold: false, bake: false, timers: false, costs: false };
const cleanModules = (m) => { const o = { ...DEFAULT_MODULES }; if (m && typeof m === "object") MODULES.forEach((x) => { if (typeof m[x.key] === "boolean") o[x.key] = m[x.key]; }); if (!o.pantry) o.costs = false; if (!o.orders) o.ordersheet = false; return o; };


// ---- Food Safety: one log per calendar day, kept on Today. Temperatures are stored in °C. ----
const FS2_KEY = "bakelab-foodsafety-v2";
const FS_RULES = { fridge: { minF: 32, maxF: 40 }, sani: { kind: "ppm", min: 100, max: 150, label: "Pass 100–150 ppm" }, dish: { min: 57.2, ppmMin: 100, ppmMax: 150, label: "135°F or above · 100–150 ppm" } };
const fsItem = (label, kind) => ({ id: uid(), label, kind: kind || "temp", readings: [] });
const fsDefault = () => ({ fridge: [], sani: [fsItem("Bottle 1", "ppm"), fsItem("Bottle 2", "ppm"), fsItem("Bottle 3", "ppm")], dish: [fsItem("Water", "temp"), fsItem("Sanitizer", "ppm")] });
// Each item keeps every reading logged that day. Older logs held one val/time per item; that becomes the item's first reading.
const fsReadings = (r) => (Array.isArray(r.readings) ? r.readings.filter((q) => q && typeof q === "object").map((q, i) => ({ id: q.id || (r.id || "x") + "_" + i, val: typeof q.val === "number" ? q.val : null, time: q.time || "" })) : (typeof r.val === "number" ? [{ id: (r.id || "x") + "_0", val: r.val, time: r.time || "" }] : []));
const fsNormItem = (r) => ({ id: r.id || uid(), label: r.label || "", kind: r.kind === "ppm" ? "ppm" : "temp", readings: fsReadings(r) });
// The fridge list comes from Equipment: one entry per refrigerator, readings matched by id (or by name for older logs).
const fsNorm = (x, fridges) => {
  const d = fsDefault(); const src = x && typeof x === "object" ? x : {};
  const f = (a, dflt) => (Array.isArray(a) && a.length ? a.map(fsNormItem) : dflt);
  const stored = Array.isArray(src.fridge) ? src.fridge.map(fsNormItem) : [];
  const frs = Array.isArray(fridges) ? fridges : DEFAULT_EQUIPMENT.fridges;
  const fridge = frs.map((fr) => { const m = stored.find((q) => q.id === fr.id) || stored.find((q) => q.label.trim().toLowerCase() === String(fr.name || "").trim().toLowerCase()); return { id: fr.id, label: fr.name, kind: "temp", readings: m ? m.readings : [] }; });
  return { fridge, sani: f(src.sani, d.sani), dish: f(src.dish, d.dish) };
};
const fsHasReading = (day, g) => { const a = day && Array.isArray(day[g]) ? day[g] : []; return a.some((r) => (Array.isArray(r.readings) && r.readings.some((q) => q && typeof q.val === "number")) || typeof r.val === "number"); };
const fsStatus = (grp, r, val) => {
  const v = val === undefined ? r.val : val;
  if (v == null) return null;
  if (grp === "fridge") { const f = Math.round((v * 9 / 5 + 32) * 10) / 10; return f >= FS_RULES.fridge.maxF ? { ok: false, t: "Too warm" } : f <= FS_RULES.fridge.minF ? { ok: false, t: "Too cold" } : { ok: true, t: "Pass" }; }
  if (grp === "sani") return v < FS_RULES.sani.min ? { ok: false, t: "Too low" } : v > FS_RULES.sani.max ? { ok: false, t: "Too high" } : { ok: true, t: "Pass" };
  if (r.kind === "temp") return v >= FS_RULES.dish.min ? { ok: true, t: "Pass" } : { ok: false, t: "Too cool" };
  return v < FS_RULES.dish.ppmMin ? { ok: false, t: "Too low" } : v > FS_RULES.dish.ppmMax ? { ok: false, t: "Too high" } : { ok: true, t: "Pass" };
};
function FoodSafetyLog({ tempUnit, cToU, uToC, fridges }) {
  const today = todayISO();
  const [log, setLog] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const wrapRef = useRef(null);
  useEffect(() => { let on = true; (async () => { let v = {}; try { const r = typeof window !== "undefined" && window.storage ? await window.storage.get(FS2_KEY) : null; if (r && r.value) v = JSON.parse(r.value) || {}; } catch (e) {} if (on) setLog(v && typeof v === "object" ? v : {}); })(); return () => { on = false; }; }, []);
  useEffect(() => { if (!focusId || !wrapRef.current) return; const el = wrapRef.current.querySelector('[data-rid="' + focusId + '"] input'); if (el) { try { el.focus(); } catch (e) {} } setFocusId(null); }, [focusId, log]);
  if (!log) return null;
  const cur = fsNorm(log[today], fridges);
  const save = (fn) => setLog((L) => { const n = { ...L, [today]: fn(fsNorm((L || {})[today], fridges)) }; try { if (window.storage) { const pr = window.storage.set(FS2_KEY, JSON.stringify(n)); Promise.resolve(pr).then(() => { try { window.dispatchEvent(new Event("bakelab-fs")); } catch (e) {} }); } } catch (e) {} return n; });
  const nowT = () => { const d = new Date(); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  const patch = (grp, id, p) => save((c) => ({ ...c, [grp]: c[grp].map((r) => (r.id === id ? { ...r, ...p } : r)) }));
  const patchRd = (grp, id, rid, p) => save((c) => ({ ...c, [grp]: c[grp].map((r) => (r.id !== id ? r : { ...r, readings: r.readings.map((q) => (q.id === rid ? { ...q, ...p } : q)) })) }));
  const toStored = (r, raw) => { const empty = raw === "" || raw == null; const n = Number(raw); return empty || !isFinite(n) ? null : (r.kind === "temp" ? uToC(n) : n); };
  const setVal = (grp, r, q, raw) => {
    const v = toStored(r, raw);
    if (q.virtual) { if (v == null) return; const rid = uid(); save((c) => ({ ...c, [grp]: c[grp].map((x) => (x.id !== r.id ? x : { ...x, readings: [...x.readings, { id: rid, val: v, time: nowT() }] })) })); setFocusId(rid); return; }
    patchRd(grp, r.id, q.id, { val: v, time: v == null ? "" : (q.time || nowT()) });
  };
  const addReading = (grp, r) => {
    const last = r.readings[r.readings.length - 1];
    if (last && last.val == null) { setFocusId(last.id); return; }
    const rid = uid(); save((c) => ({ ...c, [grp]: c[grp].map((x) => (x.id !== r.id ? x : { ...x, readings: [...x.readings, { id: rid, val: null, time: "" }] })) })); setFocusId(rid);
  };
  const delReading = (grp, r, q) => save((c) => ({ ...c, [grp]: c[grp].map((x) => (x.id !== r.id ? x : { ...x, readings: x.readings.filter((y) => y.id !== q.id) })) }));
  const addBottle = () => save((c) => ({ ...c, sani: [...c.sani, fsItem("Bottle " + (c.sani.length + 1), "ppm")] }));
  const remove = (grp, id) => save((c) => ({ ...c, [grp]: c[grp].length > 1 ? c[grp].filter((r) => r.id !== id) : c[grp] }));
  const fU = (f) => (tempUnit === "F" ? f : Math.round(((f - 32) * 5 / 9) * 10) / 10);
  const fridgeRule = "Above " + fU(FS_RULES.fridge.minF) + "°" + tempUnit + " and below " + fU(FS_RULES.fridge.maxF) + "°" + tempUnit;
  const card = (grp, title, rule, opts) => (
    <div className="fs-card" data-k={"fs-" + grp} key={grp}>
      <div className="fs-hd"><b>{title}</b><span>{rule}</span></div>
      {cur[grp].length === 0 && <p className="fs-none" data-k={"fs-none-" + grp}>No refrigerators yet. Add them in Library, Equipment.</p>}
      <div className="fs-row"><div className="fs-grid">
        {cur[grp].map((r) => {
          const isT = r.kind === "temp";
          const rows = r.readings.length ? r.readings : [{ id: "__new", val: null, time: "", virtual: true }];
          const lastVal = [...r.readings].reverse().find((q) => q.val != null);
          const tst = lastVal ? fsStatus(grp, r, lastVal.val) : null;
          return (
            <div className={"fs-tile" + (tst ? (tst.ok ? " ok" : " bad") : " empty")} key={r.id} data-k="fs-tile">
              <div className="fs-top">
                {grp === "fridge" ? <b className="fs-name">{r.label}</b> : <input className="fs-lbl" aria-label="Name" value={r.label} placeholder="Name" onChange={(e) => patch(grp, r.id, { label: e.target.value })} />}
                {grp !== "fridge" && cur[grp].length > 1 && !opts.noRemove && <button className="fs-x" aria-label={"Remove " + r.label} onClick={() => remove(grp, r.id)}>×</button>}
              </div>
              <div className="fs-rds">
                {rows.map((q) => {
                  const st = fsStatus(grp, r, q.val);
                  const shown = q.val == null ? "" : (isT ? Math.round(cToU(q.val) * 10) / 10 : q.val);
                  return (
                    <div className="fs-rd" key={q.id} data-k="fs-rd" data-rid={q.id}>
                      <em className="fs-t">{q.time || "--:--"}</em>
                      <input type="number" step="0.1" inputMode="decimal" aria-label={r.label + " reading"} placeholder="—" value={shown} onChange={(e) => setVal(grp, r, q, e.target.value)} />
                      <span className="fs-u">{isT ? "°" + tempUnit : "ppm"}</span>
                      {st ? <span className={"fs-tag " + (st.ok ? "ok" : "bad")}>{st.ok ? "✓ " : "✗ "}{st.t}</span> : <span className="fs-tag none">Not logged</span>}
                      {!q.virtual && <button className="fs-x sm" aria-label="Remove reading" data-f="fs-rdx" onClick={() => delReading(grp, r, q)}>×</button>}
                    </div>
                  );
                })}
              </div>
              <button className="fs-addrd" data-f={"fs-addrd-" + grp} onClick={() => addReading(grp, r)}>+ Add reading</button>
            </div>
          );
        })}
      </div>
                {opts.plus && <button className="fs-plus" data-f={"fs-add-" + grp} aria-label={opts.plus} title={opts.plus} onClick={opts.onPlus}><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></button>}
      </div>
    </div>
  );
  return (
    <div className="fs-wrap" data-k="foodsafety" ref={wrapRef}>
      <p className="eb bl-eb-sec">FOOD SAFETY</p>
      {card("fridge", "Refrigerator log", fridgeRule, {})}
      {card("sani", "Sanitizer log", FS_RULES.sani.label, { plus: "Add bottle", onPlus: addBottle })}
      {card("dish", "Dishwasher log", FS_RULES.dish.label, { noRemove: true })}
      <p className="bl-note">A failed reading stays in the log. Add a new reading once it is fixed. The time stamps itself when you enter a reading.</p>
    </div>
  );
}


// ---- Shop: everything marked Buy on Prep, pooled across runs that are still open ----
const SHOP_KEY = "bakelab-shop-v1";
function ShopTab({ days }) {
  const [st, setSt] = useState(null);
  const [view, setView] = useState("buy");
  const [draft, setDraft] = useState("");
  useEffect(() => { let on = true; (async () => { let v = {}; try { const r = typeof window !== "undefined" && window.storage ? await window.storage.get(SHOP_KEY) : null; if (r && r.value) v = JSON.parse(r.value) || {}; } catch (e) {} if (on) setSt({ bought: v.bought && typeof v.bought === "object" ? v.bought : {}, extras: Array.isArray(v.extras) ? v.extras : [] }); })(); return () => { on = false; }; }, []);
  if (!st) return null;
  const save = (fn) => setSt((cur) => { const n = fn(cur); try { if (window.storage) window.storage.set(SHOP_KEY, JSON.stringify(n)); } catch (e) {} return n; });
  const pooled = {};
  (days || []).filter((d) => !d.complete).forEach((d) => {
    (Array.isArray(d.day && d.day.buySnap) ? d.day.buySnap : []).forEach((it) => {
      const k = it.key; if (!pooled[k]) pooled[k] = { key: k, name: it.name, cat: it.cat, g: 0, runs: [] };
      pooled[k].g += it.g || 0; pooled[k].runs.push({ name: d.name || "Run", g: it.g || 0 });
    });
  });
  const rows = Object.values(pooled).map((x) => ({ ...x, id: x.key, done: !!st.bought[x.key], extra: false }))
    .concat(st.extras.map((e) => ({ id: e.id, key: e.id, name: e.name, cat: "other", g: 0, runs: [], done: !!e.done, extra: true })));
  const toBuy = rows.filter((r) => !r.done), bought = rows.filter((r) => r.done);
  const list = view === "buy" ? toBuy : bought;
  const toggle = (r) => save((c) => (r.extra ? { ...c, extras: c.extras.map((e) => (e.id === r.id ? { ...e, done: !e.done } : e)) } : { ...c, bought: { ...c.bought, [r.key]: !c.bought[r.key] } }));
  const addItem = () => { const nm = draft.trim(); if (!nm) return; save((c) => ({ ...c, extras: [...c.extras, { id: uid(), name: nm, done: false }] })); setDraft(""); };
  const groups = [["FLOUR", (r) => r.cat === "flour"], ["INCLUSIONS", (r) => r.cat === "inc"], ["OTHER", (r) => r.cat !== "flour" && r.cat !== "inc"]].map(([g, f]) => [g, list.filter(f)]).filter((g) => g[1].length);
  const idx = view === "buy" ? 0 : 1;
  return (
    <div className="shop2" data-k="shop2">
      <div className="bl-slide shop-seg" data-k="shopseg">
        <div className="bl-slide-thumb" style={{ width: "calc((100% - 8px) / 2)", left: "calc(4px + " + idx + " * (100% - 8px) / 2)" }} />
        <button className={view === "buy" ? "on" : ""} data-f="shop-buy" onClick={() => setView("buy")}>To buy {toBuy.length}</button>
        <button className={view === "bought" ? "on" : ""} data-f="shop-bought" onClick={() => setView("bought")}>Bought {bought.length}</button>
      </div>
      <div className="shop-cols">
        <div className="shop-main">
          {groups.length === 0 && <div className="bl-emptytab">{view === "buy" ? "Nothing to buy. Mark ingredients Buy on Prep and they land here." : "Nothing bought yet."}</div>}
          {groups.length > 0 && (
            <div className="pp-list">
              {groups.map(([g, xs]) => (
                <div key={g}>
                  <div className="pp-gh">{g}</div>
                  {xs.map((r) => (
                    <div className="pp-li" key={r.id} data-item={r.name}>
                      <button className={"pp-st " + (r.done ? "have" : "check")} data-f="shop-tick" aria-label={r.name + (r.done ? ": bought. Tap to move back." : ": tap when it is in the basket.")} onClick={() => toggle(r)}>
                        {r.done && <svg width="22" height="22" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true"><path d="M4 9.5l3.5 3.5L14 5.5" /></svg>}
                      </button>
                      <span className="pp-nm">{r.name}{r.runs.length > 0 && <em className="shop-sub">{r.runs.map((x) => x.name + " " + fmtWt(x.g)).join(" + ")}</em>}</span>
                      {r.g > 0 && <span className="pp-qt"><b>{fmtWt(r.g)}</b></span>}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {view === "buy" && (
            <div className="shop-add"><input type="text" aria-label="Add item" placeholder="Add item" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addItem(); }} /><button className="bl-newday" data-f="shop-add" onClick={addItem}>Add</button></div>
          )}
          <p className="pf2-note">Items marked Buy on Prep land here, and the same ingredient is added up across runs. Tick one when it is in the basket and it moves to Bought.</p>
        </div>
      </div>
    </div>
  );
}

// Preferences: switch optional modules on and off. Data behind a module is kept while it is off.
const STARTER_KINDS = { standard: "Standard levain", sweet: "Sweet levain" };
// Board layout: one card per starter. The first starter (the one the calibration below belongs to) is edited in detail underneath; extra starters are simple and feed a recipe's "seed starter" pick.
// Feed ratio of an extra starter, as parts: starter : flour : (sugar) : water. Hydration is not typed in; it is water / flour from the ratio.
// Older entries only had a text ratio ("1:2:2") and a hydration, so those are read back into parts.
const ratioParts = (x) => {
  if (x && x.rf !== undefined) return { s: +x.rs || 0, f: +x.rf || 0, g: +x.rg || 0, w: +x.rw || 0 };
  const nums = String((x && x.ratio) || "").split(/[:/]/).map((v) => parseFloat(v)).filter((v) => isFinite(v));
  if (nums.length === 4) return { s: nums[0], f: nums[1], g: nums[2], w: nums[3] };
  if (nums.length === 3) return { s: nums[0], f: nums[1], g: 0, w: nums[2] };
  return { s: 1, f: 1, g: 0, w: Math.round(((+(x && x.hyd) || 100) / 100) * 100) / 100 };
};
const ratioHyd = (p) => (p.f > 0 ? Math.round((p.w / p.f) * 1000) / 10 : 0);
const ratioText = (p, sweet) => [p.s, p.f, ...(sweet ? [p.g] : []), p.w].map((n) => Math.round(n * 100) / 100).join(" : ");
// One row of ratio boxes with the part name above each box: Starter : Flour : (Sugar :) Water.
function RatioParts({ parts, onPart, group }) {
  return (
    <div className="bl-field st-ratio" data-k="stratio" role="group" aria-label="Feed ratio">
      <label>Feed ratio</label>
      <div className="st-parts">{parts.map((pt, n) => (
        <React.Fragment key={pt.k}>
          {n > 0 && <span className="st-colon" aria-hidden="true">:</span>}
          <div className="st-part"><span className="st-plab">{pt.label}</span><input data-f={(group || "stR") + pt.k} type="number" min="0" step="0.1" inputMode="decimal" aria-label={pt.label + " parts"} value={pt.v} onChange={(e) => onPart(pt.k, e.target.value)} /></div>
        </React.Fragment>))}
      </div>
    </div>
  );
}
// "How much do I need?" Type the levain you want to end up with; get the grams of each part to mix.
function BuildCalc({ parts, flours, flourText, group }) {
  const [amt, setAmt] = useState("");
  const total = parts.reduce((a, p) => a + (+p.v || 0), 0), want = Math.max(0, +amt || 0);
  const g = (v) => (total > 0 ? Math.round((want * (+v || 0) / total) * 10) / 10 : 0);
  const fl = flours && flours.length ? flours.filter((f) => +f.pct > 0) : [];
  return (
    <div className="st-calc" data-k="stcalc">
      <div className="bl-field"><label>Levain I need (g)</label><input data-f={group + "Amt"} type="number" min="0" inputMode="decimal" placeholder="e.g. 300" value={amt} onChange={(e) => setAmt(e.target.value)} /></div>
      {want > 0 && total > 0 && (
        <ul className="st-formula" data-k="stformula">
          {parts.map((p) => {
            const lab = p.label === "Flour" && flourText ? "Flour (" + flourText + ")" : p.label;
            return (<React.Fragment key={p.k}>
              <li data-f={group + "F" + p.k}><span>{lab}</span><b>{g(p.v)} g</b></li>
              {p.k === "f" && fl.length > 1 && fl.map((f, i) => (<li key={f.id || i} className="sub"><span>{f.name}</span><b>{Math.round(g(p.v) * (+f.pct || 0) / 10) / 10} g</b></li>))}
            </React.Fragment>);
          })}
          <li className="tot"><span>Total</span><b>{Math.round(want * 10) / 10} g</b></li>
        </ul>
      )}
    </div>
  );
}
function StartersOverview({ primary, patchPrimary, onFedPrimary, flourOps, extras, setExtras, status, tempUnit }) {
  const [arm, setArm] = useState(null);
  const updX = (id, patch) => setExtras((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const setRatio = (x, part, v) => { const p = { ...ratioParts(x), [part]: Math.max(0, Number(v) || 0) }; updX(x.id, { rs: p.s, rf: p.f, rg: p.g, rw: p.w, ratio: ratioText(p, x.kind === "sweet"), hyd: ratioHyd(p) }); };
  const setKind = (x, kind) => { const p = ratioParts(x); updX(x.id, { kind, rs: p.s, rf: p.f, rg: p.g, rw: p.w, ratio: ratioText(p, kind === "sweet"), hyd: ratioHyd(p) }); };
  const addX = () => setExtras((xs) => [...xs, { id: uid(), name: "New starter", kind: "sweet", hyd: 100, ratio: "1 : 1 : 0 : 1", rs: 1, rf: 1, rg: 0, rw: 1, flour: "", notes: "", lastFed: "" }]);
  const delX = (id) => { if (arm !== id) { setArm(id); return; } setArm(null); setExtras((xs) => xs.filter((x) => x.id !== id)); };
  const fedText = (iso) => { if (!iso) return "No feeding logged yet"; const n = dateDiffDays(iso, todayISO()); return "Fed " + (n === 0 ? "today" : n === 1 ? "yesterday" : n + " days ago"); };
  // Thelma's ratio is stored as flour-per-starter and hydration (they drive the feed maths below), shown here as starter : flour : water parts.
  const r1 = (n) => Math.round(n * 100) / 100;
  const ps = Math.max(0, +primary.mRs || 1), pf = Math.max(0, +primary.mFlourRatio || 0) * ps, pw = pf * (Math.max(0, +primary.mHyd || 0) / 100);
  const pr = { s: r1(ps), f: r1(pf), w: r1(pw) };
  const setPrimaryRatio = (k, v) => { const n = { ...pr, [k]: Math.max(0, Number(v) || 0) }; const s0 = n.s > 0 ? n.s : 1; patchPrimary({ mRs: n.s, mFlourRatio: Math.round((n.f / s0) * 1000) / 1000, mHyd: n.f > 0 ? Math.round((n.w / n.f) * 1000) / 10 : 0 }); };
  return (
    <div className="st-cards" data-k="starterlist">
      <div className="st-card" data-k="startercard" data-kind="standard">
        <div className="st-head"><input className="st-name" data-f="stNameP" aria-label="Starter name" value={primary.name} onChange={(e) => patchPrimary({ name: e.target.value })} /><span className="st-tag">{STARTER_KINDS.standard}</span></div>
        <span className={"st-fed " + status} data-k="starterfed">{fedText(primary.lastFed || todayISO())}</span>
        <div className="st-row">
          <RatioParts group="stRP" onPart={setPrimaryRatio} parts={[{ k: "s", label: "Starter", v: pr.s }, { k: "f", label: "Flour", v: pr.f }, { k: "w", label: "Water", v: pr.w }]} />
          <div className="bl-field"><label>Hydration (calculated)</label><div className="wrap2"><input data-f="stHydP" readOnly value={Math.max(0, +primary.mHyd || 0)} aria-label="Hydration, calculated from the feed ratio" /><span className="pc">%</span></div></div>
        </div>
        <div className="bl-field st-flours" data-k="stflours"><label>Flours</label>
          {(primary.mFlour || []).map((f, i) => (
            <div className="st-flrow" key={f.id || i}>
              <input className="st-flname" data-f="stFlName" aria-label="Flour name" value={f.name} onChange={(e) => flourOps.patch(i, { name: e.target.value })} />
              <div className="wrap2 st-flpct"><input data-f="stFlPct" type="number" min="0" aria-label="Percent of the flour" value={f.pct} onChange={(e) => flourOps.patch(i, { pct: Math.max(0, Number(e.target.value) || 0) })} /><span className="pc">%</span></div>
              <button type="button" className="st-flx" data-f="stFlDel" aria-label={"Remove " + f.name} onClick={() => flourOps.remove(i)}>×</button>
            </div>))}
          <button type="button" className="bl-add st-fladd" data-f="stFlAdd" onClick={flourOps.add}>+ Add flour</button>
          {Math.round((primary.mFlour || []).reduce((a, f) => a + (+f.pct || 0), 0)) !== 100 && <span className="st-warn">Blend adds up to {Math.round((primary.mFlour || []).reduce((a, f) => a + (+f.pct || 0), 0))}%, should be 100</span>}
        </div>
        <BuildCalc group="stCP" parts={[{ k: "s", label: "Starter", v: pr.s }, { k: "f", label: "Flour", v: pr.f }, { k: "w", label: "Water", v: pr.w }]} flours={primary.mFlour} />
        <p className="st-note">{primary.notes || "Calibration and feed details are below."}</p>
        <button className="rc-save st-log" data-f="stLogP" onClick={onFedPrimary}>Log a feeding</button>
      </div>
      {extras.map((x) => (
        <div className="st-card" key={x.id} data-k="startercard" data-kind={x.kind}>
          <div className="st-head"><input className="st-name" data-f="stName" aria-label="Starter name" value={x.name} onChange={(e) => updX(x.id, { name: e.target.value })} />
            <select className="st-kind" data-f="stKind" aria-label="Kind" value={x.kind} onChange={(e) => setKind(x, e.target.value)}>{Object.keys(STARTER_KINDS).map((k) => <option key={k} value={k}>{STARTER_KINDS[k]}</option>)}</select></div>
          <span className={"st-fed" + (x.lastFed ? " fresh" : "")}>{fedText(x.lastFed)}</span>
          <div className="st-row">
            {(() => { const p = ratioParts(x), sweet = x.kind === "sweet"; return <RatioParts onPart={(k, v) => setRatio(x, k, v)} parts={[{ k: "s", label: "Starter", v: p.s }, { k: "f", label: "Flour", v: p.f }, ...(sweet ? [{ k: "g", label: "Sugar", v: p.g }] : []), { k: "w", label: "Water", v: p.w }]} />; })()}
            <div className="bl-field"><label>Hydration (calculated)</label><div className="wrap2"><input data-f="stHyd" readOnly value={ratioHyd(ratioParts(x))} aria-label="Hydration, calculated as water divided by flour" /><span className="pc">%</span></div></div>
          </div>
          <div className="bl-field"><label>Flour</label><input data-f="stFlour" value={x.flour || ""} onChange={(e) => updX(x.id, { flour: e.target.value })} /></div>
          <BuildCalc group={"stC" + x.id} flourText={x.flour} parts={(() => { const p = ratioParts(x); return [{ k: "s", label: "Starter", v: p.s }, { k: "f", label: "Flour", v: p.f }, ...(x.kind === "sweet" ? [{ k: "g", label: "Sugar", v: p.g }] : []), { k: "w", label: "Water", v: p.w }]; })()} />
          <div className="bl-field"><label>Notes</label><input data-f="stNotes" value={x.notes || ""} onChange={(e) => updX(x.id, { notes: e.target.value })} /></div>
          <button className="rc-save st-log" data-f="stLog" onClick={() => updX(x.id, { lastFed: todayISO() })}>Log a feeding</button>
          <button className={"eq-del" + (arm === x.id ? " armed" : "")} data-f="stDel" onClick={() => delX(x.id)}>{arm === x.id ? "Tap again to delete" : "Delete starter"}</button>
        </div>
      ))}
      <button className="bl-add st-add" data-f="stAdd" onClick={addX}>+ Add starter</button>
    </div>
  );
}
function CustomersTab({ customers, setCustomers }) {
  const [askDel, setAskDel] = useState(null), [openDays, setOpenDays] = useState({});
  const patch = (id, p) => setCustomers((cs) => cs.map((c) => (c.id === id ? { ...c, ...p } : c)));
  const setDayTime = (c, d, v) => { const t = { ...(c.times || {}) }; if (v) t[d] = v; else delete t[d]; patch(c.id, { times: t }); };
  const add = () => setCustomers((cs) => [...cs, { id: "cu" + Math.random().toString(36).slice(2, 9), name: "", sheet: "", time: "", times: {} }]);
  return (
    <div className="cu" data-k="customers">
      <p className="pf2-note">Customers you deliver to. The Orders tab picks from this list, and fills in the delivery time for you. Orders keep the name they were entered with, so renaming a customer here doesn't change orders already in a run.</p>
      <div className="cu-list">
        {customers.map((c) => { const n = Object.keys(c.times || {}).length; return (
          <div className="cu-card" key={c.id} data-k="custcard">
            <div className="cu-top">
              <div className="bl-field"><label>Customer</label><input data-f="custName" value={c.name} onChange={(e) => patch(c.id, { name: e.target.value })} placeholder="e.g. BRG" /></div>
              <div className="bl-field"><label>Usual delivery time</label><input data-f="custTime" type="time" value={c.time} onChange={(e) => patch(c.id, { time: e.target.value })} /></div>
              <div className="bl-field"><label>Name in the order sheet</label><input data-f="custSheet" value={c.sheet} onChange={(e) => patch(c.id, { sheet: e.target.value })} placeholder="e.g. Bridgeland" /></div>
              {askDel === c.id
                ? <button className="cu-del on" data-f="custDelOk" onClick={() => { setCustomers((cs) => cs.filter((x) => x.id !== c.id)); setAskDel(null); }}>Delete</button>
                : <button className="cu-del" data-f="custDel" aria-label={"Remove " + (c.name || "customer")} onClick={() => setAskDel(c.id)}>×</button>}
            </div>
            <button className="cu-more" data-f="custDays" aria-expanded={!!openDays[c.id]} onClick={() => setOpenDays((o) => ({ ...o, [c.id]: !o[c.id] }))}>{openDays[c.id] ? "Hide" : "Different time on certain days"}{!openDays[c.id] && n ? " (" + n + ")" : ""}</button>
            {openDays[c.id] && <div className="cu-days">{CUST_DAYS.map((d) => <div className="bl-field" key={d}><label>{d}</label><input data-f={"custTime-" + d} type="time" value={(c.times && c.times[d]) || ""} onChange={(e) => setDayTime(c, d, e.target.value)} /></div>)}</div>}
          </div>); })}
      </div>
      {customers.length === 0 && <p className="ord-note" data-k="custempty">No customers yet.</p>}
      <button className="bl-add" data-f="custAdd" onClick={add}>+ Add customer</button>
    </div>
  );
}
function RemindersPrefs({ remCfg, setRemCfg, remRules, askNotif }) {
  const [open, setOpen] = useState(null);
  const canNotif = typeof Notification !== "undefined";
  const perm = canNotif ? Notification.permission : "unsupported";
  // saved holds only what differs from the built-ins, plus custom reminders
  const upd = (id, patch) => setRemCfg((c) => { const cur = mergeRemRules(c.saved).find((r) => r.id === id); if (!cur) return c; const next = { ...cur, ...patch }; const keep = (c.saved || []).filter((r) => r && r.id !== id); return { ...c, saved: [...keep, { id, custom: !!cur.custom, title: next.title, on: next.on, time: next.time, before: next.before, offset: next.offset, anchors: next.anchors, tab: next.tab }] }; });
  const addCustom = () => { const id = "cx" + Math.random().toString(36).slice(2, 8); setRemCfg((c) => ({ ...c, saved: [...(c.saved || []), { id, custom: true, title: "New reminder", on: true, time: "09:00", before: 0, anchors: ["mix"], tab: "" }] })); setOpen(id); };
  const delCustom = (id) => { setRemCfg((c) => ({ ...c, saved: (c.saved || []).filter((r) => r.id !== id) })); setOpen(null); };
  const txt = (r) => r.kind === "clock" ? (r.anchors.length ? r.anchors.map((a) => (REM_ANCH.find((x) => x[0] === a) || [0, a])[1].toLowerCase()).join(", ") : "no days chosen") + (r.before ? ", " + r.before + (r.before === 1 ? " day" : " days") + " before" : "") + " at " + r.time : (REM_KIND_TXT[r.kind] || "") + (r.offset ? ", " + r.offset + " min earlier" : "");
  return (
    <div className="rm-prefs" data-k="remprefs">
      <p className="eb bl-eb-sec">REMINDERS</p>
      <p className="pf2-note">BakeLab works out what should be done or logged from each run's mix, bake and delivery dates. Due items show as badges on the left menu and on the run's tabs, and on the Today page.</p>
      <div className="pf2-card">
        <label className="pf2-row" data-k="rem-master"><span className="pf2-txt"><b>Reminders</b><small>Turn all reminders and badges on or off</small></span><input type="checkbox" className="pf2-sw" role="switch" data-f="rem-on" checked={!!remCfg.on} onChange={() => setRemCfg((c) => ({ ...c, on: !c.on }))} aria-label="Reminders" /></label>
        <label className="pf2-row" data-k="rem-notify"><span className="pf2-txt"><b>Notifications</b><small>{perm === "unsupported" ? "This browser can't show notifications." : perm === "denied" ? "Blocked. Allow notifications for this site in your browser settings." : "A notification when something falls due, while BakeLab is open or running in the background on this device."}</small></span><input type="checkbox" className="pf2-sw" role="switch" data-f="rem-notify" checked={!!remCfg.notify && perm === "granted"} disabled={!remCfg.on || perm === "unsupported" || perm === "denied"} onChange={() => { if (remCfg.notify) setRemCfg((c) => ({ ...c, notify: false })); else askNotif(); }} aria-label="Notifications" /></label>
      </div>
      {remCfg.on && <div className="pf2-card rm-rules" data-k="remrules">
        {remRules.map((r) => (
          <div className={"rm-rule" + (r.on ? "" : " off")} key={r.id} data-k="remrule">
            <div className="rm-rule-hd">
              <div className="pf2-txt"><b>{r.title}</b><small>{txt(r)}</small></div>
              <button className="rm-edit" data-f={"rem-edit-" + r.id} aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? "Done" : "Edit"}</button>
              <input type="checkbox" className="pf2-sw" role="switch" data-f={"rem-on-" + r.id} checked={r.on} onChange={() => upd(r.id, { on: !r.on })} aria-label={r.title} />
            </div>
            {open === r.id && <div className="rm-rule-ed">
              {r.custom && <div className="bl-field"><label>Reminder</label><input data-f={"rem-title-" + r.id} value={r.title} onChange={(e) => upd(r.id, { title: e.target.value })} /></div>}
              {r.kind === "clock" ? <>
                <div className="rm-anch" role="group" aria-label="Days">{REM_ANCH.map(([k, l]) => <button key={k} className={r.anchors.indexOf(k) >= 0 ? "on" : ""} aria-pressed={r.anchors.indexOf(k) >= 0} data-f={"rem-anc-" + r.id + "-" + k} onClick={() => upd(r.id, { anchors: r.anchors.indexOf(k) >= 0 ? r.anchors.filter((x) => x !== k) : [...r.anchors, k] })}>{l}</button>)}</div>
                <div className="bl-field"><label>Days before</label><input data-f={"rem-before-" + r.id} type="number" min="0" max="14" value={r.before} onChange={(e) => upd(r.id, { before: Math.max(0, Math.min(14, parseInt(e.target.value, 10) || 0)) })} /></div>
                <div className="bl-field"><label>At</label><input data-f={"rem-time-" + r.id} type="time" value={r.time} onChange={(e) => upd(r.id, { time: e.target.value || r.time })} /></div>
              </> : <div className="bl-field"><label>Minutes earlier</label><input data-f={"rem-off-" + r.id} type="number" min="0" max="600" step="5" value={r.offset || 0} onChange={(e) => upd(r.id, { offset: Math.max(0, Math.min(600, parseInt(e.target.value, 10) || 0)) })} /></div>}
              {r.custom && <button className="rm-del" data-f={"rem-del-" + r.id} onClick={() => delCustom(r.id)}>Delete reminder</button>}
            </div>}
          </div>))}
        <button className="bl-add" data-f="rem-add" onClick={addCustom}>+ Add reminder</button>
      </div>}
    </div>
  );
}
// Full screen: iPhone browsers can't do it, and iPad browsers only sometimes can. Installed to the Home Screen the app always runs full screen, so that is the main route.
function FullScreenPref() {
  const doc = typeof document !== "undefined" ? document : null;
  const standalone = () => { try { return !!(typeof navigator !== "undefined" && navigator.standalone) || (typeof window !== "undefined" && window.matchMedia && (window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: fullscreen)").matches)); } catch (e) { return false; } };
  const fsEl = () => (doc ? doc.fullscreenElement || doc.webkitFullscreenElement || null : null);
  const [on, setOn] = useState(!!fsEl());
  useEffect(() => { if (!doc) return; const h = () => setOn(!!fsEl()); doc.addEventListener("fullscreenchange", h); doc.addEventListener("webkitfullscreenchange", h); return () => { doc.removeEventListener("fullscreenchange", h); doc.removeEventListener("webkitfullscreenchange", h); }; }, []);
  const root = doc && doc.documentElement;
  const canFs = !!(doc && root && (root.requestFullscreen || root.webkitRequestFullscreen) && (doc.fullscreenEnabled || doc.webkitFullscreenEnabled));
  const toggle = () => { try { if (fsEl()) { (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc); } else { (root.requestFullscreen || root.webkitRequestFullscreen).call(root); } } catch (e) {} };
  const installed = standalone();
  return (
    <div className="pf2-card pf2-pad" data-k="fullscreen">
      <div className="pf2-txt"><b>Full screen</b><small>{installed ? "Running full screen as an installed app." : "Hide the browser bars, like a kiosk."}</small></div>
      {!installed && canFs && <button type="button" className="pf2-btn" data-f="fullscreen" onClick={toggle}>{on ? "Exit full screen" : "Enter full screen"}</button>}
      {!installed && <p className="pf2-note" data-k="fs-install">{canFs ? "On iPhone this button won't appear. " : "This browser can't go full screen on its own. "}The reliable way on iPhone and iPad: tap Share, then <b>Add to Home Screen</b>, and open BakeLab from that icon. It then runs with no browser bars at all.</p>}
    </div>
  );
}

function PrefsTab({ remCfg, setRemCfg, remRules, askNotif, modules, setModules, tempUnit, setTempUnit, onOpenStarters, aiOn, setAiOn, themePref, chooseTheme, onOpenAbout }) {
  const toggle = (m) => setModules((cur) => cleanModules({ ...cur, [m.key]: !cur[m.key] }));
  const idx = tempUnit === "F" ? 0 : 1;
  return (
    <div className="pf2" data-k="prefs">
      <div className="pf2-col">
        <p className="eb bl-eb-sec">MODULES</p>
        <p className="pf2-note">Plan, Prep, Levain and Mix are always on. Turning a module off only hides it; nothing you entered is deleted.</p>
        <div className="pf2-card pf2-mods">
          {MODULES.map((m) => {
            const blocked = !!m.needs && !modules[m.needs];
            return (
              <label key={m.key} className={"pf2-row" + (blocked ? " dis" : "")} data-k={"mod-" + m.key}>
                <span className="pf2-txt"><b>{m.label}</b><small>{m.desc}{blocked ? " Turn on " + m.needs + " first." : ""}</small></span>
                <input type="checkbox" className="pf2-sw" role="switch" data-f={"mod-" + m.key} checked={!!modules[m.key]} disabled={blocked} onChange={() => toggle(m)} aria-label={m.label} />
              </label>
            );
          })}
        </div>
        <RemindersPrefs remCfg={remCfg} setRemCfg={setRemCfg} remRules={remRules} askNotif={askNotif} />
      </div>
      <div className="pf2-col pf2-side">
        <p className="eb bl-eb-sec">SCREEN</p>
        <FullScreenPref />
        <p className="eb bl-eb-sec">UNITS</p>
        <div className="pf2-card pf2-pad">
          <div className="pf2-txt"><b>Temperature</b><small>Used on every screen</small></div>
          <div className="bl-slide pf2-seg" data-k="tempunit">
            <div className="bl-slide-thumb" style={{ width: "calc((100% - 8px) / 2)", left: "calc(4px + " + idx + " * (100% - 8px) / 2)" }} />
            <button className={tempUnit === "F" ? "on" : ""} data-f="unit-F" onClick={() => setTempUnit("F")}>°F</button>
            <button className={tempUnit === "C" ? "on" : ""} data-f="unit-C" onClick={() => setTempUnit("C")}>°C</button>
          </div>
        </div>
        <p className="eb bl-eb-sec">APPEARANCE</p>
        <div className="pf2-card pf2-pad" data-k="theme-pref">
          <div className="pf2-txt"><b>Theme</b><small>Dark mode is also on the left menu</small></div>
          <div className="bl-slide pf2-seg" data-k="themeseg">
            <div className="bl-slide-thumb" style={{ width: "calc((100% - 8px) / 3)", left: "calc(4px + " + ({ light: 0, dark: 1, system: 2 }[themePref] ?? 2) + " * (100% - 8px) / 3)" }} />
            <button className={themePref === "light" ? "on" : ""} data-f="theme-light" onClick={() => chooseTheme("light")}>Light</button>
            <button className={themePref === "dark" ? "on" : ""} data-f="theme-dark" onClick={() => chooseTheme("dark")}>Dark</button>
            <button className={themePref === "system" ? "on" : ""} data-f="theme-system" onClick={() => chooseTheme("system")}>Auto</button>
          </div>
        </div>
        <p className="eb bl-eb-sec">AI</p>
        <div className="pf2-card">
          <label className="pf2-row" data-k="ai-pref">
            <span className="pf2-txt"><b>AI help</b><small>Mix Help, Ask AI and Analyze on recipes. Off hides them everywhere.</small></span>
            <input type="checkbox" className="pf2-sw" role="switch" data-f="ai-toggle" checked={!!aiOn} onChange={() => setAiOn((v) => !v)} aria-label="AI help" />
          </label>
        </div>
        <p className="eb bl-eb-sec">LEVAIN</p>
        <button className="pf2-link" data-f="levain-settings" onClick={onOpenStarters}><span><b>Levain settings</b><small>Feed ratios, flours and hydration live on Starters</small></span><i aria-hidden="true">›</i></button>
        <p className="eb bl-eb-sec">ABOUT</p>
        <button className="pf2-link" data-f="about-open" onClick={onOpenAbout}><span><b>About BakeLab</b><small>Build, credits, your data counts and check for updates</small></span><i aria-hidden="true">›</i></button>
        <p className="pf2-note" data-k="buildid">BakeLab build {BUILD_ID}</p>
      </div>
    </div>
  );
}

// ---- stay awake -----------------------------------------------------------
// Keep-awake video adapted from NoSleep.js (MIT, © Rich Tibbett). Used only where the Screen Wake Lock API can't be trusted.
const NOSLEEP_MP4 = "data:video/mp4;base64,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";
const makeNoSleepVideo = () => {
  const v = document.createElement("video");
  v.setAttribute("title", "No Sleep"); v.setAttribute("playsinline", ""); v.muted = true;
  const src = document.createElement("source"); src.src = NOSLEEP_MP4; src.type = "video/mp4"; v.appendChild(src);
  v.addEventListener("loadedmetadata", () => {
    if (v.duration <= 1) v.setAttribute("loop", "");
    else v.addEventListener("timeupdate", () => { if (v.currentTime > 0.5) v.currentTime = Math.random(); });
  });
  return v;
};
// iOS home-screen web apps before iOS 18.4: navigator.wakeLock exists and even resolves, but doesn't actually hold the screen.
// (Can't detect that from the result, so detect the situation and go straight to the video.) Unknown version => assume legacy.
const iosStandaloneLegacy = () => {
  try {
    const ua = navigator.userAgent || "";
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (!isIOS || !navigator.standalone) return false;
    const m = ua.match(/OS (\d+)[_.](\d+)/);
    if (!m) return true;
    return +m[1] < 18 || (+m[1] === 18 && +m[2] < 4);
  } catch (e) { return false; }
};
// Avery 6468 — 2" × 4" ID labels, 10 per sheet (US Letter, portrait). Exact published geometry.
const AVERY_6468 = { pageW: 8.5, pageH: 11, cols: 2, rows: 5, labelW: 4, labelH: 2, top: 0.5, left: 0.15625, hGut: 0.1875, vGut: 0 };
const normalizeSlots = (sl) => (Array.isArray(sl) && sl.every((s) => s && s.draft && Array.isArray(s.draft.flours)))
  ? sl.map((s, i) => ({ ...s, mixOrder: s.mixOrder ?? i + 1, bakeOrder: s.bakeOrder ?? i + 1, coreRecipeId: s.coreRecipeId || null, sessions: Array.isArray(s.sessions) && s.sessions.length ? s.sessions.map((sess) => ({ id: sess.id || uid(), date: sess.date || todayISO(), loaves: +(sess.loaves) || 0 })) : [{ id: uid(), date: addDaysISO(todayISO(), 1), loaves: 0 }] }))
  : DEFAULT_SLOTS.map((s) => ({ ...s, draft: cloneRecipe(s.draft) }));
const nowHM = () => { const d = new Date(); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
const newTempReading = () => ({ id: uid(), temp: null, date: "", time: "" });
const newSaniReading = () => ({ id: uid(), ppm: null, date: "", time: "" });
const newFridge = (n) => ({ id: uid(), name: n, readings: [newTempReading(), newTempReading(), newTempReading()] });
const newSaniStation = (n) => ({ id: uid(), name: n, kind: "Chlorine", min: 100, max: 200, readings: [newSaniReading(), newSaniReading(), newSaniReading()] });
const defaultFoodSafety = () => ({
  fridges: [ newFridge("Fridge 1") ],
  sanitizers: [ newSaniStation("Dishwasher"), newSaniStation("Sani Spray #1"), newSaniStation("Sani Spray #2") ],
});
const padTo3 = (arr, mk) => { const a = Array.isArray(arr) ? arr.slice(0, 3) : []; while (a.length < 3) a.push(mk()); return a; };
const normalizeFoodSafety = (fs) => {
  if (!fs || !Array.isArray(fs.fridges)) return defaultFoodSafety();
  return {
    fridges: fs.fridges.map((f) => ({ id: f.id || uid(), name: f.name || "Fridge", readings: padTo3(f.readings, newTempReading).map((r) => ({ id: r.id || uid(), temp: r.temp ?? null, date: r.date || "", time: r.time || "" })) })),
    sanitizers: (Array.isArray(fs.sanitizers) ? fs.sanitizers : []).map((s) => ({
      id: s.id || uid(), name: s.name || "Station", kind: "Chlorine", min: 100, max: 200,
      readings: Array.isArray(s.readings)
        ? padTo3(s.readings, newSaniReading).map((r) => ({ id: r.id || uid(), ppm: r.ppm ?? null, date: r.date || "", time: r.time || "" }))
        : padTo3([{ id: uid(), ppm: s.ppm ?? null, date: s.date || "", time: s.time || "" }], newSaniReading),
    })),
  };
};
const defaultDay = () => ({ params: DEFAULTS, slots: DEFAULT_SLOTS.map((s) => ({ ...s, draft: cloneRecipe(s.draft) })), maxBatch: 19000, ambientTemp: 21, starterTemp: 21, feedMode: "auto", feedTime: "21:00", stagger: 45, offsets: [0, 45, 90, 135], startTime: "07:00", bakeDateTimes: {}, retard: {}, levBuffer: {}, levBufferPct: {}, levCombine: false, doughBuffer: false, doughBufferPct: 4, rentalHours: 0, rentalRate: null, soldLoaves: {}, costLock: null, deduction: null, doneBatches: [], foodSafety: defaultFoodSafety(), mixWaterTemp: null, calcInputs: null, helpChats: {}, mixerId: null, ovenId: null, orders: [], bakeOutBy: "07:00" });
const newDayEntry = (name, day) => ({ id: uid(), name: name || "New run", date: todayISO(), updatedAt: Date.now(), complete: false, day: day || defaultDay() });

// Buffered text field: keeps a local value so the cursor/focus survives the
// big parent re-render that each keystroke triggers; still commits upward live.
// One icon for every AI button: the Claude symbol (supplied by the baker).
const AiSpark = () => (<svg className="ai-ic" viewBox="0 0 100 100" width="20" height="20" aria-hidden="true" fill="currentColor"><path d="m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z"/></svg>);
function RecipeAssistPanel({ draft, hasExisting, open, setOpen, onApplyFull, onApplyPatch }) {
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null); // { mode, recipe?, changes?, rationale }

  const run = async () => {
    const text = instruction.trim();
    if (!text || busy) return;
    setBusy(true); setError(""); setResult(null);
    try {
      const mode = hasExisting ? "edit" : "create";
      const body = mode === "edit" ? { mode, instruction: text, recipe: draft } : { mode, instruction: text };
      const resp = await fetch("/api/recipe-assist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      if (!resp.ok || data.error) { setError(data.error || ("Request failed (" + resp.status + ")")); setBusy(false); return; }
      setResult(data);
    } catch (e) {
      setError(e && e.message ? e.message : "Something went wrong talking to Claude.");
    }
    setBusy(false);
  };

  const apply = () => {
    if (!result) return;
    if (result.mode === "create" && result.recipe) onApplyFull(result.recipe);
    else if (result.mode === "edit" && result.changes) onApplyPatch(result.changes);
    setResult(null); setInstruction("");
  };
  const discard = () => { setResult(null); };

  // readable diff rows for edit mode: field -> before / after
  const diffRows = (result && result.mode === "edit" && result.changes)
    ? Object.keys(result.changes).map((k) => ({
        key: k,
        before: JSON.stringify(draft ? draft[k] : undefined),
        after: JSON.stringify(result.changes[k]),
      }))
    : null;

  return (
    open ? <div className="bl-ai-recipe">
      {open && (
        <div className="bl-ai-recipe-body">
          <textarea
            className="bl-ai-recipe-input"
            rows={2}
            placeholder={hasExisting
              ? "e.g. raise hydration to 80% and add 5% rye to the levain"
              : "e.g. 850g country sourdough, 78% hydration, 20% levain, bakes at 475°F for 40 min with steam"}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            disabled={busy}
          />
          <div className="bl-ai-recipe-actions">
            <button className="bl-newday ai-btn" disabled={busy || !instruction.trim()} onClick={run}>
              <AiSpark />{busy ? "Thinking…" : (hasExisting ? "Suggest changes" : "Draft recipe")}
            </button>
            {error && <span className="bl-ai-recipe-error">{error}</span>}
          </div>

          {result && result.mode === "create" && result.recipe && (
            <div className="bl-ai-recipe-preview">
              <div className="bl-ai-recipe-rationale">{result.rationale}</div>
              <div className="bl-ai-recipe-summary">
                {result.recipe.name} · {result.recipe.loafWeight}g · {result.recipe.water}% water · {result.recipe.levain}% levain
                {result.recipe.flours && result.recipe.flours.length > 1 ? (" · " + result.recipe.flours.length + " flours") : ""}
                {result.recipe.scald ? " · scald" : ""}{result.recipe.bassinage ? " · bassinage" : ""}
              </div>
              <div className="bl-ai-recipe-note">This replaces every field below with Claude's draft. Review it after applying — nothing saves to your library until you hit Save.</div>
              <div className="bl-ai-recipe-confirm">
                <button className="bl-newday" onClick={apply}>Apply to form</button>
                <button className="bl-back-txt" onClick={discard}>Discard</button>
              </div>
            </div>
          )}

          {result && result.mode === "edit" && diffRows && (
            <div className="bl-ai-recipe-preview">
              <div className="bl-ai-recipe-rationale">{result.rationale}</div>
              <div className="bl-ai-recipe-diff">
                {diffRows.map((row) => (
                  <div className="bl-ai-diff-row" key={row.key}>
                    <span className="bl-ai-diff-field">{row.key}</span>
                    <span className="bl-ai-diff-before">{row.before}</span>
                    <span className="bl-ai-diff-arrow">→</span>
                    <span className="bl-ai-diff-after">{row.after}</span>
                  </div>
                ))}
              </div>
              <div className="bl-ai-recipe-note">Only the fields above change. Nothing saves to your library until you hit Save.</div>
              <div className="bl-ai-recipe-confirm">
                <button className="bl-newday" onClick={apply}>Apply changes</button>
                <button className="bl-back-txt" onClick={discard}>Discard</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div> : null
  );
}

// Rename control: the pencil is drawn like the nav icons (24 grid, 2px round strokes). Used next to every run and recipe title.
const PencilIcon = ({ size = 18 }) => <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>;
function InlineName({ value, onCommit, className, as: Tag = "span", placeholder = "Name" }) {
  const [ed, setEd] = useState(false), [v, setV] = useState("");
  const stop = (e) => e.stopPropagation();
  const finish = (save) => { setEd(false); const nv = v.trim(); if (save && nv && nv !== value) onCommit(nv); };
  if (ed) return (
    <span className="nm-wrap editing" onClick={stop}>
      <input className="nm-input" data-f="rename-input" autoFocus aria-label="Name" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.target.select()} onBlur={() => finish(true)} onKeyDown={(e) => { if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); }} />
    </span>
  );
  return (
    <span className="nm-wrap">
      <Tag className={className}>{value}</Tag>
      <button type="button" className="nm-pencil" data-f="rename" aria-label={"Rename " + (value || "")} title="Rename" onClick={(e) => { stop(e); setV(value || ""); setEd(true); }}><PencilIcon /></button>
    </span>
  );
}

function BufferedInput({ value, onCommit, className, placeholder, rows }) {
  const [v, setV] = useState(value == null ? "" : value);
  const last = useRef(value == null ? "" : value);
  useEffect(() => { const nv = value == null ? "" : value; if (nv !== last.current) { last.current = nv; setV(nv); } }, [value]);
  const handle = (e) => { const nv = e.target.value; last.current = nv; setV(nv); onCommit(nv); };
  return rows
    ? <textarea className={className} rows={rows} placeholder={placeholder} value={v} onChange={handle} />
    : <input className={className} placeholder={placeholder} value={v} onChange={handle} />;
}

// About sheet, opened from the logo.
function AboutSheet({ build, stats, onClose }) {
  const [msg, setMsg] = useState("");
  const isApp = (() => { try { return !!(navigator.standalone || (window.matchMedia && (window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: fullscreen)").matches))); } catch (e) { return false; } })();
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  const checkUpdate = async () => {
    setMsg("Checking…");
    try {
      const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
      if (reg) { await reg.update(); if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" }); }
      setMsg("Reloading with the latest version…"); setTimeout(() => window.location.reload(), 600);
    } catch (e) { setMsg("Could not check right now."); }
  };
  const rows = [["Build", build], ["Recipes in library", stats.recipes], ["Runs", stats.runs + (stats.open ? " (" + stats.open + " in progress)" : "")], ["Customers", stats.customers], ["Temperatures", "°" + stats.unit], ["AI help", stats.ai ? "On" : "Off"], ["Running as", isApp ? "Installed app" : "Browser tab"], ["Connection", online ? "Online" : "Offline"]];
  return (
    <div className="ab-ov" data-k="about" role="dialog" aria-modal="true" aria-label="About BakeLab" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ab-card">
        <button className="ab-x" data-f="about-close" aria-label="Close" onClick={onClose}>×</button>
        <img className="ab-logo" src={LOGO_WORD} alt="BakeLab" />
        <p className="ab-tag">Production planning for House au Pain</p>
        <dl className="ab-rows">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd data-k={"ab-" + k.toLowerCase().replace(/[^a-z]+/g, "")}>{v}</dd></div>)}</dl>
        <p className="ab-credits" data-k="credits">Designed and run by Todd Blevins, T.Blevins Ad &amp; Design, for House au Pain, Calgary.<br />Built with Claude, by Anthropic.</p>
        <div className="ab-acts"><button className="ab-btn" data-f="about-update" onClick={checkUpdate}>Check for update</button><button className="ab-btn pri" onClick={onClose}>Close</button></div>
        {msg && <p className="ab-msg" data-k="about-msg">{msg}</p>}
      </div>
    </div>
  );
}

// Target dough temp field: shows the temp in the baker's unit to one decimal, keeps what is typed while typing,
// and follows the recipe when it changes somewhere else (another batch card, the other editor).
function TempInput({ valueC, tempUnit, onChangeC, className, dataF }) {
  const toU = (c) => Math.round((tempUnit === "F" ? c * 9 / 5 + 32 : c) * 10) / 10;
  const [txt, setTxt] = useState(String(toU(valueC)));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setTxt(String(toU(valueC))); }, [valueC, tempUnit]);
  return <input className={className} data-f={dataF} type="number" inputMode="decimal" step="0.5" value={txt}
    onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; setTxt(String(toU(valueC))); }}
    onChange={(e) => { const t = e.target.value; setTxt(t); const n = Number(t); if (t !== "" && isFinite(n) && n > 0) onChangeC(tempUnit === "F" ? (n - 32) * 5 / 9 : n); }} />;
}

// IngredientInput: clears on focus for typing; the dropdown lists pantry ingredients for this kind of field, A to Z.
// `ingredients` is a list of { id, name, group }. Inclusion fields show group headings. A name the baker actually typed
// (not one picked, not a default like "Flour 2") is handed to onNewName when the field loses focus.
function IngredientInput({ value, onCommit, className, placeholder, ingredients, kind = "flour", onNewName }) {
  const [v, setV] = useState(value == null ? "" : value);
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState(false);
  const last = useRef(value == null ? "" : value);
  const dirty = useRef(false);
  const wrapRef = useRef(null);
  useEffect(() => { const nv = value == null ? "" : value; if (nv !== last.current) { last.current = nv; setV(nv); } }, [value]);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", close); return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const commit = (nv) => { last.current = nv; dirty.current = false; setV(nv); onCommit(nv); setOpen(false); };
  const groups = KIND_GROUPS[kind] || KIND_GROUPS.flour;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const pool = (ingredients || []).filter((i) => i.name && groups.indexOf(validGroup(i.group)) !== -1).sort(byName);
  const filtered = (browse || !v) ? pool : pool.filter((i) => i.name.toLowerCase().includes(v.toLowerCase()));
  const noun = kind === "inclusion" ? "inclusions" : kind === "liquid" ? "liquids" : "flours";
  const row = (i) => <div key={i.id} className="bl-ingdrop-item" onMouseDown={(e) => e.preventDefault()} onClick={() => commit(i.name)}>{i.name}</div>;
  return (
    <div className="bl-ingwrap" ref={wrapRef}>
      <input className={className} value={v} placeholder={placeholder}
        onFocus={(e) => { setBrowse(true); e.target.select(); }}
        onBlur={() => {
          setTimeout(() => { if (document.activeElement !== wrapRef.current) setOpen(false); }, 150);
          if (!v.trim()) { setV(last.current); return; }
          if (dirty.current && onNewName && !/^(flour|inclusion|liquid)\s*\d*$/i.test(v.trim())) onNewName(v.trim(), kind);
          dirty.current = false;
        }}
        onChange={(e) => { dirty.current = true; setV(e.target.value); setBrowse(false); onCommit(e.target.value); }} />
      <button className="bl-ingdrop-btn" type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { setBrowse(true); setOpen((o) => !o); }} aria-label="Show options"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
      {open && (
        <div className="bl-ingdrop">
          {filtered.length === 0 ? <div className="bl-ingdrop-empty">No saved {noun}{(v && !browse) ? " matching" : " yet"} — add them in the Pantry tab</div>
            : groups.length === 1 ? filtered.map(row)
            : groups.map((g) => { const items = filtered.filter((i) => validGroup(i.group) === g); return items.length === 0 ? null : <React.Fragment key={g || "none"}><div className="bl-ingdrop-grp">{groupLabel(g)}</div>{items.map(row)}</React.Fragment>; })}
        </div>
      )}
    </div>
  );
}
const otherFlourSum = (t) => t.flours.slice(1).reduce((a, f) => a + (+f.pct || 0), 0);
const mainPct = (t) => Math.max(0, 100 - otherFlourSum(t));
const trueHydration = (t) => {
  const liq = (t.liquids || []).reduce((a, l) => a + (+l.pct || 0) * ((+l.factor || 100) / 100), 0);
  const lev = +t.levain || 0, lh = +t.levHyd || 80, den = 100 + lh;
  const levFlour = den > 0 ? lev * 100 / den : 0;
  const levWater = den > 0 ? lev * lh / den : 0;
  const totalFlour = 100 + levFlour;
  const totalWater = (+t.water || 0) + liq + incWaterTotal(t) + levWater;
  return totalFlour > 0 ? (totalWater / totalFlour) * 100 : 0;
};
// Exact inverse of trueHydration: the water % (of flour) that makes the dough land on `target` true hydration,
// given this recipe's levain % / levain hydration / liquids. Rounded to 0.1. Negative = target unreachable
// (levain + liquids alone already exceed it).
const waterForTargetHydration = (t, target) => {
  const liq = (t.liquids || []).reduce((a, l) => a + (+l.pct || 0) * ((+l.factor || 100) / 100), 0);
  const lev = +t.levain || 0, lh = +t.levHyd || 80, den = 100 + lh;
  const levFlour = den > 0 ? lev * 100 / den : 0;
  const levWater = den > 0 ? lev * lh / den : 0;
  return Math.round((target * (100 + levFlour) / 100 - liq - incWaterTotal(t) - levWater) * 10) / 10;
};
// Readout + "solve water for a target" control. Used in the recipe editor and on each Plan card.
function HydrationLine({ t, onSetWater }) {
  const [target, setTarget] = useState("");
  const hyd = Math.round(trueHydration(t) * 10) / 10;
  const tg = parseFloat(target);
  const need = isFinite(tg) && tg > 0 ? waterForTargetHydration(t, tg) : null;
  const unreachable = need !== null && need < 0;
  const same = need !== null && Math.abs(need - (+t.water || 0)) < 0.05;
  return (
    <div className="bl-hyd-readout">
      <span>True hydration <b>{hyd}%</b><span className="bl-hyd-note" data-k="hydnote">incl. levain @ {+t.levHyd || 80}%{incWaterTotal(t) > 0 ? " · inclusions' water +" + (Math.round(incWaterTotal(t) * 10) / 10) + "%" : ""}</span></span>
      <span className="bl-hyd-solve">
        <input type="number" min="0" step="0.5" value={target} placeholder="target %" onChange={(e) => setTarget(e.target.value)} />
        {need !== null && (unreachable ? <span className="bl-hyd-need bad">unreachable — levain alone is over</span> : <span className="bl-hyd-need">→ water {need}%</span>)}
        <button disabled={need === null || unreachable || same} onClick={() => { onSetWater(need); setTarget(""); }}>Set water</button>
      </span>
    </div>
  );
}
const RECIPE_FORMULA_KEYS = ["name","loafWeight","shape","water","salt","levain","levHyd","levInoc","levRefInoc","levBuildHrs","levRefTemp","levWhole","levExpNote","levSeedHyd","levSeedName","ddt","bakeTemp","bakeMin","steamMin","autolyse","calNote","bassinage","bassinagePct"];
const sameIngList = (x, y, skipFirstPct) => {
  const xs = x || [], ys = y || [];
  if (xs.length !== ys.length) return false;
  for (let i = 0; i < xs.length; i++) {
    if ((xs[i].name || "") !== (ys[i].name || "")) return false;
    if (!(skipFirstPct && i === 0) && (+xs[i].pct || 0) !== (+ys[i].pct || 0)) return false;
    if (cleanIncWhen(xs[i].when) !== cleanIncWhen(ys[i].when)) return false;
    if (incWaterPct(xs[i]) !== incWaterPct(ys[i])) return false;
    if (cleanIncWhen(xs[i].when) === "scald" && incScaldLiqPct(xs[i]) !== incScaldLiqPct(ys[i])) return false;
  }
  return true;
};
const sameLiqList = (xs, ys) => {
  xs = xs || []; ys = ys || [];
  if (xs.length !== ys.length) return false;
  for (let i = 0; i < xs.length; i++) {
    if ((xs[i].name || "") !== (ys[i].name || "")) return false;
    if ((+xs[i].pct || 0) !== (+ys[i].pct || 0) || (+xs[i].factor || 0) !== (+ys[i].factor || 0)) return false;
    if (cleanWhen(xs[i].when) !== cleanWhen(ys[i].when)) return false;
  }
  return true;
};
const sameFormula = (a, b) => {
  if (!a || !b) return false;
  for (const k of RECIPE_FORMULA_KEYS) { if (String(a[k] ?? "") !== String(b[k] ?? "")) return false; }
  if ((+a.levSugar || 0) !== (+b.levSugar || 0)) return false;
  if ((+a.levSugar || 0) > 0 && normName(levSugarName(a)) !== normName(levSugarName(b))) return false;
  return sameIngList(a.flours, b.flours, true) && sameIngList(a.inclusions, b.inclusions, false) && sameLiqList(a.liquids, b.liquids) && JSON.stringify(scaldKeyPart(a)) === JSON.stringify(scaldKeyPart(b));
};
const flourPctOf = (t, idx) => (idx === 0 ? mainPct(t) : (+t.flours[idx].pct || 0));

// ---- scald / tangzhong / yudane ------------------------------------------
// A scald is CARVED OUT of the recipe's existing flour and water (like bassinage): total flour and total hydration are
// exactly what the recipe says, only how it is mixed changes. Scald flour comes from one flour line; scald liquid from
// the water (or one liquid line). Values are clamped to what the recipe actually has, with a warning.
const scaldKeyPart = (r) => (r && r.scald) ? [normName(r.scaldFlour), +r.scaldPct || 0, +r.scaldHyd || 0, normName(r.scaldLiquid) || "water", r.scaldMethod === "poured" ? "poured" : "cooked", ...(r.inclusions || []).filter((f) => f.when === "scald").map((f) => [normName(f.name), +f.pct || 0, incScaldLiqPct(f)])] : null;
const scaldInfo = (t) => {
  const none = { enabled: false, on: false, flourOn: false, extras: [], exKeys: {}, warns: [] };
  if (!t || !t.scald || !(t.flours && t.flours.length)) return none;
  const rd = (x) => Math.round(x * 10) / 10;
  const flours = t.flours, liquids = t.liquids || [], warns = [];
  let flourIdx = 0;
  if (t.scaldFlour) {
    const k = flours.findIndex((f) => normName(f.name) === normName(t.scaldFlour));
    if (k >= 0) flourIdx = k; else warns.push("“" + t.scaldFlour + "” isn’t a flour in this recipe, so " + flours[0].name + " is used.");
  }
  const flourName = flours[flourIdx].name, flourPct = flourPctOf(t, flourIdx);
  const wantSf = Math.max(0, +t.scaldPct || 0), sf = Math.min(wantSf, flourPct);
  if (wantSf > flourPct + 1e-9) warns.push("Only " + rd(flourPct) + "% " + flourName + " in the recipe — scald flour limited to that.");
  const hyd = Math.max(0, +t.scaldHyd || 0), wantS = sf * hyd / 100;
  let liqIdx = -1;
  if (t.scaldLiquid && normName(t.scaldLiquid) !== "water") {
    liqIdx = liquids.findIndex((l) => normName(l.name) === normName(t.scaldLiquid));
    if (liqIdx < 0) warns.push("“" + t.scaldLiquid + "” isn’t a liquid in this recipe, so water is used.");
  }
  const isWater = liqIdx < 0, liquidName = isWater ? "Water" : liquids[liqIdx].name;
  const avail = isWater ? (+t.water || 0) : (+liquids[liqIdx].pct || 0);
  const S = Math.min(wantS, avail);
  if (wantS > avail + 1e-9) warns.push("The scald needs " + rd(wantS) + "% " + liquidName.toLowerCase() + " but the recipe only has " + rd(avail) + "% — limited to that. Lower the scald % or its water ratio.");
  const Sf = sf > 0 ? S : 0;
  // soaked extras (inclusions set to "Scald"): not flour. Their liquid is carved from the same liquid, after the scald flour's share.
  const exAll = (t.inclusions || []).filter((f) => f.when === "scald" && (+f.pct || 0) > 0).map((f) => ({ id: f.id, name: f.name, pct: +f.pct || 0, liq: incScaldLiqPct(f), want: (+f.pct || 0) * incScaldLiqPct(f) / 100 }));
  // Soak liquid is ON TOP of the recipe's water: a soaked item keeps that water, so none of it reaches the dough. (Carving it out starved the dough.)
  const E = exAll.reduce((a, x) => a + x.want, 0);
  const extras = exAll.map((x) => ({ ...x, liqPct: x.want }));
  const exKeys = {}; if (E > 0) extras.forEach((x) => { exKeys["in_" + x.id] = true; });
  const flourOn = sf > 0 && Sf > 0, exOn = E > 0, on = flourOn || exOn;
  if (!on && !warns.length) warns.push("Set the scald flour % and the water ratio above 0, or soak an inclusion.");
  return { enabled: true, on, flourOn, flourIdx, flourName, flourPct, sf, hyd, wantS, avail, S: Sf, Sf, E, extras: exOn ? extras : [], exKeys, liqIdx, isWater, liquidName, method: t.scaldMethod === "poured" ? "poured" : "cooked", warns };
};

// Water that inclusions bring to the dough and that counts toward true hydration. Butter is ~16% water; a "% water" typed on an inclusion overrides the guess.
const incWaterDefault = (name) => { const n = String(name || ""); return (/(^|[^a-z])butter([^a-z]|$)/i.test(n) && !/(peanut|almond|cashew|cocoa|shea|cookie|biscuit|apple|nut)/i.test(n)) ? 16 : 0; };
const incWaterPct = (inc) => { const v = inc ? inc.waterPct : undefined; if (v !== undefined && v !== null && v !== "" && Number.isFinite(+v)) return Math.max(0, Math.min(100, +v)); return incWaterDefault(inc && inc.name); };
const incWaterTotal = (t) => (t.inclusions || []).reduce((a, f) => a + (+f.pct || 0) * incWaterPct(f) / 100, 0);
// The seed starter's hydration for a recipe: its own (e.g. a separate stiff starter), else the app's starter (Thelma).
const seedHydOf = (t, dflt) => { const v = +(t && t.levSeedHyd); if (v > 0) return v; const e = +(t && t.levSeedHydEff); if (e > 0) return e; return +dflt > 0 ? +dflt : 80; };
// "Hydration" on a levain is the FINISHED levain's hydration (fresh feed + seed together). With fresh flour f, fresh water w and a seed s = I*f at hydration hs:
//   (w + s*hs/(1+hs)) / (f + s/(1+hs)) = H   =>   M = f * (1 + I + H + I*(H - hs)/(1 + hs))      (seed hydration = H gives the familiar 1 + I + H)
// Inputs in percent. If the seed is so wet that even a dry feed overshoots H, no water is added and the levain finishes wetter (wet = true).
const levainSplit = (M, Hp, Ip, hsp) => {
  const H = Hp / 100, I = Math.max(0.001, Ip / 100), hs = hsp / 100;
  const den = 1 + I + H + I * (H - hs) / (1 + hs);
  let f = den > 0 ? M / den : 0, seed = I * f, seedFlour = seed / (1 + hs), seedWater = seed - seedFlour;
  let w = H * (f + seedFlour) - seedWater, wet = false;
  if (w < 0) { wet = true; w = 0; f = M / (1 + I); seed = I * f; seedFlour = seed / (1 + hs); seedWater = seed - seedFlour; }
  const flourTot = f + seedFlour, waterTot = w + seedWater;
  return { f, w, seed, seedFlour, seedWater, flourTot, waterTot, hyd: flourTot > 0 ? waterTot / flourTot * 100 : 0, wet };
};
// Sugar added to the levain build (e.g. a sweet stiff levain): % of the levain's feed flour, ON TOP of any sugar in the dough. It becomes its own line
// ("lsg") so dough weight, costing and the shopping list count it, but at the bench it is weighed as part of the levain (see benchLines).
const levSugarName = (t) => (String(t.levSugarName || "").trim() || "Granulated sugar");
const levSugarPct = (t) => {
  const S = Math.max(0, +t.levSugar || 0), lev = +t.levain || 0;
  if (!(S > 0) || !(lev > 0)) return 0;
  const H = +t.levHyd || 80, I = Math.max(0.1, +t.levInoc || 10);
  return lev * (S / 100) * levainSplit(1, H, I, seedHydOf(t, 80)).f;   // % of the FRESH flour in the build
};
const ingLines = (t) => {
  const sc = scaldInfo(t);
  const L = [];
  t.flours.forEach((f, i) => L.push({ key: "fl_" + f.id, name: f.name, pct: Math.max(0, flourPctOf(t, i) - (sc.flourOn && i === sc.flourIdx ? sc.sf : 0)) }));
  if (sc.flourOn) L.push({ key: "scf", name: "Scald flour (" + sc.flourName + ")", matchName: sc.flourName, pct: sc.sf });
  const wTot = Math.max(0, (+t.water || 0) - (sc.flourOn && sc.isWater ? sc.S : 0)); // water that goes into the MAIN mix
  const bPct = t.bassinage ? Math.max(0, Math.min(50, +t.bassinagePct || 0)) : 0;
  if (bPct > 0) {
    const bW = wTot * bPct / 100;
    L.push({ key: "water", name: "Water (main)", pct: wTot - bW });
    L.push({ key: "bassinage", name: "Bassinage water", pct: bW });
  } else {
    L.push({ key: "water", name: "Water", pct: wTot });
  }
  if (sc.flourOn && sc.isWater) L.push({ key: "scw", name: "Scald water", pct: sc.S });
  (t.liquids || []).forEach((l, i) => L.push({ key: "lq_" + l.id, name: l.name, pct: Math.max(0, (+l.pct || 0) - (sc.flourOn && !sc.isWater && i === sc.liqIdx ? sc.S : 0)) }));
  if (sc.flourOn && !sc.isWater) L.push({ key: "scl", name: "Scald " + sc.liquidName, matchName: sc.liquidName, pct: sc.S });
  if (sc.E > 0) L.push({ key: "scx", name: "Soak " + sc.liquidName.toLowerCase(), matchName: sc.liquidName, pct: sc.E });
  L.push({ key: "salt", name: "Salt", pct: +t.salt || 0 });
  L.push({ key: "levain", name: "Levain", pct: +t.levain || 0 });
  { const ls = levSugarPct(t); if (ls > 0) L.push({ key: "lsg", name: "Sugar (in levain)", matchName: levSugarName(t), pct: ls }); }
  t.inclusions.forEach((f) => L.push({ key: "in_" + f.id, name: f.name, pct: +f.pct || 0 }));
  return L;
};
// Lines as they are weighed at the bench: the levain's sugar goes into the levain you build, so it shows inside the Levain line ("incl. X g sugar"), not on its own.
const benchLines = (t, b) => ingLines(t).filter((l) => l.pct > 0 && l.key !== "lsg").map((l) => (l.key === "levain" && (b.weights.lsg || 0) > 0 ? { ...l, g: (b.weights.levain || 0) + b.weights.lsg, sugarG: b.weights.lsg } : { ...l, g: b.weights[l.key] }));
// Scald buffer: cook a little extra so pot loss can't leave the dough short. The dough still takes the exact amount.
const SCALD_BUF_DEFAULT = 5;
const LOGO_WORD = "data:image/png;base64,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";
const LOGO_BTN = "data:image/png;base64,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";
// Which mixes share one levain build. levComb is {mixIndex: "g:<id>"}: the mixes with the same id are combined, wherever they sit in the order.
// Older saves stored neighbour pairs ("below" / "above" / "both"); those are read back as groups too.
const levKeysOf = (c, N) => {
  const k = [], isG = (v) => typeof v === "string" && v.indexOf("g:") === 0;
  for (let g = 0; g < N; g++) {
    const v = c && c[g];
    if (isG(v)) { k[g] = v; continue; }
    const prev = c && c[g - 1];
    if (g > 0 && (prev === "below" || prev === "both") && (v === "above" || v === "both")) { k[g - 1] = k[g - 1] || "g:c" + (g - 1); k[g] = k[g - 1]; }
  }
  return k;
};
const levKeysToSave = (k) => { const n = {}; k.forEach((v, g) => { if (v) n[g] = v; }); return n; };
// The levain flour blend, in parts: 8 bread : 1 whole wheat : 1 rye. Shown as separate rows on the Levain tab (the sweet/enriched levain stays one flour).
const LEV_FLOUR_MIX = [{ name: "Bread flour", p: 8 }, { name: "Whole wheat", p: 1 }, { name: "Rye", p: 1 }];
const BUILD_ID = "2026-12-18 z69"; // bump on every delivery: it is shown in the header so the running build is never a guess
const scaldBufFactor = (t) => (t && t.scaldBuf ? 1 + Math.max(0, +t.scaldBufPct || 0) / 100 : 1);
// Buffer factor for one ingredient line: the scald flour, the scald liquid and anything soaked in the scald. Water (scw) is only buffered where the sheet lists it (withWater).
const scaldBufFor = (t, key, withWater) => {
  const k = scaldBufFactor(t); if (k === 1) return 1;
  if (key === "scf" || key === "scl" || key === "scx" || (withWater && key === "scw")) return k;
  return key.indexOf("in_") === 0 && scaldInfo(t).exKeys[key] ? k : 1;
};
// The scald as the baker handles it for one batch: what goes into the dough (flour + liquid, already prepped) and what to cook (that plus the buffer).
const scaldAmounts = (t, b) => {
  const sc = scaldInfo(t); if (!sc.on) return null;
  const fl = b.weights.scf || 0, lq = ((sc.isWater ? b.weights.scw : b.weights.scl) || 0) + (b.weights.scx || 0), k = scaldBufFactor(t);
  const ex = sc.extras.map((x) => ({ name: x.name, g: b.weights["in_" + x.id] || 0, cookG: (b.weights["in_" + x.id] || 0) * k })).filter((x) => x.g > 0), exG = ex.reduce((a, x) => a + x.g, 0);
  return { sc, fl, lq, ex, exG, dough: fl + lq + exG, cookFl: fl * k, cookLq: lq * k, cookEx: exG * k, buf: k > 1 ? Math.round((k - 1) * 1000) / 10 : 0 };
};

// id-independent signature of a formula, with main flour normalized
const buildStages = (p) => {
  const s = [];
  s.push({ name: "Autolyse", min: +p.autolyse, active: false });
  s.push({ name: "Mix", min: +p.mix, active: true });
  for (let i = 1; i <= +p.folds; i++) { s.push({ name: "Rest", min: +p.restBetween, active: false }); s.push({ name: `Fold ${i}`, min: +p.fold, active: true }); }
  s.push({ name: "Bulk rest", min: +p.bulkRest, active: false });
  s.push({ name: "Pre-shape", min: +p.preShape, active: true });
  s.push({ name: "Bench rest", min: +p.benchRest, active: false });
  s.push({ name: "Shape", min: +p.shape, active: true });
  return s;
};

const parseTime = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const fmtClock = (t) => { const x = ((Math.round(t) % 1440) + 1440) % 1440; let h = Math.floor(x / 60); const m = x % 60; const ap = h >= 12 ? "p" : "a"; h = h % 12; if (h === 0) h = 12; return `${h}:${String(m).padStart(2, "0")}${ap}`; };
const fmtDur = (min) => { const t = Math.round(+min || 0); if (t < 60) return `${t}m`; const h = Math.floor(t / 60), m = t % 60; return m ? `${h}h ${m}m` : `${h}h`; };
// ---- Orders: customers order breads for a delivery day and time; the tally feeds the run and the oven schedule is worked out from them ----
const slotKeyOf = (sl, i) => (sl && (sl.coreRecipeId || (sl.draft && sl.draft.id))) || "slot" + i;
const hmToMin = (v) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(v || "")); return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : null; };
// ---- Fetch orders from a published Google Sheet (CSV). Read on a button press only, never in the background. ----
const parseCsv = (text) => {
  const rows = []; let row = [], cell = "", q = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); cell = ""; rows.push(row); row = []; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
};
const DAY_NUM = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }, DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// One row per store; columns like "Sat Country Blonde", "Sun Rotating 2 (Savoury)". Totals rows (no store name) and Total / Notes / Buffer columns are ignored.
const parseWholesaleSheet = (text) => {
  const rows = parseCsv(text), hdrRe = /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(.+)$/i;
  let hi = -1, storeCol = -1, cols = [];
  for (let r = 0; r < Math.min(rows.length, 12) && hi < 0; r++) {
    const sc = rows[r].findIndex((c) => /store|account|customer/i.test(c || ""));
    const dc = []; rows[r].forEach((c, i) => { const m = hdrRe.exec(String(c || "").trim()); if (m && !/total|notes?|buffer/i.test(m[2])) dc.push({ col: i, day: DAY_NAMES[DAY_NUM[m[1].slice(0, 3).toLowerCase()]], label: m[2].trim() }); });
    if (sc >= 0 && dc.length) { hi = r; storeCol = sc; cols = dc; }
  }
  if (hi < 0) return { ok: false, lines: [], labels: [], stores: [] };
  const lines = [];
  rows.slice(hi + 1).forEach((row) => {
    const store = String(row[storeCol] || "").trim(); if (!store || /total/i.test(store)) return;
    cols.forEach((c) => { const n = parseInt(String(row[c.col] || "").replace(/[^\d]/g, ""), 10); if (n > 0) lines.push({ store, day: c.day, label: c.label, qty: n }); });
  });
  const uniq = (a) => a.filter((x, i) => a.indexOf(x) === i);
  return { ok: true, lines, labels: uniq(lines.map((l) => l.label)), stores: uniq(lines.map((l) => l.store)) };
};
const normBread = (x) => String(x || "").toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const matchBread = (label, breads) => { const l = normBread(label); if (!l) return null; return breads.find((b) => normBread(b.name) === l) || breads.find((b) => { const a = normBread(b.name); return a && (a.indexOf(l) >= 0 || l.indexOf(a) >= 0); }) || null; };
const dateForDay = (abbr, fromISO) => { const want = DAY_NUM[String(abbr).slice(0, 3).toLowerCase()]; const have = new Date(fromISO + "T12:00:00").getDay(); return addDaysISO(fromISO, (want - have + 7) % 7); };
const REC_SORTS = [["alpha", "Alphabetical"], ["newest", "Newest to oldest"], ["oldest", "Oldest to newest"], ["lastrun", "Newest run"]];
const recCreatedMs = (r) => { const lg = r && Array.isArray(r.log) ? r.log : []; const c = lg.find((e) => e && e.kind === "created") || lg[lg.length - 1]; const t = Date.parse((c && c.at) || (r && r.updatedAt) || ""); return isNaN(t) ? null : t; };
// items: [{ r, remix }] in list order (newest-first within each kind). runDates: recipe id -> latest run date (ISO).
const sortRecipeItems = (items, mode, runDates) => {
  const a = items.map((x, i) => ({ ...x, i, ms: recCreatedMs(x.r), run: (runDates && runDates[x.r.id]) || "" }));
  const nm = (x) => String(x.r.name || "").toLowerCase();
  const byNew = (x, y) => (x.ms != null && y.ms != null ? y.ms - x.ms : x.ms != null ? -1 : y.ms != null ? 1 : x.remix === y.remix ? x.i - y.i : (x.remix ? 1 : -1));
  const cmp = { alpha: (x, y) => nm(x).localeCompare(nm(y), undefined, { numeric: true, sensitivity: "base" }) || x.i - y.i, newest: byNew, oldest: (x, y) => -byNew(x, y), lastrun: (x, y) => (x.run && y.run ? (y.run.localeCompare(x.run) || nm(x).localeCompare(nm(y))) : x.run ? -1 : y.run ? 1 : nm(x).localeCompare(nm(y))) }[mode] || byNew;
  return a.sort(cmp).map(({ r, remix }) => ({ r, remix }));
};
// ---- Reminders: what should be logged or done, worked out from each run's dates and times ----
const REM_ANCH = [["mix", "Mix day"], ["bake", "Bake day"], ["deliver", "Delivery day"]];
const REM_DEFAULTS = [
  { id: "fridge", title: "Log fridge temperatures", kind: "clock", on: true, anchors: ["mix", "bake", "deliver"], before: 0, time: "07:00", auto: "fridge", tab: "" },
  { id: "sani", title: "Check sanitizer strength", kind: "clock", on: true, anchors: ["mix", "bake"], before: 0, time: "07:00", auto: "sani", tab: "" },
  { id: "dish", title: "Log dishwasher temperature and sanitizer", kind: "clock", on: true, anchors: ["mix", "bake"], before: 0, time: "16:00", auto: "dish", tab: "" },
  { id: "shop", title: "Order ingredients", kind: "clock", on: true, anchors: ["mix"], before: 2, time: "09:00", auto: "", tab: "prep" },
  { id: "orders", title: "Check this week's orders", kind: "clock", on: true, anchors: ["mix"], before: 3, time: "09:00", auto: "", tab: "orders" },
  { id: "levain", title: "Build the levain", kind: "levain", on: true, offset: 0, tab: "levain" },
  { id: "mixstart", title: "Start mixing", kind: "mixstart", on: true, offset: 0, tab: "build" },
  { id: "oven", title: "Turn the oven on", kind: "oven", on: true, offset: 0, tab: "bake" },
  { id: "van", title: "Load the van", kind: "deliver", on: true, offset: 45, tab: "orders" },
  { id: "labels", title: "Print bake sheet and labels", kind: "clock", on: true, anchors: ["bake"], before: 1, time: "17:00", auto: "", tab: "bake" },
];
const REM_KIND_TXT = { levain: "when the levain build starts", mixstart: "when the run's start time arrives", oven: "when the oven needs to be on", deliver: "before the first delivery of the day" };
const mergeRemRules = (saved) => { const by = {}; (Array.isArray(saved) ? saved : []).forEach((r) => { if (r && typeof r === "object" && r.id) by[r.id] = r; }); const base = REM_DEFAULTS.map((d) => { const o = by[d.id] || {}; return { ...d, on: o.on === undefined ? d.on : !!o.on, time: /^\d{1,2}:\d{2}$/.test(o.time || "") ? o.time : d.time, before: Number.isFinite(+o.before) && o.before !== undefined ? Math.max(0, Math.min(14, +o.before)) : d.before, offset: Number.isFinite(+o.offset) && o.offset !== undefined ? Math.max(0, Math.min(600, +o.offset)) : d.offset, anchors: Array.isArray(o.anchors) ? o.anchors.filter((a) => REM_ANCH.some((x) => x[0] === a)) : d.anchors, builtin: true }; }); const custom = (Array.isArray(saved) ? saved : []).filter((r) => r && r.custom && r.id).map((r) => ({ id: String(r.id), title: String(r.title || "Reminder"), kind: "clock", on: r.on !== false, anchors: Array.isArray(r.anchors) && r.anchors.length ? r.anchors.filter((a) => REM_ANCH.some((x) => x[0] === a)) : ["mix"], before: Math.max(0, Math.min(14, +r.before || 0)), time: /^\d{1,2}:\d{2}$/.test(r.time || "") ? r.time : "09:00", auto: "", tab: String(r.tab || ""), custom: true })); return base.concat(custom); };
const remAt = (iso, min) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ""); if (!m) return null; return new Date(+m[1], +m[2] - 1, +m[3], 0, Math.round(min)).getTime(); };
const buildReminders = ({ days, rules, remDone, fsDone, now }) => {
  const out = [], seenAuto = {};
  (days || []).forEach((d) => {
    if (!d || d.complete) return; const dd = d.day || {}, mixDate = d.date; if (!mixDate) return;
    const slots = Array.isArray(dd.slots) ? dd.slots : [];
    const bakeDates = [...new Set(slots.filter((x) => (x.loaves || 0) > 0).flatMap((x) => (x.sessions || []).map((q) => q.date)).filter(Boolean))].sort();
    const orders = Array.isArray(dd.orders) ? dd.orders.filter((o) => o && o.day) : [];
    const delDates = [...new Set(orders.map((o) => o.day))].sort();
    const anchorDates = { mix: [mixDate], bake: bakeDates, deliver: delDates };
    const add = (rule, dateISO, dueMs, extra) => { if (dueMs == null || !isFinite(dueMs)) return; const key = d.id + "|" + rule.id + "|" + dateISO; const manual = !!(remDone && remDone[key]); const auto = rule.auto ? !!fsDone(dateISO, rule.auto) : false; if (rule.auto) { const ak = rule.id + "|" + dateISO; if (seenAuto[ak]) return; seenAuto[ak] = 1; } out.push({ key, ruleId: rule.id, runId: d.id, runName: d.name || "Run", title: rule.title, due: dueMs, dateISO, tab: rule.tab || "", auto: rule.auto || "", done: manual || auto, ...(extra || {}) }); };
    rules.filter((r) => r.on).forEach((r) => {
      if (r.kind === "clock") { const m = hmToMin(r.time); if (m == null) return; const dates = [...new Set((r.anchors || []).flatMap((a) => anchorDates[a] || []))]; dates.forEach((dt) => { const day = addDaysISO(dt, -(r.before || 0)); add(r, day, remAt(day, m)); }); }
      else if (r.kind === "levain") { const f = dd.remTimes && dd.remTimes.feedAbs; if (f != null && isFinite(f)) { const t = remAt(mixDate, f - (r.offset || 0)); add(r, new Date(t).toISOString().slice(0, 10) === mixDate ? mixDate : addDaysISO(mixDate, f < 0 ? -1 : 0), t); } }
      else if (r.kind === "mixstart") { const m = hmToMin(dd.startTime); if (m != null) add(r, mixDate, remAt(mixDate, m - (r.offset || 0))); }
      else if (r.kind === "oven") { const ov = dd.remTimes && dd.remTimes.ovens; if (ov) Object.keys(ov).forEach((dt) => add(r, dt, remAt(dt, ov[dt] - (r.offset || 0)))); }
      else if (r.kind === "deliver") { delDates.forEach((dt) => { const ms = orders.filter((o) => o.day === dt).map((o) => hmToMin(o.time)).filter((x) => x != null); if (ms.length) add(r, dt, remAt(dt, Math.min(...ms) - (r.offset || 0))); }); }
    });
  });
  return out.sort((a, b) => a.due - b.due);
};
const REM_WINDOW = 48 * 3600000, REM_AHEAD = 36 * 3600000;
const remWhen = (ms, now) => { const d = new Date(ms), n = new Date(now); const same = d.toDateString() === n.toDateString(); const y = new Date(now - 86400000).toDateString() === d.toDateString(); const t = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }); return (same ? "today" : y ? "yesterday" : d.toLocaleDateString("en-US", { weekday: "short" })) + " " + t; };
const CUST_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const findCust = (list, name) => { const n = String(name || "").trim().toLowerCase(); if (!n) return null; return (list || []).find((c) => String(c.name || "").trim().toLowerCase() === n) || (list || []).find((c) => String(c.sheet || "").split(",").some((a) => a.trim().toLowerCase() === n)) || null; };
const custTime = (c, iso) => { if (!c) return ""; try { const d = DAY_NAMES[new Date(iso + "T12:00:00").getDay()]; return (c.times && c.times[d]) || c.time || ""; } catch (e) { return c.time || ""; } };
// Accepts the published CSV link as it is, and turns an ordinary sheet link or a "publish to web" page link into the CSV one.
const normSheetUrl = (u) => {
  u = String(u || "").trim();
  if (/\/pubhtml/.test(u)) { u = u.replace("/pubhtml", "/pub"); return /output=/.test(u) ? u.replace(/output=[a-z]+/, "output=csv") : u + (u.indexOf("?") >= 0 ? "&" : "?") + "output=csv"; }
  const m = /\/spreadsheets\/d\/([^/]+)\/(?:edit|view)/.exec(u);
  if (m && !/\/pub|export/.test(u)) { const g = /gid=(\d+)/.exec(u); return "https://docs.google.com/spreadsheets/d/" + m[1] + "/export?format=csv" + (g ? "&gid=" + g[1] : ""); }
  return u;
};
const orderTally = (orders) => { const t = {}; (orders || []).forEach((o) => { const q = Math.max(0, Math.floor(+o.qty || 0)); if (o.bread && q > 0) t[o.bread] = (t[o.bread] || 0) + q; }); return t; };
// Bake day = delivery day. A recipe that has orders (each with a delivery day) bakes on exactly the days it is delivered, with that day's loaves.
const orderDriven = (sl, i, orders) => { const k = slotKeyOf(sl, i); const mine = (orders || []).filter((o) => o.bread === k && Math.floor(+o.qty || 0) > 0); return mine.length > 0 && mine.every((o) => !!o.day); };
const syncSessionsFromOrders = (slots, orders) => {
  let changed = false;
  const out = slots.map((sl, i) => {
    if (!orderDriven(sl, i, orders)) return sl;
    const k = slotKeyOf(sl, i), m = {};
    (orders || []).forEach((o) => { const q = Math.max(0, Math.floor(+o.qty || 0)); if (o.bread === k && q > 0) m[o.day] = (m[o.day] || 0) + q; });
    const old = sl.sessions || [];
    const sessions = Object.keys(m).sort().map((d) => { const ex = old.find((x) => x.date === d); return { id: ex ? ex.id : uid(), date: d, loaves: m[d] }; });
    if (sessions.length === old.length && sessions.every((x, j) => x.id === old[j].id && x.date === old[j].date && x.loaves === (+old[j].loaves || 0))) return sl;
    changed = true; return { ...sl, sessions };
  });
  return changed ? out : slots;
};
// Oven loads for each delivery day. Orders are taken earliest delivery first and loaves are poured into loads in that order, mixing breads freely, so each load
// is full (the oven's loaves per load) except the last, and one customer's bread is all baked before the next customer's. A load that mixes breads bakes for the longest time. The clock then runs BACKWARDS from "final bake out by": the last load comes out at that time, each earlier load
// ends one recovery before the next one goes in, and the oven goes on one preheat before the first load.
// Overflow (Dutch oven) rule: a load of this many loaves or fewer, with no Pullmans in it, bakes in the overflow oven beside the main one, so it leaves the main oven's queue. The baker times that oven.
const overflowCap = (ovf) => (ovf ? ovenShapeCap(ovf, "round") : 0);
const splitOverflow = (loads, cap, shapeOf) => {
  if (!(cap > 0)) return [];
  const small = loads.filter((l) => l.n <= cap && !l.parts.some((p) => { const sh = shapeOf(p.ti); return sh === "pullman1" || sh === "pullman2"; }));
  small.forEach((l) => { loads.splice(loads.indexOf(l), 1); });
  return small;
};
const buildOrderSchedule = ({ orders, slots, types, oven, overflow, params, bakeOutBy }) => {
  const flatCap = Math.max(1, Math.floor(+params.ovenCap || 1));
  const capFor = (shape) => { if (oven) { const c = ovenShapeCap(oven, shape) || ovenShapeCap(oven, "round"); if (c > 0) return c; } return flatCap; };
  const preheat = Math.max(0, oven ? +oven.preheatMin || 0 : +params.preheatMin || 0), recover = Math.max(0, oven ? +oven.recoverMin || 0 : +params.recoverMin || 0);
  const outAt = hmToMin(bakeOutBy); const end0 = outAt == null ? 420 : outAt;
  const idx = {}; slots.forEach((sl, i) => { const k = slotKeyOf(sl, i); if (!(k in idx)) idx[k] = i; });
  const valid = (orders || []).map((o, n) => ({ ...o, n, ti: idx[o.bread], q: Math.max(0, Math.floor(+o.qty || 0)), tm: hmToMin(o.time) })).filter((o) => o.ti != null && o.q > 0 && types[o.ti]);
  const dayKeys = Array.from(new Set(valid.map((o) => o.day || ""))).sort();
  const cFirst = {}; valid.forEach((o) => { const c = (o.customer || "").trim(); if (!(c in cFirst)) cFirst[c] = o.n; });
  const days = dayKeys.map((day) => {
    const list = valid.filter((o) => (o.day || "") === day).sort((a, b) => ((a.tm == null ? 1e4 : a.tm) - (b.tm == null ? 1e4 : b.tm)) || (cFirst[(a.customer || "").trim()] - cFirst[(b.customer || "").trim()]) || (a.n - b.n));
    const loads = [];
    list.forEach((o) => {
      const t = types[o.ti], bakeMin = Math.max(1, +t.bakeMin || 45), steamMin = Math.min(bakeMin, Math.max(0, +t.steamMin || 0)), temp = +t.bakeTemp || 245, unit = 1 / capFor(t.shape);
      for (let k = 0; k < o.q; k++) {
        // strictly in delivery order: a loaf goes into the load being filled, and a new load only starts when that one is full
        let ld = loads[loads.length - 1];
        if (!ld || ld.room < unit - 1e-9) { ld = { bakeMin: 0, steamMin: 0, temp: 0, temps: [], room: 1, parts: [], n: 0 }; loads.push(ld); }
        ld.room -= unit; ld.n++;
        ld.bakeMin = Math.max(ld.bakeMin, bakeMin); ld.steamMin = Math.max(ld.steamMin, steamMin); ld.temp = Math.max(ld.temp, temp);
        if (ld.temps.indexOf(Math.round(temp)) === -1) ld.temps.push(Math.round(temp));
        const cust = (o.customer || "").trim() || "No name";
        let p = ld.parts.find((x) => x.customer === cust && x.ti === o.ti);
        if (!p) { p = { customer: cust, ti: o.ti, name: t.name, n: 0, tm: o.tm }; ld.parts.push(p); }
        p.n++;
      }
    });
    const ovl = splitOverflow(loads, overflowCap(overflow), (ti) => types[ti] && types[ti].shape);
    ovl.forEach((l, i) => { l.i = i; l.fill = Math.max(0, Math.min(1, 1 - l.room)); });
    let cur = end0;
    for (let i = loads.length - 1; i >= 0; i--) { loads[i].end = cur; loads[i].start = cur - loads[i].bakeMin; cur = loads[i].start - recover; }
    loads.forEach((l, i) => { l.i = i; l.fill = Math.max(0, Math.min(1, 1 - l.room)); });
    const breadTi = []; list.forEach((o) => { if (breadTi.indexOf(o.ti) === -1) breadTi.push(o.ti); });
    const customers = []; list.forEach((o) => { const c = (o.customer || "").trim() || "No name"; if (!customers.some((x) => x.name === c)) customers.push({ name: c, tm: o.tm, n: 0 }); });
    list.forEach((o) => { const c = customers.find((x) => x.name === ((o.customer || "").trim() || "No name")); c.n += o.q; });
    const ovenOn = loads.length ? loads[0].start - preheat : null;
    return { day, loads, breadTi, customers, ovenOn, firstIn: loads.length ? loads[0].start : null, lastOut: loads.length ? loads[loads.length - 1].end : null, overflow: ovl, total: loads.reduce((a, l) => a + l.n, 0) + ovl.reduce((a, l) => a + l.n, 0), startsEarly: ovenOn != null && ovenOn < 0 };
  });
  return { days, preheat, recover };
};
const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const fmtG = (x) => { if (!x) return "—"; const v = Math.round(x * 10) / 10; return v >= 10 ? withCommas(Math.round(v)) : String(v); };
const fmtKg = (g) => (g / 1000).toFixed(2) + "kg";
const fmtWt = (g) => (g >= 1000 ? (g / 1000).toFixed(2) + " kg" : Math.round(g) + " g");
// Egg conversions: grams of shelled egg per unit (large whole egg 50 g, yolk 18 g, white 33 g). Shell colour does not change the weight.
const EGG_G = { whole: 50, yolk: 18, white: 33 };
const eggCount = (name, g) => {
  const n = String(name || "").toLowerCase();
  if (!(g > 0) || !/\beggs?\b|\byolks?\b/.test(n) || /eggplant|egg wash/.test(n)) return "";
  const kind = /\byolks?\b/.test(n) ? "yolk" : /\bwhites?\b/.test(n) ? "white" : "whole";
  const q = g / EGG_G[kind];
  const txt = q >= 10 ? String(Math.round(q)) : (Math.round(q * 10) / 10).toString();
  const one = Math.abs(q - 1) < 0.05;
  return "\u2248 " + txt + " " + (kind === "whole" ? (one ? "large egg" : "large eggs") : kind === "yolk" ? (one ? "yolk" : "yolks") : (one ? "white" : "whites"));
};
const fmtDelta = (m) => (m <= 0 ? "now" : m < 60 ? m + " min" : fmtDur(m));
const DOUGH_DENSITY = 1.1; // g/mL
const BULK_HEADROOM = 2.2; // vessel volume vs dough volume
const vesselLiters = (g) => Math.ceil((g / DOUGH_DENSITY) * BULK_HEADROOM / 1000);
const CAT_ORDER = { flour: 0, liquid: 1, inc: 2 };
const LIVE_PX = 4, LIVE_LABEL = 96, LIVE_ROW = 46, LIVE_AXIS = 22;

const TIMER_PHASES = [
  { key: "autolyse", label: "Autolyse", short: "Autolyse" },
  { key: "postmix", label: "Post-mix Rest", short: "Rest" },
  { key: "sf1", label: "Stretch & Fold 1", short: "S&F 1" },
  { key: "sf2", label: "Stretch & Fold 2", short: "S&F 2" },
  { key: "sf3", label: "Stretch & Fold 3", short: "S&F 3" },
  { key: "sf4", label: "Stretch & Fold 4", short: "S&F 4" },
  { key: "bulk", label: "Bulk Ferment", short: "Bulk" },
];
const fmtMMSS = (ms) => { if (ms < 0) ms = 0; const t = Math.round(ms / 1000); const m = Math.floor(t / 60), ss = t % 60; return m + ":" + String(ss).padStart(2, "0"); };

const CUSTOM_PH = "__custom";
function TimerTab({ batches, types, params, dayId, stayAwake, setStayAwake, wakeMode, active = true, onOpen }) {
  const SKEY = "bakelab-timers-v1:" + (dayId || "none");
  const [timers, setTimers] = useState({});
  const [durs, setDurs] = useState(() => ({ postmix: +params.restBetween || 50, sf1: +params.restBetween || 50, sf2: +params.restBetween || 50, sf3: +params.restBetween || 50, sf4: +params.restBetween || 50, bulk: +params.bulkRest || 90 }));
  const [custom, setCustom] = useState([]);
  const [menu, setMenu] = useState(null); // batch whose phase menu is open
  const [edit, setEdit] = useState({}); // batches showing the custom-minutes editor
  const [cust, setCust] = useState({}); // custom minutes per batch
  const [showDurs, setShowDurs] = useState(false);
  const [, setTick] = useState(0);
  const acRef = useRef(null), beepRef = useRef(null);

  useEffect(() => { try { const raw = localStorage.getItem(SKEY); if (raw) { const o = JSON.parse(raw); setTimers(o && o.timers ? o.timers : {}); if (o && o.durs) setDurs((d) => ({ ...d, ...o.durs })); setCustom(o && Array.isArray(o.custom) ? o.custom : []); } else { setTimers({}); setCustom([]); } } catch (e) { setTimers({}); } }, [SKEY]);
  useEffect(() => { try { localStorage.setItem(SKEY, JSON.stringify({ timers, durs, custom })); } catch (e) {} }, [SKEY, timers, durs, custom]);

  const hasTimers = Object.keys(timers).length > 0;
  useEffect(() => { if (!hasTimers) return; const id = setInterval(() => setTick((t) => t + 1), 250); return () => clearInterval(id); }, [hasTimers]);

  const ensureAudio = () => { try { if (!acRef.current) acRef.current = new (window.AudioContext || window.webkitAudioContext)(); if (acRef.current.state === "suspended") acRef.current.resume(); } catch (e) {} };
  const beep = () => { const ac = acRef.current; if (!ac) return; try { const o = ac.createOscillator(), g = ac.createGain(); o.type = "square"; o.frequency.value = 880; o.connect(g); g.connect(ac.destination); const t = ac.currentTime; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.32, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.34); o.start(t); o.stop(t + 0.36); } catch (e) {} };

  const now = Date.now();
  const entries = Object.entries(timers).map(([k, v]) => { const p = k.split(":"); return { k, bi: +p[0], ph: p[1], end: v.end, dur: v.dur, remaining: v.end - now, done: now >= v.end }; });
  const ringing = entries.some((e) => e.done);
  useEffect(() => { if (!ringing) { if (beepRef.current) { clearInterval(beepRef.current); beepRef.current = null; } return; } beep(); const id = setInterval(beep, 1100); beepRef.current = id; return () => { clearInterval(id); beepRef.current = null; }; }, [ringing]);

  const allPhases = TIMER_PHASES.concat(custom.map((c) => ({ key: c.key, label: c.label, short: c.label })));
  const labelOf = (ph) => { if (ph === CUSTOM_PH) return "Custom"; const p = allPhases.find((x) => x.key === ph); return p ? p.label : ph; };
  const phaseDur = (ph) => { if (ph in durs) return durs[ph] || 0; const c = custom.find((x) => x.key === ph); return c ? (+c.dur || 0) : 0; };
  const durFor = (b, ph) => ph === "autolyse" ? (+((types[b.ti] && types[b.ti].autolyse)) || +params.autolyse || 45) : phaseDur(ph);
  const addCustom = () => setCustom((c) => [...c, { key: "c" + Date.now(), label: "Custom " + (c.length + 1), dur: 20 }]);
  const removeCustom = (key) => { setCustom((c) => c.filter((x) => x.key !== key)); setTimers((t) => { const n = {}; for (const k in t) { if (!k.endsWith(":" + key)) n[k] = t[k]; } return n; }); };
  const setCustomLabel = (key, label) => setCustom((c) => c.map((x) => x.key === key ? { ...x, label } : x));
  const setCustomDur = (key, dur) => setCustom((c) => c.map((x) => x.key === key ? { ...x, dur } : x));
  const start = (bi, ph, over) => { ensureAudio(); setMenu(null); setEdit((o) => ({ ...o, [bi]: false })); const m = over != null ? over : durFor(batches[bi], ph); if (m <= 0) return; setTimers((t) => { const n = {}; for (const k in t) { if (!k.startsWith(bi + ":")) n[k] = t[k]; } n[bi + ":" + ph] = { end: Date.now() + m * 60000, dur: m * 60000 }; return n; }); };
  const cancel = (k) => setTimers((t) => { const n = { ...t }; delete n[k]; return n; });
  const nextPhase = (ph) => { const nF = +params.folds || 4; let ni = allPhases.findIndex((p) => p.key === ph) + 1; while (ni < allPhases.length) { const p = allPhases[ni]; const mm = p.key.match(/^sf(\d)$/); if ((mm && +mm[1] > nF) || phaseDur(p.key) <= 0) { ni++; continue; } return p; } return null; };
  useEffect(() => { if (menu === null) return; const off = (e) => { if (!e.target.closest || !e.target.closest("[data-k=tmmenu],[data-f=tm-phase]")) setMenu(null); }; const esc = (e) => { if (e.key === "Escape") setMenu(null); }; document.addEventListener("pointerdown", off); document.addEventListener("keydown", esc); return () => { document.removeEventListener("pointerdown", off); document.removeEventListener("keydown", esc); }; }, [menu]);

  if (!batches.length) return <div className="bl-panel"><div className="bl-timer-empty">No batches yet — set loaves on the Plan tab first.</div></div>;

  const doneNow = entries.filter((e) => e.done);
  const popup = !active && doneNow.length > 0 && (
    <div className="tm-pop" role="alertdialog" aria-label="Timer finished" data-k="timerpopup">
      <div className="tm-pop-in">
        {doneNow.map((e) => { const b = batches[e.bi]; const np = nextPhase(e.ph); return (
          <div className="tm-pop-card" key={e.k} data-k="popupcard">
            <div className="tm-pop-top"><span className="tm-b">B{e.bi + 1}</span><span className="tm-nm">{b ? b.name : ""}</span></div>
            <div className="tm-pop-ph">{labelOf(e.ph)}</div>
            <div className="tm-pop-done">DONE</div>
            <div className="tm-acts">
              {np && <button className="tm-go" data-f="pop-next" onClick={() => start(e.bi, np.key)}>Start {np.label} ▶</button>}
              <button className="tm-stop" data-f="pop-stop" onClick={() => cancel(e.k)}>{np ? "Stop" : "Stop ✓"}</button>
            </div>
          </div>
        ); })}
        {onOpen && <button className="tm-pop-open" data-f="pop-open" onClick={onOpen}>Open Timers</button>}
      </div>
    </div>
  );
  return (<>
    <div style={active ? undefined : { display: "none" }} data-k="timerwrap">
    <div className="mx-chips tm-chips">
      <button className={"mx-chip awake" + (stayAwake ? " on" : "")} aria-pressed={stayAwake} data-f="awake" onClick={() => setStayAwake((v) => !v)}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
        Screen awake
      </button>
    </div>
    {stayAwake && (
      <div className={"bl-awake-note" + (wakeMode === "none" ? " bad" : "")}>
        {wakeMode === "lock" && "Screen stays on while this page is open."}
        {wakeMode === "video" && "Screen stays on while this page is open (compatibility mode)."}
        {wakeMode === "" && "Starting…"}
        {wakeMode === "none" && "Couldn’t keep the screen on from here. On iPhone: Settings › Display & Brightness › Auto-Lock › Never, while you mix."}
      </div>
    )}
    <div className="tm-stack" data-k="timerstack" data-n={Math.min(batches.length, 6)}>
      {batches.map((b, bi) => {
        const en = entries.find((e) => e.bi === bi);
        const state = en ? (en.done ? "done" : "run") : "idle";
        const editing = state === "idle" && !!edit[bi];
        const pct = en && !en.done ? Math.max(0, Math.min(100, 100 * (1 - en.remaining / en.dur))) : en ? 100 : 0;
        const np = en && en.done ? nextPhase(en.ph) : null;
        const cm = cust[bi] ?? 20;
        const pickLabel = en ? labelOf(en.ph) + (en.ph === CUSTOM_PH ? " · " + Math.round(en.dur / 60000) + " min" : "") : editing ? "Custom time · minutes" : "Choose phase";
        return (
          <div className={"tm-card " + state + (menu === bi ? " open" : "")} key={bi} data-k="timercard" data-state={state}>
            <div className="tm-top">
              <div className="tm-bn"><span className="tm-b">B{bi + 1}</span><span className="tm-nm">{b.name}</span></div>
              <button className="tm-sel" data-f="tm-phase" aria-haspopup="listbox" aria-expanded={menu === bi} aria-label={"Phase for batch " + (bi + 1)} onClick={() => setMenu(menu === bi ? null : bi)}>{pickLabel}</button>
              {menu === bi && (
                <ul className="tm-menu" role="listbox" data-k="tmmenu">
                  {allPhases.map((p) => { const m = durFor(b, p.key); return (
                    <li key={p.key}><button role="option" aria-selected={!!en && en.ph === p.key} className={"tm-opt" + (en && en.ph === p.key ? " on" : "")} data-f="tm-opt" data-v={p.key} disabled={m <= 0} onClick={() => start(bi, p.key)}><span>{p.label}</span><em>{m > 0 ? m + " min" : "skip"}</em></button></li>
                  ); })}
                  <li><button role="option" className="tm-opt custom" data-f="tm-opt" data-v={CUSTOM_PH} onClick={() => { if (en) cancel(en.k); setMenu(null); setEdit((o) => ({ ...o, [bi]: true })); }}><span>Custom time…</span><em>set minutes</em></button></li>
                </ul>
              )}
            </div>
            {editing ? (
              <div className="tm-cust" data-k="tmcustom">
                <button className="tm-step" data-f="tm-cminus" aria-label="5 minutes less" disabled={cm <= 1} onClick={() => setCust((o) => ({ ...o, [bi]: Math.max(1, cm - 5 < 1 ? 1 : cm - 5) }))}>−</button>
                <input className="tm-cin" data-f="tm-cmin" type="number" inputMode="numeric" min="1" aria-label="Custom minutes" value={cm} onChange={(e) => setCust((o) => ({ ...o, [bi]: Math.max(0, Math.min(999, Math.floor(Number(e.target.value) || 0))) }))} />
                <button className="tm-step" data-f="tm-cplus" aria-label="5 minutes more" disabled={cm >= 999} onClick={() => setCust((o) => ({ ...o, [bi]: Math.min(999, cm + 5) }))}>+</button>
                <span className="tm-cu">min</span>
              </div>
            ) : (
              <div className="tm-time" data-k="timertime" aria-live="off">{state === "done" ? "DONE" : en ? fmtMMSS(en.remaining) : "0:00"}</div>
            )}
            <div className="tm-bar"><div className="tm-fill" style={{ width: pct + "%" }} /></div>
            <div className="tm-acts">
              {state === "idle" && !editing && <div className="tm-hint">Pick a phase to start it</div>}
              {editing && <><button className="tm-go" data-f="tm-cstart" disabled={cm <= 0} onClick={() => start(bi, CUSTOM_PH, cm)}>Start</button><button className="tm-stop" data-f="tm-cback" onClick={() => setEdit((o) => ({ ...o, [bi]: false }))}>Back</button></>}
              {state === "run" && <button className="tm-stop" data-f="tm-cancel" onClick={() => cancel(en.k)}>Cancel</button>}
              {state === "done" && np && <button className="tm-go" data-f="tm-next" onClick={() => { start(bi, np.key); }}>Start {np.label} ▶</button>}
              {state === "done" && <button className="tm-stop" data-f="tm-dismiss" onClick={() => cancel(en.k)}>{np ? "Stop" : "Stop ✓"}</button>}
            </div>
          </div>
        );
      })}
    </div>
    <button className={"tm-durbtn" + (showDurs ? " on" : "")} data-f="tm-durs" aria-expanded={showDurs} onClick={() => setShowDurs((v) => !v)}>{showDurs ? "Hide phase times" : "Phase times"}</button>
    {showDurs && (
      <div className="bl-panel tm-durs" data-k="phasetimes">
        <div className="bl-timer-durnote">Autolyse pulls from each recipe. Set the rest here — they apply to every batch. Set any phase to <b>0</b> to skip it (Next jumps past it).</div>
        <div className="bl-timer-durs">
          {["postmix", "sf1", "sf2", "sf3", "sf4", "bulk"].map((p) => (
            <label key={p} className="dur-cell"><span>{labelOf(p)}</span><input type="number" min="0" inputMode="numeric" value={durs[p]} onChange={(e) => setDurs((d) => ({ ...d, [p]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))} /></label>
          ))}
          {custom.map((c) => (
            <div key={c.key} className="dur-cell dur-custom">
              <input className="dur-label" value={c.label} placeholder="Phase name" onChange={(e) => setCustomLabel(c.key, e.target.value)} />
              <div className="dur-cw"><input type="number" min="0" value={c.dur} onChange={(e) => setCustomDur(c.key, Math.max(0, Math.floor(Number(e.target.value) || 0)))} /><button className="dur-x" title="Remove phase" onClick={() => removeCustom(c.key)}>×</button></div>
            </div>
          ))}
        </div>
        <button className="bl-addphase" onClick={addCustom}>+ Add phase timer</button>
        <div className="bl-note">Timers run off the clock, so they stay accurate through a screen-off or tab switch. Turn on Screen awake to keep this display lit. The alarm sounds while BakeLab is open on this device.</div>
      </div>
    )}
    </div>
    {popup}
  </>);
}

function AppInner() {
  const [params, setParams] = useState(DEFAULTS);
  const [library, setLibrary] = useState(DEFAULT_LIBRARY); // kept for migration compat in globals load only
  const [coreRecipes, setCoreRecipes] = useState(DEFAULT_LIBRARY);
  const [remixes, setRemixes] = useState([]);
  const [ingredients, setIngredients] = useState([]);
  const [starter, setStarter] = useState(DEFAULT_STARTER);
  const [extraStarters, setExtraStarters] = useState([]); // starters beyond the first (e.g. a sweet levain); the first keeps the calibration
  const patchStarter = (patch) => setStarter((s) => { const n = { ...s, ...patch }; if ("mHyd" in patch && +patch.mHyd > 0) n.refHyd = +patch.mHyd; return n; }); // the starter's hydration is its feed hydration: one number, not two
  const patchStarterMFlour = (idx, patch) => setStarter((s) => { const f = [...(s.mFlour || [])]; f[idx] = { ...f[idx], ...patch }; return { ...s, mFlour: f }; });
  const addStarterMFlour = () => setStarter((s) => ({ ...s, mFlour: [...(s.mFlour || []), { id: uid(), name: "Flour", pct: 0 }] }));
  const removeStarterMFlour = (idx) => setStarter((s) => ({ ...s, mFlour: (s.mFlour || []).filter((_, i) => i !== idx) }));
  const patchStarterHydCal = (idx, patch) => setStarter((s) => { const c = [...(s.hydCal || [])]; c[idx] = { ...c[idx], ...patch }; return { ...s, hydCal: c }; });
  const patchStarterWholeCal = (idx, patch) => setStarter((s) => { const c = [...(s.wholeCal || [])]; c[idx] = { ...c[idx], ...patch }; return { ...s, wholeCal: c }; });
  const starterPickId = (r) => { const x = r && r.levSeedName ? extraStarters.find((e) => e.name === r.levSeedName) : null; return x ? x.id : ""; };
  const starterPickPatch = (id) => { const x = extraStarters.find((e) => e.id === id); return x ? { levSeedName: x.name, levSeedHyd: +x.hyd || "" } : { levSeedName: "", levSeedHyd: "" }; };
  const markFedToday = () => setStarter((s) => ({ ...s, lastFed: todayISO() }));
  const [homeTab, setHomeTab] = useState("bakedays");
  const lastLib = useRef("recipes"), prevHome = useRef("bakedays"), editorStash = useRef(false);
  const isLibTab = LIB_KEYS.indexOf(homeTab) !== -1 || homeTab === "prefs";
  const libOrder = ["recipes", "equipment", "starter", "pantry", "customers"];
  const slideDir = libOrder.indexOf(homeTab) !== -1 && libOrder.indexOf(prevHome.current) !== -1 && libOrder.indexOf(homeTab) < libOrder.indexOf(prevHome.current) ? " l" : "";
  useEffect(() => { if (LIB_KEYS.indexOf(homeTab) !== -1) lastLib.current = homeTab; prevHome.current = homeTab; }, [homeTab]);
  const [builderView, setBuilderView] = useState("list"); // "list" | "edit"
  const [editingRecipeId, setEditingRecipeId] = useState(null);
  const [editingIsRemix, setEditingIsRemix] = useState(false);
  const [editingDraft, setEditingDraft] = useState(null);
  const [slots, setSlots] = useState(DEFAULT_SLOTS);
  const [maxBatch, setMaxBatch] = useState(19000);
  const [equipment, setEquipment] = useState(DEFAULT_EQUIPMENT); // shared across runs
  const [mixerId, setMixerId] = useState(null); // this run's mixer / oven (null = type the numbers by hand, as before)
  const [ovenId, setOvenId] = useState(null), [overflowId, setOverflowId] = useState(null);
  const mixer = equipment.mixers.find((x) => x.id === mixerId) || null;
  const oven = equipment.ovens.find((x) => x.id === ovenId) || null;
  const ovf = equipment.ovens.find((x) => x.id === overflowId && x.id !== ovenId) || null;
  const mixerFlourCapG = mixer ? eqNum(mixer.flourKg) * 1000 : 0;
  const [ambientTemp, setAmbientTemp] = useState(21);
  const [starterTemp, setStarterTemp] = useState(21);
  const [inocCal, setInocCal] = useState([{ inoc: 10, hrs: 5 }, { inoc: 5, hrs: 6.5 }]);
  const setCal = (idx, key, v) => setInocCal((c) => c.map((p, i) => (i === idx ? { ...p, [key]: Math.max(0, Number(v) || 0) } : p)));
  const inocResp = useMemo(() => {
    const a = inocCal[0] || {}, b = inocCal[1] || {};
    const i1 = +a.inoc, t1 = +a.hrs, i2 = +b.inoc, t2 = +b.hrs;
    if (i1 > 0 && i2 > 0 && t1 > 0 && t2 > 0 && i1 !== i2) {
      const slope = (t2 - t1) / Math.log2(i1 / i2);
      if (isFinite(slope)) return { hrs: Math.max(0, slope), valid: true };
    }
    return { hrs: 1.5, valid: false };
  }, [inocCal]);
  const inocDoubleHrs = inocResp.hrs;
  const hydResp = useMemo(() => {
    const c = (starter.hydCal || []); const a = c[0] || {}, b = c[1] || {};
    const h1 = +a.hyd, t1 = +a.hrs, h2 = +b.hyd, t2 = +b.hrs;
    if (h1 > 0 && h2 > 0 && t1 > 0 && t2 > 0 && h1 !== h2) {
      const slope = (t1 - t2) / Math.log2(h2 / h1);
      if (isFinite(slope)) return { hrs: Math.max(0, slope), valid: true };
    }
    return { hrs: +starter.hydDoubleHrs || 1.2, valid: false };
  }, [starter.hydCal, starter.hydDoubleHrs]);
  const wholeResp = useMemo(() => {
    const c = (starter.wholeCal || []); const a = c[0] || {}, b = c[1] || {};
    const w1 = +a.whole, t1 = +a.hrs, w2 = +b.whole, t2 = +b.hrs;
    if (t1 > 0 && t2 > 0 && w1 !== w2) {
      const slope = (t1 - t2) / ((w2 - w1) / 25);
      if (isFinite(slope)) return { hrs: Math.max(0, slope), valid: true };
    }
    return { hrs: +starter.wholeAccelHrs || 1.5, valid: false };
  }, [starter.wholeCal, starter.wholeAccelHrs]);
  const q10 = Math.max(1.05, +starter.q10 || 2);
  const [tempUnit, setTempUnit] = useState("F");
  const [feedMode, setFeedMode] = useState("auto");
  const [levComb, setLevComb] = useState({});
  const [remCfg, setRemCfg] = useState({ on: true, notify: false, saved: [] }), [remDone, setRemDone] = useState({}), [fsLog, setFsLog] = useState(null), [nowTick, setNowTick] = useState(() => Date.now()), [remTimes, setRemTimes] = useState(null);
  const [ordSort, setOrdSort] = useState("entry"), [, setOrdBump] = useState(0), ordFreeze = useRef(false), ordSeq = useRef([]), [recSort, setRecSort] = useState("newest"), [customers, setCustomers] = useState([]), [orderTyped, setOrderTyped] = useState({});
  const [orderSheet, setOrderSheet] = useState({ url: "", stores: {}, rot: {} }), [ordFetch, setOrdFetch] = useState({ busy: false, err: "", prev: null });
  const [orders, setOrders] = useState([]), [bakeOutBy, setBakeOutBy] = useState("07:00"), [orderSheetOpen, setOrderSheetOpen] = useState(false);
  const [aiAsstOpen, setAiAsstOpen] = useState(false); // recipe editor: the Claude panel under the form
  useEffect(() => { setAiAsstOpen(false); }, [editingRecipeId, builderView]);
  const [sheetAi, setSheetAi] = useState(false); // the run's Edit recipe sheet: Claude panel open
  const [aboutOpen, setAboutOpen] = useState(false);
  const [rmConfirm, setRmConfirm] = useState(null); // Plan: which recipe row is waiting for the second tap on its trash button
  const [combMode, setCombMode] = useState(false), [combSel, setCombSel] = useState([]); // Levain tab: "Combine" mode with tick-boxes on the mix cards
  const [prepStatus, setPrepStatus] = useState({});
  const [buySnap, setBuySnap] = useState([]);
  const [prepFilter, setPrepFilter] = useState("all");
  const [prepShow, setPrepShow] = useState("all");
  const [feedTime, setFeedTime] = useState("21:00");
  const [stagger, setStagger] = useState(45);
  const [offsets, setOffsets] = useState([0, 45, 90, 135]);
  const [startTime, setStartTime] = useState("07:00");
  const [bakeDateTimes, setBakeDateTimes] = useState({});
  const [retard, setRetard] = useState({});
  const [levBuffer, setLevBuffer] = useState({});
  const [levBufferPct, setLevBufferPct] = useState({});
  const [doughBuffer, setDoughBuffer] = useState(false);
  const [doughBufferPct, setDoughBufferPct] = useState(4);
  const [pantry, setPantry] = useState([]);
  const [modules, setModules] = useState(DEFAULT_MODULES);
  const [navCollapsed, setNavCollapsed] = useState(() => { try { return localStorage.getItem("bakelab-nav-collapsed") === "1"; } catch (e) { return false; } }); // desktop rail: icons only
  const [themePref, setThemePref] = useState(() => { try { const v = localStorage.getItem("bakelab-theme"); return v === "light" || v === "dark" ? v : "system"; } catch (e) { return "system"; } });
  const [sysDark, setSysDark] = useState(() => { try { return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches); } catch (e) { return false; } });
  useEffect(() => { let mq; try { mq = window.matchMedia("(prefers-color-scheme: dark)"); } catch (e) { return undefined; } if (!mq) return undefined; const f = (e) => setSysDark(!!e.matches); if (mq.addEventListener) mq.addEventListener("change", f); else if (mq.addListener) mq.addListener(f); return () => { if (mq.removeEventListener) mq.removeEventListener("change", f); else if (mq.removeListener) mq.removeListener(f); }; }, []);
  const isDark = themePref === "dark" || (themePref === "system" && sysDark);
  const chooseTheme = (v) => { setThemePref(v); try { if (v === "system") localStorage.removeItem("bakelab-theme"); else localStorage.setItem("bakelab-theme", v); } catch (e) {} };
  const toggleTheme = () => chooseTheme(isDark ? "light" : "dark");
  const toggleNav = () => setNavCollapsed((c) => { const n = !c; try { localStorage.setItem("bakelab-nav-collapsed", n ? "1" : "0"); } catch (e) {} return n; });
  const [aiOn, setAiOn] = useState(true); // master switch for every AI surface (Help, Ask AI, Analyze)
  const [costSettings, setCostSettings] = useState({ rentalRate: 0, levainWhiteId: "", levainWholeId: "" });
  const [rentalHours, setRentalHours] = useState(0);
  const [rentalRate, setRentalRate] = useState(null); // null = use the Pantry default rate
  const [soldLoaves, setSoldLoaves] = useState({});
  const [costLock, setCostLock] = useState(null);     // { at, result } — frozen analysis for this run
  const [deduction, setDeduction] = useState(null);   // { at, lines:[{id, qty}] } — what this run took out of stock
  const [foodSafety, setFoodSafety] = useState(defaultFoodSafety());
  const addFridge = () => setFoodSafety((fs) => ({ ...fs, fridges: [...fs.fridges, newFridge("Fridge " + (fs.fridges.length + 1))] }));
  const removeFridge = (fi) => setFoodSafety((fs) => ({ ...fs, fridges: fs.fridges.filter((_, i) => i !== fi) }));
  const setFridgeName = (fi, name) => setFoodSafety((fs) => ({ ...fs, fridges: fs.fridges.map((f, i) => i === fi ? { ...f, name } : f) }));
  const setTempVal = (fi, ri, v) => setFoodSafety((fs) => ({ ...fs, fridges: fs.fridges.map((f, i) => i !== fi ? f : { ...f, readings: f.readings.map((r, j) => {
    if (j !== ri) return r;
    const empty = v === "" || v == null;
    const stamp = (!empty && !r.time) ? { date: todayISO(), time: nowHM() } : (empty ? { date: "", time: "" } : {});
    return { ...r, temp: empty ? null : uToC(Number(v)), ...stamp };
  }) }) }));
  const restampTemp = (fi, ri) => setFoodSafety((fs) => ({ ...fs, fridges: fs.fridges.map((f, i) => i !== fi ? f : { ...f, readings: f.readings.map((r, j) => j === ri ? { ...r, date: todayISO(), time: nowHM() } : r) }) }));
  const setSaniName = (si, name) => setFoodSafety((fs) => ({ ...fs, sanitizers: fs.sanitizers.map((s, i) => i === si ? { ...s, name } : s) }));
  const setSaniVal = (si, ri, v) => setFoodSafety((fs) => ({ ...fs, sanitizers: fs.sanitizers.map((s, i) => i !== si ? s : { ...s, readings: s.readings.map((r, j) => {
    if (j !== ri) return r;
    const empty = v === "" || v == null;
    const stamp = (!empty && !r.time) ? { date: todayISO(), time: nowHM() } : (empty ? { date: "", time: "" } : {});
    return { ...r, ppm: empty ? null : Math.max(0, Number(v)), ...stamp };
  }) }) }));
  const restampSani = (si, ri) => setFoodSafety((fs) => ({ ...fs, sanitizers: fs.sanitizers.map((s, i) => i !== si ? s : { ...s, readings: s.readings.map((r, j) => j === ri ? { ...r, date: todayISO(), time: nowHM() } : r) }) }));
  const addSanitizer = () => setFoodSafety((fs) => ({ ...fs, sanitizers: [...fs.sanitizers, newSaniStation("Sani Spray #" + (fs.sanitizers.length))] }));
  const removeSanitizer = (si) => setFoodSafety((fs) => ({ ...fs, sanitizers: fs.sanitizers.filter((_, i) => i !== si) }));
  const toggleRetard = (key) => setRetard((r) => ({ ...r, [key]: !r[key] }));
  const toggleLevBuffer = (key) => setLevBuffer((r) => ({ ...r, [key]: !r[key] }));
  const setOvenTime = (date, v) => setBakeDateTimes((t) => ({ ...t, [date]: v }));
  const addSlotSession = (ti) => setSlots((ss) => {
    const slot = ss[ti]; const last = (slot.sessions || []).slice(-1)[0];
    const date = last ? addDaysISO(last.date, 1) : addDaysISO(todayISO(), 1);
    const newLv = Math.max(0, Math.floor(sessionLoaves(slot, 0) / 2));
    return ss.map((s, i) => (i === ti ? { ...s, sessions: [...(s.sessions || []), { id: uid(), date, loaves: newLv }] } : s));
  });
  const removeSlotSession = (ti, si) => setSlots((ss) => ss.map((s, i) => i !== ti ? s : { ...s, sessions: (s.sessions || []).filter((_, j) => j !== si) }));
  const setSlotSessionDate = (ti, si, date) => setSlots((ss) => ss.map((s, i) => i !== ti ? s : { ...s, sessions: (s.sessions || []).map((sess, j) => j === si ? { ...sess, date } : sess) }));
  const setSlotSessionLoaves = (ti, si, v) => setSlots((ss) => ss.map((s, i) => i !== ti ? s : { ...s, sessions: (s.sessions || []).map((sess, j) => j === si ? { ...sess, loaves: Math.max(0, Math.floor(Number(v) || 0)) } : sess) }));
  const handleDayDateChange = (nv) => {
    if (!nv) return;
    // mix day drives everything: bake session i lands at mix + (i+1) days
    setSlots((ss) => ss.map((s) => {
      const sess = (s.sessions && s.sessions.length) ? s.sessions : [{ id: uid(), date: addDaysISO(nv, 1), loaves: 0 }];
      return { ...s, sessions: sess.map((x, i) => ({ ...x, date: addDaysISO(nv, i + 1) })) };
    }));
    setDayDate(nv);
    setDayName(buildRunName(nv, 2));
  };
  const [drag, setDrag] = useState(null);
  const [hover, setHover] = useState(null);
  const [tab, setTab] = useState("plan");
  useEffect(() => { if (tab !== "levain") { setCombMode(false); setCombSel([]); } }, [tab]);
  const [sheetTi, setSheetTi] = useState(null);
  useEffect(() => { setSheetAi(false); }, [sheetTi]);
  const [showTiming, setShowTiming] = useState(false);
  const [activeBatch, setActiveBatch] = useState(null);
  const [msPer, setMsPer] = useState(() => { try { return localStorage.getItem("bakelab-ms-per") === "1" ? 1 : 2; } catch (e) { return 2; } });
  const chooseMsPer = (n) => { setMsPer(n); try { localStorage.setItem("bakelab-ms-per", String(n)); } catch (e) {} };
  const [mixAll, setMixAll] = useState(() => { try { return localStorage.getItem("bakelab-mix-all") === "1"; } catch (e) { return false; } });
  const toggleMixAll = () => setMixAll((v) => { const n = !v; try { localStorage.setItem("bakelab-mix-all", n ? "1" : "0"); } catch (e) {} return n; });
  const [weighed, setWeighed] = useState({}), [bakeDone, setBakeDone] = useState({});
  const toggleBake = (k) => setBakeDone((m) => { const n = { ...m }; if (n[k]) delete n[k]; else n[k] = true; return n; });
  const [doneBatches, setDoneBatches] = useState([]);
  const [calcOpen, setCalcOpen] = useState(false);
  const [mixWaterTemp, setMixWaterTemp] = useState(null); // internal °C, null = unset
  const [aiState, setAiState] = useState({});
  const [calcInputs, setCalcInputs] = useState(null); // last calculator inputs, internal °C
  const [delTarget, setDelTarget] = useState(null); // {id,name,kind} recipe pending delete confirmation
  const [revertTarget, setRevertTarget] = useState(null); // {id,name} recipe pending revert confirmation
  const [labelOpen, setLabelOpen] = useState(false);
  const [mixSheetOpen, setMixSheetOpen] = useState(false);
  const [mixSheetOff, setMixSheetOff] = useState([]);
  const [mixSheetOver, setMixSheetOver] = useState({});
  const [helpChats, setHelpChats] = useState({}); // per batch: [{ role, content, ts, photo? }]
  const [helpOpen, setHelpOpen] = useState(null);
  const onMixFit = useCallback((n, over) => setMixSheetOver((st) => (!!st[n] === !!over ? st : { ...st, [n]: !!over })), []);
  const [labelOffX, setLabelOffX] = useState(0); // calibration nudge, mm
  const [labelSkip, setLabelSkip] = useState([]); // positions already peeled off sheet 1
  const [labelCopies, setLabelCopies] = useState({}); // batch index -> copy count (default 1)
  const [labelOffY, setLabelOffY] = useState(0);
  const [nowMin, setNowMin] = useState(() => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); });
  useEffect(() => { const id = setInterval(() => { const d = new Date(); setNowMin(d.getHours() * 60 + d.getMinutes()); }, 20000); return () => clearInterval(id); }, []);
  const tabsRef = useRef(null);
  const lastScrollY = useRef(0);
  const [navHidden, setNavHidden] = useState(false);
  // hide the sticky nav when scrolling down, reveal when scrolling up (mobile)
  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY || 0;
      if (y < 150) setNavHidden(false);
      else if (y > lastScrollY.current + 6) setNavHidden(true);
      else if (y < lastScrollY.current - 6) setNavHidden(false);
      lastScrollY.current = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // keep the active tab pill centered in the scrolling nav
  useEffect(() => {
    const c = tabsRef.current; if (!c) return;
    const el = c.querySelector(".bl-tab.on"); if (!el) return;
    const target = el.offsetLeft - (c.clientWidth - el.clientWidth) / 2;
    c.scrollTo({ left: Math.max(0, target), behavior: "smooth" });
  }, [tab]);
  const goTab = (k) => { setTab(k); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const [loaded, setLoaded] = useState(false), [loadErr, setLoadErr] = useState(false), globalsRaw = useRef({});
  const [view, setView] = useState("home");
  useEffect(() => { setSheetTi(null); }, [tab, view]);
  const [days, setDays] = useState([]);
  const [currentDayId, setCurrentDayId] = useState(null);
  const [dayName, setDayName] = useState("New run");
  const [dayDate, setDayDate] = useState(todayISO());
  const persist = (k, v) => { try { if (typeof window !== "undefined" && window.storage) window.storage.set(k, JSON.stringify(v)); } catch (e) {} };
  const loadDayVars = (d) => {
    setParams({ ...DEFAULTS, ...(d.params || {}) });
    setSlots(normalizeSlots(d.slots));
    setMaxBatch(typeof d.maxBatch === "number" ? d.maxBatch : 19000);
    setMixerId(typeof d.mixerId === "string" ? d.mixerId : null); setOvenId(typeof d.ovenId === "string" ? d.ovenId : null); setOverflowId(typeof d.overflowId === "string" ? d.overflowId : null);
    setAmbientTemp(typeof d.ambientTemp === "number" ? d.ambientTemp : 21);
    setStarterTemp(typeof d.starterTemp === "number" ? d.starterTemp : 21);
    setFeedMode(d.feedMode === "manual" ? "manual" : "auto");
    setLevComb(d.levComb && typeof d.levComb === "object" ? d.levComb : {});
    setOrders(Array.isArray(d.orders) ? d.orders.filter((o) => o && typeof o === "object").map((o) => ({ id: o.id || uid(), customer: String(o.customer || ""), bread: String(o.bread || ""), qty: Math.max(0, Math.floor(+o.qty || 0)), day: String(o.day || ""), time: String(o.time || ""), ...(o.src === "sheet" ? { src: "sheet" } : {}) })) : []);
    setRemTimes(d.remTimes && typeof d.remTimes === "object" ? d.remTimes : null);
    setWeighed(d.weighed && typeof d.weighed === "object" && !Array.isArray(d.weighed) ? Object.fromEntries(Object.entries(d.weighed).filter(([, v]) => v === true)) : {});
    setBakeDone(d.bakeDone && typeof d.bakeDone === "object" && !Array.isArray(d.bakeDone) ? Object.fromEntries(Object.entries(d.bakeDone).filter(([, v]) => v === true)) : {}); setBakeOutBy(typeof d.bakeOutBy === "string" && /^\d{1,2}:\d{2}/.test(d.bakeOutBy) ? d.bakeOutBy : "07:00");
    setPrepStatus(d.prepStatus && typeof d.prepStatus === "object" ? d.prepStatus : {});
    setBuySnap(Array.isArray(d.buySnap) ? d.buySnap : []);
    setPrepFilter("all"); setPrepShow("all");
    setFeedTime(typeof d.feedTime === "string" ? d.feedTime : "21:00");
    setStagger(typeof d.stagger === "number" ? d.stagger : 45);
    setOffsets(Array.isArray(d.offsets) ? d.offsets : [0, 45, 90, 135]);
    setStartTime(d.startTime || "07:00");
    setBakeDateTimes(d.bakeDateTimes && typeof d.bakeDateTimes === "object" ? d.bakeDateTimes : {});
    // migrate old bakeSessions oven times into bakeDateTimes if present
    if (!d.bakeDateTimes && Array.isArray(d.bakeSessions)) {
      const dt = {}; d.bakeSessions.forEach((s) => { if (s.date && s.startTime) dt[s.date] = s.startTime; }); setBakeDateTimes(dt);
    }
    const sl = normalizeSlots(d.slots); void sl; // ensure normalizeSlots runs; sessions already applied in setSlots above
    setRetard(d.retard && typeof d.retard === "object" ? d.retard : {});
    setLevBuffer(d.levBuffer && typeof d.levBuffer === "object" ? d.levBuffer : {});
    setLevBufferPct(d.levBufferPct && typeof d.levBufferPct === "object" ? d.levBufferPct : {});
    setDoughBuffer(!!d.doughBuffer);
    setDoughBufferPct(typeof d.doughBufferPct === "number" ? d.doughBufferPct : 4);
    setRentalHours(typeof d.rentalHours === "number" ? d.rentalHours : 0);
    setRentalRate(typeof d.rentalRate === "number" ? d.rentalRate : null);
    setSoldLoaves(d.soldLoaves && typeof d.soldLoaves === "object" ? d.soldLoaves : {});
    setCostLock(d.costLock && typeof d.costLock === "object" ? d.costLock : null);
    setDeduction(d.deduction && typeof d.deduction === "object" ? d.deduction : null);
    setDoneBatches(Array.isArray(d.doneBatches) ? d.doneBatches : []);
    setFoodSafety(normalizeFoodSafety(d.foodSafety));
    setMixWaterTemp(typeof d.mixWaterTemp === "number" ? d.mixWaterTemp : null);
    setHelpChats(d.helpChats && typeof d.helpChats === "object" ? d.helpChats : {}); setHelpOpen(null);
    setCalcInputs(d.calcInputs && typeof d.calcInputs === "object" ? d.calcInputs : null);
  };
  const openDay = (id) => { const e = days.find((x) => x.id === id); if (!e) return; loadDayVars(e.day || {}); setDayName(e.name || "Untitled"); setDayDate(e.date || todayISO()); setCurrentDayId(id); setTab("plan"); setActiveBatch(null); editorStash.current = false; setView("editor"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const newDay = () => { const e = newDayEntry("New run", { ...defaultDay(), slots: [] }); setDays((ds) => { const nd = [e, ...ds]; persist(DAYS_KEY, nd); return nd; }); loadDayVars(e.day); setDayName(e.name); setDayDate(e.date); setCurrentDayId(e.id); setTab("plan"); setActiveBatch(null); setDoneBatches([]); setView("editor"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const dupDay = (id) => setDays((ds) => { const src = ds.find((d) => d.id === id); if (!src) return ds; const copy = { ...src, id: uid(), name: (src.name || "Run") + " (copy)", updatedAt: Date.now(), complete: false, day: (() => { const dd = JSON.parse(JSON.stringify(src.day || defaultDay())); dd.costLock = null; dd.deduction = null; dd.soldLoaves = {}; return dd; })() }; const nd = [copy, ...ds]; persist(DAYS_KEY, nd); return nd; });
  const delDay = (id) => { setDays((ds) => { const nd = ds.filter((d) => d.id !== id); persist(DAYS_KEY, nd); return nd; }); if (currentDayId === id) { setCurrentDayId(null); setView("home"); } };
  const toggleComplete = (id) => setDays((ds) => { const nd = ds.map((d) => d.id === id ? { ...d, complete: !d.complete, updatedAt: Date.now() } : d); persist(DAYS_KEY, nd); return nd; });
  const backHome = () => { editorStash.current = false; setView("home"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const runCard = (d) => {
    const sl = Array.isArray(d.day && d.day.slots) ? d.day.slots : [];
    const active = sl.filter((s) => (s.loaves || 0) > 0);
    const loaves = active.reduce((a, s) => a + (s.loaves || 0), 0);
    const sess = Array.isArray(d.day && d.day.slots) ? d.day.slots.flatMap((s) => (s.sessions || [])) : [];
    const bakeDates = [...new Set(sess.map((s) => s.date).filter(Boolean))].sort();
    const done = !!d.complete;
    const fmtD = (iso) => { try { return new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }); } catch (e) { return iso; } };
    const uniq = [...new Set(active.map((s) => (s.draft && s.draft.name) || "—"))];
    const nameLine = uniq.length > 3 ? uniq.slice(0, 3).join(", ") + " +" + (uniq.length - 3) + " more" : uniq.join(", ");
    const bakeTxt = bakeDates.length ? (bakeDates.length === 1 ? "Bake " + fmtD(bakeDates[0]) : bakeDates.length + " bake dates · " + bakeDates.map(fmtD).join(", ")) : "";
    return (
      <div className={"bl-daycard rn-card" + (done ? " done" : "")} key={d.id} data-k="runcard" onClick={() => openDay(d.id)}>
        <div className="rn-top">
          <span className="dc-date">{d.date ? fmtD(d.date) : "No date"}</span>
          <button className={"dc-status rn-status" + (done ? " done" : "")} title="Toggle active / complete" onClick={(e) => { e.stopPropagation(); toggleComplete(d.id); }}><i aria-hidden="true" />{done ? "Done" : "Active"}</button>
        </div>
        <div className="dc-name"><InlineName value={d.name || "Untitled"} onCommit={(v) => renameDay(d.id, v)} placeholder="Run name" /></div>
        <div className="dc-sum">{active.length ? (active.length + (active.length === 1 ? " recipe · " : " recipes · ") + loaves + " loaves") : "No recipes yet"}</div>
        {nameLine && <div className="dc-recipes">{nameLine}</div>}
        {bakeTxt && <div className="dc-bake">{bakeTxt}</div>}
                    {Array.isArray(d.day && d.day.doneBatches) && d.day.doneBatches.length > 0 && <div className="dc-bake">{d.day.doneBatches.length} {d.day.doneBatches.length === 1 ? "mix" : "mixes"} built</div>}
        <div className="rn-foot">
          <button className="rn-open" data-f="open-run-card" onClick={(e) => { e.stopPropagation(); openDay(d.id); }}>Open run</button>
          <button className="rn-ic" title="Duplicate" aria-label="Duplicate run" onClick={(e) => { e.stopPropagation(); dupDay(d.id); }}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button>
          <button className="rn-ic del" title="Delete" aria-label="Delete run" onClick={(e) => { e.stopPropagation(); setDelTarget({ id: d.id, name: d.name, kind: "day" }); }}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg></button>
        </div>
      </div>
    );
  };
  // The rail remembers where you were: leave an open run (or a recipe being edited) for another destination and the Plan / Library button takes you straight back to it.
  const railGo = (k) => {
    if (k === "plan") {
      if (view === "home" && editorStash.current && currentDayId && days.some((d) => d.id === currentDayId)) { editorStash.current = false; setView("editor"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); return; }
      editorStash.current = false; goHomeTab("bakedays"); return;
    }
    if (view === "editor") editorStash.current = true;
    if (k === "library") { if (dest !== "library") { setHomeTab(lastLib.current); setView("home"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); } else goHomeTab(lastLib.current); return; }
    goHomeTab(k);
  };
  const goHomeTab = (key) => { setHomeTab(key); if (key === "recipes") setBuilderView("list"); setView("home"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const stages = useMemo(() => buildStages(params), [params]);
  const cycleMin = useMemo(() => stages.reduce((s, x) => s + x.min, 0), [stages]);
  const startMin = parseTime(startTime);

  // production "types" derived from slots (formula + day quantity)
  const types = useMemo(() => slots.map((s, i) => ({ ...s.draft, loaves: s.loaves, mixOrder: s.mixOrder ?? i + 1, bakeOrder: s.bakeOrder ?? i + 1, scaldBuf: !!s.scaldBuf, scaldBufPct: s.scaldBufPct ?? SCALD_BUF_DEFAULT, levSeedHydEff: +starter.refHyd || 80 })), [slots, starter.refHyd]);

  // ---- batch planner -------------------------------------------------------
  const plan = useMemo(() => {
    const dbF = 1 + (doughBuffer ? Math.max(0, Math.min(25, +doughBufferPct || 0)) : 0) / 100;
    const summaries = [], perType = [];
    types.forEach((t, ti) => {
      const lines = ingLines(t);
      const pctSum = lines.reduce((a, l) => a + l.pct, 0);
      const loaves = Math.max(0, Math.floor(+t.loaves || 0));
      const W = Math.max(0, +t.loafWeight || 0);
      const totalDough = loaves * W;
      // gross flour one loaf puts in the mixer (buffer included); with a mixer that has a flour capacity, that is what limits a mix
      const fplG = (W > 0 && pctSum > 0) ? (W / pctSum) * grossFlourUnits(t, starter.refHyd) * dbF : 0;
      const byFlour = mixerFlourCapG > 0 && fplG > 0;
      const maxLPB = byFlour ? Math.floor(mixerFlourCapG / fplG) : ((maxBatch > 0 && W > 0) ? Math.floor(maxBatch / W) : 0);
      let batchCount = 0, sizes = [];
      if (loaves > 0 && maxLPB > 0) { batchCount = Math.ceil(loaves / maxLPB); const base = Math.floor(loaves / batchCount), rem = loaves % batchCount; sizes = Array.from({ length: batchCount }, (_, i) => base + (i < rem ? 1 : 0)); }
      else if (loaves > 0) { batchCount = loaves; sizes = Array(loaves).fill(1); }
      const unit = pctSum > 0 ? totalDough / pctSum : 0;
      const perLoaf = {}; lines.forEach((l) => { perLoaf[l.key] = loaves > 0 ? (unit * l.pct) / loaves : 0; });
      perType[ti] = sizes.map((sz) => {
        const weights = {}; lines.forEach((l) => { weights[l.key] = perLoaf[l.key] * sz * dbF; });
        // weigh-out totals: exactly what goes on the scale as flour and as water.
        // levain is its own line and is deliberately NOT counted here; nor are milk/egg/other liquids.
        let tf = 0, tw = 0;
        lines.forEach((l) => {
          const g = weights[l.key] || 0;
          if (l.key.indexOf("fl_") === 0 || l.key === "scf") tf += g;
          else if (l.key === "water" || l.key === "bassinage" || l.key === "scw") tw += g;
        });
        return { ti, name: t.name, size: sz, dough: sz * W * dbF, grossFlour: sz * fplG, weights, totalFlour: tf, totalWater: tw };
      });
      summaries[ti] = { ti, name: t.name, loaves, W, totalDough, batchCount, sizes, maxLPB, byFlour, fplG, impossible: loaves > 0 && maxLPB <= 0, floursOver: otherFlourSum(t) > 100 };
    });
    // batch list ordered by each recipe's chosen mix order (recipe blocks stay contiguous)
    const order = [...types.keys()].sort((a, b) => ((types[a].mixOrder || 99) - (types[b].mixOrder || 99)) || (a - b));
    const list = [];
    order.forEach((ti) => { (perType[ti] || []).forEach((b) => list.push(b)); });
    return { list, summaries };
  }, [types, maxBatch, doughBuffer, doughBufferPct, mixerFlourCapG, starter.refHyd]);


  const totalBatches = Math.max(1, plan.list.length);

  useEffect(() => { setOffsets((o) => { const n = [...o]; while (n.length < totalBatches) n.push(n.length * stagger); n.length = totalBatches; return n; }); }, [totalBatches]); // eslint-disable-line

  // ---- persistence: globals (shared library/settings) + days (per-day snapshots) ----
  const bootRef = useRef(false);
  useEffect(() => {
    if (bootRef.current) return; bootRef.current = true;
    (async () => {
      try {
        if (typeof window !== "undefined" && window.storage) {
          const g = await window.storage.get(GLOBALS_KEY);
          if (g && g.value) {
            const gc = JSON.parse(g.value);
            if (gc && typeof gc === "object") globalsRaw.current = gc;
            if (Array.isArray(gc.coreRecipes) && gc.coreRecipes.every((x) => Array.isArray(x.flours))) setCoreRecipes(gc.coreRecipes);
            else if (Array.isArray(gc.library) && gc.library.every((x) => Array.isArray(x.flours))) setCoreRecipes(gc.library); // migrate
            if (Array.isArray(gc.remixes)) setRemixes(gc.remixes);
            if (gc.starter && typeof gc.starter === "object") setStarter({ ...DEFAULT_STARTER, ...gc.starter });
            if (REC_SORTS.some((x) => x[0] === gc.recSort)) setRecSort(gc.recSort);
            if (gc.reminders && typeof gc.reminders === "object") setRemCfg({ on: gc.reminders.on !== false, notify: !!gc.reminders.notify, saved: Array.isArray(gc.reminders.saved) ? gc.reminders.saved : [] });
            if (gc.remDone && typeof gc.remDone === "object") setRemDone(gc.remDone);
            let custSrc = gc.customers;
            try { const cr = await window.storage.get(CUST_KEY); if (cr && cr.value) { const ca = JSON.parse(cr.value); if (Array.isArray(ca) && (ca.length || !Array.isArray(custSrc))) custSrc = ca; } } catch (e) {}
            if (Array.isArray(custSrc)) setCustomers(custSrc.filter((c) => c && typeof c === "object" && c.id).map((c) => ({ id: String(c.id), name: String(c.name || ""), sheet: String(c.sheet || ""), time: String(c.time || ""), times: c.times && typeof c.times === "object" ? c.times : {} })));
            if (gc.orderSheet && typeof gc.orderSheet === "object") setOrderSheet({ url: String(gc.orderSheet.url || ""), stores: gc.orderSheet.stores && typeof gc.orderSheet.stores === "object" ? gc.orderSheet.stores : {}, rot: gc.orderSheet.rot && typeof gc.orderSheet.rot === "object" ? gc.orderSheet.rot : {} });
            if (Array.isArray(gc.extraStarters)) setExtraStarters(gc.extraStarters.filter((x) => x && typeof x === "object" && x.id));
            if (Array.isArray(gc.inocCal) && gc.inocCal.length === 2) setInocCal(gc.inocCal);
            else if (typeof gc.inocDoubleHrs === "number") setInocCal([{ inoc: 10, hrs: 5 }, { inoc: 5, hrs: 5 + gc.inocDoubleHrs }]);
            if (gc.tempUnit === "C" || gc.tempUnit === "F") setTempUnit(gc.tempUnit);
            if (gc.modules) setModules(cleanModules(gc.modules));
            if (gc.aiOn === false) setAiOn(false);
            {
              // Existing items get a best-guess group once (a missing field means "never looked at"; "" is a deliberate Ungrouped).
              const basePantry = Array.isArray(gc.pantry) ? gc.pantry.filter((x) => x && typeof x === "object" && x.id).map((it) => (it.group === undefined ? { ...it, group: (it.usage || "recipe") === "recipe" ? guessGroup(it.name) : "" } : it)) : [];
              // The old "Saved ingredients" list is folded into the pantry once, then emptied on the next save.
              const extra = [];
              (Array.isArray(gc.ingredients) ? gc.ingredients : []).forEach((i) => { if (i && i.name && !pantryFind([...basePantry, ...extra], i.name)) extra.push(blankPantryItem(String(i.name).trim(), guessGroup(i.name) || (i.kind === "inclusion" ? "" : "flour"))); });
              if (Array.isArray(gc.pantry) || extra.length) setPantry([...basePantry, ...extra]);
            }
            if (gc.costSettings && typeof gc.costSettings === "object") setCostSettings((cs) => ({ ...cs, ...gc.costSettings }));
            if (gc.equipment && typeof gc.equipment === "object" && (Array.isArray(gc.equipment.mixers) || Array.isArray(gc.equipment.ovens))) setEquipment(cleanEquipment(gc.equipment));
          }
          let loadedDays = null;
          const dRec = await window.storage.get(DAYS_KEY);
          if (dRec && dRec.value) { const arr = JSON.parse(dRec.value); if (Array.isArray(arr)) loadedDays = arr; }
          if (!loadedDays) {
            // migrate the previous single-day config into one saved run + globals
            const old = await window.storage.get(STORAGE_KEY);
            if (old && old.value) {
              const c = JSON.parse(old.value);
              if (Array.isArray(c.library) && c.library.every((x) => Array.isArray(x.flours))) {
                setCoreRecipes(c.library);
                persist(GLOBALS_KEY, { coreRecipes: c.library, remixes: [], ingredients: [], inocCal: [{ inoc: 10, hrs: 5 }, { inoc: 5, hrs: 5 + (typeof c.inocDoubleHrs === "number" ? c.inocDoubleHrs : 1.5) }], tempUnit: c.tempUnit === "F" ? "F" : "C" });
              }
              const day = { params: c.params ? { ...DEFAULTS, ...c.params } : DEFAULTS, slots: normalizeSlots(c.slots), maxBatch: typeof c.maxBatch === "number" ? c.maxBatch : 19000, ambientTemp: typeof c.ambientTemp === "number" ? c.ambientTemp : 21, starterTemp: typeof c.starterTemp === "number" ? c.starterTemp : 21, feedMode: c.feedMode === "manual" ? "manual" : "auto", feedTime: typeof c.feedTime === "string" ? c.feedTime : "21:00", stagger: typeof c.stagger === "number" ? c.stagger : 45, offsets: Array.isArray(c.offsets) ? c.offsets : [0, 45, 90, 135], startTime: c.startTime || "07:00", bakeDateTimes: {}, retard: {}, levBuffer: {}, levBufferPct: {}, levCombine: false, doughBuffer: false, doughBufferPct: 4, doneBatches: [], foodSafety: defaultFoodSafety() };
              loadedDays = [{ id: uid(), name: "Imported run", date: todayISO(), updatedAt: Date.now(), day }];
            } else {
              loadedDays = [newDayEntry("My first run", defaultDay())];
            }
            persist(DAYS_KEY, loadedDays);
          }
          setDays(loadedDays);
          // reopen where THIS device left off (a home-screen launch is a cold start). Load the run's data first, flip the view last.
          try {
            const raw = localStorage.getItem(LASTLOC_KEY);
            const loc = raw ? JSON.parse(raw) : null;
            if (loc) {
              if (HOME_TAB_KEYS.indexOf(loc.homeTab) !== -1) setHomeTab(loc.homeTab);
              const ent = (loc.view === "editor" && loc.dayId) ? loadedDays.find((x) => x.id === loc.dayId) : null;
              if (ent) {
                loadDayVars(ent.day || {}); setDayName(ent.name || "Untitled"); setDayDate(ent.date || todayISO());
                setCurrentDayId(ent.id); setTab(TAB_KEYS.indexOf(loc.tab) !== -1 ? loc.tab : "plan"); setActiveBatch(null);
                setView("editor");
              }
            }
          } catch (e) {}
        } else {
          setDays([newDayEntry("My first run", defaultDay())]);
        }
      } catch (e) { setDays([newDayEntry("Run", defaultDay())]); setLoadErr(true); return; }
      setLoaded(true);
    })();
  }, []);
  // persist shared globals
  useEffect(() => { if (loaded && +starter.mHyd > 0 && +starter.refHyd !== +starter.mHyd) setStarter((s) => ({ ...s, refHyd: +s.mHyd })); }, [loaded, starter.mHyd, starter.refHyd]);
  useEffect(() => { if (!loaded) return; persist(GLOBALS_KEY, { ...globalsRaw.current, coreRecipes, remixes, ingredients, starter, extraStarters, inocCal, tempUnit, pantry, costSettings, equipment, modules, aiOn, orderSheet, customers, recSort, reminders: remCfg, remDone }); persist(CUST_KEY, customers); }, [coreRecipes, remixes, ingredients, starter, extraStarters, inocCal, tempUnit, pantry, costSettings, equipment, modules, aiOn, orderSheet, customers, recSort, remCfg, remDone, loaded]);
  // a hidden module can never be the place the app opens on (a saved location, or a module switched off while open)
  useEffect(() => {
    if (!loaded) return;
    if (homeTab === "pantry" && !modules.pantry) setHomeTab("recipes");
    if (homeTab === "customers" && !modules.orders) setHomeTab("recipes");
    if (["orders", "fold", "bake", "timers", "costs"].indexOf(tab) !== -1 && !modules[tab] && !(tab === "bake" && modules.orders)) setTab("plan");
  }, [loaded, modules, homeTab, tab]);
  // autosave the open day's snapshot
  useEffect(() => {
    if (!loaded || view !== "editor" || !currentDayId) return;
    const snap = { params, slots, maxBatch, ambientTemp, starterTemp, feedMode, feedTime, stagger, offsets, startTime, bakeDateTimes, retard, levBuffer, levBufferPct, levComb, prepStatus, buySnap, doughBuffer, doughBufferPct, rentalHours, rentalRate, soldLoaves, costLock, deduction, doneBatches, foodSafety, mixWaterTemp, calcInputs, helpChats, mixerId, ovenId, overflowId, orders, bakeOutBy, remTimes, weighed, bakeDone };
    setDays((ds) => { const nd = ds.map((d) => (d.id === currentDayId ? { ...d, name: dayName, date: dayDate, updatedAt: Date.now(), day: snap } : d)); persist(DAYS_KEY, nd); return nd; });
  }, [params, slots, maxBatch, ambientTemp, starterTemp, feedMode, feedTime, stagger, offsets, startTime, bakeDateTimes, retard, levBuffer, levBufferPct, levComb, prepStatus, buySnap, doughBuffer, doughBufferPct, rentalHours, rentalRate, soldLoaves, costLock, deduction, doneBatches, foodSafety, mixWaterTemp, calcInputs, helpChats, mixerId, ovenId, overflowId, orders, bakeOutBy, remTimes, weighed, bakeDone, dayName, dayDate, currentDayId, view, loaded]);

  // remember where this device is (only after boot has restored, so we never overwrite the saved spot with defaults)
  useEffect(() => {
    if (!loaded) return;
    try { localStorage.setItem(LASTLOC_KEY, JSON.stringify({ view, dayId: currentDayId, tab, homeTab })); } catch (e) {}
  }, [loaded, view, currentDayId, tab, homeTab]);

  // stay awake: held only while the toggle is on AND you're on a run's Mix or Timers tab; releases when you leave or hide the app
  const [stayAwake, setStayAwake] = useState(false);
  const [wakeMode, setWakeMode] = useState(""); // "" | "lock" | "video" | "none"
  const wakeSentinel = useRef(null), wakeVideo = useRef(null);
  const wantAwake = stayAwake && view === "editor" && (tab === "build" || tab === "timers");
  useEffect(() => {
    if (!wantAwake) return;
    let cancelled = false;
    const startVideo = async () => {
      try {
        if (!wakeVideo.current) wakeVideo.current = makeNoSleepVideo();
        await wakeVideo.current.play();
        if (!cancelled) setWakeMode("video");
        return true;
      } catch (e) { return false; }
    };
    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (wakeSentinel.current && !wakeSentinel.current.released) return; // already holding
      if (!iosStandaloneLegacy() && "wakeLock" in navigator) {
        try {
          const sent = await navigator.wakeLock.request("screen");
          if (cancelled) { try { sent.release(); } catch (e) {} return; }
          wakeSentinel.current = sent; setWakeMode("lock"); return;
        } catch (e) { /* fall through to the video */ }
      }
      if (!(await startVideo()) && !cancelled) setWakeMode("none");
    };
    acquire();
    const onVis = () => { if (document.visibilityState === "visible") acquire(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true; document.removeEventListener("visibilitychange", onVis);
      try { if (wakeSentinel.current) wakeSentinel.current.release(); } catch (e) {}
      wakeSentinel.current = null;
      try { if (wakeVideo.current) wakeVideo.current.pause(); } catch (e) {}
      setWakeMode("");
    };
  }, [wantAwake]);

  const distribute = (s) => { setStagger(s); setOffsets(Array.from({ length: totalBatches }, (_, b) => b * s)); };

  // ---- schedule ------------------------------------------------------------
  const schedule = useMemo(() => offsets.map((base, b) => {
    const ti = plan.list[b] ? plan.list[b].ti : 0;
    const aut = types[ti] && types[ti].autolyse != null ? +types[ti].autolyse : +params.autolyse;
    const st = buildStages({ ...params, autolyse: aut });
    let cur = base;
    const blocks = st.map((stg) => { const bl = { batch: b, name: stg.name, active: stg.active, startOff: cur, endOff: cur + stg.min, min: stg.min }; cur += stg.min; return bl; });
    return { batch: b, base, end: cur, blocks };
  }), [offsets, params, plan, types]);

  const { collisionSet, collisionCount } = useMemo(() => {
    const acts = [];
    schedule.forEach((row) => row.blocks.forEach((bl, i) => { if (bl.active && bl.min > 0) acts.push({ ...bl, key: `${bl.batch}-${i}` }); }));
    const set = new Set();
    for (let i = 0; i < acts.length; i++) for (let j = i + 1; j < acts.length; j++) { const a = acts[i], c = acts[j]; if (a.batch === c.batch) continue; if (a.startOff < c.endOff && c.startOff < a.endOff) { set.add(a.key); set.add(c.key); } }
    return { collisionSet: set, collisionCount: set.size };
  }, [schedule]);

  const autoSpace = useCallback(() => {
    const offs = []; let o = 0;
    stages.forEach((st) => { if (st.active && st.min > 0) offs.push({ s: o, e: o + st.min }); o += st.min; });
    if (offs.length === 0 || totalBatches < 2) return;
    const collides = (stg) => { for (let b = 0; b < totalBatches; b++) for (let c = b + 1; c < totalBatches; c++) { const sB = b * stg, sC = c * stg; for (const x of offs) for (const y of offs) if (sB + x.s < sC + y.e && sC + y.s < sB + x.e) return true; } return false; };
    for (let s = SNAP; s <= cycleMin + SNAP; s += SNAP) if (!collides(s)) { distribute(s); return; }
    distribute(cycleMin);
  }, [stages, totalBatches, cycleMin]); // eslint-disable-line

  const onDown = (e, b) => { if (e.pointerType === "touch") return; e.currentTarget.setPointerCapture(e.pointerId); setHover(null); setDrag({ b, startX: e.clientX, startOff: offsets[b] }); };
  const onMove = (e) => { if (!drag) return; const d = Math.round(((e.clientX - drag.startX) / PX) / SNAP) * SNAP; const no = Math.max(0, drag.startOff + d); setOffsets((o) => o.map((v, i) => (i === drag.b ? no : v))); };
  const onUp = (e) => { if (drag) { try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (x) {} setDrag(null); } };

  const handsOn = useMemo(() => {
    const list = [];
    schedule.forEach((row) => row.blocks.forEach((bl, i) => { if (bl.active && bl.min > 0) list.push({ ...bl, key: `${bl.batch}-${i}`, hit: collisionSet.has(`${bl.batch}-${i}`) }); }));
    return list.sort((a, b) => a.startOff - b.startOff || a.batch - b.batch);
  }, [schedule, collisionSet]);

  const lastEnd = schedule.length ? Math.max(...schedule.map((r) => r.end)) : cycleMin;
  const totalActiveMin = handsOn.reduce((s, x) => s + x.min, 0);

  // ---- prep/report aggregation --------------------------------------------
  const report = useMemo(() => {
    const tot = {}, perTi = {};
    plan.list.forEach((b) => {
      const t = types[b.ti];
      ingLines(t).forEach((l) => {
        if (l.pct <= 0) return;
        const g = (b.weights[l.key] || 0) * scaldBufFor(t, l.key, false); if (!g) return; // the scald buffer is real flour and milk you need on hand
        const cat = (l.key.startsWith("fl_") || l.key === "scf") ? "flour" : (l.key.startsWith("in_") || l.key === "lsg") ? "inc" : "liquid";
        const nm = l.matchName || l.name;
        const key = (nm || "").trim().toLowerCase() + "|" + cat;
        if (!tot[key]) tot[key] = { name: nm, cat, g: 0, key };
        tot[key].g += g;
        const pt = perTi[b.ti] || (perTi[b.ti] = {});
        if (!pt[key]) pt[key] = { name: nm, cat, g: 0, key };
        pt[key].g += g;
      });
    });
    const ingList = Object.values(tot).sort((a, b) => (CAT_ORDER[a.cat] - CAT_ORDER[b.cat]) || b.g - a.g);
    const bann = {};
    types.forEach((t, ti) => { const lv = plan.summaries[ti].loaves; if (lv > 0) { const sh = proofInfo(t.shape).key; bann[sh] = (bann[sh] || 0) + lv; } });
    const vessels = plan.list.map((b, i) => ({ i, name: b.name, dough: b.dough, size: b.size, liters: vesselLiters(b.dough) }));
    const perTiList = {}; Object.keys(perTi).forEach((k) => { perTiList[k] = Object.values(perTi[k]).sort((a, b) => (CAT_ORDER[a.cat] - CAT_ORDER[b.cat]) || b.g - a.g); });
    return { ingList, perTiList, bann, vessels, totalLoaves: plan.list.reduce((a, b) => a + b.size, 0), totalDough: plan.list.reduce((a, b) => a + b.dough, 0) };
  }, [plan, types]);
  // Items the baker marked Buy on Prep, kept with the run so Shop can pool them across runs.
  useEffect(() => {
    const next = report.ingList.filter((x) => prepStatus[x.key] === "buy" && !SHOP_SKIP.test(x.name)).map((x) => ({ key: x.key, name: x.name, cat: x.cat, g: Math.round(x.g) }));
    setBuySnap((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
  }, [report, prepStatus]);

  // ---- levain builds (grouping, timing via water temp) ---------------------
  // Two mixes can only share one levain build when their levain settings are identical.
  const levSigOf = (t) => [+t.levHyd || 80, +t.levInoc || 10, +t.levRefInoc || 10, +t.levBuildHrs || 5, +t.levRefTemp || 24, +t.levWhole || 0, +t.levSugar || 0, (+t.levSugar || 0) > 0 ? normName(levSugarName(t)) : "", seedHydOf(t, starter.refHyd)].join("|");
  const levainPlan = useMemo(() => {
    const raw = [];
    // A mix joins the build of the mix above or below it when both sides say so (neighbours only) and the levain is the same.
    let grp = null; const keyOf = levKeysOf(levComb, plan.list.length), byKey = {};
    plan.list.forEach((b, gi) => {
      const t = types[b.ti]; if (!t) return;
      const base = schedule[gi] ? schedule[gi].base : 0;
      const it = { gi, mixOff: base + ((t.autolyse != null ? +t.autolyse : +params.autolyse) || 0), levW: b.weights["levain"] || 0, lsgW: b.weights["lsg"] || 0 };
      const key = keyOf[gi], first = key ? byKey[key] : null;
      const join = first && levSigOf(types[plan.list[first.items[0].gi].ti]) === levSigOf(t);
      if (join) grp = first; else { grp = { ti: b.ti, names: [], items: [], lastGi: gi }; raw.push(grp); if (key && !byKey[key]) byKey[key] = grp; }
      if (grp.names.indexOf(t.name) === -1) grp.names.push(t.name);
      grp.items.push(it); grp.lastGi = gi;
    });
    raw.forEach((g) => { g.items.sort((a, b) => a.mixOff - b.mixOff); g.name = g.names.join(" + "); });
    const builds = raw.map((bd) => {
      const t = types[bd.ti];
      const refTemp = +t.levRefTemp || 24;
      const baselineMin = (+t.levBuildHrs || 5) * 60;
      const H = +t.levHyd || 80;
      const I = Math.max(0.1, +t.levInoc || 10);          // working inoculation
      const refInoc = Math.max(0.1, +t.levRefInoc || 10);  // inoculation the baseline was calibrated at
      const whole = Math.max(0, +t.levWhole || 0);         // % whole grain in the levain flour
      const refH = seedHydOf(t, starter.refHyd);          // the hydration the starter is kept at is the reference for timing
      // inoculation: less seed than calibration → longer natural rise (each halving adds inocDoubleHrs)
      const inocAdd = inocDoubleHrs * 60 * Math.log2(refInoc / I);
      // hydration: stiffer than ref → slower. hydDoubleHrs = +hrs per halving of hydration below ref
      const hydAdd = hydResp.hrs * 60 * Math.log2(Math.max(1, refH) / Math.max(1, H));
      // flour: whole grain accelerates. wholeResp.hrs = -hrs per +25% whole grain in levain flour
      const wholeAdd = -wholeResp.hrs * 60 * (whole / 25);
      const baseAdjMin = Math.max(30, baselineMin + inocAdd + hydAdd + wholeAdd);
      return { ...bd, refTemp, baselineMin, baseAdjMin, targetPeak: bd.items[0].mixOff, H, I, refInoc, whole, inocAdd, hydAdd, wholeAdd };
    });
    // auto feed = earliest the schedule demands (earliest build hits ref temp at its inoculation)
    let autoFeed = null;
    builds.forEach((bd) => { const f = bd.targetPeak - bd.baseAdjMin; if (autoFeed === null || f < autoFeed) autoFeed = f; });
    if (autoFeed === null) autoFeed = 0;
    const earliestTarget = builds.length ? Math.min(...builds.map((b) => b.targetPeak)) : 0;
    // manual feed = a clock time the user chooses; resolve to the latest occurrence before the first peak
    let feedOff = autoFeed;
    if (feedMode === "manual") {
      const earliestPeakAbs = startMin + earliestTarget;
      let feedAbs = parseTime(feedTime);
      while (feedAbs >= earliestPeakAbs) feedAbs -= 1440; // roll back to the night before if needed
      feedOff = feedAbs - startMin;
    }
    const out = builds.map((bd) => {
      const key = bd.items[0].gi;
      const retarded = !!retard[key];
      const desired = Math.max(1, bd.targetPeak - feedOff);
      // retarded: build at normal ref temp so it peaks naturally, then hold cold until mix
      const peakOff = retarded ? feedOff + bd.baseAdjMin : bd.targetPeak;
      const Tlev = retarded ? bd.refTemp : bd.refTemp - 10 * (Math.log(desired / bd.baseAdjMin) / Math.log(q10));
      const retardHold = retarded ? Math.max(0, bd.targetPeak - peakOff) : 0;
      const retardLate = retarded && (peakOff > bd.targetPeak);
      const buffered = !!levBuffer[key];
      const rawBuf = levBufferPct[key];
      const bufPct = buffered ? ((rawBuf === undefined || rawBuf === null || rawBuf === "") ? 2 : (Number(rawBuf) || 0)) : 0;
      const M = bd.items.reduce((a, x) => a + x.levW, 0) * (1 + bufPct / 100);
      const seedHyd = seedHydOf(types[bd.ti], starter.refHyd);
      const sp = levainSplit(M, bd.H, bd.I, seedHyd);
      const flourL = sp.f, waterL = sp.w, seedL = sp.seed;
      const sugarL = bd.items.reduce((a, x) => a + (x.lsgW || 0), 0) * (1 + bufPct / 100);
      const sugarName = sugarL > 0 ? levSugarName(types[bd.ti]) : "";
      const mTot = flourL + waterL + seedL;
      const Twater = waterL > 0 ? (Tlev * mTot - flourL * ambientTemp - seedL * starterTemp) / waterL : Tlev;
      const holdMin = bd.items[bd.items.length - 1].mixOff - bd.targetPeak;
      return { ...bd, key, retarded, buffered, bufPct, retardHold, retardLate, peakOff, desired, Tlev, M, flourL, waterL, seedL, seedHyd, seedFlourL: sp.seedFlour, finishHyd: sp.hyd, wetSeed: sp.wet, sugarL, sugarName, Twater, holdMin };
    });
    return { feedOff, autoFeed, builds: out };
  }, [plan, types, schedule, params.autolyse, ambientTemp, starterTemp, feedMode, feedTime, startMin, inocDoubleHrs, hydResp, wholeResp, q10, starter.refHyd, retard, levBuffer, levBufferPct, levComb]);
  // The Plan card's levain buffer is a per-recipe remote for the same per-build setting the Levain tab uses (one build can serve several batches, and one recipe can have several builds).
  const levBuildsFor = (ti) => (levainPlan.builds || []).filter((bd) => bd.items.some((x) => plan.list[x.gi] && plan.list[x.gi].ti === ti));
  const setLevBufferFor = (ti, on) => setLevBuffer((r) => { const n = { ...r }; levBuildsFor(ti).forEach((bd) => { n[bd.key] = on; }); return n; });
  const setLevBufferPctFor = (ti, v) => setLevBufferPct((r) => { const n = { ...r }; levBuildsFor(ti).forEach((bd) => { n[bd.key] = v; }); return n; });

  // scalds to make ahead, totalled across every batch of the run
  const scaldPrep = useMemo(() => {
    const out = [];
    types.forEach((t, ti) => {
      const sc = scaldInfo(t); if (!sc.on) return;
      let fl = 0, lq = 0; const exg = {};
      plan.list.forEach((b) => { if (b.ti === ti) { fl += b.weights.scf || 0; lq += ((sc.isWater ? b.weights.scw : b.weights.scl) || 0) + (b.weights.scx || 0); sc.extras.forEach((x) => { exg[x.id] = (exg[x.id] || 0) + (b.weights["in_" + x.id] || 0); }); } });
      const k = scaldBufFactor(t), ex = sc.extras.map((x) => ({ name: x.name, g: (exg[x.id] || 0) * k })).filter((x) => x.g > 0), exTot = ex.reduce((a, x) => a + x.g, 0) / k;
      if (fl > 0 || exTot > 0) out.push({ ti, name: t.name, flourOn: sc.flourOn, flourName: sc.flourName, fl: fl * k, ex, liquidName: sc.liquidName, lq: lq * k, method: sc.method, k, dough: fl + lq + exTot, on: !!t.scaldBuf, pct: t.scaldBufPct, pctFlour: +t.scaldPct || 0 });
    });
    return out;
  }, [plan, types]);

  // ---- costs + stock (Pantry) ----
  const effRate = rentalRate != null ? rentalRate : (costSettings.rentalRate || 0);
  const runCosts = useMemo(() => computeRunCosts({ plan, types, builds: levainPlan.builds, pantry, settings: costSettings, refHyd: starter.refHyd, rentalHours, rentalRate: effRate, sold: soldLoaves }), [plan, types, levainPlan, pantry, costSettings, starter.refHyd, rentalHours, effRate, soldLoaves]);
  // once a run has been deducted, the counts already net it out; show the check as it stood BEFORE the deduction
  const pantryForCheck = useMemo(() => deduction ? pantry.map((it) => { const ln = deduction.lines.find((l) => l.id === it.id); return ln ? { ...it, onHandBase: (it.onHandBase || 0) + ln.qty } : it; }) : pantry, [pantry, deduction]);
  const stockRows = useMemo(() => stockCheck(costLock ? costLock.result.demand : runCosts.demand, pantryForCheck, dayDate, todayISO()), [runCosts, costLock, pantryForCheck, dayDate]);

  // ---- orders: tally into the run, and the oven schedule worked out from delivery order ----
  const orderSched = useMemo(() => buildOrderSchedule({ orders, slots, types, oven, overflow: ovf, params, bakeOutBy }), [orders, slots, types, oven, ovf, params, bakeOutBy]);
  // reminders: times the engine needs from the open run, saved with it so every run's reminders can be worked out
  useEffect(() => {
    if (!loaded || view !== "editor") return;
    const feed = levainPlan && isFinite(levainPlan.feedOff) && levainPlan.builds && levainPlan.builds.length ? startMin + levainPlan.feedOff : null;
    const ovens = {}; ((orderSched && orderSched.days) || []).forEach((x) => { if (x.ovenOn != null && isFinite(x.ovenOn)) ovens[x.day] = Math.round(x.ovenOn); });
    const nt = { feedAbs: feed == null ? null : Math.round(feed), ovens };
    setRemTimes((cur) => (JSON.stringify(cur) === JSON.stringify(nt) ? cur : nt));
  }, [loaded, view, levainPlan, orderSched, startMin]);
  useEffect(() => { const t = setInterval(() => setNowTick(Date.now()), 30000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!loaded) return; let on = true;
    const read = async () => { let v = {}; try { const r = typeof window !== "undefined" && window.storage ? await window.storage.get(FS2_KEY) : null; if (r && r.value) v = JSON.parse(r.value) || {}; } catch (e) {} if (on) setFsLog(v && typeof v === "object" ? v : {}); };
    read(); const onEv = () => read(); window.addEventListener("bakelab-fs", onEv); const t = setInterval(read, 60000);
    return () => { on = false; window.removeEventListener("bakelab-fs", onEv); clearInterval(t); };
  }, [loaded]);
  const remRules = useMemo(() => mergeRemRules(remCfg.saved), [remCfg.saved]);
  const remAll = useMemo(() => (!loaded || !remCfg.on || fsLog == null ? [] : buildReminders({ days, rules: remRules, remDone, fsDone: (dt, g) => { try { return fsHasReading((fsLog || {})[dt], g); } catch (e) { return false; } }, now: nowTick })), [loaded, remCfg.on, days, remRules, remDone, fsLog, nowTick]);
  const remDue = useMemo(() => remAll.filter((r) => !r.done && r.due <= nowTick && nowTick - r.due <= REM_WINDOW), [remAll, nowTick]);
  const remSoon = useMemo(() => remAll.filter((r) => !r.done && r.due > nowTick && r.due - nowTick <= REM_AHEAD), [remAll, nowTick]);
  const remTabCount = (k) => remDue.filter((r) => r.runId === currentDayId && r.tab === k).length;
  const toggleRem = (key) => setRemDone((m) => { const n = { ...m }; if (n[key]) delete n[key]; else n[key] = Date.now(); const cut = Date.now() - 30 * 86400000; Object.keys(n).forEach((k) => { if (n[k] < cut) delete n[k]; }); return n; });
  const openRem = (r) => { if (!r.runId || !days.some((d) => d.id === r.runId)) return; openDay(r.runId); if (r.tab) setTab(r.tab); };
  const askNotif = async () => { try { if (typeof Notification === "undefined") return; const p = Notification.permission === "granted" ? "granted" : await Notification.requestPermission(); setRemCfg((c) => ({ ...c, notify: p === "granted" })); } catch (e) {} };
  useEffect(() => {
    if (!loaded || !remCfg.on || !remCfg.notify || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    let seen = {}; try { seen = JSON.parse(localStorage.getItem("bakelab-rem-seen") || "{}") || {}; } catch (e) {}
    let changed = false;
    remDue.forEach((r) => { if (seen[r.key]) return; seen[r.key] = nowTick; changed = true; if (nowTick - r.due < 6 * 3600000) { try { new Notification(r.title, { body: (r.runName ? r.runName + " · " : "") + "due " + remWhen(r.due, nowTick), tag: r.key }); } catch (e) {} } });
    if (changed) { const cut = nowTick - 7 * 86400000; Object.keys(seen).forEach((k) => { if (seen[k] < cut) delete seen[k]; }); try { localStorage.setItem("bakelab-rem-seen", JSON.stringify(seen)); } catch (e) {} }
  }, [loaded, remCfg.on, remCfg.notify, remDue, nowTick]);
  useEffect(() => { if (!loaded || view !== "editor") return; setSlots((ss) => syncSessionsFromOrders(ss, orders)); }, [loaded, view, orders, slots]);
  const commitOrders = (fn) => {
    const next = typeof fn === "function" ? fn(orders) : fn, was = orderTally(orders), now = orderTally(next);
    setOrders(next);
    setSlots((ss) => syncSessionsFromOrders(ss.map((sl, i) => { const k = slotKeyOf(sl, i); if (k in now) return sl.loaves === now[k] ? sl : { ...sl, loaves: now[k] }; if (k in was) return sl.loaves === 0 ? sl : { ...sl, loaves: 0 }; return sl; }), next));
  };
  // ---- fetch the week's orders from the published sheet (button only) ----
  const fetchOrderSheet = async () => {
    const url = normSheetUrl(orderSheet.url); if (!url) return;
    setOrdFetch({ busy: true, err: "", prev: null });
    try {
      let text = null, lastErr = "";
      try { const r = await fetch(url, { cache: "no-store" }); if (!r.ok) throw new Error("Google answered " + r.status); text = await r.text(); }
      catch (e1) { lastErr = String((e1 && e1.message) || e1); try { const r2 = await fetch("/api/sheet-csv?url=" + encodeURIComponent(url)); if (!r2.ok) throw new Error("relay " + r2.status); text = await r2.text(); } catch (e2) { throw new Error("Could not read the sheet (" + lastErr + "). Check the link is published to the web as CSV."); } }
      if (/^\s*</.test(text)) throw new Error("That link gives a web page, not CSV. In Google Sheets use File > Share > Publish to web, choose the orders tab and CSV.");
      const parsed = parseWholesaleSheet(text);
      if (!parsed.ok) throw new Error("I could not find a store column and day + bread columns (like \u201cSat Country Blonde\u201d) in that sheet.");
      if (!parsed.lines.length) throw new Error("The sheet has no orders in it yet.");
      const breadsNow = slots.map((sl, i) => ({ key: slotKeyOf(sl, i), name: (types[i] && types[i].name) || "Bread" }));
      const map = {}; parsed.labels.forEach((lab) => { const hit = matchBread(lab, breadsNow); const remembered = orderSheet.rot[lab]; map[lab] = hit ? hit.key : (breadsNow.some((b) => b.key === remembered) ? remembered : ""); });
      const stores = {}; parsed.stores.forEach((st) => { const sv = orderSheet.stores[st] || {}, cu = findCust(customers, st), times = { ...(sv.times || {}) }; parsed.lines.filter((l) => l.store === st).forEach((l) => { if (!times[l.day] && cu) times[l.day] = custTime(cu, dateForDay(l.day, dayDate)); }); stores[st] = { name: cu ? cu.name : (sv.name || st), times }; });
      setOrdFetch({ busy: false, err: "", prev: { parsed, map, stores } });
    } catch (e) { setOrdFetch({ busy: false, err: String((e && e.message) || e), prev: null }); }
  };
  const importOrderSheet = () => {
    const pv = ordFetch.prev; if (!pv) return;
    const made = pv.parsed.lines.filter((l) => pv.map[l.label]).map((l) => { const st = pv.stores[l.store] || { name: l.store, times: {} }; return { id: uid(), customer: (st.name || l.store).trim(), bread: pv.map[l.label], qty: l.qty, day: dateForDay(l.day, dayDate), time: (st.times && st.times[l.day]) || "", src: "sheet" }; });
    commitOrders((os) => [...os.filter((o) => o.src !== "sheet"), ...made]);
    setOrderSheet((c) => ({ ...c, stores: { ...c.stores, ...pv.stores }, rot: { ...c.rot, ...Object.fromEntries(Object.entries(pv.map).filter(([lab, k]) => k && !matchBread(lab, slots.map((sl, i) => ({ key: slotKeyOf(sl, i), name: (types[i] && types[i].name) || "Bread" })))) ) } }));
    setOrdFetch({ busy: false, err: "", prev: null });
  };
  // ---- bake schedule: groups per-recipe sessions by date, one oven sequential ----
  const bakePlan = useMemo(() => {
    const flatCap = Math.max(1, Math.floor(+params.ovenCap || 1));
    // loaves of one pan type per load: from the selected oven (a blank Pullman number falls back to the boule number), else the flat "loaves per load"
    const capFor = (shape) => { if (oven) { const c = ovenShapeCap(oven, shape) || ovenShapeCap(oven, "round"); if (c > 0) return c; } return flatCap; };
    const cap = flatCap;
    const preheat = oven ? Math.max(0, +oven.preheatMin || 0) : Math.max(0, +params.preheatMin || 0);
    const recover = oven ? Math.max(0, +oven.recoverMin || 0) : Math.max(0, +params.recoverMin || 0);
    // collect per-date recipe entries
    const dateMap = {};
    slots.forEach((slot, ti) => {
      const t = types[ti];
      (slot.sessions || []).forEach((sess, si) => {
        const loaves = sessionLoaves(slot, si);
        if (loaves <= 0) return;
        const date = sess.date || todayISO();
        if (!dateMap[date]) dateMap[date] = [];
        dateMap[date].push({ ti, name: t.name, shape: t.shape, loaves, bakeOrder: t.bakeOrder || ti + 1, bakeMin: Math.max(1, +t.bakeMin || 45), steamMin: Math.min(Math.max(1, +t.bakeMin || 45), Math.max(0, +t.steamMin || 0)), temp: +t.bakeTemp || 245 });
      });
    });
    const scheduleDate = (date, items) => {
      items.sort((a, b) => (a.bakeOrder - b.bakeOrder) || (a.ti - b.ti));
      // pool loaves that bake identically (temp / time / steam), then pack into loads up to capacity
      const groups = {};
      items.forEach((it) => {
        const k = Math.round(it.temp) + "|" + it.bakeMin + "|" + it.steamMin;
        if (!groups[k]) groups[k] = { order: it.bakeOrder, bakeMin: it.bakeMin, steamMin: it.steamMin, temp: it.temp, items: [] };
        groups[k].order = Math.min(groups[k].order, it.bakeOrder);
        groups[k].items.push(it);
      });
      const loads = [];
      Object.values(groups).sort((a, b) => a.order - b.order).forEach((g) => {
        const queue = g.items.map((it) => ({ ti: it.ti, name: it.name, left: it.loaves, c: capFor(it.shape) })).filter((q) => q.left > 0);
        let qi = 0;
        while (qi < queue.length) {
          // a load is full when the shares add to 1: each loaf takes 1/c of the oven, c being what the oven holds of THAT pan type
          const parts = []; let room = 1;
          while (qi < queue.length) {
            const q = queue[qi]; const fit = Math.floor(room * q.c + 1e-9);
            if (fit <= 0) break;
            const take = Math.min(fit, q.left);
            parts.push({ ti: q.ti, name: q.name, n: take }); q.left -= take; room -= take / q.c;
            if (q.left === 0) qi++;
          }
          if (!parts.length) break;
          const label = parts.length === 1 ? parts[0].name : parts.map((p) => p.n + " " + p.name).join(" · ");
          loads.push({ parts, label, n: parts.reduce((a, p) => a + p.n, 0), fill: Math.min(1, Math.max(0, 1 - room)), bakeMin: g.bakeMin, steamMin: g.steamMin, temp: g.temp });
        }
      });
      const ovl = splitOverflow(loads, overflowCap(ovf), (ti) => types[ti] && types[ti].shape);
      ovl.forEach((l, i) => { l.i = i; });
      let cur = preheat;
      const sched = loads.map((ld, i) => { const startOff = cur, ventOff = cur + ld.steamMin, endOff = cur + ld.bakeMin; cur = endOff + recover; return { ...ld, i, startOff, ventOff, endOff }; });
      const lastOut = sched.length ? sched[sched.length - 1].endOff : preheat;
      return { date, items, sched, overflow: ovl, firstIn: preheat, lastOut, totalLoaves: loads.reduce((a, l) => a + l.n, 0) + ovl.reduce((a, l) => a + l.n, 0), loadCount: sched.length };
    };
    const dateSchedules = Object.entries(dateMap).sort(([a], [b]) => a.localeCompare(b)).map(([date, items]) => scheduleDate(date, items));
    const pool = types.map((t, ti) => {
      const shaped = (plan.summaries[ti] && plan.summaries[ti].loaves) || 0;
      const allocated = (slots[ti].sessions || []).reduce((a, _, si) => a + sessionLoaves(slots[ti], si), 0);
      return { ti, name: t.name, shaped, allocated, remaining: shaped - allocated };
    }).filter((p) => p.shaped > 0 || p.allocated > 0);
    const notes = [];
    if (oven) {
      const seen = {};
      Object.values(dateMap).forEach((its) => its.forEach((it) => {
        const k = ovenKey(it.shape);
        if (seen[k] || ovenShapeCap(oven, it.shape) > 0) return;
        seen[k] = 1;
        const used = capFor(it.shape);
        notes.push(k === "boule" ? oven.name + " has no boule number set; loads use " + used + " per load." : proofInfo(it.shape).label + ": no number set for " + oven.name + ", so loads use its boule number (" + used + ").");
      }));
    }
    return { cap, preheat, recover, dateSchedules, pool, notes };
  }, [types, plan, slots, oven, ovf, params.ovenCap, params.preheatMin, params.recoverMin]);

  // temperature unit display/input conversion (math stays in Celsius)
  const cToU = (c) => (tempUnit === "F" ? c * 9 / 5 + 32 : c);
  const uToC = (v) => (tempUnit === "F" ? (v - 32) * 5 / 9 : v);
  const showTemp = (c) => (Math.round(cToU(c) * 10) / 10) + "°" + tempUnit;

  // ---- live now/next -------------------------------------------------------
  const live = useMemo(() => {
    const nowOff = nowMin - startMin;
    const steps = handsOn.filter((h) => h.name !== "Mix");
    const upcoming = steps.filter((s) => s.startOff + Math.max(s.min, 1) > nowOff).sort((a, b) => a.startOff - b.startOff);
    const batchStatus = schedule.map((row, b) => {
      const info = plan.list[b];
      let stage = null;
      for (const bl of row.blocks) { if (nowOff >= bl.startOff && nowOff < bl.endOff) { stage = bl; break; } }
      let state, label, sub = "";
      if (nowOff < row.base) { state = "idle"; label = "Not started"; sub = "autolyse " + fmtClock(startMin + row.base); }
      else if (nowOff >= row.end) { state = "done"; label = "Shaped ✓"; }
      else if (stage && stage.active) { state = "attn"; label = stage.name + " — now"; }
      else { const next = row.blocks.find((x) => x.active && x.startOff >= nowOff); state = "rest"; label = stage ? stage.name : "—"; sub = next ? "next: " + next.name + " " + fmtClock(startMin + next.startOff) : ""; }
      return { b, name: info ? info.name : "", state, label, sub };
    });
    return { nowOff, hero: upcoming[0] || null, then: upcoming.slice(1, 6), batchStatus };
  }, [nowMin, startMin, handsOn, schedule, plan]);

  const completeAndNext = (i) => {
    const done = doneBatches.includes(i) ? doneBatches : [...doneBatches, i];
    setDoneBatches(done);
    const n = plan.list.length; let next = null;
    for (let k = 1; k <= n; k++) { const j = (i + k) % n; if (!done.includes(j)) { next = j; break; } }
    setActiveBatch(next);
  };
  const anchorNow = () => { const d = new Date(); setStartTime(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`); };

  // ---- live Gantt auto-follow ---------------------------------------------
  const liveRef = useRef(null);
  const progScroll = useRef(false);
  const [follow, setFollow] = useState(true);
  const [liveFull, setLiveFull] = useState(false);
  const [mixed, setMixed] = useState(false);
  const [recal, setRecal] = useState(false);
  const liveDragRef = useRef(null);
  const [vh, setVh] = useState(() => (typeof window !== "undefined" ? window.innerHeight : 800));
  const centerNow = useCallback(() => {
    const el = liveRef.current; if (!el) return;
    const x = Math.max(0, LIVE_LABEL + (nowMin - startMin) * LIVE_PX - el.clientWidth / 3);
    progScroll.current = true;
    el.scrollTo({ left: x });
    setTimeout(() => { progScroll.current = false; }, 140);
  }, [nowMin, startMin]);
  useEffect(() => { if (tab === "fold" && follow) centerNow(); }, [tab, follow, nowMin, centerNow]);
  useEffect(() => {
    if (!liveFull) return;
    const onR = () => setVh(window.innerHeight);
    setVh(window.innerHeight);
    window.addEventListener("resize", onR);
    const prev = document.body.style.overflow; document.body.style.overflow = "hidden";
    const id = setTimeout(() => { if (follow) centerNow(); }, 80);
    return () => { window.removeEventListener("resize", onR); document.body.style.overflow = prev; clearTimeout(id); };
  }, [liveFull]); // eslint-disable-line
  const onLiveScroll = () => { if (progScroll.current) return; if (follow) setFollow(false); };
  // ---- bake Gantt scroll refs (one per date) + center-on-now -----------------
  const bakeRefs = useRef({});
  const centerBake = useCallback((date, bs) => {
    const el = bakeRefs.current[date]; if (!el) return;
    const x = Math.max(0, LIVE_LABEL + (nowMin - bs) * LIVE_PX - el.clientWidth / 3);
    el.scrollTo({ left: x, behavior: "smooth" });
  }, [nowMin]);
  useEffect(() => {
    if (tab !== "bake") return;
    const id = setTimeout(() => { (bakePlan.dateSchedules || []).forEach((ds) => centerBake(ds.date, parseTime(bakeDateTimes[ds.date] || "08:00"))); }, 60);
    return () => clearTimeout(id);
  }, [tab]); // eslint-disable-line
  const liveDown = (e, b) => { if (!recal) return; e.currentTarget.setPointerCapture(e.pointerId); setFollow(false); liveDragRef.current = { b, startX: e.clientX, startOff: offsets[b] }; };
  const liveMove = (e) => { const d = liveDragRef.current; if (!d) return; const dm = Math.round(((e.clientX - d.startX) / LIVE_PX) / SNAP) * SNAP; const no = Math.max(0, d.startOff + dm); setOffsets((o) => o.map((v, i) => (i === d.b ? no : v))); };
  const liveUp = (e) => { if (liveDragRef.current) { try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (x) {} liveDragRef.current = null; } };
  const span = Math.max(lastEnd, 60);
  const tickStep = span > 480 ? 60 : 30;
  const axisTicks = []; for (let t = 0; t <= span + tickStep; t += tickStep) axisTicks.push(t);

  // ---- mutators ------------------------------------------------------------
  const setP = (k, v) => setParams((p) => ({ ...p, [k]: Math.max(0, Number(v) || 0) }));
  const patchSlot = (ti, fn) => setSlots((ss) => ss.map((s, i) => (i === ti ? fn(s) : s)));
  const normalizeOrders = (ss) => {
    const byMix = [...ss.keys()].sort((a, b) => ((ss[a].mixOrder || 99) - (ss[b].mixOrder || 99)) || (a - b));
    const byBake = [...ss.keys()].sort((a, b) => ((ss[a].bakeOrder || 99) - (ss[b].bakeOrder || 99)) || (a - b));
    const mr = {}, br = {}; byMix.forEach((idx, r) => { mr[idx] = r + 1; }); byBake.forEach((idx, r) => { br[idx] = r + 1; });
    return ss.map((s, i) => ({ ...s, mixOrder: mr[i], bakeOrder: br[i] }));
  };
  // setting one card's order swaps with whoever currently holds that slot — keeps a clean 1..N permutation
  const setMixOrder = (ti, v) => setSlots((ss) => { const cur = ss[ti].mixOrder; return ss.map((s, i) => (i === ti ? { ...s, mixOrder: v } : (s.mixOrder === v ? { ...s, mixOrder: cur } : s))); });
  const setBakeOrder = (ti, v) => setSlots((ss) => { const cur = ss[ti].bakeOrder; return ss.map((s, i) => (i === ti ? { ...s, bakeOrder: v } : (s.bakeOrder === v ? { ...s, bakeOrder: cur } : s))); });
  const addSlot = () => setSlots((ss) => normalizeOrders([...ss, { loaves: 50, mixOrder: ss.length + 1, bakeOrder: ss.length + 1, draft: blankRecipe(), sessions: [{ id: uid(), date: addDaysISO(dayDate || todayISO(), 1), loaves: 0 }] }]));
  const removeSlot = (ti) => {
    // an id-less slot is keyed by its position ("slot1"), so its orders would be inherited by whatever recipe lands in that position next: drop them with it
    const k = slots[ti] ? slotKeyOf(slots[ti], ti) : null;
    if (k && /^slot\d+$/.test(k)) setOrders((os) => os.filter((o) => o.bread !== k));
    setSlots((ss) => normalizeOrders(ss.filter((_, i) => i !== ti)));
  };
  const patchDraft = (ti, fn) => patchSlot(ti, (s) => ({ ...s, draft: fn(s.draft) }));
  const renameDraft = (ti, name) => patchDraft(ti, (d) => ({ ...d, name }));
  const renameDay = (id, name) => { if (id === currentDayId) setDayName(name); setDays((ds) => { const nd = ds.map((d) => (d.id === id ? { ...d, name, updatedAt: Date.now() } : d)); persist(DAYS_KEY, nd); return nd; }); };
  const renameRecipe = (id, remix, name) => { (remix ? setRemixes : setCoreRecipes)((rs) => rs.map((r) => (r.id === id ? { ...r, name } : r))); if (editingRecipeId === id) setEditingDraft((d) => (d ? { ...d, name } : d)); };
  const setLoaves = (ti, v) => patchSlot(ti, (s) => ({ ...s, loaves: Math.max(0, Math.floor(Number(v) || 0)) }));
  const setDraft = (ti, patch) => patchDraft(ti, (d) => ({ ...d, ...patch }));
  const setFixed = (ti, k, v) => patchDraft(ti, (d) => ({ ...d, [k]: Math.max(0, Number(v) || 0) }));
  const setFlourName = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, flours: d.flours.map((f, j) => (j === idx ? { ...f, name: v } : f)) }));
  const setFlourPct = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, flours: d.flours.map((f, j) => (j === idx ? { ...f, pct: Math.max(0, Number(v) || 0) } : f)) }));
  const addFlour = (ti) => patchDraft(ti, (d) => ({ ...d, flours: [...d.flours, mk("Flour " + (d.flours.length + 1), 0)] }));
  const removeFlour = (ti, idx) => patchDraft(ti, (d) => ({ ...d, flours: d.flours.filter((_, j) => j !== idx) }));
  const setIncName = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, inclusions: d.inclusions.map((f, j) => (j === idx ? { ...f, name: v } : f)) }));
  const setIncWhen = (ti, idx, v) => patchDraft(ti, (d) => applyIncWhen(d, idx, v));
  const setIncScaldLiq = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, inclusions: d.inclusions.map((f, j) => (j === idx ? { ...f, scaldLiq: v === "" ? "" : Math.max(0, Number(v) || 0) } : f)) }));
  const setIncWater = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, inclusions: d.inclusions.map((f, j) => (j === idx ? { ...f, waterPct: v === "" ? "" : Math.max(0, Math.min(100, Number(v) || 0)) } : f)) }));
  const setIncPct = (ti, idx, v) => patchDraft(ti, (d) => ({ ...d, inclusions: d.inclusions.map((f, j) => (j === idx ? { ...f, pct: Math.max(0, Number(v) || 0) } : f)) }));
  const addInc = (ti) => patchDraft(ti, (d) => ({ ...d, inclusions: [...d.inclusions, mk("Inclusion " + (d.inclusions.length + 1), 0)] }));
  const removeInc = (ti, idx) => patchDraft(ti, (d) => ({ ...d, inclusions: d.inclusions.filter((_, j) => j !== idx) }));
  const setLiq = (ti, idx, patch) => patchDraft(ti, (d) => ({ ...d, liquids: (d.liquids || []).map((l, j) => (j === idx ? { ...l, ...patch } : l)) }));
  const addLiq = (ti) => patchDraft(ti, (d) => ({ ...d, liquids: [...(d.liquids || []), mkL("Milk", 0, 88)] }));
  const removeLiq = (ti, idx) => patchDraft(ti, (d) => ({ ...d, liquids: (d.liquids || []).filter((_, j) => j !== idx) }));

  // ---- recipe library ------------------------------------------------------
  // A library recipe changed: every open run that still uses the old version of it (not just the one on screen) picks up the new one.
  const pushCoreToDays = (r, oldCore) => { if (!oldCore) return; setDays((ds) => { let any = false; const nd = ds.map((d) => { if (d.complete || !d.day || !Array.isArray(d.day.slots)) return d; let ch = false; const sl = d.day.slots.map((x) => { if (x.coreRecipeId === r.id && x.draft && sameFormula(x.draft, oldCore)) { ch = true; return { ...x, draft: cloneRecipe(r) }; } return x; }); if (ch) any = true; return ch ? { ...d, day: { ...d.day, slots: sl } } : d; }); if (!any) return ds; persist(DAYS_KEY, nd); return nd; }); };
  const loadCoreRecipe = (ti, id) => { const r = coreRecipes.find((x) => x.id === id); if (r) patchSlot(ti, (s) => ({ ...s, coreRecipeId: id, draft: cloneRecipe(r) })); };
  const updateCoreFromSlot = (ti) => {
    const slot = slots[ti]; if (!slot || !slot.coreRecipeId) return;
    const oldCore = coreRecipes.find((x) => x.id === slot.coreRecipeId);
    const norm = cloneRecipe(slot.draft); norm.flours = norm.flours.map((f, i) => (i === 0 ? { ...f, pct: mainPct(slot.draft) } : f));
    const r = { ...norm, id: slot.coreRecipeId };
    setCoreRecipes((rs) => rs.map((x) => x.id === r.id ? stampCore(x, r, "saved") : x));
    if (oldCore) { setSlots((ss) => ss.map((sl) => (sl.coreRecipeId === r.id && sameFormula(sl.draft, oldCore)) ? { ...sl, draft: cloneRecipe(r) } : sl)); pushCoreToDays(r, oldCore); }
  };
  const saveSlotAsRemix = (ti) => { remixRecipe(ti); patchSlot(ti, (sl) => ({ ...sl, coreRecipeId: "" })); };
  const goPantry = () => { setHomeTab("pantry"); setView("home"); if (typeof window !== "undefined") window.scrollTo({ top: 0 }); };
  const lockCosts = () => setCostLock({ at: Date.now(), result: runCosts });
  const unlockCosts = () => setCostLock(null);
  const deductRun = () => {
    if (deduction) return;
    const demand = costLock ? costLock.result.demand : runCosts.demand;
    const lines = [];
    pantry.forEach((it) => { const q = demand[it.id] || 0; if (q > 0) lines.push({ id: it.id, qty: Math.min(q, it.onHandBase || 0) }); });
    setPantry((ps) => ps.map((it) => { const ln = lines.find((l) => l.id === it.id); return ln ? { ...it, onHandBase: Math.max(0, (it.onHandBase || 0) - ln.qty) } : it; }));
    setDeduction({ at: Date.now(), lines });
  };
  const undoDeduction = () => {
    if (!deduction) return;
    setPantry((ps) => ps.map((it) => { const ln = deduction.lines.find((l) => l.id === it.id); return ln ? { ...it, onHandBase: (it.onHandBase || 0) + ln.qty } : it; }));
    setDeduction(null);
  };
  const addMissingToPantry = (names) => setPantry((ps) => [...ps, ...names.filter((n) => !pantryFind(ps, n)).map((n) => blankPantryItem(n))]);
  const setRecipeNotes = (ti, v) => {
    patchDraft(ti, (d) => ({ ...d, notes: v }));
    const cid = slots[ti] && slots[ti].coreRecipeId;
    if (cid) setCoreRecipes((rs) => rs.map((x) => x.id === cid ? { ...x, notes: v } : x));
  };
  const runAnalysis = async (r) => {
    const id = r.id, runSlot = openRuns.flatMap((d) => (d.day && d.day.slots) || []).find((sl) => sl.coreRecipeId === id), loaves = Math.max(1, +(runSlot && runSlot.loaves) || 24), W = +r.loafWeight || 0, ovenC = oven ? (ovenShapeCap(oven, r.shape) || ovenShapeCap(oven, "round")) : 0, cap = ovenC || (+params.ovenCap || 15);
    const lnR = ingLines(r), pSR = lnR.reduce((a, l) => a + l.pct, 0), fplR = (pSR > 0 && W > 0) ? (W / pSR) * grossFlourUnits(r, starter.refHyd) : 0, byFlourR = mixerFlourCapG > 0 && fplR > 0;
    setAiState((st) => ({ ...st, [id]: { loading: true } }));
    try {
      const payload = {
        recipe: {
          name: r.name, loafWeightG: r.loafWeight, proofingContainer: proofInfo(r.shape).label,
          flours: r.flours.map((fl, i) => ({ name: fl.name, pct: i === 0 ? mainPct(r) : (+fl.pct || 0) })),
          waterPct: +r.water || 0,
          scald: (() => { const sc = scaldInfo(r); return sc.on ? { flour: sc.flourOn ? sc.flourName : null, pctOfTotalFlour: sc.flourOn ? Math.round(sc.sf * 10) / 10 : 0, liquid: sc.liquidName, liquidPctOfFlour: Math.round(sc.S * 10) / 10, method: sc.method } : null; })(),
          liquids: (r.liquids || []).map((l) => ({ name: l.name, pct: +l.pct || 0, waterFactorPct: +l.factor || 100, ...(isScaldLiquid(r, l) ? { addedAt: "scald" } : cleanWhen(l.when) ? { addedAt: cleanWhen(l.when) } : {}) })),
          saltPct: +r.salt || 0, levainPct: +r.levain || 0, levainHydrationPct: +r.levHyd || 80, levainSeedHydrationPct: seedHydOf(r, starter.refHyd), inoculationPct: +r.levInoc || 10,
          levainBuildHrs: +r.levBuildHrs || 5, ...((+r.levSugar || 0) > 0 ? { levainSugarPctOfLevainFlour: +r.levSugar, levainSugarName: levSugarName(r) } : {}), levainRefTempC: +r.levRefTemp || 24, levainWholeGrainPct: +r.levWhole || 0,
          trueHydrationPct: Math.round(trueHydration(r) * 10) / 10,
          autolyseMin: +r.autolyse || 45, targetDoughTempC: Math.round((+r.ddt || DDT_DEFAULT_C) * 10) / 10,
          bakeTempC: +r.bakeTemp || 245, bakeMin: +r.bakeMin || 45, steamMin: +r.steamMin || 20,
          inclusions: (r.inclusions || []).map((fl) => ({ name: fl.name, pct: +fl.pct || 0, ...(cleanIncWhen(fl.when) ? { addedAt: cleanIncWhen(fl.when) } : {}), ...(fl.when === "scald" ? { soakLiquidPctOfItem: incScaldLiqPct(fl) } : {}) })),
        },
        loaves,
        rig: { mixerDoughCapacityG: maxBatch, ...(byFlourR ? { mixerGrossFlourCapacityG: Math.round(mixerFlourCapG) } : {}), ovenLoafCapacity: cap },
        derived: { totalDoughG: Math.round(loaves * W), mixerBatches: byFlourR ? Math.ceil(loaves * fplR / mixerFlourCapG) : (maxBatch > 0 ? Math.ceil(loaves * W / maxBatch) : 1), ovenLoads: cap > 0 ? Math.ceil(loaves / cap) : 1 },
      };
      const resp = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) throw new Error((data && (data.error || data.detail)) || ("Server " + resp.status));
      setAiState((st) => ({ ...st, [id]: { result: data } }));
    } catch (e) {
      setAiState((st) => ({ ...st, [id]: { error: (e && e.message) || "Analysis failed" } }));
    }
  };
  const remixRecipe = (ti) => {
    const slot = slots[ti];
    const originName = (slot.coreRecipeId && coreRecipes.find((r) => r.id === slot.coreRecipeId)?.name) || slot.draft?.name || "Recipe";
    const name = remixName(originName, todayISO());
    const draft = cloneRecipe(slot.draft); draft.flours = draft.flours.map((f, i) => (i === 0 ? { ...f, pct: mainPct(slot.draft) } : f));
    const remix = { ...draft, id: uid(), name };
    setRemixes((rs) => [remix, ...rs]);
  };
  // recipe builder mutators
  const openNewCore = () => { setEditingDraft({ ...blankRecipe(), id: uid() }); setEditingRecipeId(null); setEditingIsRemix(false); setBuilderView("edit"); };
  const openEditCore = (id) => { const r = coreRecipes.find((x) => x.id === id); if (r) { setEditingDraft(cloneRecipe(r)); setEditingRecipeId(id); setEditingIsRemix(false); setBuilderView("edit"); } };
  const openEditRemix = (id) => { const r = remixes.find((x) => x.id === id); if (r) { setEditingDraft(cloneRecipe(r)); setEditingRecipeId(id); setEditingIsRemix(true); setBuilderView("edit"); } };
  const [savedFlash, setSavedFlash] = useState(false);
  const cancelEdit = () => setBuilderView("list");
  const saveEdit = () => {
    if (!editingDraft) return;
    const norm = cloneRecipe(editingDraft); norm.flours = norm.flours.map((f, i) => (i === 0 ? { ...f, pct: mainPct(editingDraft) } : f));
    const r = { ...norm, id: editingRecipeId || uid() };
    if (editingIsRemix) setRemixes((rs) => rs.map((x) => x.id === r.id ? r : x));
    else {
      const oldCore = coreRecipes.find((x) => x.id === r.id);
      const curDone = !!(days.find((d) => d.id === currentDayId) || {}).complete;
      setCoreRecipes((rs) => editingRecipeId ? rs.map((x) => x.id === r.id ? stampCore(x, r, "saved") : x) : [stampCore(null, r), ...rs]);
      if (editingRecipeId && oldCore && !curDone) setSlots((ss) => ss.map((s) => (s.coreRecipeId === r.id && sameFormula(s.draft, oldCore)) ? { ...s, draft: cloneRecipe(r) } : s));
      if (editingRecipeId && oldCore) pushCoreToDays(r, oldCore);
    }
    // on a wide screen the editor stays open (you are usually still tuning); on a phone it returns to the list
    const wide = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(min-width:900px)").matches;
    if (wide) { setEditingRecipeId(r.id); setEditingDraft(cloneRecipe(r)); setSavedFlash(true); setTimeout(() => setSavedFlash(false), 2200); }
    else setBuilderView("list");
  };
  const promoteRemixToCore = (id) => { const r = remixes.find((x) => x.id === id); if (!r) return; setCoreRecipes((rs) => [stampCore(null, { ...r, id: uid() }), ...rs]); setRemixes((rs) => rs.filter((x) => x.id !== id)); };
  const deleteCoreRecipe = (id) => setCoreRecipes((rs) => rs.filter((x) => x.id !== id));
  const revertCoreRecipe = (id) => {
    const cur = coreRecipes.find((x) => x.id === id); if (!cur || !cur.prev) return;
    const rev = revertCore(cur), curDone = !!(days.find((d) => d.id === currentDayId) || {}).complete;
    setCoreRecipes((rs) => rs.map((x) => (x.id === id ? rev : x)));
    if (editingRecipeId === id && !editingIsRemix) setEditingDraft(cloneRecipe(rev));
    if (!curDone) setSlots((ss) => ss.map((sl) => ((sl.coreRecipeId === id && sameFormula(sl.draft, cur)) ? { ...sl, draft: cloneRecipe(rev) } : sl)));
    pushCoreToDays(rev, cur);
  };
  const deleteRemix = (id) => setRemixes((rs) => rs.filter((x) => x.id !== id));
  // duplicate: a copy is always a core recipe, with no edit history, opened straight away in the editor
  const dupName = (base) => { const names = new Set([...coreRecipes, ...remixes].map((r) => r.name)); base = base.replace(/ copy( \d+)?$/, ""); let n = base + " copy", i = 2; while (names.has(n)) { n = base + " copy " + i; i++; } return n; };
  const duplicateRecipe = (src) => {
    if (!src) return;
    const copy = { ...cloneRecipe(src), id: uid(), name: dupName(String(src.name || "Recipe")) };
    setCoreRecipes((rs) => [stampCore(null, copy), ...rs]);
    setEditingDraft(cloneRecipe(copy)); setEditingRecipeId(copy.id); setEditingIsRemix(false); setBuilderView("edit"); setSelMode(false); setSelIds([]);
    if (typeof window !== "undefined") window.scrollTo({ top: 0 });
  };
  const [selMode, setSelMode] = useState(false);
  const [selIds, setSelIds] = useState([]);
  const toggleSel = (id) => setSelIds((a) => (a.indexOf(id) !== -1 ? a.filter((x) => x !== id) : [...a, id]));
  const exitSel = () => { setSelMode(false); setSelIds([]); };
  const deleteBulk = (ids) => {
    setCoreRecipes((rs) => rs.filter((x) => ids.indexOf(x.id) === -1));
    setRemixes((rs) => rs.filter((x) => ids.indexOf(x.id) === -1));
    if (editingRecipeId && ids.indexOf(editingRecipeId) !== -1) { setEditingRecipeId(null); setEditingDraft(null); setBuilderView("list"); }
    exitSel();
  };
  // Dropdown source: the pantry's recipe ingredients (packaging and consumables are not offered). Names the baker types into a recipe are remembered in the pantry.
  const ingOptions = useMemo(() => pantry.filter((it) => (it.usage || "recipe") === "recipe").map((it) => ({ id: it.id, name: it.name, group: validGroup(it.group) })), [pantry]);
  const groupOf = (name) => { const it = pantryFind(pantry, name); return (it ? validGroup(it.group) : "") || guessGroup(name); };
  const ensurePantryIng = (name, kind) => {
    const n = String(name || "").trim(); if (!n || normName(n) === "water") return;
    setPantry((ps) => (pantryFind(ps, n) ? ps : [...ps, blankPantryItem(n, guessGroup(n) || (kind === "flour" ? "flour" : kind === "liquid" ? "wet" : ""))]));
  };
  const patchEdit = (patch) => setEditingDraft((d) => d ? { ...d, ...patch } : d);
  const [recQuery, setRecQuery] = useState(""), [sortOpen, setSortOpen] = useState(false);
  const recRunDates = useMemo(() => { const m = {}; (days || []).forEach((d) => { const when = d.date || (d.updatedAt ? new Date(d.updatedAt).toISOString().slice(0, 10) : ""); (Array.isArray(d.day && d.day.slots) ? d.day.slots : []).forEach((sl) => { [sl.coreRecipeId, sl.draft && sl.draft.id].filter(Boolean).forEach((id) => { if (when && (!m[id] || when > m[id])) m[id] = when; }); }); }); return m; }, [days]);
  const openRuns = days.filter((d) => !d.complete).sort((a, b) => ((b.date || "").localeCompare(a.date || "")) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
  const openRunId = openRuns.length ? openRuns[0].id : null;
  const openRunRecipeIds = new Set(openRuns.flatMap((d) => ((d.day && d.day.slots) || []).map((s) => s.coreRecipeId).filter(Boolean)));
  const patchEditFlour = (idx, patch) => setEditingDraft((d) => { if (!d) return d; const f = [...d.flours]; f[idx] = { ...f[idx], ...patch }; return { ...d, flours: f }; });
  const addEditFlour = () => setEditingDraft((d) => d ? { ...d, flours: [...d.flours, mk("Flour " + (d.flours.length + 1), 0)] } : d);
  const removeEditFlour = (idx) => setEditingDraft((d) => d ? { ...d, flours: d.flours.filter((_, i) => i !== idx) } : d);
  const patchEditInc = (idx, patch) => setEditingDraft((d) => { if (!d) return d; const f = [...d.inclusions]; f[idx] = { ...f[idx], ...patch }; return { ...d, inclusions: f }; });
  const addEditInc = () => setEditingDraft((d) => d ? { ...d, inclusions: [...(d.inclusions || []), mk("Inclusion " + ((d.inclusions || []).length + 1), 0)] } : d);
  const removeEditInc = (idx) => setEditingDraft((d) => d ? { ...d, inclusions: (d.inclusions || []).filter((_, i) => i !== idx) } : d);
  const patchEditLiq = (idx, patch) => setEditingDraft((d) => { if (!d) return d; const f = [...(d.liquids || [])]; f[idx] = { ...f[idx], ...patch }; return { ...d, liquids: f }; });
  const addEditLiq = () => setEditingDraft((d) => d ? { ...d, liquids: [...(d.liquids || []), mkL("Milk", 0, 88)] } : d);
  const removeEditLiq = (idx) => setEditingDraft((d) => d ? { ...d, liquids: (d.liquids || []).filter((_, i) => i !== idx) } : d);

  const NUM = (label, key, hi) => (
    <div className="bl-field2"><label className={hi ? "hi" : ""}>{label}</label>
      <input type="number" min="0" value={params[key]} onChange={(e) => setP(key, e.target.value)} /></div>
  );

  // The recipe form, shared by the Library editor and the run's Edit recipe sheet. E says which draft it edits and how.
  const renderRecipeForm = (E) => (<>
              {(() => {
                const th = Math.round(trueHydration(E.draft) * 10) / 10, fsum = (E.draft.flours || []).reduce((a, f, i) => a + (i === 0 ? mainPct(E.draft) : (+f.pct || 0)), 0);
                return (
                  <div className="rc-stats" data-k="recstats">
                    <div><small>Hydration</small><b>{th}%</b></div>
                    <div><small>Flours</small><b>{Math.round(fsum)}%</b></div>
                    <div><small>Dough</small><b>{fmtG(E.draft.loafWeight || 850)} g</b></div>
                    <div><small>Levain</small><b>{+E.draft.levain || 0}%</b></div>
                  </div>);
              })()}
              <div className="rc-cols bl-re-form">
                <div className="rc-col">
                  <section className="rc-card" data-k="rc-basics"><h3>Basics</h3>
                <div className="bl-field"><label>Recipe name</label><BufferedInput className="bl-re-name-input" value={E.draft.name || ""} onCommit={(v) => E.patch({ name: v })} placeholder="Name this recipe" /></div>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Loaf weight (g)</label><input type="number" min="0" value={E.draft.loafWeight || 850} onChange={(e) => E.patch({ loafWeight: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Proofing container</label><select data-f="shape" value={proofInfo(E.draft.shape).key} onChange={(e) => E.patch({ shape: e.target.value })}>{PROOF_CONTAINERS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select></div>
                    </div>
                    <div className="bl-re-row">
                  <div className="bl-field2" data-k="ddtfield"><label>Target dough temp (°{tempUnit})</label><TempInput dataF="ddt" valueC={E.draft.ddt ?? DDT_DEFAULT_C} tempUnit={tempUnit} onChangeC={(c) => E.patch({ ddt: c })} /></div>
                    </div>
                  </section>
                  <section className="rc-card" data-k="rc-flours"><h3>Flours</h3><p className="rc-hint">Percentages are of total flour. The first flour balances the rest to 100.</p>
                {(E.draft.flours || []).map((f, idx) => (
                  <div className="ing-row" key={f.id}>
                    <IngredientInput className="ing-name" value={f.name} onCommit={(v) => E.patchFlour(idx, { name: v })} placeholder={"Flour " + (idx + 1)} ingredients={ingOptions} onNewName={ensurePantryIng} />
                    {idx === 0
                      ? <div className="ing-pct main"><b>main</b><span>{Math.max(0, 100 - (E.draft.flours.slice(1).reduce((a, x) => a + (+x.pct || 0), 0)))}</span><em>%</em></div>
                      : <div className="ing-pct"><input type="number" min="0" value={f.pct} onChange={(e) => E.patchFlour(idx, { pct: Math.max(0, Number(e.target.value) || 0) })} /><em>%</em></div>}
                    {idx === 0 ? <span className="ing-x ph" /> : <button className="ing-x" onClick={() => E.removeFlour(idx)}>×</button>}
                  </div>
                ))}
                    <button className="bl-add" data-f="add-flour" onClick={E.addFlour}>+ Add flour</button>
                    <div className="rc-chip ok" data-k="flourcheck">✓ Adds up to 100%</div>
                  </section>
                  <section className="rc-card" data-k="rc-water"><h3>Water and salt</h3>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Water %</label><input type="number" min="0" value={E.draft.water || 0} onChange={(e) => E.patch({ water: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Salt %</label><input type="number" min="0" value={E.draft.salt || 0} onChange={(e) => E.patch({ salt: Math.max(0, Number(e.target.value) || 0) })} /></div>
                    </div>
                <div className="bl-bass">
                  <label className="bl-bass-tog"><input type="checkbox" checked={!!E.draft.bassinage} onChange={(e) => E.patch({ bassinage: e.target.checked })} /><span>Bassinage — hold water back, work in after gluten development</span></label>
                  {E.draft.bassinage && (
                    <span className="bl-bass-pct"><input type="number" min="0" max="50" step="0.5" value={E.draft.bassinagePct ?? 8} onChange={(e) => E.patch({ bassinagePct: Math.max(0, Math.min(50, Number(e.target.value) || 0)) })} /><em>% of water held back</em></span>
                  )}
                  {E.draft.bassinage && (() => {
                    const wAll = +E.draft.water || 0, scx = scaldInfo(E.draft), sw = (scx.on && scx.isWater) ? scx.S : 0, w = Math.max(0, wAll - sw), bp = Math.max(0, Math.min(50, +(E.draft.bassinagePct ?? 8) || 0)), bw = w * bp / 100;
                    return <div className="bl-bass-read">main {Math.round((w - bw) * 10) / 10}% · bassinage {Math.round(bw * 10) / 10}%{sw > 0 ? " · scald " + Math.round(sw * 10) / 10 + "%" : ""} · total still {Math.round(wAll * 10) / 10}%</div>;
                  })()}
                </div>
                <div className="bl-subhead" data-k="liquids">Liquids <span className="bl-sub-note">milk 88% · egg 75% · cream 60% · tangzhong liquid counts too</span></div>
                {(E.draft.liquids || []).length === 0 && <div className="ing-empty">No liquids besides water</div>}
                {(E.draft.liquids || []).map((l, idx) => (
                  <div className="liq-row" data-k="liq-row" key={l.id}>
                    <IngredientInput className="ing-name" value={l.name} onCommit={(v) => E.patchLiq(idx, { name: v })} placeholder="Milk / egg / tangzhong liquid" ingredients={ingOptions} onNewName={ensurePantryIng} kind="liquid" />
                    <div className="liq-cell"><input data-f="liq-pct" type="number" min="0" value={l.pct} onChange={(e) => E.patchLiq(idx, { pct: Math.max(0, Number(e.target.value) || 0) })} /><em>%</em></div>
                    <div className="liq-cell"><input data-f="liq-factor" type="number" min="0" max="100" value={l.factor} onChange={(e) => E.patchLiq(idx, { factor: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} /><em>% water</em></div>
                    <span className="when-end">
                      <WhenSelect kind="liquid" value={isScaldLiquid(E.draft, l) ? "scald" : cleanWhen(l.when)} def="autolyse" {...(E.folds != null ? { folds: E.folds } : {})} onChange={(v) => E.setDraft((d) => (d ? applyLiqWhen(d, idx, v) : d))} />
                      <button className="ing-x" onClick={() => E.removeLiq(idx)}>×</button>
                    </span>
                  </div>
                ))}
                <button className="bl-add" data-f="add-liq" onClick={E.addLiq}>+ Liquid</button>
                <HydrationLine t={E.draft} onSetWater={(w) => E.patch({ water: w })} />
                <ScaldEditor t={E.draft} onPatch={E.patch} {...(E.scaldBuf ? { buf: E.scaldBuf } : {})} />
                  </section>
                </div>
                <div className="rc-col">
                  <section className="rc-card" data-k="rc-levain"><h3>Levain</h3>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Levain %</label><input type="number" min="0" value={E.draft.levain || 0} onChange={(e) => E.patch({ levain: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Hydration %</label><input type="number" min="0" value={E.draft.levHyd ?? 100} onChange={(e) => E.patch({ levHyd: Math.max(0, Number(e.target.value) || 0) })} /></div>
                    </div>
                  </section>
                  <section className="rc-card" data-k="rc-inc"><h3>Inclusions</h3>
                {(E.draft.inclusions || []).map((f, idx) => (
                  <div className="ing-row" key={f.id}>
                    <IngredientInput className="ing-name" value={f.name} onCommit={(v) => E.patchInc(idx, { name: v })} placeholder={"Inclusion " + (idx + 1)} ingredients={ingOptions} onNewName={ensurePantryIng} kind="inclusion" />
                    <div className="ing-pct"><input type="number" min="0" value={f.pct} onChange={(e) => E.patchInc(idx, { pct: Math.max(0, Number(e.target.value) || 0) })} /><em>%</em></div>
                    <button className="ing-x" onClick={() => E.removeInc(idx)}>×</button>
                    <div className="inc-sub">
                    <div className="liq-cell" title="Water content of this inclusion. It counts toward true hydration (butter is about 16%)."><input type="number" min="0" max="100" data-f="inc-water" placeholder={String(incWaterDefault(f.name))} value={f.waterPct ?? ""} onChange={(e) => E.patchInc(idx, { waterPct: e.target.value === "" ? "" : Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} /><em>% water</em></div>
                    <span className="when-end">
                      {f.when === "scald" && <span className="liq-cell" title="Liquid the item is soaked in, as % of its own weight. It is ADDED on top of the recipe's water (a soaked item holds its soak water, so the dough still needs its own)."><input type="number" min="0" step="10" data-f="inc-scaldliq" value={f.scaldLiq ?? 200} onChange={(e) => E.patchInc(idx, { scaldLiq: e.target.value === "" ? "" : Math.max(0, Number(e.target.value) || 0) })} /><em>% liquid</em></span>}
                      <WhenSelect kind="inclusion" value={cleanIncWhen(f.when)} def={defaultWhen("inclusion", f.name, groupOf)} {...(E.folds != null ? { folds: E.folds } : {})} onChange={(v) => E.setDraft((d) => (d ? applyIncWhen(d, idx, v) : d))} />
                    </span>
                    </div>
                  </div>
                ))}
                    <button className="bl-add" data-f="add-inclusion" onClick={E.addInc}>+ Add inclusion</button>
                  </section>
                  <section className="rc-card" data-k="rc-notes"><h3>Notes</h3>
                <BufferedInput className="bl-notes-ta" rows={4} value={E.draft.notes || ""} onCommit={(v) => E.patch({ notes: v })} placeholder="What happened last time, what to change…" />
                  </section>
                  <details className="rc-card rc-more" data-k="rc-more"><summary><h3>More settings</h3><span>Autolyse, bake, levain build</span></summary>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Autolyse (min)</label><input type="number" min="0" value={E.draft.autolyse ?? 45} onChange={(e) => E.patch({ autolyse: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Wholesale price / loaf ($)</label><input type="number" min="0" step="0.25" value={E.draft.price ?? 0} onChange={(e) => E.patch({ price: Math.max(0, Number(e.target.value) || 0) })} /></div>
                    </div>
                    <div className="bl-subhead">Dough</div>
                    <div className="bl-re-row">
                    </div>
                    <div className="bl-subhead">Bake</div>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Temp (°{tempUnit})</label><input type="number" value={Math.round(cToU(E.draft.bakeTemp ?? 245))} onChange={(e) => E.patch({ bakeTemp: uToC(Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Bake time (min)</label><input type="number" min="1" value={E.draft.bakeMin ?? 45} onChange={(e) => E.patch({ bakeMin: Math.max(1, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Steam (min)</label><input type="number" min="0" value={E.draft.steamMin ?? 20} onChange={(e) => E.patch({ steamMin: Math.max(0, Number(e.target.value) || 0) })} /></div>
                    </div>
                    <div className="bl-subhead">Levain build</div>
                    <div className="bl-re-row">
                  <div className="bl-field2"><label>Inoculation %</label><input type="number" min="0" value={E.draft.levInoc ?? 10} onChange={(e) => E.patch({ levInoc: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Build to peak (h)</label><input type="number" min="0" step="0.25" value={E.draft.levBuildHrs ?? 5} onChange={(e) => E.patch({ levBuildHrs: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Ref temp (°{tempUnit})</label><input type="number" value={Math.round(cToU(E.draft.levRefTemp ?? 24))} onChange={(e) => E.patch({ levRefTemp: uToC(Number(e.target.value) || 0) })} /></div>
                    </div>
                <div className="bl-re-row" data-k="levseed">
                  {extraStarters.length > 0 && (
                  <div className="bl-field2" data-k="levstarterpick"><label>Seed starter</label><select data-f="levStarter" value={starterPickId(E.draft)} onChange={(e) => E.patch(starterPickPatch(e.target.value))}><option value="">{starter.name} ({starter.refHyd}%)</option>{extraStarters.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.hyd}%)</option>)}</select></div>
                  )}
                  <div className="bl-field2"><label>Seed starter hydration % <span className="bl-sub-note">blank = {starter.name} ({starter.refHyd}%)</span></label><input data-f="levSeedHyd" type="number" min="0" placeholder={String(starter.refHyd)} value={E.draft.levSeedHyd ?? ""} onChange={(e) => E.patch({ levSeedHyd: e.target.value === "" ? "" : Math.max(0, Number(e.target.value) || 0) })} /></div>
                  <div className="bl-field2"><label>Seed starter name</label><input data-f="levSeedName" type="text" placeholder={starter.name} value={E.draft.levSeedName ?? ""} onChange={(e) => E.patch({ levSeedName: e.target.value })} /></div>
                </div>
                <div className="bl-re-row" data-k="levsugar">
                  <div className="bl-field2"><label>Sugar in levain % <span className="bl-sub-note">of levain flour · on top of the dough's sugar</span></label><input data-f="levSugar" type="number" min="0" step="0.5" value={E.draft.levSugar ?? 0} onChange={(e) => E.patch({ levSugar: Math.max(0, Number(e.target.value) || 0) })} /></div>
                  {(+E.draft.levSugar || 0) > 0 && <div className="bl-field2"><label>Which sugar</label><IngredientInput className="ing-name" value={E.draft.levSugarName || ""} placeholder="Granulated sugar" onCommit={(v) => E.patch({ levSugarName: v })} ingredients={ingOptions} onNewName={ensurePantryIng} kind="inclusion" /></div>}
                </div>
                {E.levExtra}
                  </details>
                  {aiOn && E.recipeId && !E.isRemix && (() => {
                    const r = coreRecipes.find((x) => x.id === E.recipeId); if (!r) return null;
                    return (
                      <div className="rc-card rc-ai-card" data-k="rc-analyze">
                        <h3>Analyze</h3>
                        <div className="brc-ai-row">
                          <button className="brc-ai-btn ai-btn" disabled={aiState[r.id] && aiState[r.id].loading} onClick={() => runAnalysis(r)}><AiSpark />{aiState[r.id] && aiState[r.id].loading ? "Analyzing…" : "Analyze"}</button>
                        </div>
                        {aiState[r.id] && aiState[r.id].error && <div className="brc-ai-err">{aiState[r.id].error}</div>}
                        {aiState[r.id] && aiState[r.id].result && (() => {
                          const a = aiState[r.id].result;
                          if (a.raw && !a.expected && !a.optimizations) return <div className="brc-ai-out"><div className="brc-ai-raw">{a.raw}</div></div>;
                          return (
                            <div className="brc-ai-out">
                              {a.summary && <div className="brc-ai-sum">{a.summary}</div>}
                              {a.expected && a.expected.length > 0 && <div className="brc-ai-sec"><div className="brc-ai-h">Expected</div>{a.expected.map((x, i) => <div className="brc-ai-li" key={i}>{x}</div>)}</div>}
                              {a.optimizations && a.optimizations.length > 0 && <div className="brc-ai-sec"><div className="brc-ai-h">Optimize</div>{a.optimizations.map((o, i) => <div className="brc-ai-li" key={i}><b>{o.issue}</b> {o.note}</div>)}</div>}
                            </div>
                          );
                        })()}
                      </div>);
                  })()}
                  {E.recipeId && !E.isRemix && (() => {
                    const r = coreRecipes.find((x) => x.id === E.recipeId); if (!r) return null;
                    return (
                      <section className="rc-card rc-log" data-k="recipestamp">
                        <div className="rc-log-hd"><h3>Change log</h3>{r.prev ? <button className="brc-revert" data-f="revert-recipe" title="Go back to the version from before the last save" onClick={() => setRevertTarget({ id: r.id, name: r.name })}>↶ Revert</button> : null}</div>
                        <small className="rc-log-now" data-k="stamptext">{coreStampText(r)}</small>
                        {(() => {
                          const L = logEntries(r), row = (en, i) => (
                            <li key={i} data-k="logentry"><div className="rc-log-when"><b>{({ created: "Created", reverted: "Reverted" }[en.kind] || "Saved")}</b><span>{fmtStamp(en.at)}</span></div>{en.changes && en.changes.length ? <ul>{en.changes.map((c, j) => <li key={j}>{c}</li>)}</ul> : <p className="rc-log-none">No details recorded</p>}</li>);
                          return L.length ? (<><ol className="rc-log-list">{L.slice(0, 3).map(row)}</ol>{L.length > 3 && <details className="rc-log-more"><summary>Earlier changes ({L.length - 3})</summary><ol className="rc-log-list">{L.slice(3).map((en, i) => row(en, i + 3))}</ol></details>}</>) : <p className="rc-log-none">Changes will be listed here after your next save.</p>;
                        })()}
                      </section>);
                  })()}
                </div>
              </div>
  </>);

  // Bake days for one recipe: one row per bake session. Shared by the Plan row and the Edit recipe sheet.
  const renderBakeDays = (ti) => {
    const t = types[ti]; if (!t) return null;
    const ss = slots[ti].sessions || [];
    if (orderDriven(slots[ti], ti, orders)) {
      return (
        <div className="bl-rec-sessions" data-k="bakedays" data-from="orders">
          {ss.map((sess) => (
            <div className="bl-sess-row" key={sess.id}>
              <span className="ss-no">Bake + deliver</span>
              <b className="ss-fixed" data-k="bakeday-fixed">{fmtBakeDay(sess.date)}</b>
              <span className="ss-lv-auto">{sess.loaves} loaves</span>
            </div>
          ))}
          <p className="ss-from">Bake day is the delivery day. Change it in the Orders tab.</p>
        </div>
      );
    }
    return (
      <div className="bl-rec-sessions" data-k="bakedays">
        {ss.map((sess, si) => {
          const lv = sessionLoaves(slots[ti], si);
          const isMain = si === 0;
          const over = ss.slice(1).reduce((a, x) => a + Math.max(0, +(x.loaves) || 0), 0) > t.loaves;
          return (
            <div className={"bl-sess-row" + (isMain && over ? " over" : "")} key={sess.id}>
              <span className="ss-no">{ss.length > 1 ? "Bake day " + (si + 1) : "Bake day"}</span>
              <input type="date" data-f="bake-date" aria-label={"Bake day " + (si + 1)} value={sess.date || todayISO()} onChange={(e) => setSlotSessionDate(ti, si, e.target.value)} />
              {isMain
                ? <span className="ss-lv-auto" title="Gets whatever the other bake days don't">{lv} loaves</span>
                : <><input className="n ss-lv" type="number" min="0" aria-label="Loaves for this bake day" value={sess.loaves || 0} onChange={(e) => setSlotSessionLoaves(ti, si, e.target.value)} /><span className="ss-lvu">loaves</span><button className="ing-x" aria-label="Remove bake day" onClick={() => removeSlotSession(ti, si)}>×</button></>
              }
            </div>
          );
        })}
        <button className="bl-addrow" data-f="add-bake-day" onClick={() => addSlotSession(ti)}>+ Bake day</button>
      </div>
    );
  };

  const bakeDates = [...new Set(slots.flatMap((x) => (x.sessions || []).map((y) => y.date)).filter(Boolean))].sort();
  const fmtBakeDay = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const dest = view === "editor" ? "plan" : homeTab === "today" ? "today" : homeTab === "shop" ? "shop" : homeTab === "bakedays" ? "plan" : "library";

  return (
    <>
    <div className={"bl-root" + (navCollapsed ? " nav-c" : "") + (isDark ? " dark" : "")} data-theme={isDark ? "dark" : "light"} onFocusCapture={(e) => { const el = e.target; if (el && ((el.tagName === "INPUT" && (el.type === "text" || el.type === "number")) || el.tagName === "TEXTAREA")) { try { el.select(); } catch (err) {} } }}>
      {loadErr && <div role="alert" data-k="loaderr" style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 9999, padding: "10px 14px", background: "#8a3b12", color: "#fffdf8", fontSize: 13, textAlign: "center" }}>Couldn’t read your saved data, so nothing is being saved right now. Reload this page. Your stored data has not been touched.</div>}
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600;9..144,700&family=Hanken+Grotesk:wght@400;500;600;700&family=B612+Mono:wght@400;700&display=swap');
        /* B612 Mono sets its punctuation at the left of the cell ("7: 00a", "75. 9"). Colon, period, comma and degree come from a tiny DM Sans subset instead; every digit stays B612 Mono. */
        @font-face{font-family:'BL Punct';font-weight:400;src:url(data:font/woff2;base64,d09GMgABAAAAAAMkAA8AAAAABkQAAALNAAQBBgAAAAAAAAAAAAAAAAAAAAAAAAAAGyAcKgZgP1NUQVReAEwRCAqBOIEsATYCJAMUCwwABCAFhGoHIAwHGyYFKC4HbGMUtg9xE2fMFuPJHdEhOYOPvNG2fCw/gmrt357d/QAcIgUogTWwD0tS79uwi2JFoIgcu+gnU9Ho7mpN90JoP8ULEJYQ7id/aVkhCgMoo6qryq62RpRCdvdim1KCiVgVwVX/F/pzzlJl/irfN+hUTYADmku2+9wcsTGrpQesWCPc5VOoVCzwAi2IL90mCtnT4VMiw2NIh/sLtBpXAG2orG8HiQIVACQzjwVvmuroCF0EBqWtLmk8zjWQzqbdALZfU+Ig+HJzZPgnNp+mKni1RDbXX+TfsRIIiP/pFWZgIKFZRj8+luCdYLk1JOHknaZIKg7RkXmUg6dRLx0E0U+FLKToiMukV8iSFGMAARKMMPQMgdVAq2ZJsoRLTLaC4K2rH359aocAEKKiCzSAVhQsAZYDnWiv7J7aS3d7x+EbNP1Wfu4B1O53lLf3HX778M4+fl8f7Ot7tXdf1h29RdNvZGdfQe31GA1mQLP/DPMP+Uz0b+efuy8N2bjFVvd4juE6brPEs0nmzmC4YjRXBsMWmAehSRBXugFY9LuaikCJxp5fN4fUiT+SnH9C/TRmAfVHvqrKNzO/o1ECwXB52YtQFkD8UhrSfHXeLPKi+GRRXWCG0GAHka0EAgBkgQ63ZFFacJsAYdAzkk5vkK32g2JeAjRYm41tNKtxVTQbbhct2uMaOnR6g36SuItRinh6/WNk8cZ6BGtV2owp0yjMx8MrAGs3bQJWrgHWZsQiDtYsjZg1YQyFlcigphFpHMxiGkWxODFublNmUNMyRrmMIRayVxLElHkTJhGLKI7buAXOmGztIY5iUa37TsmYNyItwMXDIyCuSpMmVeJ1xywjOGUeAgnvotPEj8tnEIswUxN68t4SxDxOHw+XKBc/j4EeYVM2O2PMiHmY1V0zocvEOIVXAGVq0NkZY1oRC+dmfKCapbz8LKoeCy4A) format('woff2');unicode-range:U+002C,U+002E,U+003A,U+00B0;}
        @font-face{font-family:'BL Punct';font-weight:700;src:url(data:font/woff2;base64,d09GMgABAAAAAAMgAA8AAAAABigAAALGAAQBBgAAAAAAAAAAAAAAAAAAAAAAAAAAGyAcKgZgP1NUQVRaAEwRCAqBOIE1ATYCJAMUCwwABCAFhFIHIAwHGxMFIJ4DbvN0RPSISPXlZ083iWaLcGxF8fDffrT7ZmbFJC2aNuGSLXnCI801EvEQxTrZ9XRt/6/92tu7Q8T3TAUx3T/3F41ESIRGpHm8jDSrlCxOMbx7AEow8MBh6/9Cf84+z820nkcBrY8BwJycyFoaBZhggtH0bgAOoNMTOD0gOt3pUh1HVFb9fleBRsO6oWWR1ACUKlABBBpNkOFAplXvnqVb0Ao8BiUtSAU1pDNpI4C17pTYBIa0DBn+hZWTjcKpmS7yp/eU/DssQED8TwWMa4WEehnduJiJs49hD1Ap+3eFojKxg85uoHYctTp1QxDdqhGCaE8FZEmKIYAAieZ2uCd4ZgGN6iXJTBoOFxWEP1298OLBAASAEBVtoAY0omAmMB9oRXPB8tRc2psHjx7H4SdNZx859HDdcMXA+NGLF7ng5UuuP3/u0LNn648f7Nn7jWfuOnTvAE/yjs9/lYicRdBztt/DuV83tyb8AqlPqZb51ZCwIaBArWSR4gON7u5uVaM8bVe3GmACQp0g9tYCMON/e+LUCJSozdtPvm6ucf0p5eZf8GkfMwB8OjdE/7/+b2nMj0KtBIK/C8saAHFiBGKvUpMGhf1QetPsj7J1EEOosU6x1XgCAGSBFtdkURpwhxCh1xmSeo+RTbpFMe4DNebUytcark8Q9frbQoPmOIF2pR4T3VRcwaDKuPqoQ8rjlqUIxr68VctWUJiBjp4JNmDFIiwkDes3awsLy8kj1iyaR2F+26gVRB5iy5rNUgyWg5bWslWgb942R2MesUlrGUEs27BoCbGFYmkt2KRODssvcQ87BhVAbFhgoqGjY+IUlZUV5SzTRBFPvfq09LFGQxafY69ew8NDSB3LllAE/PmscToadhpGOpOD7WyKWTVv1sYjqgcWDVv8gkjPBKTjaHfVvD7E5nkbF6gGkyx9N6ouynkAAAA=) format('woff2');unicode-range:U+002C,U+002E,U+003A,U+00B0;}
        * { box-sizing:border-box; }
        .bl-root{--chrome:#1F1A15;--chrome2:#2E261E;--chrome3:#3D3329;--chrome-t:#F5F0E6;--chrome-m:#CBBFAE;--paper:#F5F0E6;--paper2:#EBD9C0;--cream:#FFFBF4;--ink:#1F1A15;--ink2:#5A4F44;--line:#DDD3C2;--crust:#8A4B1F;--crust2:#6E3A15;--active:#A8541F;--passive:#E4D2AE;--passive-line:#CDB88C;--sand:#6F6356;--alert:#A3261C;--alert-bg:#F6DDD9;--good:#2D6A4F;--good-bg:#DDEBE3;--seg:#E9E1D1;--line-s:#E6DECF;--line-b:#C9BCA6;--tag-bg:#F4E2C2;--tag-t:#6B4200;--btn:#1F1A15;--btn-t:#F5F0E6;--btn-line:#1F1A15;--btn-h:#FFFBF4;--btn-ht:#1F1A15;--white:#FFFFFF;--on-ink:#FFFFFF;--tint:#FFFDF8;--tint-c:#EEF4F6;--line-c:#CFE0E6;--teal:#1F6F86;--blue:#2F6090;--paper-0:rgba(245,240,230,0);font-family:'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);background:var(--paper);padding:0 24px 96px;min-height:100vh;overflow-x:clip;}
        .bl-build-id{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:.04em;color:var(--chrome-m,#b09070);opacity:.75;margin-left:0;align-self:center;white-space:nowrap;}
        .bl-back{display:inline-flex;align-items:center;justify-content:center;color:var(--chrome-m);background:transparent;border:1.5px solid rgba(245,239,227,.18);border-radius:8px;width:40px;height:40px;padding:0;cursor:pointer;flex:none;}
        .bl-back:hover{background:rgba(245,239,227,.1);color:var(--chrome-t);}
        .bl-dayname{font-family:'Fraunces',serif;font-weight:600;font-size:24px;color:var(--chrome-t);background:transparent;border:none;border-bottom:1.5px solid transparent;padding:2px 2px;min-width:140px;flex:1;}
        .bl-dayname::placeholder{color:var(--chrome-m);}
        .bl-dayname:hover{border-bottom-color:rgba(245,239,227,.25);}
        .bl-dayname:focus{outline:none;border-bottom-color:var(--crust);}
        .bl-unittoggle-hd button.on{background:var(--crust);color:var(--chrome-t);}
        .bl-unittoggle-hd button.off{background:transparent;color:var(--chrome-m);}
        .bl-panel{background:var(--cream);border:1.5px solid var(--line);border-radius:12px;padding:20px;margin-bottom:20px;box-shadow:0 2px 8px rgba(26,15,7,.04);}
        .bl-panel h3{font-family:'Fraunces',serif;font-size:20px;margin:0 0 16px;font-weight:600;display:flex;align-items:center;gap:8px;letter-spacing:-0.3px;}
        .bl-panel h3::before{content:'◆';width:auto;height:auto;background:transparent;border-radius:0;transform:none;font-size:14px;color:var(--crust);font-family:'Hanken Grotesk',system-ui,sans-serif;line-height:1;margin-top:2px;}
        .bl-grid{display:grid;grid-template-columns:300px 1fr;gap:24px;align-items:start;}
        .bl-grid>div{min-width:0;}
        @media (max-width:880px){.bl-grid{grid-template-columns:1fr;}}
        .bl-field{margin-bottom:12px;} .bl-field label{display:block;font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--ink2);margin-bottom:4px;}
        .bl-field input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);}
        .bl-ro{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:16px;padding:8px 8px;border:1.5px dashed var(--line);border-radius:6px;background:var(--paper2);color:var(--crust2);font-weight:600;}
        .bl-slider-val{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;color:var(--crust2);float:right;}
        input[type=range]{width:100%;accent-color:var(--crust);}
        .bl-field2 label{display:block;font-size:14px;letter-spacing:.5px;color:var(--ink2);margin-bottom:4px;}
        .bl-field2 label.hi{color:var(--crust2);font-weight:600;} .bl-field2 label.hi::after{content:' •';color:var(--crust);}
        .bl-field2 input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);}
        .bl-recipe{display:grid;grid-template-columns:1fr 1fr;gap:12px 12px;}
        .bl-btn{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;cursor:pointer;border-radius:8px;padding:8px 12px;border:1.5px solid var(--ink);background:var(--ink);color:var(--paper);transition:.15s;}
        .bl-btn:hover{background:var(--crust2);border-color:var(--crust2);} .bl-btn.block{width:100%;}
        /* planner */
        @media (max-width:760px){.bl-types{grid-template-columns:1fr;}}
        .bl-type{border:1.5px solid var(--line);border-radius:12px;padding:16px;background:var(--cream);min-width:0;overflow:hidden;box-shadow:0 2px 10px rgba(26,15,7,.05);}
        .bl-orders{display:flex;gap:12px;margin-bottom:12px;}
        .bl-orders>div{flex:1;display:flex;flex-direction:column;gap:4px;}
        .bl-orders label{font-size:14px;color:var(--ink2);font-family:'Hanken Grotesk',system-ui,sans-serif;}
        .bl-orders select{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);}
        .bl-addrec{display:block;width:100%;margin-top:16px;padding:12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--crust2);background:var(--white);border:1.5px dashed var(--crust);border-radius:8px;cursor:pointer;}
        .bl-addrec:hover{background:var(--paper2);}
        .bl-ordbadge{font-style:normal;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);background:var(--paper2);padding:2px 8px;border-radius:5px;font-weight:600;}
        .bl-bakesum .v{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:18px;color:var(--crust2);}
        .bl-bakesum .l{font-size:14px;letter-spacing:.5px;text-transform:uppercase;color:var(--ink2);}
        .bl-preheat{font-size:14px;color:var(--ink2);background:var(--tint);border:1px solid #f0d6b0;border-radius:8px;padding:8px 12px;margin-bottom:12px;}
        .bl-preheat b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--crust2);}
        .bl-loads{display:flex;flex-direction:column;gap:0;}
        .bl-recover{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);text-align:center;padding:4px 0;opacity:.8;}
        .bl-load{display:flex;gap:12px;align-items:stretch;border:1.5px solid var(--line);border-radius:8px;background:var(--tint);padding:12px 12px;}
        .bl-load .lo-no{flex:none;width:30px;height:30px;border-radius:50%;background:var(--crust);color:var(--paper);font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center;}
        .bl-load .lo-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;}
        .bl-load .lo-hd{display:flex;align-items:baseline;gap:12px;}
        .bl-load .lo-nm{font-family:'Fraunces',serif;font-weight:600;font-size:16px;color:var(--ink);}
        .bl-load .lo-n{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .bl-load .lo-temp{margin-left:auto;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;font-size:14px;color:#a8401a;}
        .bl-load .lo-bar{display:flex;height:9px;border-radius:5px;overflow:hidden;background:var(--paper2);}
        .bl-load .lo-bar .seg.steam{background:repeating-linear-gradient(45deg,#c47a3a,#c47a3a 5px,#b86c2c 5px,#b86c2c 10px);}
        .bl-load .lo-bar .seg.vent{background:#e2cda3;}
        .bl-load .lo-times{display:flex;justify-content:space-between;gap:8px;font-size:14px;color:var(--ink2);}
        .bl-load .lo-times b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--crust2);}
        .bl-load .lo-times .vent{color:#a8401a;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;}
        .bl-pool{border:1.5px solid var(--line);border-radius:8px;background:var(--paper2);padding:12px 16px;margin:16px 0 20px;}
        .bl-pool-hd{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--crust2);font-weight:600;margin-bottom:8px;}
        .bl-pool-row{display:flex;align-items:baseline;gap:12px;padding:4px 0;border-top:1px dashed var(--line);}
        .bl-pool-row:first-of-type{border-top:none;}
        .bl-pool-row .pr-nm{font-family:'Fraunces',serif;font-weight:600;font-size:15px;color:var(--ink);flex:1;min-width:0;}
        .bl-pool-row .pr-fig{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .bl-pool-row .pr-rem{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;color:var(--crust2);min-width:118px;text-align:right;}
        .bl-pool-row .pr-rem.done{color:#3a7d44;} .bl-pool-row .pr-rem.over{color:var(--alert);}
        .bl-pool-row.over .pr-nm{color:var(--alert);}
        @media(max-width:600px){.bl-mixday{gap:12px;}.bl-mixday-note{max-width:none;}}
        .bl-session-hd .ss-no{font-family:'Fraunces',serif;font-weight:600;font-size:18px;color:var(--ink);}
        .bl-session-hd .ss-start{display:flex;align-items:center;gap:8px;}
        .bl-session-hd .ss-start label{font-size:14px;color:var(--ink2);}
        .bl-sessempty{font-size:14px;color:var(--ink2);opacity:.7;padding:4px 0 8px;}
        .bl-rec-sessions{margin-top:12px;padding-top:12px;border-top:1px dashed var(--line);}
        .bl-sess-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid #f3ece0;}
        .bl-sess-row:last-of-type{border-bottom:none;}
        .bl-sess-row .ss-no{font-family:'Fraunces',serif;font-weight:600;font-size:14px;color:var(--crust2);min-width:72px;}
        .bl-sess-row input[type="date"]{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);}
        .bl-sess-row .ss-lv-auto{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:14px;color:var(--crust2);}
        .bl-sess-row .ss-lv{width:58px;}
        .bl-sess-row .ss-lvu{font-size:14px;color:var(--ink2);}
        .bl-sess-row.over .ss-no,.bl-sess-row.over .ss-lv-auto{color:var(--alert);}
        .bl-addrow{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--crust2);background:transparent;border:1.5px dashed var(--crust);border-radius:8px;padding:8px 12px;cursor:pointer;margin-top:8px;}
        .bl-addrow:hover{background:var(--paper2);}
        .bl-date-schedules{display:flex;flex-direction:column;gap:16px;margin-top:16px;}
        .bl-datesect{border:1.5px solid var(--line);border-radius:8px;overflow:hidden;}
        .bl-datesect-hd{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:12px 16px;background:var(--paper2);border-bottom:1.5px solid var(--line);}
        .bl-datesect-hd .ds-date{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:16px;color:var(--crust2);}
        .bl-datesect-hd .ss-start{display:flex;align-items:center;gap:8px;margin-left:auto;}
        .bl-datesect-hd .ss-start label{font-size:14px;color:var(--ink2);}
        .bl-datesect .bl-preheat{margin:12px 16px 8px;border-radius:8px;}
        .bl-datesect .bl-loads{padding:0 12px 12px;display:flex;flex-direction:column;gap:8px;}
        .dc-bake{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);}
        .bl-slide{position:relative;display:flex;background:var(--seg);border-radius:12px;padding:4px;margin:0 0 20px;max-width:560px;}
        .bl-slide-thumb{position:absolute;top:4px;bottom:4px;background:var(--chrome);border-radius:12px;transition:left .22s cubic-bezier(.3,.7,.2,1);}
        .bl-slide button{position:relative;flex:1;height:44px;border:none;background:transparent;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:600;color:var(--ink2);cursor:pointer;border-radius:12px;transition:color .18s;}
        .bl-slide button.on{color:var(--chrome-t);}
        @media (prefers-reduced-motion:reduce){.bl-slide-thumb{transition:none;}}
        .bl-starter{max-width:760px;}
        .bl-st-hero{display:flex;align-items:center;justify-content:space-between;gap:16px;background:var(--chrome2);border-radius:16px;padding:20px 20px;margin-bottom:20px;}
        .bl-st-name{font-family:'Fraunces',serif;font-weight:600;font-size:24px;color:var(--chrome-t);line-height:1;}
        .bl-st-est{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;letter-spacing:2px;text-transform:uppercase;color:var(--chrome-m);font-weight:600;margin-top:8px;}
        .bl-st-status{display:flex;align-items:center;gap:12px;background:rgba(245,239,227,.07);border:1px solid rgba(245,239,227,.13);border-radius:12px;padding:8px 16px;}
        .bl-st-status .sts-dot{width:11px;height:11px;border-radius:50%;flex:none;}
        .bl-st-status .sts-text{display:flex;flex-direction:column;line-height:1.25;}
        .bl-st-status .sts-text b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--chrome-t);}
        .bl-st-status .sts-text span{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--chrome-m);}
        .bl-st-status.fresh .sts-dot{background:#6fae54;box-shadow:0 0 0 3px rgba(111,174,84,.25);}
        .bl-st-status.due .sts-dot{background:#d9a93b;box-shadow:0 0 0 3px rgba(217,169,59,.25);}
        .bl-st-status.overdue .sts-dot{background:#cf5347;box-shadow:0 0 0 3px rgba(207,83,71,.25);}
        .bl-st-panel{background:var(--cream);border:1.5px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px;box-shadow:0 2px 8px rgba(26,15,7,.04);}
        .bl-st-panel h3{font-family:'Fraunces',serif;font-size:20px;margin:0 0 12px;font-weight:600;display:flex;align-items:center;gap:8px;}
        .bl-st-panel h3::before{content:'◆';font-size:14px;color:var(--crust);}
        .bl-st-feedtop{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:8px;}
        .bl-st-feedtop .bl-field2{flex:1;min-width:96px;}
        .bl-st-subhead{font-size:14px;letter-spacing:1.2px;text-transform:uppercase;color:var(--sand);font-weight:600;margin:16px 0 8px;}
        .bl-st-recipe{background:var(--chrome2);border-radius:12px;padding:16px 16px;margin-top:16px;}
        .bl-st-recipe .str-hd{font-family:'Fraunces',serif;font-weight:600;font-size:16px;color:var(--chrome-t);margin-bottom:8px;}
        .bl-st-recipe .str-row{display:flex;justify-content:space-between;align-items:baseline;padding:4px 0;border-bottom:1px solid rgba(245,239,227,.1);font-size:14px;color:var(--chrome-m);}
        .bl-st-recipe .str-row:last-child{border-bottom:none;}
        .bl-st-recipe .str-row b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--chrome-t);font-weight:600;}
        .bl-st-recipe .str-row.sub{padding-left:16px;font-size:14px;opacity:.85;}
        .bl-st-recipe .str-row.sub span::before{content:'└ ';opacity:.5;}
        .bl-st-recipe .str-row.tot{margin-top:4px;border-top:1.5px solid rgba(245,239,227,.2);padding-top:8px;}
        .bl-st-recipe .str-row.tot b{font-size:14px;color:var(--crust);}
        .bl-st-fridgenote{font-size:14px;color:var(--ink2);line-height:1.5;margin-top:12px;background:var(--tint-c);border-radius:8px;padding:12px 12px;}
        .bl-st-inline-num{width:50px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1.5px solid var(--line);border-radius:6px;margin-left:4px;}
        .bl-feed-btn{align-self:flex-end;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--chrome-t);background:var(--crust);border:none;border-radius:8px;padding:8px 16px;cursor:pointer;height:fit-content;}
        .bl-feed-btn:hover{background:var(--crust2);}
        .bl-st-caltext{font-size:14px;color:var(--ink2);line-height:1.4;margin-bottom:8px;}
        .bl-st-cal{display:flex;flex-direction:column;gap:8px;margin-bottom:8px;}
        .bl-subhead{font-size:14px;letter-spacing:1.2px;text-transform:uppercase;color:var(--sand);font-weight:600;margin:16px 0 8px;}
        .bl-lev-sh{display:flex;align-items:center;gap:8px;}
        .bl-lev-starter{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;letter-spacing:.5px;color:var(--crust);}
        .bl-lev-section{border:1.5px solid var(--passive-line);border-radius:12px;padding:12px;background:var(--paper);margin-bottom:4px;}
        .bl-lev-section .bl-fixed{margin-bottom:12px;}
        .bl-lev-grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px;}
        @media (max-width:600px){.bl-lev-grid{grid-template-columns:1fr 1fr;}}
        .bl-lev-grid .wrap2{display:flex;align-items:center;gap:4px;}
        .bl-lev-grid .wrap2 input{width:100%;}
        .bl-lev-grid .wrap2 .pc{font-size:14px;color:var(--ink2);}
        .bl-lev-exp{display:flex;flex-direction:column;gap:4px;margin-bottom:8px;}
        .bl-lev-exp label{font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--sand);font-weight:600;}
        .bl-lev-expnote{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--cream);color:var(--ink);width:100%;}
        .bl-lev-hint{font-size:14px;color:var(--ink2);line-height:1.4;font-style:italic;}
        .bl-rec-title{font-family:'Fraunces',serif;font-weight:600;font-size:18px;color:var(--ink);line-height:1.2;}
        .bl-rec-none{font-style:italic;font-size:14px;color:var(--ink2);font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:400;}
        .bl-loadsel-core{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--paper2);color:var(--crust2);width:100%;}
        .bl-remix-btn{width:100%;margin-top:12px;padding:12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--crust);background:var(--white);border:1.5px solid var(--crust);border-radius:8px;cursor:pointer;}
        .bl-remix-btn:hover{background:var(--paper2);}
        .bl-recipe-card{position:relative;border:1.5px solid var(--line);border-radius:12px;background:var(--cream);padding:0;cursor:pointer;transition:border-color .15s,box-shadow .15s;overflow:hidden;box-shadow:0 2px 8px rgba(26,15,7,.04);}
        .bl-recipe-card:hover{border-color:var(--crust);box-shadow:0 4px 16px rgba(26,15,7,.1);}
        .bl-recipe-card.remix{border-color:#c5b4e3;}
        .brc-band .brc-name{font-family:'Fraunces',serif;font-weight:600;font-size:18px;color:var(--chrome-t);padding-right:24px;}
        .bl-recipe-card.remix .brc-band{background:#2a1840;}
        .brc-body{padding:12px 16px 12px;display:flex;flex-direction:column;gap:4px;}
        .brc-body .brc-meta{font-size:14px;color:var(--ink2);line-height:1.4;}
        .bl-recipe-card .brc-del{position:absolute;top:9px;right:9px;width:24px;height:24px;border:none;background:transparent;color:var(--chrome-m);font-size:14px;cursor:pointer;border-radius:4px;}
        .bl-recipe-card .brc-del:hover{background:rgba(255,100,100,.2);color:#fca5a5;}
        .bl-helpbtn{width:100%;margin-top:12px;padding:12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--crust2);background:var(--white);border:1.5px solid var(--crust);border-radius:8px;cursor:pointer;}
        .help-overlay{--tint:#FFFDF8;--white:#FFFFFF;--cream:#FFFDF8;--ink:#241508;--ink2:#7a5a3a;--line:#d4c4a8;--crust:#b5651d;--crust2:#8a4a14;font-family:'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);position:fixed;inset:0;z-index:300;background:rgba(26,15,7,.5);display:flex;align-items:flex-end;justify-content:center;}
        .help-sheet{width:100%;max-width:680px;height:min(90vh,780px);background:var(--cream);border-radius:16px 16px 0 0;display:flex;flex-direction:column;box-shadow:0 -8px 40px rgba(0,0,0,.3);overflow:hidden;}
        /* the overlay sits outside .bl-root, so it carries its own palette (light and dark) */
        html:has(.bl-root.dark) .help-overlay{--tint:#2A2219;--white:#2A2219;--cream:#211B15;--ink:#F3ECDF;--ink2:#BDB09E;--line:#3B3228;--crust:#D08A4F;--crust2:#E3A06A;}
        @media (min-width:760px){.help-overlay{align-items:center;}.help-sheet{border-radius:16px;height:min(82vh,740px);}}
        .help-hd{display:flex;align-items:center;gap:8px;padding:12px 16px;background:#2a1c10;color:#FFFDF8;}
        .help-title{flex:1;min-width:0;display:flex;flex-direction:column;}
        .help-title b{font-family:'Fraunces',serif;font-size:18px;}
        .help-title span{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        .help-hd button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--tint);background:rgba(245,239,227,.14);border:none;border-radius:8px;padding:8px 12px;cursor:pointer;}
        .help-hd .help-x{font-size:20px;line-height:1;padding:8px 12px;}
        .help-list{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px;-webkit-overflow-scrolling:touch;}
        .help-empty p{margin:0 0 12px;font-size:14px;color:var(--ink2);line-height:1.45;}
        .help-chips{display:flex;flex-wrap:wrap;gap:8px;}
        .help-chips button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:8px 12px;border:1.5px solid var(--crust);background:var(--white);color:var(--crust2);border-radius:999px;cursor:pointer;}
        .help-msg{max-width:92%;padding:12px 12px;border-radius:16px;font-size:14px;line-height:1.45;word-wrap:break-word;overflow-wrap:anywhere;}
        .help-msg p{margin:0 0 8px;} .help-msg p:last-child{margin-bottom:0;} .help-msg ul{margin:0 0 8px;padding-left:20px;} .help-msg li{margin-bottom:4px;}
        .help-msg.user{align-self:flex-end;background:var(--crust2);color:var(--on-ink);border-bottom-right-radius:4px;}
        .help-msg.assistant{align-self:flex-start;background:var(--white);border:1px solid var(--line);color:var(--ink);border-bottom-left-radius:4px;}
        .help-think{color:var(--ink2);font-style:italic;}
        .help-err{align-self:stretch;display:flex;gap:12px;align-items:center;justify-content:space-between;font-size:14px;color:var(--alert);background:#fdecea;border-radius:12px;padding:12px 12px;}
        .help-err button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;border:none;background:var(--alert);color:var(--on-ink);border-radius:8px;padding:8px 12px;cursor:pointer;flex:none;}
        .help-foot{border-top:1px solid var(--line);padding:8px 12px 12px;background:var(--tint);}
        .help-note{font-size:14px;color:var(--ink2);margin-bottom:8px;}
        .help-photochip{display:inline-flex;align-items:flex-start;gap:4px;margin-bottom:8px;}
        .help-photochip img{height:56px;width:auto;border-radius:8px;border:1px solid var(--line);}
        .help-photochip button{border:none;background:var(--alert);color:var(--on-ink);border-radius:50%;width:22px;height:22px;line-height:1;cursor:pointer;font-size:14px;}
        .help-row{display:flex;gap:8px;align-items:flex-end;}
        .help-photo{flex:none;width:44px;height:44px;display:flex;align-items:center;justify-content:center;font-size:20px;border:1.5px solid var(--line);border-radius:12px;background:var(--white);cursor:pointer;}
        .help-photo input{display:none;}
        .help-input{flex:1;min-width:0;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;padding:12px 12px;border:1.5px solid var(--line);border-radius:12px;resize:none;background:var(--white);color:var(--ink);box-sizing:border-box;}
        .help-send{flex:none;height:44px;padding:0 20px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:700;color:var(--on-ink);background:var(--crust2);border:none;border-radius:12px;cursor:pointer;}
        .help-send:disabled,.help-input:disabled{opacity:.5;cursor:default;}
        @media print { .help-overlay { display: none !important; } }
        .bl-cap.bl-equip{flex-direction:column;align-items:stretch;}
        .eq-pick{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end;width:100%;}
        .bl-cap.bl-equip .bl-field{width:290px;max-width:100%;} .bl-equip .bl-field select{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);}
        .eq-notes{display:flex;flex-direction:column;gap:4px;align-items:flex-start;}
        .eq-warn{color:var(--alert);font-size:14px;font-weight:600;}
        .eq-bakenote{flex-basis:100%;}
        .eq-link{border:none;background:none;padding:0;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:700;color:var(--crust2);text-decoration:underline;cursor:pointer;}
        .eq-ro{flex:1 1 260px;} .eq-roval{font-size:14px;color:var(--ink);line-height:1.4;padding-top:2px;} .eq-roval span{color:var(--ink2);font-size:14px;} .eq-sub{font-family:'Fraunces',serif;font-size:16px;margin:20px 0 8px;color:var(--crust2);}
        .eq-intro{font-size:14px;color:var(--ink2);line-height:1.45;margin:0 0 8px;max-width:640px;}
        .eq-card{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;border:1.5px solid var(--line);border-radius:12px;background:var(--tint);padding:12px 16px;margin-bottom:12px;}
        .eq-card .bl-field{margin:0;width:150px;} .eq-card .eq-name{width:240px;max-width:100%;}
        .eq-card .bl-field input{width:100%;box-sizing:border-box;}
        .eq-del{margin-left:auto;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:8px 12px;border:1.5px solid var(--line);background:var(--white);color:var(--ink2);border-radius:8px;cursor:pointer;}
        .eq-del.armed{background:var(--alert);border-color:var(--alert);color:var(--on-ink);}
        .eq-head{margin-bottom:8px;} .eq-cols{display:grid;grid-template-columns:1fr;gap:4px 32px;align-items:start;}
        @media (min-width:900px){.eq-cols{grid-template-columns:1fr 1fr;}} @media (min-width:1300px){.eq-cols{grid-template-columns:1fr 1fr 1fr;}}
        .eq-sub{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);margin:16px 0 12px;}
        .eq-card{display:flex;flex-direction:column;align-items:stretch;gap:16px;border:1px solid var(--line);border-radius:16px;background:var(--cream);padding:20px;margin-bottom:16px;}
        .eq-card .bl-field,.eq-card .eq-name{width:100%;margin:0;} .eq-trio{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;} .eq-trio .bl-field label{min-height:2.6em;}
        @media (max-width:560px){.eq-trio{grid-template-columns:1fr;} .eq-trio .bl-field label{min-height:0;}}
        .eq-col .bl-add{width:100%;} .eq-del{padding:0;}
        .eq-duo{display:grid;grid-template-columns:1fr 1fr;gap:12px;} @media (max-width:600px){.eq-duo{grid-template-columns:1fr;}}
        .eq-note{margin:-4px 0 0;font-size:14px;color:var(--ink2);line-height:1.45;}
        .eq-del{margin:0;align-self:flex-start;border:none;background:none;min-height:44px;padding:0;font-size:16px;font-weight:600;color:var(--ink);} .eq-del:hover{color:var(--alert);text-decoration:underline;} .eq-del.armed{padding:0 16px;border-radius:12px;}
        .bl-lev-sugar{display:flex;flex-wrap:wrap;gap:12px;margin:8px 0;align-items:flex-end;}
        .bl-lev-sugar .bl-field2{flex:1 1 200px;min-width:0;}
        .bl-lev-sugar .bl-sub-note{display:block;margin-left:0;}
        .bl-lev-sugar .ing-name{font-family:'Hanken Grotesk',sans-serif;font-size:14px;padding:8px 12px;}
        .bl-lev-sugar .wrap2{display:flex;align-items:center;gap:8px;}
        .when-end{display:flex;align-items:center;gap:8px;flex:0 1 192px;min-width:0;}
        .when-sel{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);flex:1 1 auto;min-width:0;}
        .bl-when{font-style:normal;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:700;color:var(--crust2);}
        .bl-eggnote{font-style:normal;font-weight:400;color:var(--ink2);font-size:.88em;}
        .bl-ai-recipe{margin-bottom:20px;border:1.5px solid var(--line);border-radius:12px;background:var(--tint);overflow:hidden;}
        .bl-ai-recipe-toggle{width:100%;display:flex;align-items:center;gap:8px;padding:12px 16px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--crust2);background:transparent;border:none;cursor:pointer;text-align:left;}
        .bl-ai-dot{width:7px;height:7px;border-radius:50%;background:var(--crust);flex:none;}
        .bl-ai-recipe-body{padding:16px;display:flex;flex-direction:column;gap:8px;}
        .bl-ai-recipe-input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);resize:vertical;box-sizing:border-box;}
        .bl-ai-recipe-actions{display:flex;align-items:center;gap:12px;}
        .bl-ai-recipe-error{font-size:14px;color:var(--alert);}
        .bl-ai-recipe-preview{display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px dashed var(--line);}
        .bl-ai-recipe-rationale{font-size:14px;color:var(--ink);line-height:1.5;}
        .bl-ai-recipe-summary{font-family:'Fraunces',serif;font-size:14px;font-weight:600;color:var(--crust2);}
        .bl-ai-recipe-note{font-size:14px;color:var(--ink2);}
        .bl-ai-recipe-confirm{display:flex;gap:12px;align-items:center;}
        .bl-ai-recipe-diff{display:flex;flex-direction:column;gap:4px;}
        .bl-ai-diff-row{display:flex;align-items:baseline;gap:8px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;flex-wrap:wrap;}
        .bl-ai-diff-field{font-weight:700;color:var(--ink);min-width:90px;}
        .bl-ai-diff-before{color:var(--ink2);text-decoration:line-through;}
        .bl-ai-diff-arrow{color:var(--ink2);}
        .bl-ai-diff-after{color:var(--crust2);font-weight:600;}
        .bl-re-form{display:flex;flex-direction:column;gap:12px;}
        .bl-re-row{display:flex;gap:12px;flex-wrap:wrap;}
        .bl-re-row .bl-field2{width:120px;flex:1;}
        .bl-re-name-input{width:100%;font-family:'Fraunces',serif;font-weight:600;font-size:18px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);}
        .bl-promote-btn{padding:12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:#5a3fa0;background:#ede8f8;border:none;border-radius:8px;cursor:pointer;}
        .bl-ingwrap{position:relative;display:flex;align-items:center;flex:1;min-width:0;}
        .bl-ingwrap .ing-name{flex:1;min-width:0;width:100%;padding-right:32px;}
        .bl-ingdrop-btn{position:absolute;right:4px;width:24px;height:100%;border:none;background:transparent;color:var(--ink2);cursor:pointer;font-size:14px;display:flex;align-items:center;justify-content:center;}
        .bl-ingdrop{position:absolute;top:100%;left:0;right:0;z-index:200;background:var(--white);border:1.5px solid var(--crust);border-radius:8px;box-shadow:0 6px 18px rgba(42,29,18,.14);max-height:280px;overflow-y:auto;margin-top:4px;}
        .bl-ingdrop-grp{padding:8px 12px 4px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:1.4px;text-transform:uppercase;color:var(--crust2);font-weight:700;background:var(--paper);border-top:1px solid var(--line);}
        .bl-ingdrop-grp:first-child{border-top:none;}
        .bl-ingdrop-item{padding:8px 12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink);cursor:pointer;}
        .bl-ingdrop-item:hover{background:var(--paper2);}
        .bl-ingdrop-empty{padding:8px 12px;font-size:14px;color:var(--ink2);font-style:italic;}
        .bl-rec-top{display:grid;grid-template-columns:1fr 64px 78px;gap:8px;align-items:end;margin-bottom:8px;}
        .bl-rec-top.two{grid-template-columns:1fr 120px;}
        .bl-rec-top label{display:block;font-size:14px;letter-spacing:.5px;text-transform:uppercase;color:var(--ink2);margin-bottom:4px;}
        .bl-rec-top select{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);cursor:pointer;}
        .bl-rec-top input.n{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);}
        .bl-save.saved{background:transparent;color:var(--ink2);border-color:var(--line);cursor:default;}
        .bl-subhead{font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--crust2);font-weight:600;margin:12px 0 8px;}
        .ing-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;}
        .ing-row .bl-ingwrap,.liq-row .bl-ingwrap{flex:1 1 130px;min-width:130px;}
        .ing-name{flex:1;min-width:0;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);}
        .ing-pct{display:flex;align-items:center;width:80px;flex:none;position:relative;}
        .ing-pct input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 16px 8px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);text-align:right;}
        .ing-pct em{position:absolute;right:7px;font-style:normal;font-size:14px;color:var(--ink2);pointer-events:none;}
        .ing-pct.main{background:var(--paper2);border:1.5px dashed var(--line);border-radius:6px;padding:8px 8px;justify-content:flex-end;gap:4px;white-space:nowrap;overflow:hidden;}
        .ing-pct.main span{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;color:var(--crust2);} .ing-pct.main em{position:static;}
        .ing-pct.main b{position:absolute;left:6px;font-size:14px;letter-spacing:.5px;text-transform:uppercase;color:var(--crust);font-weight:700;}
        .ing-x{width:28px;height:30px;flex:none;border:1.5px solid var(--line);background:var(--white);border-radius:6px;cursor:pointer;color:var(--ink2);font-size:14px;line-height:1;display:flex;align-items:center;justify-content:center;padding:0;}
        .ing-x:hover{background:var(--alert);border-color:var(--alert);color:var(--on-ink);} .ing-x.ph{visibility:hidden;cursor:default;}
        .ing-empty{font-size:14px;color:var(--ink2);font-style:italic;opacity:.7;margin-bottom:8px;}
        .bl-add{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;cursor:pointer;border-radius:6px;padding:4px 12px;border:1.5px dashed var(--crust);background:transparent;color:var(--crust2);margin-top:2px;}
        .bl-add:hover{background:var(--paper2);}
        .bl-fixed{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px 12px;}
        .bl-fixed .cell label{display:block;font-size:14px;letter-spacing:.3px;color:var(--ink2);margin-bottom:4px;}
        .bl-fixed .cell .wrap{position:relative;}
        .bl-fixed .cell input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 20px 4px 8px;border:1.5px solid var(--line);border-radius:5px;background:var(--white);}
        .bl-fixed .cell .pc{position:absolute;right:6px;top:50%;transform:translateY(-50%);font-size:14px;color:var(--ink2);pointer-events:none;}
        .bl-typesum{margin-top:12px;font-size:14px;color:var(--ink2);line-height:1.5;border-top:1px dashed var(--line);padding-top:8px;}
        .bl-typesum b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--crust2);} .bl-warn{color:var(--alert);font-weight:600;}
        .bl-cap{display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap;margin-top:16px;border-top:1.5px solid var(--line);padding-top:16px;}
        .bl-cap .bl-field{margin:0;width:190px;} .bl-cap .note{font-size:14px;color:var(--ink2);flex:1;min-width:160px;line-height:1.5;}
        table.bl-mix{border-collapse:collapse;width:100%;font-size:14px;}
        table.bl-mix th,table.bl-mix td{padding:8px 12px;text-align:right;white-space:nowrap;border-bottom:1px solid var(--line);}
        table.bl-mix th{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;letter-spacing:.5px;text-transform:uppercase;color:var(--ink2);background:var(--paper2);font-weight:600;}
        table.bl-mix td{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;} table.bl-mix td.l,table.bl-mix th.l{text-align:left;}
        table.bl-mix tr td:first-child{font-weight:600;color:var(--crust2);}
        table.bl-mix tr.tot td{background:var(--paper);font-weight:600;border-top:1.5px solid var(--ink);}
        .bl-legend{display:flex;gap:16px;flex-wrap:wrap;font-size:14px;color:var(--ink2);margin-bottom:12px;align-items:center;}
        .bl-legend span{display:inline-flex;align-items:center;gap:8px;}
        .sw{width:16px;height:11px;border-radius:2px;} .sw.a{background:var(--active);} .sw.p{background:var(--passive);border:1px solid var(--passive-line);} .sw.x{background:repeating-linear-gradient(45deg,var(--alert),var(--alert) 3px,#fff 3px,#fff 6px);}
        .bl-hint{font-size:14px;color:var(--ink2);margin:0 0 12px;font-style:italic;}
        .bl-chart-wrap{overflow-x:auto;border:1.5px solid var(--line);border-radius:12px;background:var(--paper);padding:16px 0 8px;min-width:0;max-width:100%;}
        .bl-axis{position:relative;height:20px;margin-left:108px;} .bl-tick{position:absolute;top:0;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);transform:translateX(-50%);} .bl-tick::after{content:'';position:absolute;left:50%;top:15px;width:1px;height:6px;background:var(--line);}
        .bl-rowline{position:relative;height:42px;border-top:1px solid var(--line);}
        .bl-rowlabel{position:absolute;left:0;top:0;width:100px;height:100%;display:flex;flex-direction:column;justify-content:center;padding-left:4px;overflow:hidden;}
        .bl-rowlabel .b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;color:var(--crust2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        .bl-rowlabel .t{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .bl-track{position:absolute;left:108px;right:0;top:0;bottom:0;cursor:grab;} .bl-track.grabbing{cursor:grabbing;}
        .bl-gridcol{position:absolute;top:0;bottom:0;width:1px;background:var(--line);opacity:.5;}
        .bl-bar{position:absolute;top:8px;height:26px;border-radius:4px;display:flex;align-items:center;padding:0 8px;overflow:hidden;font-size:14px;white-space:nowrap;pointer-events:auto;cursor:grab;}
        .bl-track.grabbing .bl-bar{cursor:grabbing;}
        .bl-bar.p{background:var(--passive);border:1px solid var(--passive-line);color:var(--ink2);}
        .bl-bar.a{background:var(--active);color:var(--on-ink);font-weight:600;box-shadow:0 1px 3px rgba(140,74,20,.3);}
        .bl-bar.x{background:repeating-linear-gradient(45deg,var(--alert),var(--alert) 4px,#d9534f 4px,#d9534f 8px);color:#fff;font-weight:700;box-shadow:0 0 0 1.5px var(--alert);}
        .bl-tip{position:fixed;z-index:60;pointer-events:none;background:var(--ink);color:var(--paper);border-radius:8px;padding:8px 12px;box-shadow:0 6px 22px rgba(0,0,0,.3);transform:translate(12px,-118%);min-width:118px;}
        .bl-tip .b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:1.5px;text-transform:uppercase;color:var(--passive);} .bl-tip .n{font-family:'Fraunces',serif;font-weight:600;font-size:16px;margin:2px 0 4px;line-height:1.1;} .bl-tip .d{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:#e7d3b1;} .bl-tip .x{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;color:#ffb3a7;margin-top:4px;}
        .bl-sched{margin-top:24px;} .bl-sched h3{font-family:'Fraunces',serif;font-size:16px;margin:0 0 4px;font-weight:600;} .bl-sched .sub{font-size:14px;color:var(--ink2);margin-bottom:12px;}
        .bl-item.hit{border-color:var(--alert);background:var(--alert-bg);} .bl-item .tm{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;font-size:14px;} .bl-item .lb{font-size:14px;} .bl-item .lb b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;color:var(--crust2);font-size:14px;} .bl-item .dn{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);} .bl-item .flag{font-size:14px;font-weight:700;color:var(--alert);}
        .bl-note{font-size:14px;color:var(--ink2);margin-top:12px;line-height:1.5;}
        .bl-tabs{position:sticky;top:0;z-index:90;background:var(--chrome);display:flex;gap:8px;margin:0 -22px 22px;padding:12px 20px;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;scroll-snap-type:x proximity;scrollbar-width:none;box-shadow:0 6px 18px -10px rgba(0,0,0,.5);transition:transform .25s ease;}
        .bl-tabs::-webkit-scrollbar{display:none;}
        .bl-tab{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:16px;letter-spacing:.2px;cursor:pointer;border:none;background:rgba(245,239,227,.08);color:var(--chrome-m);padding:12px 20px;border-radius:999px;display:flex;align-items:center;gap:8px;flex:0 0 auto;white-space:nowrap;scroll-snap-align:center;transition:background .15s,color .15s;}
        .bl-tab:hover{color:var(--chrome-t);background:rgba(245,239,227,.15);}
        .bl-tab.on{background:var(--crust);color:var(--on-ink);}
        .bl-tab .num{display:none;}
        .bl-tab .tlabel{display:none;}
        .bl-tab .tshort{display:inline;}
        .bl-home{max-width:none;margin:0;padding-top:32px;} .bl-home.bl-home-cap{max-width:1040px;} .td-run .rn-card{margin-top:2px;}
        .bl-home-hd{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:24px;padding-bottom:20px;border-bottom:1.5px solid var(--line);}
        .bl-home-actions{display:flex;justify-content:flex-end;margin-bottom:20px;}
        .bl-newday{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--chrome-t);background:var(--chrome2);border:none;border-radius:8px;padding:12px 20px;cursor:pointer;white-space:nowrap;}
        .bl-newday:hover{background:var(--chrome);}
        .bl-daygrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;}
        .bl-daycard{position:relative;border:1.5px solid var(--line);border-radius:12px;background:var(--cream);padding:0;cursor:pointer;transition:border-color .15s,box-shadow .15s,transform .15s;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 2px 8px rgba(26,15,7,.04);}
        .bl-daycard:hover{border-color:var(--crust);box-shadow:0 6px 22px rgba(26,15,7,.12);transform:translateY(-2px);}
        .dc-band .dc-date{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--chrome-m);font-weight:600;}
        .dc-band .dc-name{font-family:'Fraunces',serif;font-weight:600;font-size:18px;color:var(--chrome-t);line-height:1.15;}
        .dc-body .dc-sum{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);font-weight:600;}
        .dc-body .dc-recipes{font-size:14px;color:var(--ink2);line-height:1.35;}
        .dc-status{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:700;letter-spacing:.02em;padding:4px 8px;border-radius:20px;border:1.5px solid var(--crust);color:var(--crust2);background:var(--white);cursor:pointer;white-space:nowrap;}
        .dc-status.done{border-color:var(--line);color:var(--ink2);background:var(--paper);}
        .bl-daycard.done{opacity:.62;}
        .bl-detach{margin:12px 0 2px;padding:12px 12px;border:1.5px solid #e9c47e;background:var(--tint);border-radius:12px;}
        .bl-detach-msg{font-size:14px;color:var(--crust2);line-height:1.35;margin-bottom:8px;}
        .bl-detach-acts{display:flex;flex-wrap:wrap;gap:8px;}
        .bl-detach-acts button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:8px 12px;border-radius:8px;cursor:pointer;border:1.5px solid;}
        .bl-detach-up{background:var(--crust);color:var(--on-ink);border-color:var(--crust2);}
        .bl-detach-remix{background:var(--white);color:var(--crust2);border-color:var(--crust);}
        .bl-detach-dismiss{background:var(--white);color:var(--ink2);border-color:var(--line);}
        .bl-profiles{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 8px;}
        .bl-prof-lbl{font-size:14px;color:var(--ink2);text-transform:uppercase;letter-spacing:.04em;}
        .bl-prof{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:2px 8px;}
        .bl-sub-note{font-size:14px;font-weight:400;color:var(--ink2);text-transform:none;letter-spacing:0;margin-left:8px;}
        .liq-row{display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;}
        .liq-row .ing-name{flex:1 1 120px;min-width:100px;}
        .liq-cell{display:flex;align-items:center;gap:4px;}
        .liq-cell input{width:54px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;text-align:right;background:var(--white);color:var(--ink);}
        .liq-cell em{font-size:14px;color:var(--ink2);font-style:normal;white-space:nowrap;}
        .bl-hyd-readout{margin:8px 0 4px;padding:8px 12px;background:var(--tint-c);border:1px solid var(--line-c);border-radius:8px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--teal);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;}
        .bl-hyd-solve{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
        .bl-hyd-solve input{width:76px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1.5px solid var(--line-c);border-radius:6px;background:var(--white);color:var(--ink);text-align:right;}
        .bl-hyd-need{font-size:14px;color:#155;}
        .bl-hyd-need.bad{color:var(--alert);font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;}
        .bl-hyd-solve button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 12px;border-radius:8px;border:1.5px solid var(--teal);background:var(--teal);color:var(--on-ink);cursor:pointer;}
        .bl-hyd-solve button:disabled{opacity:.4;cursor:default;}
        .bl-mixwater-btn.awake{background:transparent;color:var(--ink);border:1.5px solid var(--line);}
        .bl-mixwater-btn.awake:hover{background:var(--paper);}
        .bl-mixwater-btn.awake.on{background:var(--crust);color:var(--on-ink);border-color:var(--crust2);}
        .bl-awake-note{margin:-6px 0 12px;font-size:14px;color:var(--ink2);line-height:1.4;}
        .bl-awake-note.bad{color:var(--alert);}
        .pt-card{border:1.5px solid var(--line);border-radius:12px;background:var(--cream);padding:12px 12px;margin-bottom:12px;}
        .pt-card.item.nopr{border-color:#e9c47e;background:var(--tint);}
        .pt-h{font-family:'Fraunces',serif;font-weight:600;font-size:14px;color:var(--crust2);margin-bottom:8px;}
        .pt-top{display:flex;align-items:center;gap:8px;margin-bottom:8px;}
        .pt-name{flex:1;min-width:0;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:8px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);}
        .pt-per{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);white-space:nowrap;}
        .pt-per.bad{color:var(--alert);}
        .pt-row{display:flex;flex-wrap:wrap;gap:8px 12px;margin-bottom:8px;align-items:flex-end;}
        .pt-f{display:flex;flex-direction:column;gap:4px;font-size:14px;color:var(--ink2);flex:1 1 150px;min-width:0;}
        .pt-f.sm{flex:0 1 112px;}
        .pt-f input,.pt-f select{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);min-width:0;width:100%;box-sizing:border-box;}
        .pt-f select{font-family:'Hanken Grotesk',system-ui,sans-serif;}
        .pt-f input[type=text]{font-family:'Hanken Grotesk',system-ui,sans-serif;}
        .pt-f input:disabled{background:var(--paper);color:var(--ink2);}
        .pt-hint,.pt-empty{font-size:14px;color:var(--ink2);line-height:1.4;}
        .pt-empty{padding:12px 2px 16px;}
        .pt-bar{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px;}
        .pt-groups{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px;}
        .pt-chip{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:8px 12px;border:1.5px solid var(--line);background:var(--cream);color:var(--ink2);border-radius:999px;cursor:pointer;}
        .pt-chip.on{background:var(--chrome2);border-color:var(--chrome2);color:var(--chrome-t);}
        .pt-chip em{font-style:normal;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;opacity:.7;margin-left:8px;}
        .pt-search{width:100%;box-sizing:border-box;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);margin:0 0 8px;}
        .pt-grp{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:1.6px;text-transform:uppercase;color:var(--crust2);font-weight:700;margin:20px 2px 8px;}
        .pt-link{background:none;border:none;color:var(--crust2);text-decoration:underline;cursor:pointer;font:inherit;padding:0;}
        .sc-card{margin-bottom:16px;}
        .sc-card .ch-sub{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:400;font-size:14px;color:var(--ink2);margin-left:8px;}
        .sc-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;padding:8px 12px;border-bottom:1px solid var(--paper2);font-size:14px;}
        .sc-row:last-of-type{border-bottom:none;}
        .sc-name{font-weight:600;color:var(--ink);min-width:120px;}
        .sc-nums{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .sc-flag{font-size:14px;margin-left:auto;color:var(--ink2);}
        .sc-buf{display:flex;align-items:center;gap:8px;width:100%;font-size:14px;color:var(--ink2);cursor:pointer;} .sc-buf input[type=number]{width:58px;padding:4px 8px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);} .sc-buf .lbuffer-pct{display:inline-flex;align-items:center;gap:4px;}
        .lev-buf{margin:2px 0 8px;} .lev-buf-tog{display:inline-flex;align-items:center;gap:8px;cursor:pointer;} .lev-buf-note{font-size:14px;color:var(--ink2);margin-left:auto;}
        .sc-pct{display:flex;align-items:center;gap:8px;width:100%;font-size:14px;color:var(--ink2);} .sc-pct select{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:4px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);}
        .sd-buf{margin-top:8px;} .sc-buf input[type=checkbox]{accent-color:var(--crust);width:18px;height:18px;}
        .sc-row.short{background:#fdf0ef;} .sc-row.short .sc-flag{color:var(--alert);font-weight:700;}
        .sc-row.low{background:var(--tint);} .sc-row.low .sc-flag{color:var(--crust2);font-weight:700;}
        .sc-flag em{font-style:normal;font-weight:400;color:var(--ink2);} .sc-flag em.late{color:var(--alert);font-weight:700;}
        .sc-empty,.sc-note,.sc-missing{padding:12px 12px;font-size:14px;color:var(--ink2);line-height:1.4;}
        .sc-missing{border-top:1px solid var(--paper2);color:var(--crust2);}
        .cs-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:12px;}
        @media (max-width:640px){.cs-stats{grid-template-columns:repeat(2,1fr);}}
        .cs-stat{border:1.5px solid var(--line);border-radius:12px;background:var(--cream);padding:12px 12px;}
        .cs-stat .v{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:20px;color:var(--ink);}
        .cs-stat .l{font-size:14px;text-transform:uppercase;letter-spacing:.04em;color:var(--ink2);margin-top:2px;}
        .cs-stat.neg .v{color:var(--alert);}
        .cs-note{font-size:14px;color:var(--ink2);line-height:1.4;margin-bottom:12px;}
        .cs-warn{margin-bottom:12px;padding:8px 12px;border:1.5px solid #e9c47e;background:var(--tint);border-radius:8px;font-size:14px;color:var(--crust2);line-height:1.4;}
        .cs-warn button,.cs-lock button,.cs-deducted button{margin-left:8px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 8px;border-radius:6px;border:1px solid var(--crust);background:var(--white);color:var(--crust2);cursor:pointer;}
        .cs-lock{margin-bottom:12px;padding:8px 12px;border:1.5px solid var(--line);background:var(--paper);border-radius:8px;font-size:14px;color:var(--ink);}
        .cs-inputs{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:flex-end;margin-bottom:16px;}
        .cs-rental{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);padding-bottom:8px;}
        .cs-recipe{border:1.5px solid var(--line);border-radius:12px;background:var(--cream);padding:12px 16px;margin-bottom:12px;}
        .cs-rhead{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;}
        .cs-rname{font-family:'Fraunces',serif;font-weight:600;font-size:16px;color:var(--ink);}
        .cs-rloaves{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .cs-rin{display:flex;flex-wrap:wrap;gap:8px 12px;margin-bottom:8px;}
        .cs-lines{display:flex;flex-direction:column;gap:4px;font-size:14px;}
        .cs-lines>div{display:flex;justify-content:space-between;color:var(--ink2);}
        .cs-lines b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;color:var(--ink);}
        .cs-lines .tot{border-top:1px solid var(--line);padding-top:4px;margin-top:4px;} .cs-lines .tot b{font-size:14px;}
        .cs-lines .m b{color:var(--crust2);}
        .cs-rfoot{margin-top:8px;font-size:14px;color:var(--ink2);} .cs-rfoot b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--ink);}
        .cs-items{margin:4px 0 16px;font-size:14px;} .cs-items summary{cursor:pointer;color:var(--crust2);font-weight:600;padding:8px 0;}
        .cs-item{display:flex;gap:12px;padding:4px 0;border-bottom:1px solid var(--paper2);} .cs-item span:first-child{flex:1;} .cs-item span:nth-child(2){font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);} .cs-item b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;min-width:62px;text-align:right;}
        .cs-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:16px;padding-top:16px;border-top:1px solid var(--line);}
        .cs-btn{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:12px 16px;border-radius:8px;border:1.5px solid var(--crust2);background:var(--crust);color:var(--on-ink);cursor:pointer;min-height:44px;}
        .cs-btn.alt{background:var(--white);color:var(--crust2);} .cs-btn.ghost{background:transparent;color:var(--ink2);border-color:var(--line);} .cs-btn:disabled{opacity:.45;cursor:not-allowed;}
        .sd-box{margin:8px 0 4px;padding:12px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--cream);}
        .sd-tog{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;color:var(--ink);cursor:pointer;}
        .sd-tog input{width:16px;height:16px;accent-color:var(--crust);cursor:pointer;flex:none;}
        .sd-presets{display:flex;gap:8px;margin:8px 0 8px;flex-wrap:wrap;}
        .sd-presets button{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 12px;border-radius:8px;border:1.5px solid var(--crust);background:var(--white);color:var(--crust2);cursor:pointer;}
        .sd-presets button.on{background:var(--crust);color:var(--on-ink);border-color:var(--crust2);box-shadow:0 0 0 2px rgba(181,101,29,.25);}
        .sd-custom{align-self:center;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--ink2);font-style:italic;}
        .sd-row{display:flex;flex-wrap:wrap;gap:8px 12px;}
        .sd-f{display:flex;flex-direction:column;gap:4px;font-size:14px;color:var(--ink2);flex:1 1 140px;min-width:0;}
        .sd-f input,.sd-f select{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);min-width:0;width:100%;box-sizing:border-box;}
        .sd-f select{font-family:'Hanken Grotesk',system-ui,sans-serif;}
        .sd-read{margin-top:8px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);line-height:1.45;}
        .sd-warn{margin-top:8px;font-size:14px;color:var(--alert);line-height:1.35;}
        .bl-scald-call{margin:8px 12px 4px;padding:8px 12px;border:1.5px solid #e9c47e;background:var(--tint);border-radius:8px;font-size:14px;color:var(--crust2);line-height:1.4;}
        .bl-scald-call b{color:var(--ink);}
        .cs-confirm{font-size:14px;color:var(--ink);} .cs-deducted{font-size:14px;color:var(--ink2);} .cs-empty{font-size:14px;color:var(--ink2);padding:8px 0 12px;}
        .bl-hyd-readout b{font-size:14px;color:var(--teal);}
        .bl-hyd-note{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink2);margin-left:8px;}
        .brc-ai-row{display:flex;align-items:center;gap:8px;}
        .brc-ai-row label{font-size:14px;color:var(--ink2);display:flex;align-items:center;gap:4px;}
        .brc-ai-row label input{width:46px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 4px;border:1px solid var(--line);border-radius:5px;text-align:right;background:var(--white);}
        .brc-ai-btn{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 12px;border-radius:8px;border:1.5px solid var(--crust);background:var(--crust);color:var(--on-ink);cursor:pointer;}
        .brc-ai-btn:disabled{opacity:.6;cursor:default;}
        .brc-ai-err{margin-top:8px;font-size:14px;color:var(--alert);line-height:1.35;}
        .brc-ai-out{margin-top:8px;font-size:14px;color:var(--ink);line-height:1.42;}
        .brc-ai-sum{font-weight:600;margin-bottom:8px;}
        .brc-ai-sec{margin-top:8px;}
        .brc-ai-h{font-size:14px;text-transform:uppercase;letter-spacing:.05em;color:var(--crust2);margin-bottom:2px;}
        .brc-ai-li{margin:2px 0;padding-left:12px;position:relative;}
        .brc-ai-li:before{content:"·";position:absolute;left:3px;color:var(--ink2);}
        .brc-ai-raw{white-space:pre-wrap;}
        .bl-bass{margin:2px 0 12px;padding:8px 12px;background:var(--paper);border:1px solid var(--line);border-radius:8px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
        .bl-bass-tog{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--ink2);cursor:pointer;}
        .bl-bass-tog input{width:15px;height:15px;accent-color:var(--crust);cursor:pointer;flex:none;}
        .bl-bass-pct{display:flex;align-items:center;gap:4px;}
        .bl-bass-pct input{width:56px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1.5px solid var(--line);border-radius:6px;text-align:right;background:var(--white);color:var(--ink);}
        .bl-bass-pct em{font-size:14px;color:var(--ink2);font-style:normal;}
        .bl-bass-read{flex-basis:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);}
        .bl-notes-ta{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;line-height:1.45;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--cream);color:var(--ink);resize:vertical;box-sizing:border-box;}
        .bl-notes-row{padding:8px 0;border-top:1px solid var(--line);}
        .bl-notes-row:first-of-type{border-top:none;padding-top:2px;}
        .bl-notes-hd{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;margin-bottom:4px;}
        .bl-notes-nm{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;color:var(--ink);}
        .bl-notes-warn{font-size:14px;color:var(--ink2);font-style:italic;}
        .bl-dbuf{margin:0 0 16px;padding:12px 12px;background:var(--paper);border:1px solid var(--line);border-radius:8px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
        .bl-dbuf-tog{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--ink2);cursor:pointer;}
        .bl-dbuf-tog input{width:15px;height:15px;accent-color:var(--crust);cursor:pointer;flex:none;}
        .bl-dbuf-pct{display:flex;align-items:center;gap:4px;}
        .bl-dbuf-pct input{width:56px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1.5px solid var(--line);border-radius:6px;text-align:right;background:var(--white);color:var(--ink);}
        .bl-dbuf-pct em{font-size:14px;color:var(--ink2);font-style:normal;}
        .bl-dbuf-warn{flex-basis:100%;font-size:14px;color:var(--alert);line-height:1.35;}
        .dc-body .dc-bake{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--sand);}
        .bl-back{display:inline-flex;align-items:center;justify-content:center;order:0;color:var(--crust2);background:var(--white);border:1.5px solid var(--line);border-radius:8px;width:40px;height:40px;padding:0;cursor:pointer;flex:none;}
        .bl-back:hover{background:var(--paper2);color:var(--crust);}
        .bl-dayname{order:1;font-family:'Fraunces',serif;font-weight:600;font-size:24px;color:var(--chrome-t);background:transparent;border:none;border-bottom:1.5px solid transparent;padding:2px 2px;min-width:120px;flex:1;}
        .bl-dayname:hover{border-bottom-color:rgba(245,239,227,.25);} .bl-dayname:focus{outline:none;border-bottom-color:var(--crust);}
        .bl-dayname::placeholder{color:var(--chrome-m);}
        .bl-mininav.show{transform:translateY(0);}
        .bl-mininav button.on{background:var(--crust);color:var(--chrome-t);}
        .bl-build{border:1.5px solid var(--line);border-radius:12px;background:var(--cream);overflow:hidden;box-shadow:0 2px 8px rgba(26,15,7,.04);}
        .bl-build .bh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:12px 16px;background:var(--chrome2);border-bottom:none;}
        .bl-build .bh .bn{font-family:'Fraunces',serif;font-weight:600;font-size:16px;color:var(--chrome-t);}
        .bl-build .bh .bt{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--chrome-m);font-weight:600;}
        .bl-build .meta{display:flex;gap:16px;padding:8px 12px;border-bottom:1px dashed var(--line);font-size:14px;color:var(--ink2);}
        .bl-build .meta b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--crust2);}
        .bl-build .ing{display:flex;justify-content:space-between;gap:12px;padding:8px 12px;font-size:14px;border-bottom:1px solid var(--paper2);}
        .bl-build .ing:last-child{border-bottom:none;}
        .bl-build .ing .nm{color:var(--ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .bl-build .ing .g{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;color:var(--ink);flex:none;}
        .bl-build .ing.tot{background:var(--paper);font-weight:600;border-top:1.5px solid var(--ink);}
        .bl-build .ing.tot .nm{color:var(--crust2);}
        .bl-emptytab{text-align:center;padding:48px 20px;color:var(--ink2);font-size:14px;}
        .bl-shape{display:flex;gap:8px;flex-wrap:wrap;}
        .shp{flex:1 1 calc(50% - 6px);font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;padding:8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink2);cursor:pointer;}
        .shp.on{background:var(--crust2);border-color:var(--crust2);color:var(--paper);}
        .bl-build{cursor:pointer;transition:box-shadow .12s,border-color .12s,opacity .12s;min-width:0;}
        .bl-build:hover{border-color:var(--crust);}
        .bl-build.active{grid-column:span 2;border-color:var(--crust);box-shadow:0 5px 18px rgba(140,74,20,.2);}
        .bl-build.active .bh .bn{font-size:24px;}
        .bl-build.active .ing{font-size:14px;padding:8px 16px;}
        .bl-build.active .meta{font-size:14px;padding:12px 16px;}
        .bl-build.done{opacity:.5;}
        .bl-build.done .bh{background:var(--line);}
        .bl-donebtn{display:block;width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;padding:12px;border:none;background:var(--crust);color:var(--paper);cursor:pointer;}
        .bl-donebtn:hover{background:var(--crust2);}
        .bl-watertemp{font-style:normal;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;color:var(--teal);}
        .bl-modal-overlay{position:fixed;inset:0;z-index:200;background:rgba(26,15,7,.55);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);}
        .bl-modal{background:var(--cream);border-radius:16px;width:100%;max-width:440px;max-height:90vh;overflow-y:auto;box-shadow:0 24px 70px -14px rgba(0,0,0,.55);}
        .dtc{padding:20px;}
        .dtc-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px;}
        .dtc-head h3{font-family:'Fraunces',serif;font-weight:600;font-size:20px;color:var(--ink);margin:0;}
        .dtc-head p{font-size:14px;color:var(--ink2);margin:4px 0 0;line-height:1.4;}
        .dtc-close{flex:none;border:none;background:var(--paper2);color:var(--ink2);border-radius:8px;width:32px;height:32px;font-size:18px;line-height:1;cursor:pointer;}
        .dtc-close:hover{background:var(--line);}
        .dtc-grid{display:flex;flex-direction:column;gap:12px;margin-bottom:16px;}
        .dtc-field{display:flex;flex-direction:column;gap:4px;}
        .dtc-lbl{font-size:14px;font-weight:600;color:var(--ink2);}
        .dtc-inwrap{position:relative;display:flex;align-items:center;}
        .dtc-inwrap input{width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:16px;padding:12px 36px 12px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);text-align:right;}
        .dtc-inwrap input:focus{outline:none;border-color:var(--crust);}
        .dtc-inwrap em{position:absolute;right:12px;font-style:normal;font-size:14px;color:var(--ink2);pointer-events:none;}
        .dtc-hint{font-size:14px;color:var(--sand);}
        .dtc-result{display:flex;flex-direction:column;align-items:center;gap:4px;padding:16px;border-radius:12px;background:linear-gradient(180deg,var(--tint-c),var(--tint));border:1.5px solid var(--line-c);margin-bottom:16px;}
        .dtc-rlabel{font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--ink2);font-weight:600;}
        .dtc-rval{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:700;font-size:38px;line-height:1;color:var(--teal);}
        .dtc-rformula{font-size:14px;color:var(--sand);font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;margin-top:4px;text-align:center;}
        .dtc-apply{display:block;width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:16px;padding:16px;border:none;border-radius:12px;background:var(--crust);color:var(--paper);cursor:pointer;}
        .dtc-apply:hover{background:var(--crust2);}
        .bl-confirm{max-width:380px;padding:24px;}
        .bl-confirm h3{font-family:'Fraunces',serif;font-weight:600;font-size:20px;color:var(--ink);margin:0 0 8px;}
        .bl-confirm p{font-size:14px;color:var(--ink2);line-height:1.5;margin:0 0 20px;}
        .bl-confirm-acts{display:flex;gap:12px;}
        .bl-confirm-acts button{flex:1;font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;padding:12px;border-radius:8px;cursor:pointer;}
        .bl-confirm-cancel{border:1.5px solid var(--line);background:var(--white);color:var(--ink2);}
        .bl-confirm-cancel:hover{background:var(--paper2);}
        .bl-confirm .bl-confirm-warn{color:#8a2a1a;margin-top:-10px;}
        .brc-revert{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 12px;border-radius:8px;border:1.5px solid var(--line);background:var(--white);color:var(--crust2);cursor:pointer;} .brc-revert:hover{border-color:var(--alert);color:var(--alert);}
        .bl-confirm-del{border:none;background:var(--alert);color:var(--on-ink);}
        .bl-confirm-del:hover{background:#8f231c;}
        @media (max-width:560px){.bl-build.active{grid-column:1 / -1;}}
        .bl-rep-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(108px,1fr));gap:2px;background:var(--line);border:1.5px solid var(--line);border-radius:8px;overflow:hidden;margin-bottom:20px;}
        .bl-rep-stat{background:var(--tint);padding:12px 16px;}
        .bl-rep-stat .v{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:18px;font-weight:600;color:var(--ink);}
        .bl-rep-stat .l{font-size:14px;letter-spacing:.8px;text-transform:uppercase;color:var(--ink2);margin-top:2px;}
        .bl-rep-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start;}
        .bl-rep-grid>*{min-width:0;}
        @media (max-width:760px){.bl-rep-grid{grid-template-columns:1fr;}}
        .bl-card{border:1.5px solid var(--line);border-radius:8px;overflow:hidden;background:var(--tint);}
        .bl-card .ch{font-family:'Fraunces',serif;font-weight:600;font-size:14px;padding:12px 12px;background:var(--paper2);border-bottom:1.5px solid var(--line);color:var(--crust2);}
        .bl-line{display:flex;justify-content:space-between;gap:12px;padding:8px 12px;font-size:14px;border-bottom:1px solid var(--paper2);}
        .bl-line:last-child{border-bottom:none;}
        .bl-line .nm{color:var(--ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .bl-line .v{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;color:var(--ink);flex:none;}
        .bl-line.cat{background:var(--paper);font-size:14px;letter-spacing:1px;text-transform:uppercase;color:var(--ink2);font-weight:600;padding:4px 12px;}
        .bl-line.hi{background:var(--tint);} .bl-line.hi .v{color:var(--crust);}
        .bl-live-top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:20px;}
        .bl-clock{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;font-size:26px;color:var(--ink);}
        .bl-clock small{display:block;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink2);font-weight:400;letter-spacing:.3px;margin-top:2px;}
        .bl-anchor{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;border:1.5px solid var(--crust2);background:var(--crust2);color:var(--paper);border-radius:8px;padding:8px 16px;cursor:pointer;}
        .bl-anchor:hover{background:var(--crust);}
        .bl-hero.idle{border-color:var(--line);background:var(--tint);}
        .bl-hero.now{background:linear-gradient(180deg,#fbe3d6,var(--tint));}
        .bl-hero .lab{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;letter-spacing:2px;text-transform:uppercase;color:var(--crust2);font-weight:600;}
        .bl-hero .big{font-family:'Fraunces',serif;font-weight:700;font-size:24px;color:var(--ink);margin:8px 0 4px;line-height:1.12;}
        .bl-hero .when{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .bl-hero .when b{color:var(--crust);}
        .bl-then .row{display:grid;grid-template-columns:74px 1fr auto;gap:12px;align-items:center;padding:8px 12px;border-radius:8px;background:var(--paper);border:1px solid var(--line);}
        .bl-then .row.hit{border-color:var(--alert);background:var(--alert-bg);}
        .bl-then .nm{font-size:14px;} .bl-then .nm b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--crust2);}
        .bl-bstat .st{font-size:14px;color:var(--ink);margin-top:4px;}
        .bl-bstat .sub{font-size:14px;color:var(--ink2);font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;margin-top:2px;}
        .bl-bstat.attn{border-color:var(--crust);background:#fff3e6;}
        .bl-bstat.idle{opacity:.5;} .bl-bstat.done{opacity:.55;}
        .bl-anchor.ghost{background:transparent;color:var(--crust2);}
        .bl-anchor.ghost:hover{background:var(--paper2);}
        .bl-livestatus{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink);margin-bottom:16px;display:flex;align-items:center;gap:8px;}
        .bl-livestatus b{color:var(--crust2);}
        .bl-livestatus .dot{width:8px;height:8px;border-radius:50%;background:var(--alert);display:inline-block;}
        .lv-wrap{overflow-x:auto;overflow-y:hidden;border:1.5px solid var(--line);border-radius:12px;background:var(--paper);min-width:0;max-width:100%;-webkit-overflow-scrolling:touch;}
        .lv-inner{position:relative;}
        .lv-axis{position:relative;height:22px;border-bottom:1px solid var(--line);}
        .lv-tick{position:absolute;top:6px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);transform:translateX(-50%);}
        .lv-tick::before{content:'';position:absolute;left:50%;top:-6px;width:1px;height:6px;background:var(--line);}
        .lv-row{position:relative;border-bottom:1px solid var(--paper2);}
        .lv-row:last-child{border-bottom:none;}
        .lv-label{position:sticky;left:0;z-index:5;width:96px;height:100%;display:flex;flex-direction:column;justify-content:center;padding-left:12px;background:var(--paper);box-shadow:6px 0 7px -4px rgba(42,29,18,.14);}
        .lv-label .b{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;color:var(--crust2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        .lv-label .s{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        .lv-bar{position:absolute;top:16px;height:24px;border-radius:4px;display:flex;align-items:center;justify-content:center;overflow:hidden;}
        .lv-bar.a{background:var(--active);} .lv-bar.p{background:var(--passive);border:1px solid var(--passive-line);}
        .lv-lab.in{font-size:14px;font-weight:600;white-space:nowrap;padding:0 4px;}
        .lv-bar.a .lv-lab.in{color:#fff;} .lv-bar.p .lv-lab.in{color:var(--ink2);}
        .lv-lab.above{position:absolute;transform:translateX(-50%);font-size:14px;font-weight:600;white-space:nowrap;color:var(--crust2);pointer-events:none;z-index:2;}
        .lv-now{position:absolute;top:0;width:2px;background:var(--alert);z-index:3;pointer-events:none;}
        .lv-nowtag{position:absolute;top:0;left:50%;transform:translateX(-50%);background:var(--alert);color:var(--on-ink);font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;font-weight:600;padding:2px 4px;border-radius:0 0 5px 5px;white-space:nowrap;}
        .bl-livebtns{display:flex;gap:8px;flex-wrap:wrap;}
        .lv-screen.full{position:fixed;inset:0;z-index:100;margin:0;border:none;border-radius:0;background:var(--paper);padding:12px 16px 8px;display:flex;flex-direction:column;}
        .lv-screen.full .bl-note{display:none;}
        .lv-screen.full .bl-livestatus{margin-bottom:12px;}
        .lv-screen.full .lv-wrap{flex:1;min-height:0;overflow:auto;}
        /* bake Gantt — same engine as live timeline, ember palette */
        .lv-wrap.bake{background:#fbf3e4;border-color:#e4c9a0;}
        .lv-bar.pre{background:#cba24a;}
        .lv-bar.steam{background:#d98841;}
        .lv-bar.dry{background:#a0501a;}
        .lv-bar.pre .lv-lab.in{color:#3a2410;}
        .lv-bar.steam .lv-lab.in,.lv-bar.dry .lv-lab.in{color:#fff;}
        .bl-bakegantt-wrap{margin:12px 0 4px;}
        .bl-bakegantt-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:8px;}
        .bg-foot-note{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink2);}
        .bgleg{display:flex;gap:12px;}
        .bgk{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:var(--ink2);display:flex;align-items:center;gap:4px;}
        .bgk::before{content:"";width:11px;height:11px;border-radius:3px;display:inline-block;}
        .bgk.pre::before{background:#cba24a;}
        .bgk.steam::before{background:#d98841;}
        .bgk.dry::before{background:#a0501a;}
        .lv-row.recal{cursor:grab;touch-action:none;background:rgba(196,82,31,.05);}
        .lv-row.recal:active{cursor:grabbing;}
        .bl-recalhint{font-size:14px;color:var(--crust2);background:var(--tint);border:1px solid #f0d6b0;border-radius:8px;padding:8px 12px;margin-bottom:12px;line-height:1.4;}
        .bl-cond{display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap;margin-bottom:16px;padding-bottom:16px;border-bottom:1.5px solid var(--line);}
        .bl-inoccal .ic-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
        .bl-inoccal .ic-lab{font-family:'Fraunces',serif;font-weight:600;font-size:14px;color:var(--ink);width:54px;flex:none;}
        .bl-inoccal .ic-mid{font-size:14px;color:var(--ink2);}
        .bl-inoccal .ic-derived{margin-top:12px;font-size:14px;line-height:1.4;color:var(--crust2);font-weight:600;}
        .bl-inoccal .ic-derived.est{color:var(--ink2);font-weight:400;font-style:italic;}
        .bl-levcard.retarded{border-color:var(--blue);}
        .bl-levcard.retarded .lwater{background:linear-gradient(180deg,#e7eff5,var(--tint));}
        .bl-levcard.retarded .lwater .wt{color:var(--blue);}
        .bl-cond .bl-field2{width:150px;}
        .bl-levparams{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px;}
        .bl-levparams .nm{font-family:'Fraunces',serif;font-weight:600;font-size:14px;color:var(--ink);width:90px;flex:none;padding-bottom:8px;}
        .bl-levparams .bl-field2{width:96px;}
        /* Food safety — matrix: rows = fridges/stations, 3 reading columns */
        .fsm-rl .ing-x{position:absolute;top:5px;right:5px;width:24px;height:24px;font-size:14px;}
        .fsm-cell.ok{background:#f1f7ec;}
        .fsm-cell.bad{background:#fdf3f1;}
        .fsm-flag.ok{color:#3f7a2e;}
        .fsm-flag.bad{color:var(--alert);}
        /* Levain Gantt */
        .lg-bar.build{background:linear-gradient(90deg,#8a4a14,var(--crust));}
        .lg-bar.retard{background:repeating-linear-gradient(45deg,var(--blue),var(--blue) 5px,var(--blue) 5px,var(--blue) 10px);}
        .lg-mark.feed .lg-dot{background:var(--chrome-m);}
        .lg-mark.peak .lg-dot{background:#f0c000;}
        .lg-mark.mix .lg-dot{background:var(--crust);}
        .lg-mark.feed .lg-mlab{left:50%;}
        .lg-mark.peak .lg-mlab{top:auto;bottom:-2px;left:50%;color:#e8c44a;}
        .lg-mark.mix .lg-mlab{left:50%;color:var(--crust);}
        .lg-key.build::before{content:'';width:14px;height:8px;border-radius:2px;background:var(--crust);}
        .lg-key.retard::before{content:'';width:14px;height:8px;border-radius:2px;background:repeating-linear-gradient(45deg,var(--blue),var(--blue) 3px,var(--blue) 3px,var(--blue) 6px);}
        /* Bake Gantt */
        .bg-bar.steam{background:repeating-linear-gradient(45deg,#5a86a8,#5a86a8 4px,#6f97b5 4px,#6f97b5 8px);border-radius:3px 0 0 3px;}
        .bg-bar.dry{background:linear-gradient(90deg,var(--crust),#8a4a14);border-radius:0 3px 3px 0;}
        .bg-key.steam::before{content:'';width:14px;height:8px;border-radius:2px;background:repeating-linear-gradient(45deg,#5a86a8,#5a86a8 3px,#6f97b5 3px,#6f97b5 6px);}
        .bg-key.dry::before{content:'';width:14px;height:8px;border-radius:2px;background:var(--crust);}
        .bl-levcard.warn{border-color:var(--alert);}
        .bl-levcard .lh{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:12px 16px;background:var(--chrome2);border-bottom:none;}
        .bl-levcard .lh .nm{font-family:'Fraunces',serif;font-weight:600;font-size:16px;color:var(--chrome-t);}
        .bl-levcard .lh .sv{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--chrome-m);font-weight:600;}
        .bl-levcard.warn .lwater{background:var(--alert-bg);} .bl-levcard.warn .lwater .wt{color:var(--alert);}
        .bl-levcard .lmix{padding:4px 0;}
        .bl-levcard .ing{display:flex;justify-content:space-between;gap:12px;padding:8px 12px;font-size:14px;}
        .bl-levcard .ing span:last-child{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-weight:600;}
        .bl-levcard .ing.tot{background:var(--paper);font-weight:600;border-top:1.5px solid var(--ink);color:var(--crust2);}
        .bl-levcard .lbuffer-tog{display:flex;align-items:center;gap:8px;cursor:pointer;}
        .bl-levcard .lbuffer-tog input{width:15px;height:15px;accent-color:var(--crust);cursor:pointer;flex:none;}
        .bl-levcard .lbuffer-pct{display:flex;align-items:center;gap:4px;color:var(--crust2);font-weight:600;}
        .bl-levcard .lbuffer-pct input{width:50px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 8px;border:1.5px solid var(--line);border-radius:6px;background:var(--white);color:var(--ink);text-align:right;}
        @media (max-width:600px){
          .bl-root{padding:0 12px 34px;}
          .bl-tabs{margin:0 -12px 20px;padding:12px 16px;} .bl-runnav{width:100%;margin-left:0;margin-top:2px;} .bl-runnav button{flex:1 1 auto;min-width:0;min-height:40px;padding:8px 8px;font-size:14px;white-space:nowrap;}
          .bl-title{font-size:20px;} .bl-title small{font-size:14px;letter-spacing:1.8px;}
          .bl-panel{padding:12px;}
          /* 16px inputs stop iOS zoom-on-tap; taller targets for fingers */
          .bl-root input, .bl-root select{font-size:16px;min-height:40px;}
          .ing-pct.main{min-height:40px;}
          .bl-tab{padding:12px 20px;font-size:14px;}
          /* sticky nav slides up out of the way on scroll-down, returns on scroll-up */
          .bl-tabs.navhidden{transform:translateY(-100%);}
          /* day name drops to its own full-width row; home + date + units align above it */
          .bl-dayname{order:5;flex:1 0 100%;font-size:20px;min-width:0;}
          /* home header: stack so the toggle + new-day button never clip */
          .bl-home-hd{flex-direction:column;align-items:stretch;gap:16px;}
          .bl-home-tabs{display:flex;width:100%;}
          .bl-home-tabs button{flex:1;text-align:center;padding:12px 8px;font-size:14px;}
          .bl-newday{width:100%;padding:12px 20px;font-size:14px;}
          /* food safety: narrower columns so two readings show before scroll */
          /* lift the smallest labels off the floor for scannability */
          .bl-subhead{font-size:14px;}
          .bl-note{font-size:14px;}
          .lr-spec,.dc-bake,.dc-date{font-size:14px;}
          .ing-pct.main b{font-size:14px;}
          .bl-field2 label{font-size:14px;}
          .bl-fixed .cell label{font-size:14px;}
          .bl-lev-exp label,.bl-lev-grid label{font-size:14px;}
          .bl-rec-top{grid-template-columns:1fr 1fr;}
          .bl-rec-top > div:first-child{grid-column:1 / -1;}
          .ing-x{width:38px;height:40px;font-size:18px;}
          .bl-rep-grid{grid-template-columns:1fr;}
          .bl-hero .big{font-size:20px;} .bl-clock{font-size:23px;}
        }

        /* ---- mix toolbar alt button + label generator ---- */
        .bl-mixwater-btn.alt{background:#2a3c44;}
        .bl-mixwater-btn.alt:hover{background:#1f2d33;}
        .label-print-overlay{position:fixed;inset:0;z-index:300;background:#241811;overflow:auto;}
        .label-print-ui{position:sticky;top:0;z-index:3;display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:12px 20px;background:#1a0f07;color:var(--tint);font-family:'Hanken Grotesk',sans-serif;}
        .label-print-ui .lpu-title{font-family:'Fraunces',serif;font-weight:600;font-size:18px;display:flex;flex-direction:column;line-height:1.15;}
        .label-print-ui .lpu-title small{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:400;font-size:12px;color:#b09070;}
        .lpu-ctl{display:flex;align-items:center;gap:8px;font-size:14px;color:#b09070;font-weight:600;}
        .lpu-ctl select{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;padding:8px 12px;border-radius:8px;border:1.5px solid rgba(245,239,227,.18);background:#2f1c0f;color:var(--tint);cursor:pointer;}
        .lpu-ctl.sm input{width:58px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 8px;border-radius:8px;border:1.5px solid rgba(245,239,227,.18);background:#2f1c0f;color:var(--tint);text-align:right;}
        .lpu-ctl.sm em{font-style:normal;font-size:14px;}
        .lpu-spacer{flex:1;}
        .lpu-print{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;padding:12px 20px;border:none;border-radius:8px;background:#b5651d;color:#fff;cursor:pointer;}
        .lpu-print:hover{background:#8a4a14;}
        .lpu-close{flex:none;border:none;background:rgba(245,239,227,.12);color:var(--tint);border-radius:8px;width:36px;height:36px;font-size:20px;line-height:1;cursor:pointer;}
        .label-print-hint{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:12px;color:#d8c4a8;background:#2f1c0f;padding:8px 20px;line-height:1.45;}
        .label-print-hint b{color:var(--tint);}
        .ord-sheet{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:end;margin-bottom:16px;padding:12px;border:1px solid var(--line);border-radius:16px;background:var(--paper);} .ord-sheet .bl-field{margin:0;min-width:0;} .ord-sheet input{width:100%;box-sizing:border-box;} .ord-sheet label small{font-weight:400;color:var(--ink2);margin-left:4px;} .ord-fetch{flex:none;padding:0 24px;} .ord-fetch[disabled]{opacity:.4;cursor:default;} .ord-err{grid-column:1/-1;margin:0;font-size:14px;color:var(--alert);font-weight:600;} .ord-src{grid-column:1/-1;margin:0;} .ord-tag{margin-left:8px;padding:2px 8px;border-radius:999px;background:var(--paper2);font-size:12px;font-weight:600;color:var(--ink2);}
        @media (max-width:700px){.ord-sheet{grid-template-columns:1fr;}}
        .ord-prev{align-items:flex-start;overflow:auto;padding:24px 12px;} .ord-prevcard.bl-modal{max-width:640px;width:100%;max-height:none;} .ord-map{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px;align-items:center;margin-bottom:8px;font-size:14px;} .ord-map select{width:100%;box-sizing:border-box;} .ord-store{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:12px;padding:12px;border-radius:12px;background:var(--paper);} .ord-store .bl-field{flex:1 1 140px;margin:0;min-width:0;} .ord-store input{width:100%;box-sizing:border-box;} .ord-import[disabled]{opacity:.4;}
        .cu-list{display:flex;flex-direction:column;gap:12px;margin-bottom:16px;} .cu-card{background:var(--cream);border:var(--bw1,1px) solid var(--line);border-radius:16px;padding:16px 16px;} .cu-top{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) minmax(0,1.2fr) auto;gap:12px;align-items:end;} .cu-top .bl-field{margin:0;min-width:0;} .cu-top input{width:100%;box-sizing:border-box;} .cu-del{height:42px;min-width:42px;padding:0 12px;border:var(--bw1,1px) solid var(--line);border-radius:12px;background:transparent;color:var(--ink2);font-size:18px;cursor:pointer;} .cu-del.on{background:var(--alert);color:#fff;border-color:var(--alert);font-size:14px;font-weight:700;} .cu-more{margin-top:12px;background:none;border:none;padding:4px 0;color:var(--crust2);font-weight:600;font-size:14px;cursor:pointer;text-decoration:underline;} .cu-days{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:12px;margin-top:8px;} .cu-days .bl-field{margin:0;} .cu-days input{width:100%;box-sizing:border-box;}
        @media (max-width:700px){.cu-top{grid-template-columns:1fr 1fr;} .cu-del{grid-column:2;justify-self:end;}}
        .rc-sort{display:inline-flex;align-items:center;gap:8px;flex:none;font-size:14px;color:var(--ink2);} .rc-sort select{height:42px;padding:0 12px;border:var(--bw1,1px) solid var(--line);border-radius:12px;background:var(--cream);color:var(--ink);font-family:var(--f-body);font-size:14px;font-weight:600;max-width:170px;}
        .rm-badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 8px;border-radius:12px;background:var(--crust);color:#fff;font:700 12px var(--f-body);font-style:normal;line-height:1;box-sizing:border-box;}
        .rm-badge.rail{position:absolute;top:4px;left:calc(50% + 6px);border:2px solid var(--cream);min-width:22px;height:22px;}
        .rm-badge.tab{margin-left:8px;background:var(--alert);} .bl-tab.on .rm-badge.tab{background:#fff;color:var(--alert);}
        .rm-card{background:var(--cream);border:var(--bw1,1px) solid var(--line);border-radius:16px;padding:16px 16px;} .rm-card .bl-eb-sec{margin-bottom:8px;}
        .rm-empty{margin:4px 0 0;font-size:14px;color:var(--ink2);} .rm-sub{margin:16px 0 4px;font-size:12px;font-weight:700;letter-spacing:.08em;color:var(--ink2);}
        .rm-row{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:var(--bw1,1px) solid var(--line-s,var(--line));} .rm-row:first-of-type{border-top:none;} .rm-tx{flex:1;min-width:0;display:flex;flex-direction:column;} .rm-tx b{font-size:14px;color:var(--ink);} .rm-tx small{font-size:14px;color:var(--ink2);}
        .rm-ck{flex:none;width:28px;height:28px;border-radius:8px;border:2px solid var(--ink2);background:transparent;cursor:pointer;padding:0;} .rm-ck:hover{background:var(--paper2);} .rm-row.soon{opacity:.8;} .rm-dot{flex:none;width:10px;height:10px;margin:0 8px;border-radius:50%;background:var(--sand);}
        .rm-go{flex:none;height:36px;padding:0 16px;border:var(--bw1,1px) solid var(--ink2);border-radius:12px;background:transparent;color:var(--ink);font:700 14px var(--f-body);cursor:pointer;}
        .rm-rules{padding:8px 16px 16px;} .rm-rule{padding:12px 0;border-top:var(--bw1,1px) solid var(--line-s,var(--line));} .rm-rule:first-child{border-top:none;} .rm-rule.off .pf2-txt{opacity:.55;} .rm-rule-hd{display:flex;align-items:center;gap:12px;} .rm-rule-hd .pf2-txt{flex:1;min-width:0;} .rm-edit{flex:none;background:none;border:none;color:var(--crust2);font:600 14px var(--f-body);text-decoration:underline;cursor:pointer;padding:8px;}
        .rm-rule-ed{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;padding:12px 0 4px;} .rm-rule-ed .bl-field{margin:0;min-width:120px;} .rm-anch{display:flex;gap:8px;flex-wrap:wrap;width:100%;} .rm-anch button{height:36px;padding:0 12px;border:var(--bw1,1px) solid var(--ink2);border-radius:var(--rp,18px);background:transparent;color:var(--ink);font:600 14px var(--f-body);cursor:pointer;} .rm-anch button.on{background:var(--chrome);color:var(--chrome-t);} .rm-del{height:36px;padding:0 12px;border:var(--bw1,1px) solid var(--alert);border-radius:12px;background:transparent;color:var(--alert);font:600 14px var(--f-body);cursor:pointer;}
        .ord-tobake{margin-bottom:16px;} .ord-panel h3{margin:0 0 8px;} .ord-note{margin:0 0 12px;font-size:14px;line-height:1.45;color:var(--ink2);} .ord-rows{display:flex;flex-direction:column;gap:12px;margin-bottom:12px;}
        .ord-row{display:grid;grid-template-columns:minmax(130px,1.3fr) minmax(130px,1.3fr) 84px minmax(150px,170px) minmax(130px,160px) 52px;gap:12px;align-items:end;padding:12px;border:1px solid var(--line);border-radius:16px;background:var(--paper);} .ord-row .bl-field{margin:0;min-width:0;} .ord-row input,.ord-row select{width:100%;box-sizing:border-box;}
        .ord-row input[type=date],.ord-row input[type=time]{min-width:0;height:52px;min-height:52px;box-sizing:border-box;-webkit-appearance:none;appearance:none;display:block;} .ord-row input[type=date]::-webkit-date-and-time-value{text-align:left;min-height:1.2em;}
        @media (min-width:901px) and (max-width:1240px){.ord-row{grid-template-columns:repeat(6,minmax(0,1fr));} .ord-row>:nth-child(1),.ord-row>:nth-child(2){grid-column:span 3;} .ord-row>:nth-child(3){grid-column:span 1;} .ord-row>:nth-child(4),.ord-row>:nth-child(5){grid-column:span 2;} .ord-row>.ord-x{grid-column:span 1;}}
        .ord-x{height:52px;border:1px solid var(--line);border-radius:12px;background:var(--cream);color:var(--ink2);font-size:24px;cursor:pointer;}
        @media (max-width:900px){.ord-row{grid-template-columns:1fr 1fr;} .ord-c,.ord-b{grid-column:1/-1;} .ord-x{grid-column:1/-1;}}
        .ord-tally{margin-top:16px;} .ord-chips{display:flex;flex-wrap:wrap;gap:8px;} .ord-chip{padding:12px 16px;border-radius:999px;background:var(--paper2);font-size:16px;} .ord-chip b{font-size:18px;} .ord-chip.tot{background:var(--ink);color:var(--on-ink);}
        .ord-set{display:flex;flex-wrap:wrap;align-items:flex-end;gap:16px;margin-bottom:16px;} .ord-set .bl-field{margin:0;} .ord-set input{width:160px;box-sizing:border-box;} .ord-oven{flex:1 1 260px;margin:0;}
        .ob-chart{margin:0 0 20px;overflow-x:auto;} .ob-chart table{border-collapse:collapse;width:100%;font-size:16px;color:var(--ink);} .ob-chart th,.ob-chart td{border:1.5px solid var(--ink);padding:12px 12px;text-align:left;vertical-align:middle;background:var(--white);}
        .ob-chart td.ck{text-align:center;width:64px;padding:8px;} .ob-ck{width:40px;height:40px;border:2px solid var(--ink);border-radius:8px;background:#fff;font:700 24px 'Hanken Grotesk',system-ui,sans-serif;color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;} .ob-ck.on{background:#1E4D38;border-color:#1E4D38;-webkit-print-color-adjust:exact;print-color-adjust:exact;} .ob-chart tr.ob-done th,.ob-chart tr.ob-done td:not(.ck){color:var(--ink2);text-decoration:line-through;text-decoration-thickness:2px;}
        .ob-chart tr.ob-ovf th,.ob-chart tr.ob-ovf td{background:#FBD98F;-webkit-print-color-adjust:exact;print-color-adjust:exact;} .ob-chart tr.ob-ovf th.l{border-left:6px solid #B5651D;} .ob-ovtag{display:inline-block;margin-left:8px;padding:2px 8px;border-radius:5px;background:#1F1A15;color:#FFFBF4;font:700 12px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;vertical-align:middle;}
        .bl-load.lo-done .lo-hd,.bl-load.lo-done .lo-times{text-decoration:line-through;text-decoration-thickness:2px;color:var(--ink2);} .bl-load.lo-done .lo-bar{opacity:.4;} .lo-ck{align-self:center;flex:none;margin-left:auto;order:3;} .bl-ovf{margin:12px 0;padding:12px 12px;border:2px solid #B5651D;border-radius:12px;background:#FBD98F;display:flex;flex-direction:column;gap:8px;} .bl-ovf .bl-eb-sec{margin:0;color:#1F1A15;} .bl-ovf .bl-load{background:#FFF3D6;border-color:#B5651D;}
        .ob-chart .ob-title th{background:var(--paper2);font:700 24px 'Fraunces',serif;} .ob-chart .ob-title th span{font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);} .ob-chart thead tr:not(.ob-title) th{background:var(--paper2);}
        .ob-chart .t,.ob-chart .n{text-align:right;font-variant-numeric:tabular-nums;font-weight:700;} .ob-chart th.b{text-align:right;} .ob-chart th.l small{display:block;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);} .ob-chart .tot{background:var(--paper);} .ob-chart tfoot th,.ob-chart tfoot td{background:var(--paper2);} .ob-chart .for{font-size:14px;}
        .ord-bakes{display:flex;flex-direction:column;gap:8px;margin-bottom:16px;} .ord-bk{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;font-size:14px;padding:8px 12px;border-radius:12px;background:var(--paper);} .ord-bk.diff{background:var(--tint);border:1.5px solid #e9c47e;} .ord-bkd{font-size:14px;color:var(--crust2);} .ord-bkd button{height:44px;padding:0 16px;border-radius:12px;border:1.5px solid var(--crust);background:var(--white);color:var(--crust2);font:600 14px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;margin-left:8px;}
        .ob-deliv{margin:12px 0 0;font-size:14px;color:var(--ink2);line-height:1.5;} .ob-warn{margin:8px 0 0;font-size:14px;color:var(--alert);font-weight:600;} .ord-print{margin-top:4px;}
        .label-stage{display:flex;justify-content:center;padding:24px 12px 48px;zoom:.62;}
        .label-sheets{display:flex;flex-direction:column;gap:24px;}
        .label-sheet{background:var(--white);box-shadow:0 6px 30px rgba(0,0,0,.45);}
        .label-copies{max-width:340px;margin:0 auto 8px;padding:8px 12px;background:rgba(255,255,255,.06);border:1px solid rgba(245,239,227,.16);border-radius:12px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;}
        .lcp-hd{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:#b09070;}
        .lcp-item{display:flex;align-items:center;gap:4px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--tint);}
        .lcp-item input{width:44px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:4px 4px;border:1px solid rgba(245,239,227,.3);border-radius:5px;background:rgba(245,239,227,.1);color:var(--tint);text-align:center;}
        .label-skipmap{max-width:340px;margin:0 auto 4px;padding:12px 12px;background:rgba(255,255,255,.06);border:1px solid rgba(245,239,227,.16);border-radius:12px;}
        .lsm-hd{display:flex;align-items:center;justify-content:space-between;gap:12px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;color:#b09070;margin-bottom:8px;}
        .lsm-reset{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;padding:4px 8px;border-radius:6px;border:1px solid rgba(245,239,227,.28);background:transparent;color:var(--tint);cursor:pointer;white-space:nowrap;}
        .lsm-grid{display:grid;gap:4px;}
        .lsm-cell{position:relative;display:flex;align-items:center;justify-content:center;gap:4px;height:30px;border:1.5px solid rgba(245,239,227,.3);border-radius:5px;background:rgba(245,239,227,.1);cursor:pointer;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--tint);}
        .lsm-cell.off{background:transparent;border-style:dashed;border-color:rgba(245,239,227,.16);color:rgba(245,239,227,.32);}
        .lsm-cell input{width:14px;height:14px;accent-color:#b5651d;cursor:pointer;margin:0;}
        .label-cell{box-sizing:border-box;width:100%;height:100%;overflow:hidden;padding:0.13in 0.16in;display:flex;flex-direction:row;gap:0.16in;color:var(--ink);font-family:'Hanken Grotesk',sans-serif;}
        .lc-left{flex:none;width:1.55in;display:flex;flex-direction:column;justify-content:center;border-right:1pt solid var(--ink);padding-right:0.14in;overflow:hidden;}
        .lc-left .lc-n{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-weight:700;font-size:11pt;color:#fff;background:var(--ink);border-radius:3pt;padding:1.5pt 6pt;align-self:flex-start;margin-bottom:5pt;letter-spacing:.5pt;}
        .lc-left .lc-name{font-family:'Fraunces',serif;font-weight:600;font-size:17pt;line-height:1.04;}
        .lc-left .lc-tot{margin-top:auto;display:flex;flex-direction:column;gap:1pt;font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-size:7.5pt;line-height:1.25;color:#333;border-top:0.5pt solid #bbb;padding-top:2.5pt;}
        .lc-left .lc-tot b{font-weight:400;color:var(--ink);}
        .lc-right{flex:1;display:flex;flex-direction:column;min-width:0;}
        .lc-lines{flex:1;display:flex;flex-direction:column;gap:1pt;justify-content:center;}
        .lc-line{display:flex;justify-content:space-between;align-items:baseline;gap:6pt;font-size:9pt;line-height:1.3;}
        .lc-line .lc-ing{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
        .lc-line .lc-g{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-weight:700;flex:none;}
        .pnum{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;}
        .lc-foot{font-size:7pt;color:#555;border-top:0.5pt solid #ccc;padding-top:2pt;margin-top:3pt;}
        .ms-crop{position:absolute;background:var(--ink);}
        .ms-form{position:relative;box-sizing:border-box;width:4in;height:6.5in;overflow:hidden;background:var(--white);color:var(--ink);font-family:'Hanken Grotesk',sans-serif;}
        .ms-clip{height:0.5in;}
        .ms-top{box-sizing:border-box;height:2.95in;padding:0.1in 0.16in 0.06in;display:flex;flex-direction:column;gap:0.06in;overflow:hidden;}
        .ms-hd{display:flex;align-items:center;gap:0.1in;}
        .ms-n{flex:none;font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-weight:700;font-size:15.6pt;color:#fff;background:var(--ink);border-radius:3pt;padding:2pt 7pt;}
        .ms-title{flex:1;min-width:0;}
        .ms-name{font-family:'Fraunces',serif;font-weight:600;font-size:14.4pt;line-height:1.05;}
        .ms-name.sm{font-size:12.6pt;}
        .ms-name.xs{font-size:10.8pt;}
        .ms-sub{font-family:'Hanken Grotesk',sans-serif;font-weight:400;font-size:7.6pt;color:var(--ink2);margin-top:2pt;}
        .ms-cols{flex:1;display:flex;gap:0.12in;min-height:0;overflow:hidden;}
        .ms-ing{flex:none;width:1.7in;display:flex;flex-direction:column;}
        .ms-right{flex:1;min-width:0;display:flex;flex-direction:column;gap:calc(4pt * var(--ms-t,1));}
        .ms-ddt{display:flex;justify-content:space-between;align-items:center;gap:4pt;border:1.25pt solid var(--ink);border-radius:4pt;padding:2pt 6pt;line-height:1.1;}
        .ms-ddt span{font-size:calc(6.5pt * var(--ms-t,1));text-transform:uppercase;letter-spacing:.5pt;color:var(--ink2);}
        .ms-ddt b{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-size:calc(15.6pt * var(--ms-t,1));}
        .ms-bh{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-size:calc(7pt * var(--ms-s,1));font-weight:700;letter-spacing:.6pt;text-transform:uppercase;color:#fff;background:#4a4a4a;padding:1pt 4pt;margin-top:2pt;}
        .ms-row{display:flex;justify-content:space-between;align-items:baseline;gap:4pt;font-size:calc(9.4pt * var(--ms-s,1));line-height:1.2;border-bottom:0.4pt solid #d6d6d6;}
        .ms-rn{min-width:0;overflow-wrap:anywhere;}
        .ms-row.has-sub{flex-wrap:wrap;}
        .ms-rsub{flex:1 0 100%;text-align:right;font-size:.74em;line-height:1.1;color:var(--ink2);margin-top:-1pt;padding-bottom:1pt;}
        .ms-rg{font-family:'BL Punct','B612 Mono',ui-monospace,monospace;font-weight:700;flex:none;font-size:.94em;}
        .ms-rg em{font-style:normal;font-weight:400;font-size:.8em;color:var(--ink2);margin-left:3pt;}
        .ms-steps{margin:0;padding:0 0 0 0.15in;font-size:calc(8.9pt * var(--ms-t,1));line-height:1.3;}
        .ms-steps li{margin-bottom:calc(2.5pt * var(--ms-t,1));}
        .ms-bot{box-sizing:border-box;height:3.05in;padding:0.05in 0.16in 0.06in;display:flex;flex-direction:column;gap:0.035in;overflow:hidden;}
        .ms-fr{display:flex;gap:0.12in;}
        .ms-f{flex:1;min-width:0;display:flex;flex-direction:column;font-size:7.2pt;line-height:1.1;color:var(--ink2);}
        .ms-f i{display:flex;align-items:flex-end;height:0.19in;border-bottom:0.75pt solid var(--ink);}
        .ms-f i b{font:600 9pt 'Hanken Grotesk',sans-serif;line-height:1.05;color:var(--ink);padding:0 0 1pt 1pt;white-space:nowrap;}
        .ms-prog{border-collapse:collapse;width:100%;table-layout:fixed;}
        .ms-prog th{font-size:7pt;line-height:1.1;font-weight:600;color:var(--ink2);text-align:left;padding:0 0 1pt 2pt;border-bottom:0.75pt solid var(--ink);}
        .ms-prog td{padding:0;height:0.22in;border-bottom:0.5pt solid #999;border-right:0.5pt solid #ccc;}
        .ms-prog td:last-child{border-right:none;}
        .ms-prog td.lbl{padding-left:2pt;font-size:8pt;font-weight:600;color:var(--ink);vertical-align:middle;}
        .ms-notes{flex:none;display:flex;flex-direction:column;font-size:7.2pt;line-height:1.1;color:var(--ink2);}
        .ms-rules{flex:none;height:0.66in;overflow:hidden;}
        .ms-rules i{display:block;height:0.22in;border-bottom:0.5pt solid #999;}
        @media print { .ms-form, .ms-form *, .ms-crop { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
        @media (max-width:600px){ .label-stage{zoom:.42;} .label-print-ui{gap:8px;padding:12px 12px;} .lpu-spacer{flex-basis:100%;height:0;} }
        @media print {
          @page { size: ${orderSheetOpen || (mixSheetOpen && msPer === 2) ? "11in 8.5in" : "8.5in 11in"}; margin: 0; }
          html, body { background:var(--white) !important; }
          .bl-root { display: none !important; }
          .label-print-overlay { position: static !important; inset:auto !important; background:var(--white) !important; overflow:visible !important; }
          .label-print-ui, .label-print-hint, .label-skipmap, .label-copies { display: none !important; }
          .label-stage { zoom:1 !important; padding:0 !important; display:block !important; }
          .label-sheets { gap:0 !important; display:block !important; }
          .label-sheet { box-shadow:none !important; margin:0 !important; break-after:page; page-break-after:always; }
          .label-sheet:last-child { break-after:auto; page-break-after:auto; }
        }
        .bl-optimize{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:12px 0 2px;padding:8px 12px;background:var(--paper);border:1px solid var(--line);border-radius:8px;}
        .bl-optimize.warn{font-size:14px;color:var(--alert);background:var(--alert-bg);border-color:var(--alert);}
        .bl-optimize .opt-stat{display:flex;gap:8px;align-items:center;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);margin-right:2px;white-space:nowrap;}
        .bl-optimize .opt-stat span:first-child{font-weight:700;color:var(--crust2);}
        .opt-chip{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:600;cursor:pointer;border:1px solid var(--line);background:var(--cream);color:var(--ink);border-radius:8px;padding:8px 12px;display:inline-flex;align-items:center;gap:4px;}
        .opt-chip:hover{border-color:var(--crust);color:var(--crust2);}
        .opt-chip em{font-style:normal;font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .bl-timer-done{background:var(--alert-bg);border:1.5px solid var(--alert);animation:tflash 1.1s steps(1) infinite;}
        @keyframes tflash{50%{background:var(--cream);}}
        .td-info{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}
        .td-stop{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;cursor:pointer;border:none;border-radius:8px;padding:12px 20px;background:var(--alert);color:var(--on-ink);flex:none;}
        .td-next{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;cursor:pointer;border:none;border-radius:8px;padding:12px 20px;background:var(--ink);color:var(--paper);}
        .td-next:hover{background:var(--chrome2);}
        .bl-timer-empty{font-size:14px;color:var(--ink2);}
        .tm-chips{display:flex;gap:8px;margin:0 0 8px;} .tm-stack{display:grid;grid-template-columns:1fr;gap:12px;margin-bottom:14px;}
        @media (min-width:700px){.tm-stack[data-n="2"]{grid-template-columns:repeat(2,minmax(0,1fr));} .tm-stack[data-n="3"],.tm-stack[data-n="4"],.tm-stack[data-n="5"],.tm-stack[data-n="6"]{grid-template-columns:repeat(3,minmax(0,1fr));}}
        .tm-card{container-type:inline-size;background:var(--chrome);color:var(--chrome-t);border-radius:20px;padding:12px 14px 14px;display:flex;flex-direction:column;gap:2px;min-width:0;}
        .tm-card.done{background:var(--alert);animation:tmflash 1.1s steps(1) infinite;} @keyframes tmflash{50%{filter:brightness(.72);}}
        .tm-top{display:flex;flex-direction:column;align-items:stretch;gap:6px;}
        .tm-bn{display:flex;align-items:baseline;gap:10px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;} .tm-nm{overflow:hidden;text-overflow:ellipsis;} .tm-b{font:800 18px 'Hanken Grotesk',system-ui,sans-serif;color:var(--chrome-t);} .tm-nm{font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--chrome-m);overflow-wrap:anywhere;}
        .tm-sel{height:40px;min-width:0;width:100%;border-radius:14px;border:1px solid rgba(245,239,227,.35);background-color:rgba(245,239,227,.1);color:var(--chrome-t);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;padding:0 14px;}
        .bl-root .tm-sel{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23F5F0E6' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") !important;} .tm-sel option{color:#1F1A15;background:#FFFBF4;} .tm-sel:disabled{opacity:.85;}
        .tm-time{font:800 clamp(60px,min(27cqw,16vh),190px)/1 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;letter-spacing:-.02em;text-align:center;margin:6px 0 2px;color:var(--chrome-t);} .tm-card.idle .tm-time{opacity:.72;} .tm-card.run .tm-time{color:var(--chrome-t);}
        .tm-bar{height:8px;background:rgba(245,239,227,.18);border-radius:6px;overflow:hidden;} .tm-fill{height:100%;background:var(--crust);transition:width .25s linear;} .tm-card.done .tm-fill{background:var(--on-ink);}
        .tm-acts{display:flex;gap:8px;margin-top:6px;} .tm-acts button{flex:1;height:46px;border-radius:14px;font:700 17px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .tm-go{background:var(--chrome-t);color:var(--chrome);border:2px solid var(--chrome-t);} .tm-go:disabled{opacity:.4;cursor:not-allowed;} .tm-stop{background:transparent;color:var(--chrome-t);border:2px solid var(--chrome-t);}
        .tm-card.done .tm-go{background:var(--on-ink);color:var(--alert);border-color:var(--on-ink);} .tm-card.done .tm-stop{border-color:var(--on-ink);color:var(--on-ink);}
        .tm-top{position:relative;} .tm-card.open{position:relative;z-index:20;}
        .bl-root .tm-sel{text-align:left;cursor:pointer;background-repeat:no-repeat !important;background-position:right 14px center !important;background-size:14px 14px !important;padding-right:40px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;} .tm-menu{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:30;list-style:none;margin:0;padding:6px;background:var(--cream);color:var(--ink);border:1px solid var(--line);border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.35);max-height:min(60vh,420px);overflow:auto;}
        .tm-opt{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;min-height:48px;padding:0 12px;border:none;border-radius:10px;background:transparent;color:var(--ink);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;text-align:left;} .tm-opt em{font-style:normal;font-weight:500;font-size:14px;color:var(--ink2);} .tm-opt:hover{background:var(--paper2);} .tm-opt:disabled{opacity:.4;cursor:not-allowed;} .tm-opt.on{background:var(--tag-bg);color:var(--tag-t);} .tm-opt.custom{border-top:1px solid var(--line);border-radius:0 0 10px 10px;margin-top:4px;}
        .tm-cust{display:flex;align-items:center;justify-content:center;gap:10px;margin:6px 0 2px;} .bl-root .tm-step{flex:none;width:clamp(48px,14cqw,72px);height:clamp(48px,14cqw,72px);min-height:0;border-radius:50%;border:2px solid rgba(245,239,227,.5);background:transparent;color:var(--chrome-t);font:700 clamp(26px,8cqw,40px)/1 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;padding:0;} .tm-step:hover:not(:disabled){background:rgba(245,239,227,.14);} .tm-step:disabled{opacity:.3;cursor:not-allowed;} .bl-root .tm-cin{min-height:0;width:min(60%,5.2ch + 24px);min-width:0;height:auto;box-sizing:content-box;text-align:center;background:rgba(245,239,227,.1);color:var(--chrome-t);border:2px solid rgba(245,239,227,.4);border-radius:14px;font:800 clamp(60px,min(27cqw,16vh),190px)/1.05 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;padding:0 8px;-moz-appearance:textfield;appearance:textfield;} .tm-cin::-webkit-inner-spin-button,.tm-cin::-webkit-outer-spin-button{-webkit-appearance:none;margin:0;} .tm-cu{display:none;font:700 clamp(18px,6cqw,32px) 'Hanken Grotesk',system-ui,sans-serif;color:var(--chrome-m);}
        .tm-hint{flex:1;display:flex;align-items:center;justify-content:center;height:46px;font:600 15px 'Hanken Grotesk',system-ui,sans-serif;color:var(--chrome-m);}
        .tm-pop{position:fixed;inset:0;z-index:80;background:rgba(20,14,8,.72);display:flex;align-items:center;justify-content:center;padding:max(16px,env(safe-area-inset-top)) 16px max(16px,env(safe-area-inset-bottom));overflow:auto;}
        .tm-pop-in{width:min(560px,100%);display:flex;flex-direction:column;gap:12px;}
        .tm-pop-card{flex:none;background:var(--alert);color:var(--on-ink);border-radius:22px;padding:20px 22px 18px;display:flex;flex-direction:column;gap:6px;box-shadow:0 18px 50px rgba(0,0,0,.5);animation:tmflash 1.1s steps(1) infinite;}
        .tm-pop-card .tm-b,.tm-pop-card .tm-nm{color:var(--on-ink);} .tm-pop-top{display:flex;align-items:baseline;gap:10px;} .tm-pop-ph{font:700 22px 'Hanken Grotesk',system-ui,sans-serif;}
        .tm-pop-done{font:800 clamp(64px,20vw,120px)/1 'Hanken Grotesk',system-ui,sans-serif;text-align:center;margin:4px 0 6px;letter-spacing:-.02em;}
        .tm-pop-card .tm-acts button{height:56px;font-size:18px;} .tm-pop-card .tm-go{background:var(--on-ink);color:var(--alert);border-color:var(--on-ink);} .tm-pop-card .tm-stop{background:transparent;color:var(--on-ink);border:2px solid var(--on-ink);}
        .tm-pop-open{flex:none;height:52px;border-radius:16px;border:2px solid var(--on-ink);background:#2a1d12;color:#fff;font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .tm-durbtn{display:block;width:100%;height:56px;border-radius:16px;border:2px solid var(--ink);background:transparent;color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;margin:6px 0 14px;} .tm-durbtn:hover{background:var(--paper2);} .tm-durbtn.on{background:var(--ink);color:var(--on-ink);}
        .ta-top{display:flex;align-items:center;gap:12px;margin-bottom:12px;}
        .ta-cancel{margin-top:16px;width:100%;font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:700;font-size:14px;cursor:pointer;border:1.5px solid rgba(245,239,227,.3);background:transparent;color:var(--chrome-t);border-radius:12px;padding:12px;}
        .ta-cancel:hover{background:rgba(245,239,227,.1);border-color:var(--chrome-t);}
        .bl-timer-durnote{font-size:14px;color:var(--ink2);margin-bottom:12px;}
        .bl-timer-durs{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:12px;margin-bottom:12px;align-items:end;}
        .dur-cell{display:flex;flex-direction:column;gap:4px;}
        .dur-cell span{font-size:14px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink2);font-weight:700;}
        .dur-cell input{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);width:100%;}
        .dur-custom{gap:8px;}
        .dur-label{font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;padding:8px 12px;border:1.5px solid var(--line);border-radius:8px;background:var(--white);color:var(--ink);width:100%;}
        .dur-cw{display:flex;gap:8px;align-items:stretch;}
        .dur-cw input{flex:1;min-width:0;}
        .dur-x{flex:none;width:40px;border:1.5px solid var(--line);border-radius:8px;background:var(--paper);color:var(--ink2);font-size:18px;cursor:pointer;line-height:1;}
        .dur-x:hover{border-color:var(--alert);color:var(--alert);}
        .bl-addphase{margin:0 0 20px;font-family:'Hanken Grotesk',system-ui,sans-serif;font-weight:600;font-size:14px;cursor:pointer;border:1.5px dashed var(--line);border-radius:8px;background:transparent;color:var(--crust2);padding:12px 16px;}
        .bl-addphase:hover{border-color:var(--crust);background:var(--cream);}
        .tg-bn{display:flex;align-items:baseline;gap:8px;min-width:118px;}
        .tg-cell{display:flex;flex-direction:column;align-items:center;gap:2px;cursor:pointer;border:1.5px solid var(--line);border-radius:8px;background:var(--cream);color:var(--ink);padding:8px 8px;min-width:62px;font-family:'Hanken Grotesk',system-ui,sans-serif;}
        .tg-cell .tg-d{font-family:'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;font-size:14px;color:var(--ink2);}
        .tg-cell.running{border-color:var(--crust);background:var(--white);}
        .tg-cell.running .tg-d{color:var(--crust2);font-weight:700;}
        .tg-cell.ringing{border-color:var(--alert);background:var(--alert-bg);}
        .tg-cell:disabled{opacity:.4;cursor:default;}
        /* ===== iPad / large touch — landscape-first, bench use ===== */
        @media (pointer: coarse) and (min-width: 768px){
          .bl-root input, .bl-root select, .bl-root textarea{ font-size:16px; min-height:46px; }
          .bl-root input[type=range]{ min-height:0; height:30px; }
          .bl-btn{ min-height:46px; padding:12px 20px; font-size:14px; }
          .bl-tab{ min-height:46px; padding:12px 24px; font-size:14px; }
          .bl-tabs{ gap:12px; padding:12px 24px; }
          .bl-back{ width:46px; height:46px; }
          .bl-unittoggle-hd{ height:46px; } .bl-unittoggle-hd button{ font-size:14px; padding:0 16px; }
          .bl-home-tabs button{ min-height:46px; padding:12px 20px; font-size:14px; }
          .bl-addrec{ min-height:50px; padding:16px; font-size:14px; }
          .ing-x{ width:40px; height:40px; font-size:18px; }
          .opt-chip{ min-height:44px; font-size:14px; }
          .tg-cell{ min-height:56px; min-width:72px; } .td-stop{ min-height:48px; } .td-next{ min-height:48px; } .ta-cancel{ min-height:52px; } .bl-addphase{ min-height:48px; } .dur-x{ min-height:46px; }
          .bl-panel{ padding:24px 24px; }
          .bl-panel h3{ font-size:24px; }
          .bl-rec-title, .bl-load .lo-nm, .bl-pool-row .pr-nm, .bl-session-hd .ss-no{ font-size:17px; }
          .bl-field label, .bl-field2 label, .bl-orders label, .bl-mixday-field label{ font-size:14px; }
          .bl-mixday-note, .bl-calnote, .bl-preheat, .bl-item .lb{ font-size:14px; }
          .bl-bakesum .v{ font-size:24px; } .bl-bakesum .l{ font-size:14px; }
          .bl-item .tm{ font-size:16px; }
        }

        /* ---- phase 1: new shell (light header, destinations, slide panels) ---- */
        .dc-band .dc-acts button.dc-status{width:auto;height:32px;padding:0 12px;font-size:12px;border-radius:16px;}
        .dc-band .dc-acts button:not(.dc-status){width:36px;height:36px;font-size:16px;}
        .bl-back{color:var(--ink);border:1.5px solid var(--ink2);border-radius:12px;width:48px;height:48px;}
        .bl-back:hover{background:var(--paper2);color:var(--ink);}
        .bl-dayname{color:var(--ink);} .bl-dayname::placeholder{color:var(--ink2);} .bl-dayname:hover{border-bottom-color:var(--line);}
        .bl-unittoggle-hd button.on{background:var(--chrome);color:var(--chrome-t);}
        .bl-unittoggle-hd button.off{color:var(--ink2);}
        .bl-tabs{background:var(--paper);box-shadow:0 1px 0 var(--line);padding:12px 20px;}
        .bl-tab{background:transparent;border:1.5px solid var(--ink2);color:var(--ink2);height:44px;padding:0 20px;font-size:16px;}
        .bl-tab:hover{background:var(--paper2);color:var(--ink);}
        .bl-tab.on{background:var(--chrome);border-color:var(--chrome);color:var(--chrome-t);}
        .bl-panel,.bl-type{border-color:var(--line);}
        .bl-home{padding-top:20px;}
        .bl-home-hd{display:block;border-bottom:none;margin-bottom:8px;padding-bottom:0;}
        .bl-dest-hd{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin:16px 0 16px;}
        .bl-dest-hd .eb{margin:0;font-size:14px;font-weight:700;letter-spacing:.08em;color:var(--crust);}
        @media (min-width:900px){.bl-home-hd:has([data-k=libtabs]){display:flex;align-items:flex-end;justify-content:space-between;gap:24px;flex-wrap:wrap;} .bl-home-hd:has([data-k=libtabs]) .bl-dest-hd{margin-bottom:16px;} .bl-home-hd:has([data-k=libtabs]) [data-k=libtabs]{margin-bottom:16px;flex:none;width:max(480px,36vw);max-width:none;}}
        .st-cards{display:grid;grid-template-columns:1fr;gap:16px;margin-bottom:20px;grid-column:1/-1;align-items:stretch;}
        @media (min-width:900px){.st-cards{grid-template-columns:1fr 1fr;}}
        .st-card{display:flex;flex-direction:column;gap:12px;border:1px solid var(--line);border-radius:16px;background:var(--cream);padding:20px;}
        .st-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;} .st-head h2{margin:0;font:600 24px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);}
        .st-tag{display:inline-flex;align-items:center;min-height:28px;padding:0 12px;border-radius:999px;background:var(--tag-bg);color:var(--tag-t);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;}
        .st-name{flex:1 1 140px;min-width:0;height:44px;border:1px solid var(--line);border-radius:12px;background:var(--white);color:var(--ink);font:700 20px 'Hanken Grotesk',system-ui,sans-serif;padding:0 12px;} .st-kind{height:44px;border-radius:12px;border:1px solid var(--line);background:var(--white);color:var(--ink);font:600 14px 'Hanken Grotesk',system-ui,sans-serif;padding:0 12px;}
        .st-fed{align-self:flex-start;display:inline-flex;align-items:center;min-height:32px;padding:0 12px;border-radius:12px;background:var(--paper2);color:var(--ink);font:600 14px 'Hanken Grotesk',system-ui,sans-serif;border:1px solid var(--line);} .st-fed.fresh{background:var(--good-bg);color:var(--good);border-color:transparent;}
        .st-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;} .st-row:has(.st-ratio){grid-template-columns:minmax(0,1fr);} .st-card .bl-field label small{font-weight:400;color:var(--ink2);margin-left:4px;} .st-parts{display:flex;align-items:center;gap:8px;} .st-parts{align-items:flex-end;} .st-part{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:4px;} .st-plab{font-size:14px;color:var(--ink2);} .st-parts input{min-width:0;width:100%;text-align:center;padding:0 8px !important;} .st-colon{padding-bottom:16px;} .st-flrow{display:grid;grid-template-columns:minmax(0,1fr) 110px 44px;gap:8px;align-items:center;margin-bottom:8px;} .st-flrow input{width:100%;box-sizing:border-box;} .st-flx{height:52px;border:1px solid var(--line);border-radius:12px;background:var(--paper);color:var(--ink2);font-size:24px;cursor:pointer;} .st-fladd{align-self:flex-start;} .st-warn{font-size:14px;color:var(--alert);margin-top:8px;}
        .st-calc{border-top:1px solid var(--line);padding-top:12px;display:flex;flex-direction:column;gap:12px;} .st-formula{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;} .st-formula li{display:flex;justify-content:space-between;gap:12px;font-size:16px;padding:8px 12px;border-radius:12px;background:var(--paper);} .st-formula li.sub{margin-left:20px;font-size:14px;color:var(--ink2);background:transparent;padding:2px 12px;} .st-formula li.tot{background:var(--ink);color:var(--on-ink);} .st-colon{font:700 20px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);} .st-card input[readonly]{background:var(--paper);color:var(--ink2);} .st-card .bl-field{margin:0;} .st-card .bl-field input{width:100%;box-sizing:border-box;}
        .st-card .wrap2{position:relative;display:block;} .st-card .wrap2 input{padding-right:40px;} .st-card .wrap2 .pc{position:absolute;right:14px;top:50%;transform:translateY(-50%);color:var(--ink2);font-size:16px;}
        .st-note{margin:0;font-size:14px;color:var(--ink2);line-height:1.45;min-height:2.9em;} .st-card .st-log{flex:none;width:100%;height:56px;min-height:56px;margin-top:auto;} .st-add{grid-column:1/-1;width:100%;}
        @media (min-width:900px){.st-add{grid-column:auto;}}
        .bl-dest-hd h1{margin:2px 0 0;font-family:'Fraunces',serif;font-weight:600;font-size:32px;line-height:36px;color:var(--ink);}
        .bl-gear{width:48px;height:48px;border:1.5px solid var(--ink2);border-radius:12px;background:transparent;color:var(--ink);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;}
        .bl-gear.on{background:var(--chrome);color:var(--chrome-t);border-color:var(--chrome);}
        .bl-slidepanel{animation:blSlideR .24s cubic-bezier(.3,.7,.2,1);}
        .bl-slidepanel.l{animation-name:blSlideL;}
        @keyframes blSlideR{from{transform:translateX(36px);opacity:0;}to{transform:none;opacity:1;}}
        @keyframes blSlideL{from{transform:translateX(-36px);opacity:0;}to{transform:none;opacity:1;}}
        @media (prefers-reduced-motion:reduce){.bl-slidepanel{animation:none;}}
        .bl-simple{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:16px;display:flex;flex-direction:column;gap:12px;max-width:640px;}
        .bl-simple h3{margin:0;font-family:'Fraunces',serif;font-size:20px;font-weight:600;}
        .bl-simple p{margin:0;font-size:16px;line-height:24px;color:var(--ink2);}
        .bl-simple .btn{height:56px;border-radius:12px;border:none;background:var(--chrome);color:var(--chrome-t);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}


        /* ---- plan rebuild: run rows + recipe sheet ---- */
        .bl-runsum{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:0 0 16px;}
        .bl-runsum>div{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:12px 16px;display:flex;flex-direction:column;gap:2px;}
        .bl-runsum span{font-size:14px;color:var(--ink2);} .bl-runsum b{font-size:24px;font-variant-numeric:tabular-nums;}
        .bl-eb-sec{margin:0 0 12px;font-size:14px;font-weight:700;letter-spacing:.08em;color:var(--crust);}
        .bl-runrows{display:flex;flex-direction:column;gap:12px;}
        .bl-runrow{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:16px 16px;display:flex;flex-direction:column;gap:12px;}
        .bl-runrow .rr-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;}
        .bl-runrow .rr-main b{display:block;font-size:18px;line-height:24px;} .bl-runrow .rr-main span{font-size:14px;color:var(--ink2);}
        .bl-runrow .rr-tag{height:28px;padding:0 12px;border-radius:8px;background:var(--paper2);color:var(--ink2);font-weight:700;font-size:14px;display:inline-flex;align-items:center;flex:none;}
        .bl-runrow .rr-tag.on{background:var(--good-bg);color:#1E4D38;}
        .bl-runrow .rr-ctl{display:flex;gap:12px;align-items:center;justify-content:space-between;}
        .bl-runrow .rr-ctl .rr-edit{margin-left:auto}
        .bl-runrow .rr-step{display:flex;align-items:center;border:1.5px solid var(--ink2);border-radius:12px;background:var(--white);overflow:hidden;}
        .bl-runrow .rr-step button{width:52px;height:52px;border:none;background:transparent;font-size:24px;font-weight:700;color:var(--ink);cursor:pointer;}
        .bl-runrow .rr-step input{width:64px;height:52px;border:none;border-left:1px solid var(--line);border-right:1px solid var(--line);border-radius:0;text-align:center;font:700 20px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;background:var(--white);color:var(--ink);padding:0;}
        .td-runhd{display:flex;align-items:center;justify-content:space-between;gap:12px}
        .td-runhd .td-new{margin:0}
        .bl-runrow .rr-trash{height:52px;min-width:52px;padding:0 12px;border-radius:12px;border:1.5px solid var(--ink);background:transparent;color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
        .bl-runrow .rr-trash.sure{background:#B3261E;border-color:#B3261E;color:#fff;padding:0 16px}
        .bl-runrow .rr-edit{height:52px;padding:0 20px;border-radius:12px;border:1.5px solid var(--ink);background:transparent;color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .bl-root .bl-addrec{height:52px;border:2px dashed var(--crust);border-radius:12px;background:transparent;color:var(--crust);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;margin:16px 0;width:100%;}
        .bl-trows{display:flex;flex-direction:column;gap:12px;margin:16px 0;}
        .bl-trow{display:flex;justify-content:space-between;align-items:center;min-height:64px;padding:8px 16px;background:var(--cream);border:1px solid var(--line);border-radius:12px;text-align:left;font-family:inherit;color:var(--ink);cursor:pointer;}
        .bl-trow b{display:block;font-size:16px;} .bl-trow span{font-size:14px;color:var(--ink2);} .bl-trow i{font-style:normal;font-size:24px;color:var(--ink2);transition:transform .2s;} .bl-trow i.open{transform:rotate(90deg);}
        .bl-sheet-ov{position:fixed;inset:0;z-index:210;background:rgba(31,26,21,.5);display:flex;align-items:flex-end;justify-content:center;}
        .bl-sheet{background:var(--paper);width:100%;max-width:560px;max-height:92vh;border-radius:20px 20px 0 0;display:flex;flex-direction:column;box-shadow:0 -12px 40px -10px rgba(0,0,0,.4);animation:blSheetUp .22s ease;}
        @keyframes blSheetUp{from{transform:translateY(40px);opacity:.6;}to{transform:none;opacity:1;}}
        @media (prefers-reduced-motion:reduce){.bl-sheet{animation:none;}}
        .bl-sheet-hd,.bl-sheet-ft{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;flex:none;}
        .bl-sheet-hd{border-bottom:1px solid var(--line);} .bl-sheet-hd b{font:600 24px 'Fraunces',serif;}
        .bl-sheet-ft{border-top:1px solid var(--line);padding-bottom:calc(12px + env(safe-area-inset-bottom));}
        .bl-sheet-body{overflow-y:auto;padding:16px 16px;flex:1;-webkit-overflow-scrolling:touch;}
        .bl-sheet-done{height:56px;padding:0 32px;border-radius:12px;border:none;background:var(--chrome);color:var(--chrome-t);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .bl-sheet-hd .bl-sheet-done{height:44px;padding:0 20px;font-size:16px;}
        .bl-sheet-rm{height:56px;padding:0 4px;border:none;background:transparent;color:var(--alert);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .bl-sheet-rm:disabled{opacity:.35;cursor:not-allowed;}
        .bl-sheet .bl-type{border:none;background:transparent;padding:0;}
        .bl-adv{margin-top:16px;border-top:1px solid var(--line);padding-top:8px;} .bl-adv>summary{min-height:56px;display:flex;align-items:center;gap:12px;font-weight:700;font-size:16px;cursor:pointer;} .bl-adv>summary span{font-weight:400;font-size:14px;color:var(--ink2);}
        .bl-sheet .bl-rec-top{grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;} .bl-sheet .bl-rec-top > div:first-child{grid-column:auto;}
        .bl-sheet .bl-rec-top label,.bl-sheet .bl-fixed label{display:block;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:0;text-transform:none;color:var(--ink);margin:0 0 8px;}
        .bl-sheet .bl-rec-top input.n,.bl-sheet .bl-fixed input{height:52px;box-sizing:border-box;width:100%;font:600 18px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;padding:0 52px 0 16px;border:1px solid var(--ink2);border-radius:16px;background:var(--white);color:var(--ink);}
        .bl-sheet .bl-rec-top .wrap2,.bl-sheet .bl-fixed .wrap{position:relative;display:block;} .bl-sheet .bl-rec-top .wrap2 .pc,.bl-sheet .bl-fixed .wrap .pc{position:absolute;right:14px;top:50%;transform:translateY(-50%);color:var(--ink2);font-size:16px;pointer-events:none;}
        .bl-sheet .sh-trio{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:12px;} .bl-sheet .sh-trio .cell{width:auto;margin:0;min-width:0;} .bl-sheet .sh-trio input{padding:0 24px 0 12px;} .bl-sheet .sh-trio .wrap .pc{right:10px;}
        .bl-sheet .bl-hyd-solve input{width:110px;height:44px;font-size:16px;border-radius:12px;padding:0 12px;} .bl-sheet .bl-hyd-solve button{height:44px;padding:0 16px;font-size:14px;border-radius:12px;}
        .bl-sheet .bl-loadsel-core{height:52px;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;border:1px solid var(--ink2);border-radius:16px;background:var(--white);color:var(--ink);padding:0 16px;}
        .bl-sheet input[type=number]{-moz-appearance:textfield;appearance:textfield;} .bl-sheet input[type=number]::-webkit-inner-spin-button,.bl-sheet input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0;}
        .bl-sheet .bl-rec-load{margin-bottom:16px;} .bl-sheet .bl-addrow,.bl-sheet .bl-add{width:100%;} .bl-sheet .bl-optimize{margin-bottom:16px;}
        .bl-sheet .bl-rec-title{font:600 24px 'Fraunces',serif;margin:0 0 8px;}
        .bl-sheet .bl-subhead{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);margin:20px 0 8px;}
        .bl-sheet .bl-adv{border:1px solid var(--line);border-radius:16px;background:var(--white);padding:0 16px;margin-top:16px;} .bl-sheet .bl-adv>summary{flex-wrap:wrap;gap:2px 12px;padding:8px 0;} .bl-sheet .bl-adv[open]{padding-bottom:16px;}
        .bl-sheet .bl-sheet-rm{height:56px;padding:0 20px;border:2px solid var(--alert);border-radius:16px;background:transparent;color:var(--alert);} .bl-sheet .bl-sheet-ft .bl-sheet-done{flex:1;height:56px;border-radius:16px;}
        /* the sheet is the full recipe form plus this run's own settings */
        .bl-sheet .sh-form .rc-cols{display:flex;flex-direction:column;gap:16px;} .bl-sheet .sh-form .rc-stats{margin-bottom:16px;}
        .dn-logo-btn{display:block;border:none;background:transparent;padding:0;cursor:pointer;border-radius:12px;} .dn-logo-btn:focus-visible{outline:3px solid var(--crust);outline-offset:3px;}
        .ab-ov{position:fixed;inset:0;z-index:320;background:rgba(26,15,7,.55);display:flex;align-items:center;justify-content:center;padding:16px;--ab-bg:#FFFDF8;--ab-ink:#241508;--ab-ink2:#7a5a3a;--ab-line:#e4d7bf;--ab-crust:#B5651D;}
        html:has(.bl-root.dark) .ab-ov{--ab-bg:#211B15;--ab-ink:#F3ECDF;--ab-ink2:#BDB09E;--ab-line:#3B3228;--ab-crust:#D08A4F;}
        .ab-card{position:relative;width:100%;max-width:420px;max-height:92vh;overflow:auto;background:var(--ab-bg);color:var(--ab-ink);border-radius:16px;padding:32px 24px 24px;box-shadow:0 18px 50px rgba(0,0,0,.4);font-family:'Hanken Grotesk',system-ui,sans-serif;text-align:center;}
        html:has(.bl-root.dark) .ab-logo{filter:invert(1);} .ab-logo{width:190px;max-width:70%;height:auto;margin:4px auto 8px;display:block;}
        .ab-tag{margin:0 0 20px;color:var(--ab-ink2);font-size:14px;}
        .ab-x{position:absolute;top:10px;right:10px;width:40px;height:40px;border-radius:12px;border:none;background:transparent;color:var(--ab-ink);font-size:24px;cursor:pointer;}
        .ab-rows{margin:0 0 16px;text-align:left;border-top:1px solid var(--ab-line);} .ab-rows>div{display:flex;justify-content:space-between;gap:12px;padding:12px 2px;border-bottom:1px solid var(--ab-line);font-size:14px;} .ab-rows dt{color:var(--ab-ink2);} .ab-rows dd{margin:0;font-weight:700;font-variant-numeric:tabular-nums;text-align:right;}
        .ab-credits{margin:0 0 20px;color:var(--ab-ink2);font-size:14px;line-height:1.5;}
        .ab-acts{display:flex;gap:12px;} .ab-btn{flex:1;height:48px;border-radius:12px;border:1.5px solid var(--ab-ink);background:transparent;color:var(--ab-ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .ab-btn.pri{background:var(--ab-ink);color:var(--ab-bg);}
        .ab-msg{margin:12px 0 0;color:var(--ab-crust);font-size:14px;} @media print{.ab-ov{display:none !important;}}
        .mx-cells .mx-ddt-in{width:100%;min-width:0;box-sizing:border-box;height:40px;padding:0 8px;border:1.5px solid var(--line-b,var(--line));border-radius:12px;background:var(--white);color:var(--ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;}
        .mx-cells .mx-ddt-in:focus{outline:2px solid var(--crust);outline-offset:1px;}
        .bl-sheet .sh-runcard{margin-top:16px;} .bl-sheet .sh-hd-r{display:flex;align-items:center;gap:12px;} .bl-sheet .sh-form .rc-askai{margin:0 0 16px;} .bl-sheet .sh-runcard .bl-orders{margin-top:16px;} .bl-sheet .sh-runcard h3{margin:0 0 12px;}
        .bl-sheet{max-width:640px;}
        @media (min-width:700px){
          .bl-sheet-ov{align-items:stretch;justify-content:flex-end;animation:blOvIn .25s ease;}
          .bl-sheet{max-width:min(1080px,94vw);width:min(1080px,94vw);max-height:none;height:100%;border-radius:0;box-shadow:-12px 0 40px -10px rgba(0,0,0,.35);animation:blSheetIn .28s cubic-bezier(.22,.8,.3,1);}
          .bl-sheet-body{padding:20px 24px;}
        }
        @media (min-width:1000px){ .bl-sheet .sh-form .rc-cols{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start;} }
        @keyframes blSheetIn{from{transform:translateX(100%);}to{transform:none;}}
        @keyframes blOvIn{from{background:rgba(31,26,21,0);}to{background:rgba(31,26,21,.5);}}
        @media (prefers-reduced-motion:reduce){.bl-sheet,.bl-sheet-ov{animation:none !important;}}

        /* ---- prep screen ---- */
        .bl-prep{display:flex;flex-direction:column;gap:16px;}
        .pp-card{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:12px;}
        .pp-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;} .pp-top b{display:block;font-size:20px;line-height:26px;} .pp-top span{font-size:14px;color:var(--ink2);}
        .pp-top .pp-when{height:32px;padding:0 12px;border-radius:8px;background:var(--tag-bg);color:var(--tag-t);font-weight:700;display:inline-flex;align-items:center;flex:none;}
        .pp-cells{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;} .pp-cells>div{background:var(--white);border:1px solid var(--line);border-radius:12px;padding:12px 12px;} .pp-cells span{display:block;font-size:14px;color:var(--ink2);} .pp-cells b{font-size:24px;font-variant-numeric:tabular-nums;}
        .pp-check{display:flex;align-items:center;gap:16px;min-height:48px;font-size:16px;font-weight:600;} .pp-check input[type=checkbox]{width:24px;height:24px;accent-color:var(--good);}
        .pp-cols{display:flex;flex-direction:column;gap:16px;}
        .pp-chips{display:flex;gap:8px;flex-wrap:wrap;} .pp-chips button{height:40px;padding:0 16px;border-radius:20px;border:1px solid var(--line-b);background:transparent;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);cursor:pointer;} .pp-chips button.on{background:var(--chrome);color:var(--chrome-t);border-color:var(--chrome);}
        .pp-list{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:4px 16px 8px;}
        .pp-gh{padding:12px 0 0;font-size:14px;font-weight:700;letter-spacing:.04em;color:var(--ink2);}
        .pp-li{display:flex;align-items:center;gap:16px;min-height:72px;border-top:1px solid var(--line-s);} .pp-gh+.pp-li{border-top:none;}
        .pp-st{width:44px;height:44px;border-radius:20px;border:1.5px solid var(--ink2);background:var(--white);flex:none;display:flex;align-items:center;justify-content:center;cursor:pointer;color:var(--cream);padding:0;} .pp-st.have{background:var(--good);border-color:var(--good);} .pp-st.buy{background:var(--crust);border-color:var(--crust);}
        .pp-nm{flex:1;font-size:18px;font-weight:600;} .pp-nm em{font-style:normal;font-size:14px;color:var(--ink2);font-weight:400;}
        .pp-qt{text-align:right;display:flex;flex-direction:column;} .pp-qt b{font-size:20px;font-variant-numeric:tabular-nums;} .pp-sl{font-style:normal;font-size:14px;font-weight:700;} .pp-sl.have{color:#1E4D38;} .pp-sl.buy{color:var(--crust);} .pp-sl.check{color:var(--ink2);}
        .pp-dark{background:var(--chrome);color:var(--chrome-t);border-radius:16px;padding:16px 20px;display:flex;flex-direction:column;} .pp-dark span{font-size:14px;color:#DCCFB9;font-weight:600;} .pp-dark b{font-size:36px;line-height:42px;font-variant-numeric:tabular-nums;} .pp-dark em{font-style:normal;font-size:14px;color:#DCCFB9;}
        .pp-side{display:flex;flex-direction:column;gap:12px;}
        .pp-link{min-height:56px;border-radius:12px;background:var(--paper2);border:none;display:flex;align-items:center;justify-content:space-between;padding:0 16px;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);cursor:pointer;gap:12px;} .pp-link b{color:var(--crust);}
        .pp-pick{min-height:64px;text-align:left;border-radius:12px;border:1px solid var(--line);background:var(--cream);padding:8px 16px;font-family:inherit;color:var(--ink);cursor:pointer;} .pp-pick.on{border:2px solid var(--crust);padding:8px 16px;} .pp-pick b{display:block;font-size:16px;} .pp-pick i{font-style:normal;font-size:14px;color:var(--ink2);}
        .pp-cont{display:flex;justify-content:flex-end;padding:8px 0 0;} .pp-cont .bl-sheet-done{width:100%;}
        @media (min-width:900px){ .pp-cols{flex-direction:row;align-items:flex-start;gap:32px;} .pp-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:16px;} .pp-side{width:360px;flex:none;} .pp-cont .bl-sheet-done{width:auto;padding:0 36px;} }

        /* ---- run stepper + today ---- */
        .bl-root .bl-tabs.bl-stepper{position:sticky;top:0;z-index:90;background:var(--paper);box-shadow:0 1px 0 var(--line);margin:0 -22px 18px;padding:12px 24px;gap:8px;}
        .bl-root .bl-stepper .bl-tab{flex:none;height:44px;padding:0 20px;border-radius:20px;border:1px solid var(--line-b);background:transparent;color:var(--ink2);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;display:inline-flex;align-items:center;gap:8px;white-space:nowrap;box-shadow:none;}
        .bl-root .bl-stepper .bl-tab .tlabel{display:inline;}
        .bl-root .bl-stepper .bl-tab .num{font-size:14px;opacity:.8;} .bl-root .bl-stepper .bl-tab.on{background:var(--chrome);color:var(--chrome-t);border-color:var(--chrome);}
        .td-cols{display:flex;flex-direction:column;gap:20px;} .td-run{display:flex;flex-direction:column;gap:12px;}
        .td-card{background:var(--chrome);color:var(--chrome-t);border-radius:16px;padding:20px 24px;display:flex;flex-direction:column;gap:12px;} .td-card p{margin:0;font-size:16px;color:#DCCFB9;}
        .td-top{display:flex;justify-content:space-between;align-items:center;gap:12px;} .td-top b{font-size:24px;} .td-tag{background:var(--tag-bg);color:var(--tag-t);font-weight:700;font-size:14px;padding:4px 12px;border-radius:8px;}
        .td-open{height:56px;border-radius:12px;border:none;background:var(--chrome-t);color:#1F1A15;font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;margin-top:8px;}
        .fs-wrap{display:flex;flex-direction:column;gap:16px;flex:1;min-width:0;}
        .fs-card{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:12px;}
        .fs-hd{display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap;} .fs-hd b{font-size:20px;} .fs-hd span{font-size:14px;color:var(--ink2);}
        .fs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;}
        .fs-tile{border:1px solid var(--line);border-radius:12px;background:var(--white);padding:8px 12px;display:flex;flex-direction:column;gap:2px;min-height:112px;} .fs-tile.empty{border:1.5px dashed var(--ink2);} .fs-tile.bad{border-color:var(--alert);background:var(--tint);}
        .fs-lbl{border:none;background:transparent;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);padding:0;min-height:28px;width:100%;}
        .fs-val{display:flex;align-items:baseline;gap:4px;} .fs-val input{width:100%;min-width:0;border:none;background:transparent;font:700 24px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;padding:0;min-height:36px;color:var(--ink);} .fs-val span{font-size:14px;color:var(--ink2);}
        .fs-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:auto;} .fs-meta em{font-style:normal;font-size:14px;color:var(--ink2);}
        .fs-tag{font-weight:700;font-size:14px;padding:2px 8px;border-radius:6px;} .fs-tag.ok{background:var(--good-bg);color:#1E4D38;} .fs-tag.bad{background:var(--alert-bg);color:#7C1D15;} .fs-tag.none{background:#F6EFE0;color:var(--ink2);}
        .fs-x{margin-left:auto;width:32px;height:32px;border:none;background:transparent;font-size:24px;color:var(--ink2);cursor:pointer;}
        .fs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px;align-items:stretch;flex:1;min-width:0;} .fs-row{display:flex;gap:12px;align-items:stretch;} .fs-none{margin:0;font-size:14px;color:var(--ink2);}
        .fs-top{display:flex;align-items:center;gap:8px;} .fs-name{font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);min-height:28px;display:flex;align-items:center;flex:1;} .fs-top .fs-lbl{flex:1;} .fs-top .fs-x{margin-left:0;}
        .fs-rds{display:flex;flex-direction:column;gap:4px;margin-bottom:8px;} .fs-rd{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;} .fs-rd .fs-tag{white-space:nowrap;flex:none;} .fs-rd .fs-u{flex:none;} .fs-rd .fs-t{font-style:normal;font-size:14px;color:var(--ink2);min-width:44px;font-variant-numeric:tabular-nums;}
        .fs-rd input{flex:1 1 0;width:0;min-width:40px;border:none;background:transparent;font:700 24px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;padding:0;min-height:36px;color:var(--ink);} .fs-u{font-size:14px;color:var(--ink2);}
        .fs-x.sm{width:28px;height:28px;font-size:18px;margin-left:0;flex:none;padding:0;}
        .fs-addrd{margin-top:auto;align-self:flex-start;min-height:40px;padding:0 16px;border-radius:12px;border:1.5px solid var(--line);background:transparent;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);cursor:pointer;}
        .fs-plus{flex:0 0 72px;min-height:112px;border:1.5px dashed var(--ink2);border-radius:12px;background:transparent;color:var(--ink2);display:flex;align-items:center;justify-content:center;cursor:pointer;}
        @media (min-width:900px){ .bl-root .bl-tabs.bl-stepper{margin:0 -22px 22px;} .td-cols{flex-direction:row;align-items:flex-start;gap:32px;} .td-run{width:400px;flex:none;} }

        .bl-home-hd{border-bottom:none;padding-bottom:0;margin-bottom:8px;}
        .bl-runhd{display:flex;align-items:center;gap:12px;padding:16px 0 12px;flex-wrap:wrap;}
        .bl-runhd .bl-back{width:48px;height:48px;border-radius:12px;border:1.5px solid var(--ink2);background:transparent;color:var(--ink);flex:none;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;}
        .bl-runhd .rh-main{flex:1;min-width:180px;} .bl-runhd .rh-main .eb{margin:0;font-size:14px;font-weight:700;letter-spacing:.08em;color:var(--crust);}
        .bl-runhd .bl-dayname{width:100%;border:none;background:transparent;padding:0;font:600 30px/36px 'Fraunces',serif;color:var(--ink);min-height:0;}
        .bl-runhd .rh-date{display:flex;flex-direction:column;font-size:14px;font-weight:600;gap:2px;} .bl-runhd .rh-date input{min-height:44px;border:1.5px solid var(--ink2);border-radius:12px;background:var(--white);padding:0 12px;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;}
        .bl-runhd .bl-build-id{flex-basis:100%;font-size:14px;color:var(--sand);}
        .bl-plan2{display:flex;flex-direction:column;}

        .pf2{display:flex;flex-direction:column;gap:20px;} .pf2-col{display:flex;flex-direction:column;gap:12px;min-width:0;}
        .pf2-note{margin:-4px 0 0;font-size:14px;line-height:20px;color:var(--ink2);}
        .pf2-btn{margin:12px 0 0;min-height:48px;padding:0 20px;border-radius:12px;border:1.5px solid var(--ink);background:transparent;color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} [data-k=fullscreen] .pf2-note{margin:10px 0 0;}
        .pf2-card{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:4px 16px;display:flex;flex-direction:column;} .pf2-card.pf2-pad{padding:16px 16px;gap:12px;}
        .pf2-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:72px;border-top:1px solid var(--line-s);cursor:pointer;} .pf2-row:first-child{border-top:none;} .pf2-row.dis{opacity:.55;cursor:not-allowed;}
        .pf2-txt b{display:block;font-size:16px;line-height:22px;} .pf2-txt small{display:block;font-size:14px;line-height:20px;color:var(--ink2);}
        .pf2-sw{appearance:none;-webkit-appearance:none;width:56px;height:32px;border-radius:16px;background:#9C9084;position:relative;flex:none;margin:0;cursor:inherit;transition:background .15s;}
        .pf2-sw::after{content:"";position:absolute;left:4px;top:4px;width:24px;height:24px;border-radius:12px;background:var(--cream);transition:left .15s;} .pf2-sw:checked{background:var(--good);} .pf2-sw:checked::after{left:28px;}
        .pf2-sw:focus-visible{outline:3px solid var(--crust);outline-offset:2px;}
        .pf2-seg{width:200px;} .pf2-link{min-height:64px;border:1px solid var(--line);border-radius:12px;background:var(--white);display:flex;align-items:center;justify-content:space-between;padding:0 16px;font-family:inherit;color:var(--ink);text-align:left;cursor:pointer;} .pf2-link b{display:block;font-size:16px;} .pf2-link small{font-size:14px;color:var(--ink2);} .pf2-link i{font-style:normal;font-size:24px;color:var(--ink2);}
        @media (min-width:900px){ .pf2{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);align-items:start;gap:32px;} }
        .pf2-mods{background:none;border:none;padding:0;gap:8px;} .pf2-mods .pf2-row{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:8px 16px;} .pf2-mods .pf2-row:first-child{border-top:1px solid var(--line);}

        .bl-levain2{display:flex;flex-direction:column;gap:16px;} .lv-cols{display:flex;flex-direction:column;gap:20px;} .lv-left,.lv-right{display:flex;flex-direction:column;gap:12px;min-width:0;}
        .lv-hint{margin:0;font-size:14px;line-height:20px;color:var(--ink2);}
        .lv-mix{background:var(--cream);border:1px solid var(--line);border-radius:16px;padding:16px 16px;display:flex;flex-direction:column;gap:12px;}
        .lv-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;} .lv-top b,.lv-tag{min-width:0;max-width:100%;overflow-wrap:anywhere;} .lv-tag{height:auto !important;min-height:24px;padding-top:2px;padding-bottom:2px;white-space:normal;text-align:left;} .lv-top b{font-size:18px;line-height:24px;} .lv-tag{height:24px;padding:0 8px;border-radius:6px;background:var(--paper2);font-weight:700;font-size:14px;display:inline-flex;align-items:center;}
        .lv-sub{display:flex;justify-content:space-between;align-items:baseline;font-size:14px;color:var(--ink2);} .lv-sub b{font-size:18px;color:var(--ink);font-variant-numeric:tabular-nums;}
        .lv-sel{display:flex;flex-direction:column;gap:8px;font-size:14px;font-weight:600;} .lv-sel select{height:52px;border:1.5px solid var(--ink2);border-radius:12px;background:var(--white);padding:0 16px;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);}
        .lv-combbar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;} .lv-combbar>span{flex:1 1 200px;font-size:14px;color:var(--ink2);} .lv-cbtn{height:52px;min-width:52px;padding:0 20px;border-radius:16px;border:1.5px solid var(--ink2);background:var(--white);color:var(--ink);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .lv-cbtn.go{background:var(--ink);color:var(--on-ink);border-color:var(--ink);} .lv-cbtn[disabled]{opacity:.4;cursor:default;} .lv-cbtn.start{align-self:flex-start;}
        .lv-chk{display:flex;align-items:center;gap:12px;min-height:52px;font-size:16px;font-weight:600;cursor:pointer;} .lv-chk.dis{opacity:.5;cursor:default;} .lv-chk input{width:28px;height:28px;accent-color:var(--ink);flex:none;} .lv-ticks{display:flex;flex-direction:column;gap:4px;} .lv-split{align-self:flex-end;height:48px;padding:0 20px;border-radius:12px;border:1.5px solid var(--ink2);background:var(--white);color:var(--ink);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .lv-group{border:2px solid var(--crust);border-radius:16px;padding:8px;display:flex;flex-direction:column;gap:8px;background:#F3E7D4;} .lv-gh{display:flex;justify-content:space-between;padding:4px 8px 0;font-size:14px;font-weight:700;color:#6B3A15;}
        .lv-build{background:var(--chrome);color:var(--chrome-t);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:4px;} .lv-build p{margin:0;} .lv-bt{font-size:14px;font-weight:600;color:#DCCFB9;} .lv-big{font-size:40px;line-height:44px;font-weight:700;font-variant-numeric:tabular-nums;} .lv-bs{font-size:14px;color:#DCCFB9;}
        .lv-buf{margin-top:12px;min-height:56px;border-radius:12px;background:var(--chrome2);display:flex;align-items:center;gap:12px;padding:0 16px;font-size:16px;font-weight:600;} .lv-buf input[type=checkbox]{width:24px;height:24px;accent-color:var(--good);} .lv-buf .lbuffer-pct{margin-left:auto;display:inline-flex;align-items:center;gap:4px;color:var(--ink);} .lv-buf .lbuffer-pct input{width:64px;min-height:40px;border-radius:8px;border:none;text-align:center;font:700 18px 'Hanken Grotesk',system-ui,sans-serif;}
        .lv-rows{margin-top:12px;background:var(--cream);color:var(--ink);border-radius:12px;padding:4px 16px 8px;} .lv-r{display:flex;justify-content:space-between;align-items:center;min-height:40px;border-top:1px solid var(--line-s);} .lv-r:first-child{border-top:none;} .lv-r b,.lv-r span:last-child{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;} .lv-r span:first-child{font-weight:400;} .lv-warn{margin-top:8px;font-size:14px;color:#FFD9A8;}
        @media (min-width:900px){ .lv-cols{flex-direction:row;align-items:flex-start;gap:32px;} .lv-left{flex:1;} .lv-right{width:440px;flex:none;} }

        .shop2{display:flex;flex-direction:column;gap:12px;} .shop-seg{max-width:360px;margin:0 0 8px;} .shop-main{display:flex;flex-direction:column;gap:16px;max-width:720px;}
        .shop-sub{display:block;font-style:normal;font-size:14px;font-weight:400;color:var(--ink2);}
        .mx-prog{background:var(--cream);border:1.5px solid var(--line);border-radius:16px;padding:16px 16px;margin-bottom:12px;position:relative;}
        .mx-body>*,.mx-col-l,.mx-col-r,.mx-card{min-width:0;} .mx-prog-top span,.mx-card h2,.mx-card h3,.mx-card .mx-nm,.mx-row,.mx-row *{overflow-wrap:anywhere;}
        .mx-prog-top{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;} .mx-prog-top b{font-size:18px;font-weight:700;color:var(--ink);} .mx-prog-top span{font-size:14px;color:var(--ink2);}
        .mx-bar{height:10px;border-radius:999px;background:var(--paper2);margin-top:12px;overflow:hidden;} .mx-bar i{display:block;height:100%;background:var(--good);border-radius:999px;transition:width .2s;}
        .mx-reset{margin-top:12px;border:none;background:none;color:var(--crust);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;padding:8px 0;min-height:36px;}
        .mx-chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;}
        .mx-chip{display:inline-flex;align-items:center;gap:8px;min-height:48px;padding:0 12px;border-radius:999px;border:1.5px solid var(--ink);background:var(--cream);color:var(--ink);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .mx-chip.set{background:var(--paper2);border-color:var(--paper2);} .mx-chip.x{width:48px;padding:0;justify-content:center;font-size:20px;} .mx-chip.awake.on{background:var(--good-bg);border-color:var(--good);color:var(--good);}
        .mx-bandhd{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);padding:12px 0 2px;} .mx-band + .mx-band{margin-top:8px;} .mx-band:first-child .mx-bandhd{padding-top:2px;} .mx-lab{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);margin:8px 0 12px;}
        .mx-body{display:flex;flex-direction:column;gap:8px;padding-bottom:96px;} .mx-col-l{display:flex;flex-direction:column;gap:12px;}
        @media (max-width:899px){.mx-body>.mx-col-r{order:1;} .mx-body>.mx-col-l{order:2;margin-top:8px;}}
        .mx-card.bl-build{border:2px solid var(--crust);border-radius:20px;background:var(--cream);padding:20px 16px;box-shadow:none;overflow:visible;}
        .mx-titlerow{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;} .mx-tag{display:inline-flex;align-items:center;min-height:28px;padding:0 12px;border-radius:999px;background:var(--tag-bg);color:var(--tag-t);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;} .mx-tag.hyd{background:transparent;border:1px solid var(--line);color:var(--ink2);font-weight:600;}
        .mx-hd h2{font:600 24px 'Fraunces',serif;margin:0;color:var(--ink);} .mx-sub{display:block;font-size:14px;color:var(--ink2);margin-top:4px;}
        .mx-cells{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:16px 0;} .mx-cells div{background:var(--paper2);border-radius:12px;padding:8px 12px;} .mx-cells small{display:block;font-size:14px;color:var(--ink2);} .mx-cells b{font:700 20px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);font-variant-numeric:tabular-nums;}
        .mx-card .bl-scald-call{background:#F6E4C3;border-radius:12px;padding:12px 16px;font-size:14px;line-height:1.4;color:var(--ink);margin-bottom:12px;}
        .bl-root.dark .mx-card .bl-scald-call{background:#3A2E1D;border-color:#6A5838;color:var(--ink);} .bl-root.dark .bl-scald-call{color:var(--ink);}
        html:has(.bl-root.dark),body:has(.bl-root.dark){background:#16120E;}
        .mx-card .ing{display:flex;align-items:center;gap:16px;min-height:64px;padding:8px 0;border-bottom:1px solid var(--line);font-size:16px;}
        .mx-card .ing .nm{flex:1;font-weight:700;font-size:18px;color:var(--ink);} .mx-card .ing .g{text-align:right;font:700 24px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);font-variant-numeric:tabular-nums;} .mx-card .ing .g em{display:block;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);font-style:normal;}
        .mx-card .ing.on .nm,.mx-card .ing.on .g{opacity:.55;}
        .mx-tick{flex:none;width:44px;height:44px;border-radius:50%;border:1.5px solid var(--ink2);background:var(--cream);color:#fff;font-size:20px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;} .mx-tick.on,.ing.on .mx-tick{background:var(--good);border-color:var(--good);}
        .mx-card .mx-tots .ing.tot{background:none;border:none;} .mx-card .mx-tots .ing.tot .nm,.mx-card .mx-tots .ing.tot .g{color:var(--ink);}
        .mx-tots{background:var(--paper2);border-radius:12px;padding:8px 16px;margin:12px 0;} .mx-card .mx-tots .ing{min-height:32px;border:none;padding:2px 0;} .mx-card .mx-tots .ing .nm{font-size:16px;font-weight:600;} .mx-card .mx-tots .ing .g{font-size:16px;}
        .mx-card .bl-helpbtn{width:100%;min-height:52px;border:1.5px solid var(--ink);border-radius:16px;background:var(--cream);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);cursor:pointer;}
        .mx-built{display:flex;align-items:center;gap:16px;background:var(--paper2);border:1.5px solid var(--line);border-radius:16px;padding:12px 16px;min-height:64px;} .mx-built .mx-bn{flex:1;display:flex;flex-direction:column;} .mx-built b{font-size:18px;} .mx-built small{font-size:14px;color:var(--ink2);} .mx-undo{border:none;background:none;color:var(--crust);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;min-height:48px;padding:0 8px;}
        .mx-row{display:flex;align-items:center;justify-content:space-between;text-align:left;min-height:64px;padding:12px 16px;border:1.5px solid var(--line);border-radius:16px;background:var(--cream);color:var(--ink);cursor:pointer;font-family:'Hanken Grotesk',system-ui,sans-serif;} .mx-row b{display:block;font-size:16px;} .mx-row small{font-size:14px;color:var(--ink2);} .mx-row i{font-style:normal;font-size:24px;color:var(--ink2);}
        .mx-others{display:flex;flex-wrap:wrap;gap:8px;align-items:center;} .mx-other{max-width:100%;min-width:0;padding-top:8px;padding-bottom:8px;border-radius:20px;text-align:left;overflow-wrap:anywhere;} .mx-others .mx-lab{margin:0 4px 0 0;} .mx-other{min-height:44px;padding:0 16px;border-radius:999px;border:1.5px solid var(--line);background:var(--cream);font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);cursor:pointer;}
        .mx-donebar{position:fixed;left:0;right:0;bottom:calc(64px + env(safe-area-inset-bottom,0px));padding:12px 16px;background:linear-gradient(to top,var(--paper) 70%,var(--paper-0));z-index:30;}
        .mx-donebar .bl-donebtn{width:100%;height:56px;border:none;border-radius:16px;background:var(--good);color:var(--on-ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        @media (min-width:900px){
          .mx-body{display:grid;grid-template-columns:minmax(300px,380px) minmax(0,1fr);column-gap:32px;align-items:start;padding-bottom:40px;grid-auto-rows:min-content;} .mx-body>.mx-prog,.mx-body>.mx-chips,.mx-body>.bl-awake-note,.mx-body>.mx-col-l{grid-column:1;} .mx-body>.mx-col-r{grid-column:2;grid-row:1 / span 5;}
          .mx-donebar{position:static;background:none;padding:16px 0 0;} .mx-donebar .bl-donebtn{width:auto;padding:0 32px;}
        }
        .rc-wrap{display:block;} .rc-wrap .rc-pane{display:none;} .rc-wrap.rc-editing .rc-list{display:none;} .rc-wrap.rc-editing .rc-pane{display:block;} .rc-wrap .rc-empty{display:none;}
        .rc-dupbtn{flex:none;width:44px;height:44px;margin-left:auto;border:1.5px solid var(--line);border-radius:12px;background:var(--cream);color:var(--ink);display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;} .rc-dupbtn:hover{background:var(--paper2);border-color:var(--ink2);} .rc-dupbtn + .rc-chev{margin-left:2px;} .rc-selrow{display:flex;justify-content:space-between;align-items:center;margin:-4px 0 8px;} .rc-sortwrap{position:relative;} .rc-sortbtn{width:40px;height:40px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:var(--bw,1.5px) solid var(--ink2);border-radius:calc(12px*var(--rk,1));background:transparent;color:var(--ink);cursor:pointer;} .rc-sortbtn.on{background:var(--paper2);} .rc-sortscrim{position:fixed;inset:0;z-index:40;background:transparent;border:none;padding:0;cursor:default;} .rc-sortmenu{position:absolute;left:0;top:calc(100% + 6px);z-index:41;min-width:210px;padding:8px;background:var(--cream);border:var(--bw1,1px) solid var(--line);border-radius:16px;box-shadow:0 12px 32px -8px rgba(26,15,7,.28);display:flex;flex-direction:column;} .rc-sortmenu button{display:flex;align-items:center;gap:8px;height:44px;padding:0 12px;border:none;border-radius:12px;background:transparent;color:var(--ink);font:600 16px var(--f-body);text-align:left;cursor:pointer;} .rc-sortmenu button:hover{background:var(--paper2);} .rc-sortmenu button.on{background:var(--paper2);} .rc-sortck{width:16px;color:var(--crust);font-weight:700;} .rc-selbtn{height:40px;padding:0 16px;border:1.5px solid var(--ink2);border-radius:12px;background:transparent;color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-selbtn.on{background:var(--ink);color:var(--on-ink);border-color:var(--ink);} .rc-chk{flex:none;width:28px;height:28px;border-radius:8px;border:2px solid var(--ink2);background:var(--white);display:flex;align-items:center;justify-content:center;font:700 18px system-ui;color:var(--on-ink);} .rc-chk.on{background:var(--ink);border-color:var(--ink);} .bl-recipe-card .rc-chk{margin-right:2px;} .rc-selbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;position:sticky;bottom:0;padding:12px 0 8px;background:linear-gradient(to top,var(--paper) 75%,transparent);z-index:5;} .rc-seln{font:700 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);margin-right:auto;} .rc-selact{height:48px;padding:0 16px;border:1.5px solid var(--ink);border-radius:16px;background:var(--cream);color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-seldel{height:48px;padding:0 20px;border:none;border-radius:16px;background:var(--alert);color:#fff;font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-seldel:disabled{opacity:.4;cursor:default;} .rc-delist{margin:0 0 12px;padding-left:20px;font-size:16px;line-height:1.5;color:var(--ink);overflow-wrap:anywhere;} .rc-top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-bottom:12px;} .rc-top .rc-search{flex:1 1 150px;min-width:0;margin-bottom:0;} .rc-top .rc-ai{flex:1 0 100%;} .rc-search{display:flex;align-items:center;gap:12px;height:52px;padding:0 16px;border:1.5px solid var(--ink);border-radius:16px;background:var(--white);color:var(--ink2);margin-bottom:12px;} .rc-search input{flex:1;min-width:0;border:none;outline:none;background:transparent;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);height:48px;}
        .rc-wrap .rc-rows{display:flex;flex-direction:column;gap:12px;} .rc-wrap .rc-rows > *{flex:none;}
        .rc-wrap .bl-recipe-card{display:flex;align-items:center;gap:12px;min-height:68px;padding:12px 16px;border:1.5px solid var(--line);border-radius:16px;background:var(--cream);box-shadow:none;overflow:visible;}
        .rc-wrap .bl-recipe-card:hover{box-shadow:none;border-color:var(--crust);} .rc-wrap .bl-recipe-card.sel,.rc-wrap .bl-recipe-card.inrun{border:2px solid var(--crust);padding:12px 16px;}
        .rc-wrap .bl-recipe-card .brc-body{flex:1;min-width:0;padding:0;background:none;} .rc-wrap .brc-name{font:700 18px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);display:flex;align-items:center;gap:8px;flex-wrap:wrap;} .rc-wrap .brc-name,.rc-wrap .brc-name .nm-wrap{min-width:0;max-width:100%;} .rc-wrap .brc-name .nm-wrap > span,.rc-wrap .brc-name .nm-wrap > b,.rc-wrap .brc-name .nm-wrap > h3{min-width:0;overflow-wrap:anywhere;word-break:break-word;} .rc-wrap .brc-meta{font-size:14px;color:var(--ink2);margin-top:2px;}
        .rc-tag{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;background:var(--paper2);color:var(--ink);border-radius:8px;padding:4px 12px;} .rc-tag.rmx{background:#E6DDF3;}
        .rc-chev{font-style:normal;font-size:24px;color:var(--ink);flex:none;}
        .rc-listbar{display:flex;gap:12px;position:fixed;left:0;right:0;bottom:calc(64px + env(safe-area-inset-bottom,0px));padding:12px 16px;background:linear-gradient(to top,var(--paper) 70%,var(--paper-0));z-index:30;}
        .rc-new{flex:none;height:52px;padding:0 20px;white-space:nowrap;border:none;border-radius:16px;background:var(--ink);color:var(--on-ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-ai{flex:none;height:52px;padding:0 24px;border:1.5px solid var(--ink);border-radius:16px;background:var(--cream);color:var(--ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .rc-link{display:flex;align-items:center;justify-content:space-between;width:100%;margin-top:16px;min-height:64px;padding:12px 16px;border:1.5px solid var(--line);border-radius:16px;background:var(--cream);text-align:left;cursor:pointer;font-family:'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);} .rc-link b{display:block;font-size:16px;} .rc-link small{font-size:14px;color:var(--ink2);} .rc-link i{font-style:normal;font-size:24px;}
        .rc-wrap .rc-list{padding-bottom:96px;}
        .rc-hd{display:flex;align-items:center;gap:12px;margin-bottom:12px;} .rc-hd-t .eb{margin:0;font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.1em;color:var(--crust);} .rc-hd-t h2{margin:0;font:600 24px 'Fraunces',serif;color:var(--ink);}
        .rc-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;background:var(--ink);color:var(--on-ink);border-radius:16px;padding:16px 16px;margin-bottom:16px;position:sticky;top:0;z-index:5;} .rc-stats small{display:block;font-size:14px;opacity:.8;} .rc-stats b{font:700 24px 'Hanken Grotesk',system-ui,sans-serif;font-variant-numeric:tabular-nums;}
        .rc-cols{display:flex;flex-direction:column;gap:16px;} .rc-col{display:flex;flex-direction:column;gap:16px;min-width:0;}
        .rc-card{background:var(--cream);border:1.5px solid var(--line);border-radius:20px;padding:20px 16px;display:block;} .rc-card h3{margin:0 0 12px;font:700 20px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);} .rc-hint{margin:-6px 0 12px;font-size:14px;color:var(--ink2);}
        .rc-card .bl-field{margin-bottom:12px;} .rc-card .bl-field label,.rc-card .bl-field2 label{display:block;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:0;text-transform:none;color:var(--ink);margin-bottom:8px;}
        .rc-card .bl-field input,.rc-card .bl-field2 input,.rc-card .bl-field2 select,.rc-card .ing-name,.rc-card .liq-cell input,.rc-card .ing-pct input,.rc-card select{height:52px;box-sizing:border-box;font:600 18px 'Hanken Grotesk',system-ui,sans-serif;padding:0 16px;border:1.5px solid var(--ink2);border-radius:16px;background:var(--white);color:var(--ink);width:100%;}
        .rc-card .bl-re-name-input{height:52px;font:600 18px 'Fraunces',serif;border:1.5px solid var(--ink2);border-radius:16px;padding:0 16px;}
        .rc-card .bl-re-row{display:flex;gap:12px;flex-wrap:nowrap;margin-bottom:12px;} .rc-card .bl-re-row .bl-field2{flex:1;min-width:0;width:auto;}
        .rc-card .ing-row{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:12px;align-items:center;} .rc-card .ing-row .bl-ingwrap{flex:1 1 40%;min-width:0;} .rc-card .ing-row .when-end{flex:1 1 100%;width:100%;gap:12px;} .rc-card .ing-row .liq-cell input,.rc-card .liq-cell input{flex:0 0 76px;width:76px;min-width:76px;text-align:left;} .rc-card .ing-row .liq-cell em{font-size:14px;} .rc-card .ing-pct{flex:0 0 100px;}
        [data-k="rc-flours"] .ing-row{flex-wrap:wrap;gap:8px;padding:12px;margin-bottom:12px;border:1.5px solid var(--line);border-radius:16px;background:var(--paper);box-shadow:0 1px 0 rgba(0,0,0,.03);} [data-k="rc-flours"] .ing-row .ing-name,[data-k="rc-flours"] .ing-row .bl-ingwrap{flex:1 1 150px;min-width:0;} [data-k="rc-flours"] .ing-row select.ing-name,[data-k="rc-flours"] .ing-row .ing-name{padding-left:12px !important;padding-right:32px !important;background-position:right 8px center !important;} [data-k="rc-flours"] .ing-row .ing-pct{width:76px;flex:0 0 76px;} [data-k="rc-flours"] .ing-row .ing-pct input{padding:0 24px 0 12px;} [data-k="rc-flours"] .ing-row .ing-pct.main{flex:0 0 auto;width:auto;padding:0 12px;gap:8px;} [data-k="rc-flours"] .ing-row .ing-x{flex:0 0 40px;width:40px;} [data-k="rc-inc"] .ing-row{gap:8px;padding:12px;margin-bottom:12px;border:1.5px solid var(--line);border-radius:16px;background:var(--paper);box-shadow:0 1px 0 rgba(0,0,0,.03);} [data-k="rc-inc"] .ing-row .ing-name,[data-k="rc-inc"] .ing-row select.ing-name{padding-left:12px !important;padding-right:32px !important;background-position:right 8px center !important;} [data-k="rc-inc"] .ing-row .ing-name,[data-k="rc-inc"] .ing-row .bl-ingwrap{flex:1 1 0;min-width:0;} [data-k="rc-inc"] .ing-row .ing-pct{width:76px;flex:0 0 76px;} [data-k="rc-inc"] .ing-row .ing-pct input{padding:0 24px 0 12px;} [data-k="rc-inc"] .ing-row .ing-x{flex:0 0 40px;width:40px;} [data-k="rc-inc"] .inc-sub{flex:1 1 100%;display:flex;align-items:center;gap:8px;flex-wrap:nowrap;} [data-k="rc-inc"] .inc-sub .liq-cell{flex:0 0 auto;gap:8px;} [data-k="rc-inc"] .inc-sub .liq-cell input{flex:0 0 76px;width:76px;min-width:76px;padding:0 12px;} [data-k="rc-inc"] .inc-sub .liq-cell em{font-size:14px;} [data-k="rc-inc"] .inc-sub .when-end{flex:1 1 0;min-width:0;width:auto;gap:8px;} [data-k="rc-inc"] .inc-sub .when-end select{min-width:0;width:100%;}
        .rc-card .ing-pct{width:auto;} .rc-card .ing-pct input{padding:0 24px 0 16px;text-align:left;} .rc-card .ing-pct em{right:12px;font-size:16px;} .rc-card .ing-pct.main{height:52px;border-radius:16px;} 
        .rc-card .ing-x{width:48px;height:52px;border-radius:16px;font-size:20px;} .rc-card .ing-row>.ing-x{align-self:center;}
        .rc-card .liq-row{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;padding:12px;margin-bottom:12px;border:1.5px solid var(--line);border-radius:16px;background:var(--paper);} .rc-card .liq-row .bl-ingwrap{flex:1 1 100%;} .rc-card .liq-cell{flex:1 1 40%;} .rc-card .liq-cell input{width:100%;} .rc-card .liq-row .when-end{flex:1 1 100%;display:flex;gap:12px;}
        .rc-card #x, .rc-card .when-end select{flex:1;}
        .rc-card .bl-add{width:100%;height:52px;border-radius:16px;font-size:16px;margin-top:2px;}
        .rc-card .bl-subhead{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);margin:16px 0 8px;}
        .rc-card .bl-notes-ta{min-height:112px;font-size:16px;border:1.5px solid var(--ink2);border-radius:16px;padding:12px 16px;}
        .rc-chip{display:inline-flex;align-items:center;margin-top:12px;padding:8px 12px;border-radius:12px;font:700 14px 'Hanken Grotesk',system-ui,sans-serif;} .rc-chip.ok{background:var(--good-bg);color:var(--good);}
        .rc-more>summary{list-style:none;cursor:pointer;display:flex;flex-direction:column;gap:2px;min-height:48px;} .rc-more>summary::-webkit-details-marker{display:none;} .rc-more>summary h3{margin:0;} .rc-more>summary span{font-size:14px;color:var(--ink2);} .rc-more[open]>summary{margin-bottom:12px;}
        .rc-hist{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:64px;padding:12px 16px;border:1.5px solid var(--line);border-radius:16px;background:var(--cream);} .rc-hist b{display:block;font-size:16px;} .rc-hist small{font-size:14px;color:var(--ink2);} .rc-hist .brc-revert{min-height:44px;padding:0 16px;border:1.5px solid var(--ink);border-radius:12px;background:var(--cream);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);cursor:pointer;}
        .rc-askai{margin-top:16px;} .rc-askai:empty{display:none;}
        .rc-bar{display:flex;flex-wrap:wrap;gap:8px;position:fixed;left:0;right:0;bottom:calc(64px + env(safe-area-inset-bottom,0px));padding:12px 16px;background:linear-gradient(to top,var(--paper) 70%,var(--paper-0));z-index:30;}
        .rc-save{flex:1;height:56px;border:none;border-radius:16px;background:var(--ink);color:var(--on-ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-add{height:56px;padding:0 24px;white-space:nowrap;border:1.5px solid var(--ink);border-radius:16px;background:var(--cream);color:var(--ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-add:disabled{opacity:.45;cursor:default;}
        .rc-cancel{height:56px;padding:0 24px;white-space:nowrap;border:1.5px solid var(--ink2);border-radius:16px;background:transparent;color:var(--ink);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rc-del{height:56px;padding:0 16px;border:none;background:none;color:var(--alert);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .rc-editor{padding-bottom:110px;} .bl-sheet .rc-editor{padding-bottom:0;}
        @media (max-width:899px){.rc-bar button.rc-save{flex:1 1 45%;white-space:nowrap;padding:0 12px;} .rc-bar button.rc-add{flex:1 1 45%;} .rc-bar button.rc-save,.rc-bar button.rc-add,.rc-bar button.rc-cancel{height:48px;} .rc-bar button.rc-cancel{flex:1 1 30%;} .rc-editor{padding-bottom:150px;}}
        @media (min-width:900px){
          .rc-wrap{display:grid;grid-template-columns:minmax(280px,360px) minmax(0,1fr);gap:32px;align-items:start;} .rc-wrap .rc-list,.rc-wrap.rc-editing .rc-list{display:flex;flex-direction:column;position:sticky;top:12px;padding-bottom:0;max-height:calc(100vh - 24px);} .rc-wrap .rc-list > *{flex:none;} .rc-wrap .rc-list .rc-rows{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:2px 4px 2px 0;} .rc-wrap .rc-pane,.rc-wrap.rc-editing .rc-pane{display:block;} .rc-wrap .rc-empty{display:block;padding:48px 24px;text-align:center;color:var(--ink2);border:1.5px dashed var(--line);border-radius:20px;}
          .rc-listbar{position:static;padding:16px 0 0;background:none;} .rc-bar{position:sticky;bottom:0;left:auto;right:auto;flex-wrap:wrap;padding:16px 0 8px;background:linear-gradient(to top,var(--paper) 70%,var(--paper-0));justify-content:flex-start;} .rc-save{flex:none;padding:0 24px;} .rc-bar{gap:8px;} .rc-bar .rc-save,.rc-bar .rc-add,.rc-bar .rc-cancel{font-size:16px;} .rc-bar .rc-add,.rc-bar .rc-cancel{padding:0 16px;} .rc-bar .rc-del{padding:0 8px;} .rc-editor{padding-bottom:20px;}
          .rc-hd .bl-back{display:none;} .rc-cols{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start;}
        }
        @media (max-width:899px){.bl-home.rc-ed .bl-home-hd{display:none;}}
        .rr-main .nm-wrap{display:flex;} .rr-main>span{display:block;}
        .rh-name .bl-dayname{order:0 !important;} .rh-name .nm-pencil{order:1;}
        .nm-wrap{display:inline-flex;align-items:center;gap:2px;max-width:100%;min-width:0;vertical-align:middle;} .nm-wrap>*:first-child:not(.nm-input){min-width:0;}
        .nm-pencil{flex:none;width:36px;height:36px;margin:-4px 0;border:none;border-radius:12px;background:transparent;color:var(--ink2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;} .nm-pencil:hover{color:var(--crust);background:var(--paper2);} .nm-pencil:focus-visible{outline:2px solid var(--crust);outline-offset:1px;}
        .nm-input{width:100%;min-width:140px;height:44px;box-sizing:border-box;padding:0 12px;border:1.5px solid var(--ink);border-radius:12px;background:var(--white);color:var(--ink);font:600 18px 'Hanken Grotesk',system-ui,sans-serif;}
        .nm-wrap.editing{display:flex;flex:1;}
        .rh-name{display:flex;align-items:center;gap:4px;} .rh-name .bl-dayname{flex:1;min-width:0;width:auto !important;} .rh-name .nm-pencil{width:44px;height:44px;margin:0;}
        .mx-hd .nm-wrap h2,.rc-hd-t .nm-wrap h2{margin:0;} .rc-hd-t .nm-wrap,.mx-hd .nm-wrap{display:flex;} .rc-hd-t{min-width:0;flex:1;}
        .brc-name .nm-wrap{flex:0 1 auto;} .td-top .nm-wrap b{font-size:inherit;} .dc-name .nm-wrap{font:inherit;}
        .bl-root .rn-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:16px;}
        .bl-root .rn-card{display:flex;flex-direction:column;gap:8px;padding:20px 20px;border:1.5px solid var(--line);border-radius:20px;background:var(--cream);box-shadow:none;cursor:pointer;min-width:0;}
        .bl-root .rn-card:hover{border-color:var(--crust);transform:none;box-shadow:none;}
        .rn-top{display:flex;align-items:center;justify-content:space-between;gap:12px;}
        .rn-card .dc-date{font:700 14px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);white-space:nowrap;}
        .rn-card .dc-name{font:600 24px/1.15 'Fraunces',serif;color:var(--ink);margin-top:2px;} .rn-card .dc-name .nm-wrap{max-width:100%;}
        .rn-card .dc-sum{font:700 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink);margin-top:2px;} .rn-card .dc-recipes{font-size:14px;line-height:1.4;color:var(--ink2);} .rn-card .dc-bake{font-size:14px;color:var(--ink2);}
        .bl-root .rn-status{display:inline-flex;align-items:center;gap:8px;height:36px;padding:0 16px;border-radius:999px;border:1.5px solid var(--ink2);background:transparent;color:var(--ink);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;white-space:nowrap;}
        .rn-status i{width:10px;height:10px;border-radius:50%;background:var(--good);} .bl-root .rn-status.done{background:var(--paper2);border-color:var(--line);color:var(--ink2);} .rn-status.done i{background:var(--ink2);}
        .rn-foot{display:flex;gap:8px;margin-top:12px;align-items:center;}
        .rn-open{flex:1;height:52px;border:1.5px solid var(--ink);border-radius:16px;background:var(--cream);color:var(--ink);font:700 16px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;} .rn-open:hover{background:var(--ink);color:var(--on-ink);}
        .rn-ic{flex:none;width:52px;height:52px;border:1.5px solid var(--line);border-radius:16px;background:var(--cream);color:var(--ink2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;} .rn-ic:hover{border-color:var(--ink2);color:var(--ink);} .rn-ic.del:hover{color:var(--alert);border-color:var(--alert);}
        .bl-root .rn-card.done{opacity:.7;}
        .bl-dnav .dn-collapse{display:none;}
        @media (min-width:900px){
          .bl-dnav{transition:width .18s ease;} .bl-root{transition:padding-left .18s ease;}
          .bl-dnav .dn,.bl-dnav .dn-pref{position:relative;} .bl-dnav .dn-collapse{display:flex;}
          .bl-root.nav-c{padding-left:102px;} .bl-root.nav-c .bl-dnav{width:80px;padding:24px 12px;align-items:center;}
          .bl-root.nav-c .bl-dnav .dn-l,.bl-root.nav-c .bl-dnav .dn-rest{display:none;} .bl-root.nav-c .bl-dnav .dn-brand{margin:0 0 20px;text-align:center;}
          .bl-root.nav-c .bl-dnav .dn,.bl-root.nav-c .bl-dnav .dn-pref{width:56px;padding:0;justify-content:center;}
          .bl-root.nav-c .bl-dnav [data-tip]:hover::after,.bl-root.nav-c .bl-dnav [data-tip]:focus-visible::after{content:attr(data-tip);position:absolute;left:calc(100% + 12px);top:50%;transform:translateY(-50%);background:var(--ink);color:var(--on-ink);padding:8px 12px;border-radius:12px;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;white-space:nowrap;z-index:300;pointer-events:none;box-shadow:0 4px 14px rgba(31,26,21,.25);}
          .bl-root.nav-c .bl-dnav [data-tip]:hover::before,.bl-root.nav-c .bl-dnav [data-tip]:focus-visible::before{content:"";position:absolute;left:calc(100% + 6px);top:50%;transform:translateY(-50%);border:6px solid transparent;border-right-color:var(--ink);border-left-width:0;z-index:300;pointer-events:none;}
        }
        .shop-add{display:flex;gap:12px;align-items:stretch;} .shop-add input{flex:1;min-width:0;height:56px;border:1.5px solid var(--ink2);border-radius:12px;background:var(--white);padding:0 16px;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;}
        /* ---- phase 1b: the new look on every existing screen ---- */
        .bl-root{font-size:16px;}
        .bl-root .bl-panel,.bl-root .bl-type,.bl-root .bl-st-panel,.bl-root .bl-daycard,.bl-root .bl-build,.bl-root .bl-levcard{border:1px solid var(--line);border-radius:16px;box-shadow:none;background:var(--cream);}
        .bl-root .bl-panel,.bl-root .bl-st-panel{padding:16px;}
        .bl-root .bl-daycard:hover{transform:none;box-shadow:none;border-color:var(--ink2);}
        .bl-root .bl-card-hd,.bl-root .dc-band,.bl-root .brc-band,.bl-root .bl-build .bh,.bl-root .bl-levcard .lh{background:transparent;border-bottom:1px solid var(--line);}
        .bl-root .bl-card-hd{margin:-14px -14px 12px;padding:12px 16px;}
        .bl-root .bl-card-hd .cardno,.bl-root .dc-band .dc-date,.bl-root .bl-build .bh .bt,.bl-root .bl-levcard .lh .sv{color:var(--crust);letter-spacing:.08em;}
        .bl-root .dc-band .dc-name,.bl-root .brc-band .brc-name,.bl-root .bl-build .bh .bn,.bl-root .bl-levcard .lh .nm{color:var(--ink);}
        .bl-root .dc-band .dc-acts button{color:var(--ink2);} .bl-root .dc-band .dc-acts button:hover{background:var(--paper2);color:var(--ink);}
        .bl-root .dc-band .dc-acts button.dc-status{border:1.5px solid var(--ink2);background:transparent;color:var(--ink);}
        .bl-root .dc-band .dc-acts button.dc-status.done{background:var(--good-bg);border-color:var(--good);color:var(--good);}
        .bl-root .bl-st-hero{background:var(--cream);border:1px solid var(--line);}
        .bl-root .bl-st-name,.bl-root .bl-st-status .sts-text b{color:var(--ink);}
        .bl-root .bl-st-status .sts-text span,.bl-root .bl-st-est{color:var(--ink2);} .bl-root .bl-st-status{background:var(--paper);border-color:var(--line);}
        .bl-root .bl-st-recipe{background:var(--ink);} .bl-root .bl-st-recipe .str-hd,.bl-root .bl-st-recipe .str-row b{color:var(--on-ink);} .bl-root .bl-st-recipe .str-row{color:var(--on-ink);border-bottom-color:rgba(255,255,255,.14);} .bl-root .bl-st-recipe .str-row.tot b{color:var(--on-ink);} .bl-root .bl-st-recipe .str-hd{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;}
        .bl-root .bl-panel h3,.bl-root .bl-st-panel h3{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);}
        .bl-root .bl-panel h3::before,.bl-root .bl-st-panel h3::before{content:none;}
        @media (min-width:1000px){.bl-starter{max-width:none;display:grid;grid-template-columns:1fr 1fr;gap:0 20px;align-items:start;} .bl-starter .bl-st-hero{grid-column:1/-1;}}
        .bl-root .bl-field label,.bl-root .bl-field2 label,.bl-root .bl-mixday-field label{font-size:14px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--ink);margin-bottom:8px;}
        .bl-root .bl-field input,.bl-root .bl-field select,.bl-root .bl-field2 input,.bl-root .bl-field2 select,.bl-root .bl-mixday-field input,.bl-root .bl-type select,.bl-root .bl-type input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]){min-height:52px;font-size:16px;font-weight:600;padding:0 16px;border:1.5px solid var(--ink2);border-radius:12px;background:var(--white);color:var(--ink);box-sizing:border-box;}
        .bl-root .bl-type select{background-color:var(--white);}
        .bl-root .bl-add{height:52px;padding:0 20px;font-size:16px;font-weight:700;border:2px dashed var(--crust);border-radius:12px;color:var(--crust);}
        .bl-root button:focus-visible,.bl-root a:focus-visible,.bl-root input:focus-visible,.bl-root select:focus-visible,.bl-root textarea:focus-visible,.bl-root [tabindex]:focus-visible,.bl-root summary:focus-visible{outline:3px solid var(--crust);outline-offset:2px;}
        @media (prefers-reduced-motion:reduce){.bl-root *,.bl-root *::before,.bl-root *::after{animation-duration:.001ms !important;animation-iteration-count:1 !important;transition-duration:.001ms !important;scroll-behavior:auto !important;}}
        .bl-root .bl-newday{height:56px;padding:0 24px;font-size:18px;font-weight:700;border-radius:12px;background:var(--chrome);color:var(--chrome-t);}
        .bl-root .bl-newday:hover{background:var(--chrome2);}
        .bl-root .bl-note{font-size:14px;color:var(--ink2);line-height:1.5;}
        .bl-root .bl-build.active{box-shadow:none;border:2px solid var(--crust);}
        .bl-root .bl-build-id{color:var(--sand);opacity:1;font-size:14px;}
        .bl-root .ing-pct{width:104px;}
        .bl-root .bl-type .ing-pct input{padding:0 24px 0 8px;}
        .bl-root .ing-pct.main{min-height:52px;border-radius:12px;padding:0 12px;}
        .bl-root .ing-pct.main b{position:static;margin-right:auto;font-size:14px;letter-spacing:0;text-transform:none;}
        .bl-dnav{position:fixed;left:0;right:0;bottom:0;height:64px;background:var(--cream);border-top:1px solid var(--line);display:flex;z-index:95;padding-bottom:env(safe-area-inset-bottom);box-sizing:content-box;}
        .bl-dnav .dn-brand,.bl-dnav .dn-spacer,.bl-dnav .dn-pref{display:none;}
        .bl-dnav .dn{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;border:none;background:transparent;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);cursor:pointer;}
        .bl-dnav .dn.on{color:var(--crust);font-weight:700;} .bl-dnav .dn-s{display:none;}
        @media (max-width:899px){.bl-dnav .dn-pref.dn-prefs{display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:4px;border:none;background:transparent;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);cursor:pointer;} .bl-dnav .dn-pref.dn-prefs.on{color:var(--crust);font-weight:700;} .bl-dnav .dn-prefs .dn-l{display:none;} .bl-dnav .dn-prefs .dn-s{display:inline;}}
        @media (min-width:900px){
          .bl-root{padding-left:217px;padding-bottom:40px;}
          .bl-dnav{top:0;bottom:0;right:auto;width:195px;height:auto;flex-direction:column;justify-content:flex-start;border-top:none;border-right:1px solid var(--line);padding:24px 16px;gap:8px;box-sizing:border-box;}
          .bl-dnav .dn-brand{display:block;margin:0 0 20px 8px;} .bl-dnav .dn-logo-w{display:block;width:150px;height:auto;} .bl-dnav .dn-logo-b{display:none;width:44px;height:44px;} .bl-root.dark .bl-dnav .dn-brand img{filter:invert(1);} .bl-root.nav-c .bl-dnav .dn-logo-w{display:none;} .bl-root.nav-c .bl-dnav .dn-logo-b{display:block;margin:0 auto;}
          .bl-dnav .dn-spacer{display:block;flex:1;}
          .bl-dnav .dn,.bl-dnav .dn-pref{display:flex;flex:none;flex-direction:row;justify-content:flex-start;gap:12px;height:52px;padding:0 0 0 24px;border-radius:12px;font-size:16px;} .bl-dnav .dn svg,.bl-dnav .dn-pref svg{flex:none;} .bl-dnav .dn-l{white-space:nowrap;}
          .bl-dnav .dn-pref{border:none;background:transparent;font:600 16px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);align-items:center;cursor:pointer;}
          .bl-dnav .dn.on,.bl-dnav .dn-pref.on{background:var(--paper2);color:var(--ink);} .bl-dnav .dn:not(.on):hover,.bl-dnav .dn-pref:not(.on):hover{background:rgba(235,217,192,.5);color:var(--ink);} .bl-root.dark .bl-dnav .dn:not(.on):hover,.bl-root.dark .bl-dnav .dn-pref:not(.on):hover{background:color-mix(in srgb,var(--paper2) 50%,transparent);}
          .bl-gear{display:none;}
          .rm-badge.rail{top:50%;left:auto;right:12px;transform:translateY(-50%);border:none;} .bl-root.nav-c .rm-badge.rail{top:5px;right:2px;transform:none;border:2px solid var(--cream);}
        }
        /* one dropdown arrow everywhere: same glyph, 14px from the right edge, text never runs under it */
        .bl-root select{appearance:none !important;-webkit-appearance:none !important;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%231F1A15' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") !important;background-repeat:no-repeat !important;background-position:right 14px center !important;background-size:14px 14px !important;padding-right:40px !important;text-overflow:ellipsis;}
        .bl-root .lpu-ctl select{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23F5EFE3' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") !important;}
        .bl-root .bl-ingwrap .ing-name{padding-right:44px !important;}
        .bl-root .bl-ingdrop-btn{right:0 !important;width:40px !important;color:var(--ink) !important;} .bl-root .bl-ingdrop-btn svg{margin-right:0;}
      
        .bl-root.dark{color-scheme:dark;--chrome:#0B0907;--chrome2:#1A1510;--chrome3:#2A2219;--chrome-t:#F3ECDF;--chrome-m:#B5A892;--paper:#16120E;--paper2:#2C241B;--cream:#211B15;--ink:#F3ECDF;--ink2:#BDB09E;--line:#3B3228;--crust:#D08A4F;--crust2:#E3A06A;--active:#E0904F;--passive:#4A3D2A;--passive-line:#6A5838;--sand:#A89A86;--alert:#F0867B;--alert-bg:#3D1F1B;--good:#6FC29A;--good-bg:#1F3A2D;--seg:#2C241B;--line-s:#33291F;--line-b:#5A4B3A;--tag-bg:#4A3D2A;--tag-t:#F0C987;--btn:#0B0907;--btn-t:#F3ECDF;--btn-line:#BDB09E;--btn-h:#F3ECDF;--btn-ht:#16120E;--white:#2A2219;--on-ink:#16120E;--tint:#2A2219;--tint-c:#1D2A30;--line-c:#31474F;--teal:#6EC1D9;--blue:#8DB6E6;--paper-0:rgba(22,18,14,0);}
        .bl-root.dark input,.bl-root.dark select,.bl-root.dark textarea{color:var(--ink);} .bl-root.dark ::placeholder{color:var(--sand);}
        .bl-root.dark .bl-dnav [data-tip]:hover::after{background:var(--cream);color:var(--ink);border:1px solid var(--line);}
        .bl-dnav .dn-theme{margin-bottom:0;}
        .rc-log .brc-revert{white-space:nowrap;} .rc-log-hd h3{white-space:nowrap;}
        .rc-log{padding:16px;} .rc-log-hd{display:flex;align-items:center;justify-content:space-between;gap:12px;} .rc-log-hd h3{margin:0;} .rc-log-now{display:block;font-size:14px;color:var(--ink2);margin:2px 0 12px;}
        .rc-log .brc-revert{min-height:44px;padding:0 16px;border:1.5px solid var(--ink);border-radius:12px;background:var(--cream);color:var(--ink);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .rc-log-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0;} .rc-log-list>li{padding:12px 0;border-top:1px solid var(--line);} .rc-log-when{display:flex;justify-content:space-between;gap:12px;align-items:baseline;} .rc-log-when b{font-size:16px;} .rc-log-when span{font-size:14px;color:var(--ink2);}
        .rc-log-list ul{margin:8px 0 0;padding:0 0 0 20px;display:flex;flex-direction:column;gap:4px;font-size:14px;line-height:1.4;} .rc-log-none{margin:8px 0 0;font-size:14px;color:var(--ink2);}
        .rc-log-more{margin-top:4px;border-top:1px solid var(--line);} .rc-log-more summary{min-height:48px;display:flex;align-items:center;font:700 14px 'Hanken Grotesk',system-ui,sans-serif;color:var(--ink2);cursor:pointer;}
        /* ---- one primary-button style: dark fill, outline, light on hover ---- */
        .bl-root .bl-btn,.bl-root .td-next,.bl-root .rc-new,.bl-root .rc-save,.bl-root .rn-open,.bl-root .td-open,.bl-root .bl-feed-btn,.bl-root .help-send,.bl-root .bl-save,.bl-root .cs-btn,.bl-root .brc-ai-btn,.bl-root .bl-donebtn,.bl-root .dtc-apply,.bl-root .bl-anchor,.bl-root .bl-simple .btn,.bl-root .bl-sheet-done{background:var(--btn);color:var(--btn-t);border:1.5px solid var(--btn-line);box-shadow:none;transition:background .15s,color .15s,border-color .15s;}
        .bl-root .bl-btn:hover:not(:disabled),.bl-root .td-next:hover:not(:disabled),.bl-root .rc-new:hover:not(:disabled),.bl-root .rc-save:hover:not(:disabled),.bl-root .rn-open:hover:not(:disabled),.bl-root .td-open:hover:not(:disabled),.bl-root .bl-feed-btn:hover:not(:disabled),.bl-root .help-send:hover:not(:disabled),.bl-root .bl-save:hover:not(:disabled),.bl-root .cs-btn:hover:not(:disabled),.bl-root .brc-ai-btn:hover:not(:disabled),.bl-root .bl-donebtn:hover:not(:disabled),.bl-root .dtc-apply:hover:not(:disabled),.bl-root .bl-anchor:hover:not(:disabled),.bl-root .bl-simple .btn:hover:not(:disabled),.bl-root .bl-sheet-done:hover:not(:disabled){background:var(--btn-h);color:var(--btn-ht);border-color:var(--btn-line);}
        .bl-root .bl-btn:focus-visible,.bl-root .td-next:focus-visible,.bl-root .rc-new:focus-visible,.bl-root .rc-save:focus-visible,.bl-root .rn-open:focus-visible,.bl-root .td-open:focus-visible,.bl-root .bl-feed-btn:focus-visible,.bl-root .help-send:focus-visible,.bl-root .bl-save:focus-visible,.bl-root .cs-btn:focus-visible,.bl-root .brc-ai-btn:focus-visible,.bl-root .bl-donebtn:focus-visible,.bl-root .dtc-apply:focus-visible,.bl-root .bl-anchor:focus-visible,.bl-root .bl-simple .btn:focus-visible,.bl-root .bl-sheet-done:focus-visible{outline:2px solid var(--crust);outline-offset:2px;}
        .label-print-overlay,.bl-root.dark .ms-form,.bl-root.dark .label-sheets,.bl-root.dark .label-stage{--paper:#F5F0E6;--cream:#FFFBF4;--ink:#1F1A15;--ink2:#5A4F44;--line:#DDD3C2;--white:#FFFFFF;--on-ink:#FFFFFF;--tint:#FFFDF8;--good:#2D6A4F;--good-bg:#DDEBE3;--alert:#A3261C;--alert-bg:#F6DDD9;--crust:#8A4B1F;--sand:#8A7D6B;--line-s:#E6DECF;--line-b:#C9BCA6;color:#1F1A15;}
        .mx-chip.viewall.on{background:var(--ink);color:var(--on-ink);}
        .mx-grid{display:grid;grid-template-columns:1fr;gap:16px;}
        .mx-cardwrap{position:relative;display:flex;flex-direction:column;gap:12px;}
        .mx-cardwrap.built .mx-card{opacity:.6;}
        .mx-builtflag{position:absolute;top:12px;right:12px;z-index:2;padding:8px 12px;border-radius:999px;background:var(--good);color:var(--on-ink);font:700 14px 'Hanken Grotesk',system-ui,sans-serif;}
        .mx-cardbtn{height:56px;border-radius:16px;border:1.5px solid var(--btn-line);background:var(--btn);color:var(--btn-t);font:700 18px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;transition:background .15s,color .15s;}
        .mx-cardbtn:hover{background:var(--btn-h);color:var(--btn-ht);}
        .mx-cardbtn.undo{background:var(--cream);color:var(--ink);border-color:var(--line-b);}
        .mx-cardbtn.undo:hover{background:var(--paper2);}
        .mx-body.mx-all .mx-col-l>.mx-others,.mx-body.mx-all .mx-col-l>.mx-built,.mx-body.mx-all .mx-col-l>.mx-lab{display:none;}
        @media (min-width:900px){
          .mx-body.mx-all{display:block;}
          .mx-body.mx-all>.mx-prog{max-width:520px;}
          .mx-body.mx-all>.mx-col-r{margin-top:8px;}
          .mx-body.mx-all>.mx-col-l{margin-top:24px;flex-direction:row;flex-wrap:wrap;max-width:760px;}
          .mx-body.mx-all>.mx-col-l .mx-row{flex:1 1 260px;}
          .mx-grid{grid-template-columns:repeat(auto-fill,minmax(340px,1fr));align-items:start;}
        }
        .ms-per{display:inline-flex;border:1.5px solid #6a5238;border-radius:12px;overflow:hidden;}
        .ms-per button{min-height:44px;padding:0 16px;border:none;background:transparent;color:#d8c4a8;font:600 14px 'Hanken Grotesk',system-ui,sans-serif;cursor:pointer;}
        .ms-per button.on{background:#d8c4a8;color:#1a0f07;}
        .bl-root.dark .rc-stats{background:var(--cream);color:var(--ink);border:1px solid var(--line);}
        @media print{.bl-root.dark{--paper:#F5F0E6;--cream:#FFFBF4;--ink:#1F1A15;--ink2:#5A4F44;--line:#DDD3C2;--white:#FFFFFF;--on-ink:#FFFFFF;--tint:#FFFDF8;--good:#2D6A4F;--good-bg:#DDEBE3;--alert:#A3261C;--alert-bg:#F6DDD9;--crust:#8A4B1F;--paper-0:rgba(245,240,230,0);background:#fff;color:#1F1A15;}}
        /* AI buttons: one shared look (clay gradient + spark) so they read as Claude, apart from the app's ink buttons */
        :is(.bl-root,.help-overlay) button.ai-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:auto;margin:0;min-height:44px;padding:0 20px;border:none;border-radius:12px;background:linear-gradient(135deg,#DE7A57 0%,#B8502E 100%);color:#fff;font:700 16px 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:.01em;box-shadow:0 1px 0 rgba(255,255,255,.28) inset,0 2px 6px rgba(184,80,46,.28);cursor:pointer;white-space:nowrap;}
        :is(.bl-root,.help-overlay) button.ai-btn .ai-ic{flex:none}
        :is(.bl-root,.help-overlay) button.ai-btn:hover:not(:disabled){background:linear-gradient(135deg,#E5865F 0%,#C45A36 100%);color:#fff;filter:none}
        :is(.bl-root,.help-overlay) button.ai-btn:focus-visible{outline:3px solid #F3B79F;outline-offset:2px}
        :is(.bl-root,.help-overlay) button.ai-btn:disabled{opacity:.5;cursor:default;box-shadow:none}
        :is(.bl-root,.help-overlay) button.ai-btn.rc-aibtn{margin-left:auto;flex:none}
        :is(.bl-root,.help-overlay) button.ai-btn.brc-ai-btn{min-height:36px;padding:0 16px;font-size:14px;border-radius:12px}
        :is(.bl-root,.help-overlay) button.ai-btn.bl-helpbtn{width:100%;min-height:52px;margin-top:12px;border-radius:16px;font-size:16px}
        :is(.bl-root,.help-overlay) button.ai-btn.help-send{height:52px;border-radius:12px}

        /* ===== v2 DESIGN SYSTEM =====
           One set of controls, one set of cards, one type scale. Everything below overrides per-screen one-offs.
           Scale: type 14/16/18/20/24/32 · weights 400/600/700 · radius 12 controls, 16 cards, 20 sheets, 999 pills
           Controls 52 (standard) or 44 (compact) · borders 1.5px controls, 1px cards/dividers · spacing 4/8/12/16/20/24/32 */
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov){--r-ctl:12px;--r-card:16px;--r-sheet:20px;--h-ctl:52px;--h-sm:44px}
        /* -- text fields: every input, select and textarea -- */
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov):is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) :is(input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=hidden],[type=file]),select,textarea):not(.bl-dayname,.fs-lbl,.n,.rc-search-in,[data-bare]){
          box-sizing:border-box;min-height:var(--h-ctl);border-radius:var(--r-ctl);border:1.5px solid var(--line);background-color:var(--white);color:var(--ink);
          font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:600;line-height:1.25;padding-top:0;padding-bottom:0;padding-left:14px;padding-right:14px;
        }
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov):is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) select:not([data-bare],.bl-dayname,.fs-lbl,.n,.rc-search-in){padding-right:36px}
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov):is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) textarea:not([data-bare],.bl-dayname,.fs-lbl,.n,.rc-search-in):not([data-x]){min-height:96px;padding-top:12px;padding-bottom:12px;font-weight:400}
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov):is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) :is(input,select,textarea)::placeholder{font-weight:400;color:var(--ink2);opacity:.75}
        /* -- buttons: standard 52 -- */
        .bl-root.bl-root :is(.bl-newday,.rc-new,.rc-save,.bl-sheet-done,.bl-donebtn,.rn-open,.rr-edit,.pf2-btn,.tm-durbtn,.lv-cbtn,.bl-add,.bl-addrec,.rn-ic,.rr-trash,.ord-x,.st-flx,.bl-back,.bl-helpbtn,.pp-link){
          box-sizing:border-box;height:auto;min-height:var(--h-ctl);border-radius:var(--r-ctl);font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:700;
        }
        .bl-root.bl-root :is(.rn-ic,.rr-trash,.ord-x,.st-flx,.bl-back){width:var(--h-ctl);min-width:var(--h-ctl);height:var(--h-ctl);padding:0}
        .bl-root.bl-root :is(.bl-add,.bl-addrec){border:1.5px dashed var(--crust)}
        /* -- buttons: compact 44 -- */
        .bl-root.bl-root :is(.fs-addrd,.eq-del,.cs-btn,.rc-selbtn,.rc-sortbtn,.rc-dupbtn,.bl-anchor,.nm-pencil,.ing-x,.fs-x,.ob-ck,.mx-tick,.pp-st,.rm-edit){
          box-sizing:border-box;min-height:var(--h-sm);border-radius:var(--r-ctl);font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:600;
        }
        .bl-root.bl-root :is(.rc-sortbtn,.rc-dupbtn,.nm-pencil,.ing-x,.fs-x,.ob-ck){width:var(--h-sm);min-width:var(--h-sm);height:var(--h-sm);padding:0}
        .bl-root.bl-root :is(.mx-tick,.pp-st.check){border-radius:50%}
        /* -- pills: tabs, chips, filters -- */
        .bl-root.bl-root :is(.bl-tab,.pt-chip,.mx-chip,.mx-other,.pp-chips button){height:auto;min-height:var(--h-sm);border-radius:999px;font-size:16px;font-weight:600}
        .bl-root.bl-root .tm-sel{height:var(--h-ctl);border-radius:var(--r-ctl)}
        .bl-root.bl-root .cs-btn{padding-top:0;padding-bottom:0}
        /* -- link rows -- */
        .bl-root.bl-root :is(.pf2-link,.rc-link,.mx-row,.pp-pick,.bl-trow){min-height:64px;border-radius:var(--r-card)}
        /* -- cards -- */
        .bl-root.bl-root :is(.bl-daycard,.rn-card,.bl-panel,.bl-runrow,.fs-card,.lv-mix,.cs-recipe,.cs-stat,.lv-wrap,.pt-card,.bl-card,.bl-datesect,.bl-dbuf,.bl-load,.bl-pool,.bl-rep-stats,.eq-card,.st-card,.bl-recipe-card,.mx-prog,.rr-step,.bl-build,.pf2-card,.bl-preheat,.rc-empty){border-radius:var(--r-card)}
        .bl-root.bl-root :is(.bl-daycard,.rn-card,.bl-panel,.bl-runrow,.fs-card,.lv-mix,.cs-recipe,.cs-stat,.lv-wrap,.pt-card,.bl-card,.bl-datesect,.bl-dbuf,.bl-load,.bl-pool,.bl-rep-stats,.eq-card,.st-card,.bl-recipe-card,.rr-step,.pf2-card){border-width:1px}
        /* -- titles -- */
        .bl-root.bl-root :is(.bl-card .ch,.pt-h){font-family:'Fraunces',serif;font-size:20px;font-weight:600;line-height:1.25}
        /* -- more of the same patterns -- */
        .bl-root.bl-root :is(.bl-addphase,.bl-addrow){box-sizing:border-box;height:auto;min-height:var(--h-ctl);border-radius:var(--r-ctl);font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:700;border:1.5px dashed var(--crust)}
        .bl-root.bl-root .st-add{align-self:start;height:auto}
        .bl-root.bl-root .bl-newday{height:auto;min-height:var(--h-ctl);padding:0 24px;font-size:16px;font-weight:700;border-radius:var(--r-ctl);white-space:nowrap}
        :is(.help-overlay,.ab-ov) :is(.help-photo,.ab-btn,.help-x){box-sizing:border-box;min-height:var(--h-ctl);border-radius:var(--r-ctl);font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:16px;font-weight:700}
        .help-overlay .help-photo{width:var(--h-ctl);height:var(--h-ctl)}
        .ab-ov .ab-btn{height:var(--h-ctl)} .ab-ov .ab-x{width:var(--h-sm);height:var(--h-sm);border-radius:var(--r-ctl)}
        .help-overlay .help-input{min-height:var(--h-ctl);padding:0 14px;line-height:var(--h-ctl)}
        /* -- surfaces: sheets and modals share one radius -- */
        .ab-card{border-radius:var(--r-sheet)} .help-sheet{border-radius:var(--r-sheet) var(--r-sheet) 0 0}
        @media (min-width:760px){.help-sheet{border-radius:var(--r-sheet)}}
        .bl-sheet{border-radius:var(--r-sheet) var(--r-sheet) 0 0}
        /* -- type: names are sans, titles are serif -- */
        .bl-root.bl-root :is(.pr-nm,.lo-nm,.cs-rname,.nm,.pp-nm,.brc-name){font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:18px;font-weight:700;line-height:1.25}
        .bl-root.bl-root :is(.fs-hd b,.rn-card .dc-name){font-family:'Fraunces',serif;font-size:20px;font-weight:600;line-height:1.25}
        .bl-root.bl-root .bl-runhd .bl-dayname,.bl-root.bl-root .bl-home-hd h1{font-family:'Fraunces',serif;font-size:32px;font-weight:600;line-height:1.15}
        .bl-root.bl-root .rc-search>input:not([data-a]):not([data-b]){border:none;background:transparent;min-height:0;height:100%;border-radius:0;padding-left:0}
        .bl-root.bl-root .bl-newday{width:auto}
        .bl-root.bl-root :is(.rr-edit,.bl-newday,.rc-new,.rn-open,.bl-sheet-done,.bl-donebtn){white-space:nowrap}
        .bl-root.bl-root .rr-edit{padding:0 12px}
        @media (max-width:600px){
          .bl-root.bl-root .bl-slide button{font-size:14px;padding:0 6px}
          .bl-root.bl-root .td-runhd .eb{white-space:nowrap}
        }
        /* -- last stragglers -- */
        .bl-root button,.help-overlay button,.ab-ov button{font-family:'Hanken Grotesk',system-ui,sans-serif}
        .bl-root small{font-size:14px}
        .bl-root.bl-root :is(.l,.bl-line,.mx-bandhd,.dc-date,.eb){font-size:14px;font-weight:700;letter-spacing:.08em}
        .bl-root.bl-root .tm-hint{font-size:14px;font-weight:400}
        .bl-root.bl-root :is(.pp-link b,.pp-link strong,.v){font-weight:700}
        .bl-root.bl-root .bl-clock{font-size:24px}
        .bl-root.bl-root .shop-add input{height:auto;min-height:var(--h-ctl);border:1.5px solid var(--line);padding:0 14px}
        .bl-root.bl-root .td-runhd .td-new{min-height:var(--h-ctl);height:auto}
        :is(.bl-root,.help-overlay) button.ai-btn.bl-helpbtn{border-radius:var(--r-ctl)}
        :is(.bl-root,.help-overlay) button.ai-btn.brc-ai-btn{min-height:var(--h-sm);border-radius:var(--r-ctl);font-size:16px}
        /* -- primary buttons look the same in light and dark -- */
        .bl-root.bl-root :is(.bl-newday,.rc-new,.rc-save,.bl-sheet-done,.rn-open){background:var(--btn);color:var(--btn-t);border:1.5px solid var(--btn-line)}
        .bl-root.bl-root :is(.bl-newday,.rc-new,.rc-save,.bl-sheet-done,.rn-open):hover{background:var(--chrome2)}
        /* -- select chevron readable in dark -- */
        .bl-root.dark select:not(.tm-sel){background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23F3ECDF' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E")}
        /* -- one focus ring -- */
        .bl-root.bl-root :is(button,a,input,select,textarea,summary,[tabindex]):focus-visible,:is(.help-overlay,.ab-ov) :is(button,a,input,textarea):focus-visible{outline:3px solid var(--crust);outline-offset:2px}
        /* -- card padding: 16 for a card, 12 for a card inside a card -- */
        .bl-root.bl-root :is(.rn-card,.eq-card,.st-card,.bl-recipe-card,.bl-pool){padding:16px}
        .bl-root.bl-root .cs-recipe{padding:12px}
        /* -- every close × is the same 44 square -- */
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) :is(.help-x,.dtc-close,.ab-x,.lpu-close){box-sizing:border-box;width:var(--h-sm);height:var(--h-sm);min-height:var(--h-sm);padding:0;border:none;border-radius:var(--r-ctl);background:transparent;color:inherit;font-size:24px;font-weight:400;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
        :is(.bl-root,.help-overlay,.ab-ov,.bl-sheet-ov) :is(.help-x,.dtc-close,.ab-x,.lpu-close):hover{background:rgba(127,127,127,.18)}
        .bl-root.bl-root .eq-del{border:1.5px solid var(--line);background:var(--white);color:var(--alert)}
        .bl-root.bl-root .rr-trash.sure{width:auto;min-width:var(--h-ctl);padding:0 14px;white-space:nowrap}
        :is(.bl-root,.bl-sheet-ov,.lpu-ov):is(.bl-root,.bl-sheet-ov,.lpu-ov) .dtc-inwrap input:not([data-a]):not([data-b]){padding-right:40px;text-align:right}
        @media (max-width:600px){ .bl-root.bl-root .bl-home-tabs button{padding:0;letter-spacing:-.02em} .bl-root.bl-root .bl-home-tabs{padding:2px} }
        .bl-root.bl-root .eq-del.armed{background:var(--alert);border-color:var(--alert);color:var(--on-ink);text-decoration:none}
        /* -- bake days on the Plan tab -- */
        .bl-root.bl-root .rr-bake{margin-top:12px}
        .bl-root.bl-root .rr-bake .bl-rec-sessions{margin-top:0;padding-top:12px}
        .bl-root.bl-root .bl-runsum{grid-template-columns:repeat(3,minmax(0,1fr))}
        @media (max-width:600px){.bl-root.bl-root .bl-runsum{grid-template-columns:repeat(2,minmax(0,1fr))}.bl-root.bl-root .bl-runsum>div:last-child{grid-column:1/-1}}
        .bl-root.bl-root .bl-sess-row{gap:12px;padding:4px 0}
        .bl-root.bl-root .bl-sess-row .ss-no{font-family:'Hanken Grotesk',system-ui,sans-serif;font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--crust);min-width:92px}
        .bl-root.bl-root .bl-sess-row .ss-lv-auto,.bl-root.bl-root .bl-sess-row .ss-lvu{font-size:16px;font-weight:700;color:var(--ink)}
        .bl-root.bl-root .bl-sess-row input[type=date]{font-size:16px;padding:0 14px}
        .bl-root.bl-root .bl-sess-row .ss-fixed{font-size:16px;font-weight:700;color:var(--ink);min-height:44px;display:inline-flex;align-items:center}
        .bl-root.bl-root .ss-from{margin:4px 0 0;font-size:14px;color:var(--ink2)}
        .bl-root.bl-root .ord-sort{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 12px}
        .bl-root.bl-root .ord-sort-l{font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--ink2);margin-right:4px}
        @media (max-width:520px){.bl-root.bl-root .ord-sort{gap:4px}.bl-root.bl-root .ord-sort-l{display:none}.bl-root.bl-root .ord-sort .pt-chip{padding:0 12px;font-size:14px}.bl-root.bl-root .bl-field.ord-d input[type=date]{padding:0 8px !important;font-size:14px !important}}
`}</style>

      {view === "home" && (
        <div className={"bl-home" + (homeTab === "today" || homeTab === "bakedays" ? " bl-home-cap" : "") + (homeTab === "recipes" && builderView === "edit" && editingDraft ? " rc-ed" : "")}>
          <div className="bl-home-hd">
            <div className="bl-dest-hd">
              <div><p className="eb">{homeTab === "prefs" ? "SETTINGS" : ({ today: new Date().toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" }).replace(/\./g, "").toUpperCase(), bakedays: "RUNS", shop: "FROM YOUR RUNS" }[homeTab] || "LIBRARY")}</p>
                <h1>{{ today: "Today", bakedays: "Plan", shop: "Shop", prefs: "Preferences", recipes: "Recipes", equipment: "Equipment", starter: "Starters", pantry: "Pantry", customers: "Customers" }[homeTab] || "Library"}</h1></div>
              {homeTab === "bakedays" && <button className="bl-newday" data-f="plan-newrun" onClick={newDay}>+ New run</button>}
              {isLibTab && <button className={"bl-gear" + (homeTab === "prefs" ? " on" : "")} data-f="home-prefs" aria-label="Preferences" onClick={() => setHomeTab(homeTab === "prefs" ? lastLib.current : "prefs")}>{GEAR_ICON}</button>}
            </div>
            {LIB_KEYS.indexOf(homeTab) !== -1 && <SlideTabs dataK="libtabs" value={homeTab} onChange={(k) => { setHomeTab(k); if (k === "recipes") setBuilderView("list"); }} options={[{ key: "recipes", label: "Recipes", f: "home-recipes" }, { key: "equipment", label: "Equipment", f: "home-equipment" }, { key: "starter", label: "Starters", f: "home-starter" }].concat(modules.pantry ? [{ key: "pantry", label: "Pantry", f: "home-pantry" }] : []).concat(modules.orders ? [{ key: "customers", label: "Customers", f: "home-customers" }] : [])} />}
          </div>

          {homeTab === "today" && (
            <div className="bl-slidepanel bl-today" data-k="todaytab">
              <div className="td-cols">
                <div className="td-run">
                  <div className="td-runhd"><p className="eb bl-eb-sec">IN PROGRESS</p>{days.filter((d) => !d.complete).length > 0 && <button className="bl-newday td-new" data-f="today-newrun" onClick={newDay}>+ New run</button>}</div>
                  {days.filter((d) => !d.complete).length === 0 ? (
                    <div className="bl-simple"><h3>No run in progress</h3><p>Start a run to plan, prep, build the levain and mix.</p><button className="bl-newday" onClick={newDay}>+ New run</button></div>
                  ) : days.filter((d) => !d.complete).sort((a, b) => ((b.date || "").localeCompare(a.date || "")) || ((b.updatedAt || 0) - (a.updatedAt || 0))).map((d) => {
                    return runCard(d);
                  })}
                  {remCfg.on && <div className="rm-card" data-k="reminders">
                    <p className="eb bl-eb-sec">REMINDERS{remDue.length ? " · " + remDue.length + " DUE" : ""}</p>
                    {remDue.length === 0 && <p className="rm-empty" data-k="remempty">Nothing due right now.</p>}
                    {remDue.map((r) => (
                      <div className="rm-row due" key={r.key} data-k="remrow">
                        <button className="rm-ck" role="checkbox" aria-checked={false} aria-label={"Mark done: " + r.title} data-f="rem-done" onClick={() => toggleRem(r.key)} />
                        <div className="rm-tx"><b>{r.title}</b><small>{r.runName} · was due {remWhen(r.due, nowTick)}</small></div>
                        {r.runId && r.tab && <button className="rm-go" data-f="rem-open" onClick={() => openRem(r)}>Open</button>}
                      </div>))}
                    {remSoon.length > 0 && <p className="rm-sub">COMING UP</p>}
                    {remSoon.slice(0, 5).map((r) => (
                      <div className="rm-row soon" key={r.key} data-k="remsoon"><span className="rm-dot" aria-hidden="true" /><div className="rm-tx"><b>{r.title}</b><small>{r.runName} · {remWhen(r.due, nowTick)}</small></div></div>))}
                  </div>}
                </div>
                <FoodSafetyLog tempUnit={tempUnit} cToU={cToU} uToC={uToC} fridges={equipment.fridges} />
              </div>
            </div>
          )}

          {homeTab === "shop" && <div className="bl-slidepanel" data-k="shoptab"><ShopTab days={days} /></div>}

          {homeTab === "bakedays" && (<>
          {days.length === 0 ? (
            <div className="bl-emptytab">No runs yet — create your first.</div>
          ) : (
            <div className="bl-daygrid rn-grid">
              {[...days].sort((a, b) => ((b.date || "").localeCompare(a.date || "")) || ((b.updatedAt || 0) - (a.updatedAt || 0))).map((d) => runCard(d))}
            </div>
          )}
          <div className="bl-note">Each run saves its own recipes, loaf counts, schedule, temperatures and levain feed plan. Your recipe library and starter settings are shared across every run.</div>
          </>)}

          {homeTab === "recipes" && (<div className={"bl-slidepanel rc-wrap" + slideDir + (builderView === "edit" && editingDraft ? " rc-editing" : "")} data-k="recipes2">
            <div className="rc-list" data-k="reclist">
              <div className="rc-top"><label className="rc-search"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><input data-f="rec-search" type="search" placeholder="Search recipes" aria-label="Search recipes" value={recQuery} onChange={(e) => setRecQuery(e.target.value)} /></label><button className="rc-new" data-f="new-recipe" onClick={openNewCore}>New recipe</button></div>
              {(coreRecipes.length + remixes.length) > 1 && <div className="rc-selrow"><div className="rc-sortwrap">
                <button className={"rc-sortbtn" + (sortOpen ? " on" : "")} data-f="rec-sort" aria-label={"Sort recipes: " + (REC_SORTS.find((x) => x[0] === recSort) || REC_SORTS[1])[1]} title="Sort" aria-haspopup="menu" aria-expanded={sortOpen} onClick={() => setSortOpen((o) => !o)}><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h11M4 17h6" /></svg></button>
                {sortOpen && <><button className="rc-sortscrim" data-k="sortscrim" aria-label="Close sort menu" tabIndex={-1} onClick={() => setSortOpen(false)} />
                <div className="rc-sortmenu" role="menu" data-k="sortmenu" onKeyDown={(e) => { if (e.key === "Escape") setSortOpen(false); }}>{REC_SORTS.map(([k, l]) => <button key={k} role="menuitemradio" aria-checked={recSort === k} className={recSort === k ? "on" : ""} data-f={"sort-" + k} onClick={() => { setRecSort(k); setSortOpen(false); }}><span className="rc-sortck">{recSort === k ? "✓" : ""}</span>{l}</button>)}</div></>}
              </div><button className={"rc-selbtn" + (selMode ? " on" : "")} data-f="sel-toggle" aria-pressed={selMode} onClick={() => (selMode ? exitSel() : setSelMode(true))}>{selMode ? "Done selecting" : "Select"}</button></div>}
              <div className="rc-rows">
                {coreRecipes.length === 0 && remixes.length === 0 && <div className="bl-emptytab">No recipes yet. Create your first.</div>}
                {sortRecipeItems([...coreRecipes.map((r) => ({ r, remix: false })), ...remixes.map((r) => ({ r, remix: true }))].filter((x) => !recQuery.trim() || normName(x.r.name).includes(normName(recQuery))), recSort, recRunDates).map(({ r, remix }) => {
                  const inRun = openRunRecipeIds.has(r.id), sel = builderView === "edit" && editingDraft && editingRecipeId === r.id;
                  const fl = (r.flours || []).slice(1).sort((a, b) => (+b.pct || 0) - (+a.pct || 0))[0];
                  return (
                    <div className={"bl-recipe-card" + (remix ? " remix" : "") + (sel ? " sel" : "") + (inRun ? " inrun" : "")} key={r.id} data-id={r.id} onClick={() => (selMode ? toggleSel(r.id) : (remix ? openEditRemix(r.id) : openEditCore(r.id)))}>
                      {selMode && <span className={"rc-chk" + (selIds.indexOf(r.id) !== -1 ? " on" : "")} data-k="rowchk" role="checkbox" aria-checked={selIds.indexOf(r.id) !== -1} aria-label={"Select " + (r.name || "recipe")}>{selIds.indexOf(r.id) !== -1 ? "✓" : ""}</span>}
                      <div className="brc-body">
                        <div className="brc-name"><InlineName value={r.name} onCommit={(v) => renameRecipe(r.id, remix, v)} placeholder="Recipe name" />{inRun && <span className="rc-tag">In this run</span>}{remix && <span className="rc-tag rmx">Remix</span>}</div>
                        <div className="brc-meta">{r.loafWeight} g · {r.water}% water · {(+r.levain || 0) > 0 ? r.levain + "% levain" : "no levain"}{fl && (+fl.pct || 0) >= 10 ? " · " + fl.pct + "% " + String(fl.name || "").replace(/ flour$/i, "").toLowerCase() : ""}</div>
                      </div>
                      {!selMode && <button className="rc-dupbtn" data-f="card-dup" title="Duplicate" aria-label={"Duplicate " + (r.name || "recipe")} onClick={(e) => { e.stopPropagation(); duplicateRecipe(r); }}><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg></button>}
                      {!selMode && <i className="rc-chev" aria-hidden="true">›</i>}
                    </div>
                  );
                })}
              </div>
              {selMode && (() => { const all = [...coreRecipes, ...remixes]; const n = selIds.length; return (
                <div className="rc-selbar" data-k="selbar">
                  <span className="rc-seln">{n} selected</span>
                  <button className="rc-selact" data-f="sel-all" onClick={() => setSelIds(n === all.length ? [] : all.map((r) => r.id))}>{n === all.length ? "Clear" : "Select all"}</button>
                  {n === 1 && <button className="rc-selact" data-f="sel-dup" onClick={() => duplicateRecipe(all.find((r) => r.id === selIds[0]))}>Duplicate</button>}
                  <button className="rc-seldel" data-f="sel-delete" disabled={n === 0} onClick={() => setDelTarget({ kind: "bulk", ids: selIds.slice() })}>Delete{n ? " (" + n + ")" : ""}</button>
                </div>); })()}
              {modules.pantry && <button className="rc-link" data-f="openPantryFromRecipes" onClick={() => setHomeTab("pantry")}><span><b>Ingredients</b><small>Prices and stock live in the Pantry</small></span><i aria-hidden="true">›</i></button>}
            </div>
            <div className="rc-pane" data-k="recpane">
              {builderView === "edit" && editingDraft ? (
            <div className="bl-recipe-editor rc-editor">
              <div className="rc-hd">
                <button className="bl-back" onClick={cancelEdit} aria-label="Back to recipes" title="Back to recipes"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>
                <div className="rc-hd-t"><p className="eb">{editingIsRemix ? "REMIX" : "RECIPE"}</p><InlineName as="h2" value={editingDraft.name || "New recipe"} onCommit={(v) => patchEdit({ name: v })} placeholder="Recipe name" /></div>
                {aiOn && <button type="button" className="bl-ai-recipe-toggle ai-btn rc-aibtn" data-f="recipe-ai" aria-expanded={aiAsstOpen} title={editingRecipeId ? "Ask Claude to change this recipe" : "Ask Claude to draft this recipe"} onClick={() => setAiAsstOpen((o) => !o)}><AiSpark />{aiAsstOpen ? "Hide Claude" : (editingRecipeId ? "Ask Claude" : "Draft with Claude")}</button>}
              </div>
              {aiOn && <div className="rc-askai">
              <RecipeAssistPanel
                draft={editingDraft}
                hasExisting={!!editingRecipeId}
                open={aiAsstOpen} setOpen={setAiAsstOpen}
                onApplyFull={(r) => { const tidy = (xs, inc) => (Array.isArray(xs) ? xs.map((x) => ({ ...x, id: x.id || uid(), when: inc ? cleanIncWhen(x.when) : cleanWhen(x.when) })) : undefined); setEditingDraft((d) => ({ ...blankRecipe(), ...r, ...(tidy(r.liquids) ? { liquids: tidy(r.liquids) } : {}), ...(tidy(r.inclusions, true) ? { inclusions: tidy(r.inclusions, true) } : {}), id: (d && d.id) || uid() })); }}
                onApplyPatch={(changes) => setEditingDraft((d) => (d ? { ...d, ...changes } : d))}
              />
              </div>}
              {renderRecipeForm({ draft: editingDraft, patch: patchEdit, patchFlour: patchEditFlour, addFlour: addEditFlour, removeFlour: removeEditFlour, patchInc: patchEditInc, addInc: addEditInc, removeInc: removeEditInc, patchLiq: patchEditLiq, addLiq: addEditLiq, removeLiq: removeEditLiq, setDraft: setEditingDraft, recipeId: editingRecipeId, isRemix: editingIsRemix })}
                {editingIsRemix && <button className="bl-promote-btn" onClick={() => { promoteRemixToCore(editingRecipeId); setBuilderView("list"); }}>↑ Save as core recipe</button>}
              <div className="rc-bar" data-k="recbar">
                <button className="rc-save" data-f="save-recipe" onClick={saveEdit}>{savedFlash ? "Saved ✓" : "Save recipe"}</button>
                <button className="rc-cancel" data-f="cancel-recipe" onClick={cancelEdit}>Cancel</button>
              </div>
            </div>
              ) : <div className="rc-empty">Pick a recipe to edit it, or start a new one.</div>}
            </div>
          </div>)}

          {homeTab === "equipment" && <div className={"bl-slidepanel" + slideDir}><EquipmentTab equipment={equipment} setEquipment={setEquipment} /></div>}
          {homeTab === "prefs" && <div className="bl-slidepanel"><PrefsTab remCfg={remCfg} setRemCfg={setRemCfg} remRules={remRules} askNotif={askNotif} modules={modules} setModules={setModules} aiOn={aiOn} setAiOn={setAiOn} themePref={themePref} chooseTheme={chooseTheme} tempUnit={tempUnit} setTempUnit={setTempUnit} onOpenAbout={() => setAboutOpen(true)} onOpenStarters={() => { lastLib.current = "starter"; setHomeTab("starter"); }} /></div>}
          {homeTab === "customers" && modules.orders && <div className={"bl-slidepanel" + slideDir}><CustomersTab customers={customers} setCustomers={setCustomers} /></div>}
          {homeTab === "pantry" && modules.pantry && <div className={"bl-slidepanel" + slideDir}><PantryTab pantry={pantry} setPantry={setPantry} costSettings={costSettings} setCostSettings={setCostSettings} coreRecipes={coreRecipes} /></div>}
          {homeTab === "starter" && (() => {
            const nextDue = addDaysISO(starter.lastFed || todayISO(), Math.max(1, +starter.mIntervalDays || 7));
            const daysUntil = dateDiffDays(todayISO(), nextDue);
            const status = daysUntil < 0 ? "overdue" : daysUntil <= 1 ? "due" : "fresh";
            return (
            <div className={"bl-starter bl-slidepanel" + slideDir}>
              <StartersOverview primary={starter} patchPrimary={patchStarter} onFedPrimary={markFedToday} flourOps={{ patch: patchStarterMFlour, add: addStarterMFlour, remove: removeStarterMFlour }} extras={extraStarters} setExtras={setExtraStarters} status={status} tempUnit={tempUnit} />
            </div>
            );
          })()}

        </div>
      )}

      {view === "editor" && (<>
      <div className="bl-runhd" data-k="runhd">
        <button className="bl-back" onClick={backHome} title="Back" aria-label="Back to runs"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7"/></svg></button>
        <div className="rh-main">
          <p className="eb">{(dayDate ? new Date(dayDate + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }).toUpperCase().replace(",", "") : "RUN") + " · RUN"}</p>
          <div className="rh-name"><BufferedInput className="bl-dayname" value={dayName} onCommit={(v) => setDayName(v)} placeholder="Run name" /><button type="button" className="nm-pencil" data-f="rename-run" aria-label="Rename run" title="Rename" onClick={(e) => { const i = e.currentTarget.parentElement.querySelector("input"); if (i) { i.focus(); i.select(); } }}><PencilIcon /></button></div>
        </div>
        <label className="rh-date"><span>Mix day</span><input type="date" value={dayDate} onChange={(e) => handleDayDateChange(e.target.value)} /></label>
        <span className="bl-build-id" data-k="buildid">build {BUILD_ID}</span>
      </div>

      <div className={"bl-tabs bl-stepper" + (navHidden ? " navhidden" : "")} ref={tabsRef} role="tablist" aria-label="Run steps">
        {[["plan", "Plan", "Plan"], ["orders", "Orders", "Orders"], ["prep", "Prep", "Prep"], ["levain", "Levain", "Levain"], ["build", "Mix", "Mix"], ["fold", "Bulk/Shape", "Bulk/Shape"], ["timers", "Timers", "Timers"], ["bake", "Bake", "Bake"], ["costs", "Costs", "Costs"]]
          .filter((t) => !MODULES.some((m) => m.key === t[0]) || modules[t[0]] || (t[0] === "bake" && modules.orders))
          .map((t, i) => (
            <button key={t[0]} role="tab" aria-selected={tab === t[0]} className={"bl-tab" + (tab === t[0] ? " on" : "")} data-f={"tab-" + t[0]} onClick={() => goTab(t[0])}><span className="num">{i + 1}</span><span className="tlabel">{t[1]}</span>{remTabCount(t[0]) > 0 && <i className="rm-badge tab" data-k="tabbadge" aria-label={remTabCount(t[0]) + " reminders"}>{remTabCount(t[0])}</i>}</button>
          ))}
      </div>

      {/* ---------- TAB 1: PLANNING ---------- */}
      {tab === "plan" && (<>
      <div className="bl-plan2" data-k="plan2">

        <div className="bl-runsum" data-k="runsum">
          <div><span>Total this run</span><b>{types.reduce((a, x) => a + (+x.loaves || 0), 0)} loaves</b></div>
          <div><span>Mix starts</span><b>{fmtClock(startMin)}</b></div>
          <div data-k="bakesum"><span>{bakeDates.length > 1 ? "Bake days" : "Bake day"}</span><b>{bakeDates.length === 0 ? "Not set" : bakeDates.length === 1 ? fmtBakeDay(bakeDates[0]) : fmtBakeDay(bakeDates[0]) + " + " + (bakeDates.length - 1) + " more"}</b></div>
        </div>
        <p className="eb bl-eb-sec">RECIPES IN THIS RUN</p>
        <div className="bl-runrows">
          {types.map((t, ti) => {
            const sm = plan.summaries[ti], on = (+t.loaves || 0) > 0;
            return (
              <div className="bl-runrow" data-k="runrow" key={ti}>
                <div className="rr-top">
                  <div className="rr-main"><InlineName as="b" value={t.name || "No recipe loaded"} onCommit={(v) => renameDraft(ti, v)} placeholder="Recipe name" /><span>{sm.loaves > 0 ? (sm.batchCount + (sm.batchCount === 1 ? " batch" : " batches") + " · " + (t.loafWeight || 0) + " g loaves") : "Not baking in this run"}</span></div>
                  <span className={"rr-tag" + (on ? " on" : "")}>{on ? "Active" : "Off"}</span>
                </div>
                <div className="rr-ctl">
                  <div className="rr-step">
                    <button aria-label="Fewer loaves" data-f="rr-minus" onClick={() => setLoaves(ti, (+t.loaves || 0) - 1)}>−</button>
                    <input className="n" type="number" min="0" aria-label="Loaves" data-f="rr-loaves" value={t.loaves} onChange={(e) => setLoaves(ti, e.target.value)} />
                    <button aria-label="More loaves" data-f="rr-plus" onClick={() => setLoaves(ti, (+t.loaves || 0) + 1)}>+</button>
                  </div>
                  <button className="rr-edit" data-f="rr-edit" onClick={() => setSheetTi(ti)}>Edit recipe</button>
                  {rmConfirm === ti
                    ? <button className="rr-trash sure" data-f="rr-trash-sure" aria-label={"Confirm remove " + (t.name || "recipe")} onClick={() => { setRmConfirm(null); removeSlot(ti); }}>Remove?</button>
                    : <button className="rr-trash" data-f="rr-trash" aria-label={"Remove " + (t.name || "recipe") + " from this run"} onClick={() => { setRmConfirm(ti); setTimeout(() => setRmConfirm((c) => (c === ti ? null : c)), 4000); }}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>}
                </div>
                <div className="rr-bake">{renderBakeDays(ti)}</div>
              </div>
            );
          })}
        </div>
        {types.length === 0 && <div className="bl-emptytab" data-k="planempty">No recipes in this run yet. Add one to start planning.</div>}
        <button className="bl-addrec" onClick={addSlot}>+ Add recipe</button>

        {sheetTi !== null && types[sheetTi] && (() => {
          const ti = sheetTi, t = types[ti], sm = plan.summaries[ti];
          return (
            <div className="bl-sheet-ov" data-k="recipesheet" onClick={() => setSheetTi(null)}>
              <div className="bl-sheet" role="dialog" aria-label="Edit recipe" onClick={(e) => e.stopPropagation()}>
                <div className="bl-sheet-hd"><b>Edit recipe</b><span className="sh-hd-r">{aiOn && <button type="button" className="ai-btn bl-ai-recipe-toggle" data-f="sheet-ai" aria-expanded={sheetAi} title="Ask Claude to change this recipe" onClick={() => setSheetAi((o) => !o)}><AiSpark />{sheetAi ? "Hide Claude" : "Ask Claude"}</button>}<button className="bl-sheet-done" data-f="sheet-done" onClick={() => setSheetTi(null)}>Done</button></span></div>
                <div className="bl-sheet-body"><div className="bl-type" key={ti}>

                <div className="bl-rec-load">
                  <div className="bl-rec-title">{t.name ? <InlineName value={t.name} onCommit={(v) => renameDraft(ti, v)} placeholder="Recipe name" /> : <em className="bl-rec-none">No recipe loaded</em>}</div>
                  <select className="bl-loadsel-core" value={slots[ti].coreRecipeId || ""} onChange={(e) => { if (e.target.value) loadCoreRecipe(ti, e.target.value); }}>
                    <option value="">Load core recipe…</option>
                    {coreRecipes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </div>
                {(() => {
                  const core = slots[ti].coreRecipeId ? coreRecipes.find((x) => x.id === slots[ti].coreRecipeId) : null;
                  if (!core || sameFormula(slots[ti].draft, core)) return null;
                  return (
                    <div className="bl-detach">
                      <div className="bl-detach-msg">Edited here — differs from <b>{core.name}</b> in your library.</div>
                      <div className="bl-detach-acts">
                        <button className="bl-detach-up" onClick={() => updateCoreFromSlot(ti)}>Update main recipe</button>
                        <button className="bl-detach-remix" onClick={() => saveSlotAsRemix(ti)}>Save as remix</button>
                        <button className="bl-detach-dismiss" onClick={() => loadCoreRecipe(ti, slots[ti].coreRecipeId)}>Dismiss changes</button>
                      </div>
                    </div>
                  );
                })()}
                <div className="bl-rec-top">
                  <div><label>Loaves</label><div className="wrap2"><input className="n" type="number" min="0" inputMode="numeric" value={t.loaves} onChange={(e) => setLoaves(ti, e.target.value)} /><span className="pc">loaves</span></div></div>

                </div>
                {(() => {
                  const N = sm.loaves, mx = sm.maxLPB, bc = sm.batchCount;
                  if (N <= 0) return null;
                  if (mx <= 0) return <div className="bl-optimize warn">⚡ {sm.byFlour ? <>One loaf puts {fmtG(sm.fplG)} g of flour in the mixer, more than the {fmtKg(mixerFlourCapG)} flour capacity of the {mixer.name}</> : <>One loaf ({fmtG(sm.W)} g) is heavier than the {maxBatch / 1000}kg mixer cap</>} — lower loaf weight or raise capacity.</div>;
                  const full = bc * mx, fillPct = Math.round((100 * N) / full), maxed = N === full, trimTo = (bc - 1) * mx;
                  return (
                    <div className="bl-optimize">
                      <div className="opt-stat"><span>⚡ {mx}/mix</span><span>{bc} mix{bc > 1 ? "es" : ""} · {fillPct}% full{maxed ? " ✓" : ""}</span></div>
                      {!maxed && <button className="opt-chip up" onClick={() => setLoaves(ti, full)}>↑ {full} fills {bc} mix{bc > 1 ? "es" : ""} <em>+{full - N}</em></button>}
                      {bc >= 2 && <button className="opt-chip down" onClick={() => setLoaves(ti, trimTo)}>↓ {trimTo} drops a mix <em>−{N - trimTo}</em></button>}
                    </div>
                  );
                })()}

                <div className="sh-form bl-recipe-editor rc-editor">
{aiOn && <div className="rc-askai"><RecipeAssistPanel draft={slots[ti].draft} hasExisting={true} open={sheetAi} setOpen={setSheetAi}
  onApplyFull={(r) => { const tidy = (xs, inc) => (Array.isArray(xs) ? xs.map((x) => ({ ...x, id: x.id || uid(), when: inc ? cleanIncWhen(x.when) : cleanWhen(x.when) })) : undefined); patchDraft(ti, (d) => ({ ...blankRecipe(), ...r, ...(tidy(r.liquids) ? { liquids: tidy(r.liquids) } : {}), ...(tidy(r.inclusions, true) ? { inclusions: tidy(r.inclusions, true) } : {}), id: (d && d.id) || uid() })); }}
  onApplyPatch={(changes) => patchDraft(ti, (d) => ({ ...d, ...changes }))} /></div>}
{renderRecipeForm({ draft: slots[ti].draft, patch: (pp) => setDraft(ti, pp), patchFlour: (idx, pp) => patchDraft(ti, (d) => { const f = [...d.flours]; f[idx] = { ...f[idx], ...pp }; return { ...d, flours: f }; }), addFlour: () => addFlour(ti), removeFlour: (idx) => removeFlour(ti, idx), patchInc: (idx, pp) => patchDraft(ti, (d) => { const f = [...d.inclusions]; f[idx] = { ...f[idx], ...pp }; return { ...d, inclusions: f }; }), addInc: () => addInc(ti), removeInc: (idx) => removeInc(ti, idx), patchLiq: (idx, pp) => setLiq(ti, idx, pp), addLiq: () => addLiq(ti), removeLiq: (idx) => removeLiq(ti, idx), setDraft: (fn) => patchDraft(ti, (d) => fn(d) || d), recipeId: null, isRemix: false, folds: Math.floor(+params.folds || 0), scaldBuf: { on: !!t.scaldBuf, pct: t.scaldBufPct ?? SCALD_BUF_DEFAULT, onToggle: () => patchSlot(ti, (sl) => ({ ...sl, scaldBuf: !sl.scaldBuf })), onPct: (v) => patchSlot(ti, (sl) => ({ ...sl, scaldBufPct: v })) }, levExtra: (() => {
                    const bks = levBuildsFor(ti); if (!bks.length || !((+t.levain || 0) > 0)) return null;
                    const nOn = bks.filter((bd) => bd.buffered).length, all = nOn === bks.length;
                    const shared = bks.some((bd) => bd.items.some((x) => plan.list[x.gi] && plan.list[x.gi].ti !== ti));
                    const totalG = bks.reduce((a, bd) => a + bd.M + (bd.sugarL || 0), 0);
                    const raw = levBufferPct[bks[0].key], pctVal = (raw === undefined || raw === null) ? 2 : raw;
                    return (
                      <div className="sc-buf lev-buf" data-k="levbufplan">
                        <label className="lev-buf-tog"><input type="checkbox" data-f="levBufPlan" checked={all} onChange={() => setLevBufferFor(ti, !all)} /><span>Buffer — spillage / bucket loss</span></label>
                        {nOn > 0 && <span className="lbuffer-pct"><input type="number" data-f="levBufPctPlan" min="0" step="0.5" value={pctVal} onChange={(e) => setLevBufferPctFor(ti, e.target.value)} /><span>%</span></span>}
                        <span className="lev-buf-note" data-k="levbufnote">Builds {fmtG(totalG)} g levain{nOn > 0 ? " incl. +" + (bks.find((bd) => bd.buffered) || {}).bufPct + "%" : ""}{shared ? " · shared build" : ""}{nOn > 0 && !all ? " · only some builds buffered (see Levain tab)" : ""}</span>
                      </div>
                    );
                  })() })}
</div>
<section className="rc-card sh-runcard" data-k="sheetrun"><h3>This run</h3>
{renderBakeDays(ti)}
                {types.length > 1 && (
                  <div className="bl-orders">
                    <div><label>Mix order</label>
                      <select value={t.mixOrder || ti + 1} onChange={(e) => setMixOrder(ti, Number(e.target.value))}>
                        {types.map((_, k) => <option key={k} value={k + 1}>{k + 1}</option>)}
                      </select>
                    </div>
                    <div><label>Bake order</label>
                      <select value={t.bakeOrder || ti + 1} onChange={(e) => setBakeOrder(ti, Number(e.target.value))}>
                        {types.map((_, k) => <option key={k} value={k + 1}>{k + 1}</option>)}
                      </select>
                    </div>
                  </div>
                )}
</section>
</div></div>
                <div className="bl-sheet-ft">
                  <button className="bl-sheet-rm" data-f="sheet-remove" onClick={() => { removeSlot(ti); setSheetTi(null); }}>Remove from run</button>
                  <button className="bl-sheet-done" onClick={() => setSheetTi(null)}>Done</button>
                </div>
              </div>
            </div>
          );
        })()}

        <div className="bl-cap bl-equip" data-k="equipcard">
          <div className="eq-pick">
            <div className="bl-field"><label>Mixer</label>
              <select data-f="mixerSel" value={mixer ? mixer.id : ""} onChange={(e) => setMixerId(e.target.value || null)}>
                <option value="">Manual (max dough per batch)</option>
                {equipment.mixers.map((x) => <option key={x.id} value={x.id}>{x.name}{eqNum(x.flourKg) > 0 ? " · " + eqNum(x.flourKg) + " kg flour" : " · no capacity set"}</option>)}
              </select></div>
            {(!mixer || mixerFlourCapG <= 0) && <div className="bl-field"><label>Max dough per batch (kg)</label>
              <input type="number" min="0" step="0.5" value={maxBatch / 1000} onChange={(e) => setMaxBatch(Math.max(0, (Number(e.target.value) || 0) * 1000))} /></div>}
            <div className="bl-field"><label>Oven</label>
              <select data-f="ovenSel" value={oven ? oven.id : ""} onChange={(e) => setOvenId(e.target.value || null)}>
                <option value="">Manual (loaves per load, Bake tab)</option>
                {equipment.ovens.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select></div>
            <div className="bl-field"><label>Overflow oven</label>
              <select data-f="ovfSel" value={ovf ? ovf.id : ""} onChange={(e) => setOverflowId(e.target.value || null)}>
                <option value="">None</option>
                {equipment.ovens.filter((x) => !oven || x.id !== oven.id).map((x) => <option key={x.id} value={x.id}>{x.name}{overflowCap(x) > 0 ? " · up to " + overflowCap(x) + " loaves" : ""}</option>)}
              </select></div>
          </div>
          <div className="note eq-notes" data-k="equipnote">
            {ovf && overflowCap(ovf) > 0 && <div data-k="ovfnote">Loads of {overflowCap(ovf)} or fewer loaves (no Pullmans) bake in {ovf.name} beside the main oven, so they drop out of its queue. You time that oven yourself.</div>}
            {ovf && overflowCap(ovf) <= 0 && <div className="eq-warn" data-k="ovfwarn">{ovf.name} has no boule number set on the Equipment tab, so nothing moves to it.</div>}
            {mixer && mixerFlourCapG > 0 && types.map((t, ti) => { const sm = plan.summaries[ti]; return (sm && sm.loaves > 0 && sm.byFlour) ? <div key={"m" + ti}>{t.name}: about {fmtG(sm.fplG)} g of gross flour per loaf, so up to <b>{sm.maxLPB}</b> {sm.maxLPB === 1 ? "loaf" : "loaves"} per mix ({fmtKg(mixerFlourCapG)} flour limit).</div> : null; })}
            {mixer && mixerFlourCapG <= 0 && <div className="eq-warn">{mixer.name} has no flour capacity yet, so the manual max dough applies. Set it on the Equipment tab.</div>}
            {(!mixer || mixerFlourCapG <= 0) && <div>This capacity — your mixer / bulk vessel — decides the batch count, not the loaf total. At {maxBatch / 1000}kg you can mix ~{Math.floor(maxBatch / 850)} loaves at 850g per batch. Per-batch weights appear under Batch builds.</div>}
            {oven && <div data-k="ovenplansum">{oven.name} holds per load: {oven.boule || "–"} boules/ovals · {oven.pullman1 || "–"} 1 lb Pullmans · {oven.pullman2 || "–"} 2 lb Pullmans.</div>}
            <button className="eq-link" data-f="openEquipment" onClick={() => goHomeTab("equipment")}>Edit equipment</button>
          </div>
        </div>
      </div>

      <div className="bl-trows">
        <button className="bl-trow" data-f="row-timing" onClick={() => setShowTiming((v) => !v)}><div><b>Cycle timing</b><span>Mix {fmtClock(startMin)} · one cycle {fmtDur(cycleMin)}</span></div><i className={showTiming ? "open" : ""} aria-hidden="true">›</i></button>
        <button className="bl-trow" data-f="row-schedule" onClick={() => setShowTiming((v) => !v)}><div><b>Schedule overview</b><span>{collisionCount > 0 ? collisionCount + " step(s) collide" : "No collisions"} · {plan.list.length} batch{plan.list.length === 1 ? "" : "es"}</span></div><i className={showTiming ? "open" : ""} aria-hidden="true">›</i></button>
      </div>
      {showTiming && (<>
      {/* ---------- SETUP + CHART ---------- */}
      <div className="bl-grid">
        <div>
          <div className="bl-panel">
            <h3>Day setup</h3>
            <div className="bl-field"><label>Start time (earliest cycle)</label><input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} /></div>
            <div className="bl-field"><label>Batches (from planner)</label><div className="bl-ro">{plan.list.length} batch{plan.list.length === 1 ? "" : "es"}</div></div>
            <div className="bl-field"><label>Even spacing <span className="bl-slider-val">{stagger}m</span></label>
              <input type="range" min="0" max={cycleMin} step={SNAP} value={stagger} onChange={(e) => distribute(Number(e.target.value))} /></div>
            <button className="bl-btn block" onClick={autoSpace} disabled={totalBatches < 2} style={totalBatches < 2 ? { opacity: .45, cursor: "not-allowed" } : {}}>⚡ Auto-space to clear collisions</button>
            <div className="bl-note">Slider/auto-space sets even gaps. Then <b>drag any row</b> on the chart to fine-tune one cycle — stage lengths stay fixed.</div>
          </div>

          <div className="bl-panel">
            <h3>Cycle timing — shared (autolyse is per recipe)</h3>
            <div className="bl-recipe">
              {NUM("Mix (min)", "mix")}
              {NUM("# of folds", "folds")}{NUM("Fold (min)", "fold")}
              {NUM("Rest between folds", "restBetween", true)}{NUM("Bulk rest (final)", "bulkRest", true)}
              {NUM("Pre-shape (min)", "preShape")}{NUM("Bench rest (min)", "benchRest")}{NUM("Shape (min)", "shape")}
            </div>
            <div className="bl-note">One cycle = {fmtDur(cycleMin)}. Same timing for every batch. Hands-on: Mix, Folds, Pre-shape, Shape.</div>
          </div>
        </div>

        <div>
          <div className="bl-legend">
            <span><span className="sw a" /> hands-on (constraint)</span>
            <span><span className="sw p" /> passive (overlaps freely)</span>
            <span><span className="sw x" /> collision — two batches need you</span>
          </div>
          <p className="bl-hint">↔ Grab a row and drag to slide that whole cycle.</p>
          <div className="bl-chart-wrap">
            <div style={{ minWidth: 108 + span * PX + 30 }}>
              <div className="bl-axis" style={{ width: span * PX }}>
                {axisTicks.map((t) => <div key={t} className="bl-tick" style={{ left: t * PX }}>{fmtClock(startMin + t)}</div>)}
              </div>
              {schedule.map((row) => {
                const info = plan.list[row.batch];
                return (
                  <div className="bl-rowline" key={row.batch}>
                    <div className="bl-rowlabel">
                      <div className="b">B{row.batch + 1}{info ? ` · ${info.name}` : ""}</div>
                      <div className="t">{fmtClock(startMin + row.base)}{info ? ` · ${info.size}×` : ""}</div>
                    </div>
                    <div className={"bl-track" + (drag && drag.b === row.batch ? " grabbing" : "")} style={{ width: span * PX }}
                      onPointerDown={(e) => onDown(e, row.batch)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
                      {axisTicks.map((t) => <div key={t} className="bl-gridcol" style={{ left: t * PX }} />)}
                      {row.blocks.map((bl, i) => {
                        const hit = bl.active && collisionSet.has(`${bl.batch}-${i}`);
                        const cls = hit ? "x" : bl.active ? "a" : "p"; const w = bl.min * PX;
                        return (
                          <div key={i} className={"bl-bar " + cls} style={{ left: bl.startOff * PX, width: Math.max(w, 2) }}
                            onPointerDown={(e) => onDown(e, row.batch)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
                            onMouseEnter={(e) => !drag && setHover({ batch: bl.batch, type: info ? info.name : "", name: bl.name, min: bl.min, s: bl.startOff, e: bl.endOff, hit, x: e.clientX, y: e.clientY })}
                            onMouseMove={(e) => setHover((h) => (h ? { ...h, x: e.clientX, y: e.clientY } : h))}
                            onMouseLeave={() => setHover(null)}>
                            {w > 34 ? bl.name : ""}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="bl-sched">
            <h3>Schedule overview</h3>
            <div className="sub">{collisionCount > 0 ? `${collisionCount} step(s) collide — drag a cycle apart, or hit Auto-space.` : "No collisions — this run is workable as scheduled."}</div>
          </div>
        </div>
      </div>
      </>)}
      </>)}

      {/* ---------- ORDERS ---------- */}
      {tab === "orders" && modules.orders && (() => {
        const breads = slots.map((sl, i) => ({ key: slotKeyOf(sl, i), name: (types[i] && types[i].name) || "Bread" }));
        const tally = orderTally(orders), custs = Array.from(new Set(orders.map((o) => (o.customer || "").trim()).filter(Boolean)));
        const [ordTyped, setOrdTyped] = [orderTyped, setOrderTyped];
        const upd = (id, patch) => commitOrders((os) => os.map((o) => (o.id === id ? { ...o, ...patch } : o)));
        const addOrder = () => { ordFreeze.current = true; commitOrders((os) => { const last = os[os.length - 1]; return [...os, { id: uid(), customer: last ? last.customer : "", bread: last && breads.some((b) => b.key === last.bread) ? last.bread : (breads[0] ? breads[0].key : ""), qty: 0, day: last ? last.day : addDaysISO(dayDate, 1), time: last ? last.time : "" }]; }); };
        const totalLoaves = Object.values(tally).reduce((a, n) => a + n, 0);
        // display-only sort. While a row is being edited (or was just added) the rows hold still so they don't jump away mid-typing; they re-sort when focus leaves the list.
        const bName = (o) => (breads.find((b) => b.key === o.bread) || { name: "" }).name;
        const cmpS = (a, b) => (a || "").localeCompare(b || "", undefined, { sensitivity: "base", numeric: true });
        const cmpBlankLast = (a, b, f) => (!a && b ? 1 : a && !b ? -1 : f(a, b));
        const byDay = (a, b) => cmpBlankLast(a.day, b.day, (x, y) => (x < y ? -1 : x > y ? 1 : 0)), byTime = (a, b) => cmpBlankLast(a.time, b.time, (x, y) => (x < y ? -1 : x > y ? 1 : 0));
        const byCust = (a, b) => cmpBlankLast((a.customer || "").trim(), (b.customer || "").trim(), cmpS), byBread = (a, b) => cmpS(bName(a), bName(b));
        const chain = { customer: [byCust, byDay, byTime, byBread], day: [byDay, byTime, byCust, byBread], bread: [byBread, byDay, byTime, byCust] }[ordSort];
        let shown = orders.slice();
        if (chain) shown.sort((a, b) => { for (const f of chain) { const r = f(a, b); if (r) return r; } return 0; });
        if (ordFreeze.current && ordSeq.current.length) { const pos = {}; ordSeq.current.forEach((id, i) => { pos[id] = i; }); shown = orders.slice().sort((a, b) => (a.id in pos ? pos[a.id] : 1e9) - (b.id in pos ? pos[b.id] : 1e9)); }
        else ordSeq.current = shown.map((o) => o.id);
        const pickSort = (k) => { ordFreeze.current = false; setOrdSort(k); };
        return (
        <div className="ord" data-k="orders">
          <div className="bl-panel ord-panel">
            <h3>Orders</h3>
            {breads.length === 0 ? <p className="ord-note">Add breads to the run on Plan first, then enter the orders here.</p> : (
              <React.Fragment>
                {modules.ordersheet && <div className="ord-sheet" data-k="ordersheet">
                  <div className="bl-field"><label>Order sheet link <small>published Google Sheet, CSV</small></label><input data-f="ordSheetUrl" value={orderSheet.url} onChange={(e) => setOrderSheet((c) => ({ ...c, url: e.target.value }))} placeholder="https://docs.google.com/spreadsheets/d/e/…/pub?output=csv" /></div>
                  <button className="rc-save ord-fetch" data-f="ordFetch" disabled={!orderSheet.url.trim() || ordFetch.busy} onClick={fetchOrderSheet}>{ordFetch.busy ? "Fetching…" : "Fetch orders"}</button>
                  {ordFetch.err && <p className="ord-err" data-k="orderr" role="alert">{ordFetch.err}</p>}
                  {orders.some((o) => o.src === "sheet") && <p className="ord-note ord-src">Lines marked <b>sheet</b> came from the last fetch. Fetching again replaces those, and keeps the ones you typed.</p>}
                </div>}
                <p className="ord-note">One line per customer, bread and delivery time. The totals below become the loaf counts for this run.</p>
                <datalist id="ord-custs">{custs.map((c) => <option key={c} value={c} />)}</datalist>
                {orders.length > 1 && <div className="ord-sort" data-k="ordsort" role="group" aria-label="Sort orders">
                  <span className="ord-sort-l">Sort</span>
                  {[["entry", "Entered"], ["customer", "Customer"], ["day", "Day"], ["bread", "Bread"]].map(([k, l]) => <button key={k} className={"pt-chip" + (ordSort === k ? " on" : "")} data-f={"ord-sort-" + k} aria-pressed={ordSort === k} onClick={() => pickSort(k)}>{l}</button>)}
                </div>}
                <div className="ord-rows" data-k="orderrows" onFocus={() => { ordFreeze.current = true; }} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { ordFreeze.current = false; setOrdBump((n) => n + 1); } }}>
                  {shown.map((o) => (
                    <div className="ord-row" key={o.id} data-k="orderrow">
                      <div className="bl-field ord-c"><label>Customer{o.src === "sheet" && <span className="ord-tag">sheet</span>}</label>{customers.length > 0 && !ordTyped[o.id] ? (
                        <select data-f="ordCust" value={o.customer} onChange={(e) => { const v = e.target.value; if (v === "__other") { setOrdTyped((t) => ({ ...t, [o.id]: true })); return; } const c = findCust(customers, v); upd(o.id, { customer: v, ...(c && custTime(c, o.day) ? { time: custTime(c, o.day) } : {}) }); }}>
                          {!o.customer && <option value="">Choose customer</option>}
                          {customers.filter((c) => c.name.trim()).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
                          {o.customer && !customers.some((c) => c.name === o.customer) && <option value={o.customer}>{o.customer}</option>}
                          <option value="__other">Other (type a name)…</option>
                        </select>
                      ) : (<input data-f="ordCust" list="ord-custs" value={o.customer} onChange={(e) => upd(o.id, { customer: e.target.value })} placeholder="Customer" />)}</div>
                      <div className="bl-field ord-b"><label>Bread</label><select data-f="ordBread" value={breads.some((b) => b.key === o.bread) ? o.bread : ""} onChange={(e) => upd(o.id, { bread: e.target.value })}>{!breads.some((b) => b.key === o.bread) && <option value="">Choose bread</option>}{breads.map((b) => <option key={b.key} value={b.key}>{b.name}</option>)}</select></div>
                      <div className="bl-field ord-q"><label>Loaves</label><input data-f="ordQty" type="number" inputMode="numeric" min="0" value={o.qty || ""} onChange={(e) => upd(o.id, { qty: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} placeholder="0" /></div>
                      <div className="bl-field ord-d"><label>Delivery day</label><input data-f="ordDay" type="date" value={o.day} onChange={(e) => { const d = e.target.value, c = findCust(customers, o.customer); upd(o.id, { day: d, ...(c && custTime(c, d) && (!o.time || o.time === custTime(c, o.day)) ? { time: custTime(c, d) } : {}) }); }} /></div>
                      <div className="bl-field ord-t"><label>Delivery time</label><input data-f="ordTime" type="time" value={o.time} onChange={(e) => upd(o.id, { time: e.target.value })} /></div>
                      <button className="ord-x" data-f="ordDel" aria-label="Remove this order" onClick={() => commitOrders((os) => os.filter((x) => x.id !== o.id))}>×</button>
                    </div>
                  ))}
                </div>
                <button className="bl-add ord-add" data-f="ordAdd" onClick={addOrder}>+ Add order</button>
                {orders.length > 0 && (
                  <div className="ord-tally" data-k="ordertally">
                    <p className="eb bl-eb-sec">RUN TOTALS</p>
                    <div className="ord-chips">{breads.filter((b) => tally[b.key]).map((b) => <span className="ord-chip" key={b.key} data-k="tallychip"><b>{tally[b.key]}</b> {b.name}</span>)}<span className="ord-chip tot" data-k="tallytotal"><b>{totalLoaves}</b> loaves</span></div>
                  </div>
                )}
              </React.Fragment>
            )}
          </div>
          {orders.length > 0 && <div className="ord-tobake"><button className="bl-add" data-f="to-bake" onClick={() => goTab("bake")}>See the bake schedule</button></div>}
          <div className="pp-cont"><button className="bl-sheet-done" data-f="to-prep" onClick={() => goTab("prep")}>Continue to Prep</button></div>
        </div>
        );
      })()}

      {/* ---------- TAB 2: PREP & SHOPPING ---------- */}
      {tab === "prep" && (() => {
        const stOf = (k) => prepStatus[k] || "";
        const cycle = (k) => setPrepStatus((pr) => { const cur = pr[k] || ""; const nx = cur === "" ? "have" : cur === "have" ? "buy" : ""; const n = { ...pr }; if (nx) n[k] = nx; else delete n[k]; return n; });
        const src = prepShow === "all" ? report.ingList : (report.perTiList[prepShow] || []);
        const items = src.filter((x) => !SHOP_SKIP.test(x.name));
        const nBuy = items.filter((x) => stOf(x.key) === "buy").length, nCheck = items.filter((x) => stOf(x.key) === "").length, nHave = items.filter((x) => stOf(x.key) === "have").length;
        const shown = items.filter((x) => prepFilter === "all" || (prepFilter === "buy" && stOf(x.key) === "buy") || (prepFilter === "check" && stOf(x.key) === ""));
        const groupOfItem = (x) => (x.cat === "flour" ? "FLOUR" : x.cat === "inc" ? "INCLUSIONS" : "OTHER");
        const groups = ["FLOUR", "INCLUSIONS", "OTHER"].map((g) => [g, shown.filter((x) => groupOfItem(x) === g)]).filter((g) => g[1].length);
        const stLabel = { "": "Check", have: "On hand", buy: "Buy" };
        const waiting = buySnap.length;
        const runTypes = types.map((t, ti) => ({ t, ti })).filter((x) => (+x.t.loaves || 0) > 0);
        return (
        <div className="bl-prep" data-k="prep2">
          {scaldPrep.length > 0 && (<>
            <p className="eb bl-eb-sec">MAKE AHEAD</p>
            {scaldPrep.map((p) => (
              <div className="pp-card" key={p.ti} data-k="scaldprep">
                <div className="pp-top"><div><b>{p.name}</b><span>{!p.flourOn ? "Pour boiling liquid over, cover, cool" : p.method === "poured" ? "Pour boiling liquid over, mix" : "Cook to " + showTemp(65) + ", stirring"}</span></div><span className="pp-when">Night before</span></div>
                <div className="pp-cells">
                  {[p.fl > 0 ? { l: p.flourName, g: p.fl } : null, ...p.ex.map((x) => ({ l: x.name, g: x.g })), { l: p.liquidName, g: p.lq }].filter(Boolean).map((c, i) => <div key={i}><span>{c.l}</span><b>{fmtG(c.g)} g</b></div>)}
                  {p.k > 1 && <div><span>Goes in the dough</span><b>{fmtG(p.dough)} g</b></div>}
                </div>
                {p.flourOn && <label className="sc-pct" data-k="scaldpctprep"><span>Scald flour</span><ScaldPctSelect dataF="scaldPctPrep" value={p.pctFlour} onChange={(v) => setDraft(p.ti, { scaldPct: v })} /><span>of total flour</span></label>}
                <label className="pp-check" data-k="scaldbuf">
                  <input type="checkbox" data-f="scaldBuf" checked={p.on} onChange={() => patchSlot(p.ti, (sl) => ({ ...sl, scaldBuf: !sl.scaldBuf }))} />
                  <span>Add buffer for pot loss</span>
                  {p.on && <span className="lbuffer-pct"><input type="number" data-f="scaldBufPct" min="0" step="0.5" value={p.pct ?? SCALD_BUF_DEFAULT} onChange={(e) => patchSlot(p.ti, (sl) => ({ ...sl, scaldBufPct: e.target.value }))} /><span>%</span></span>}
                </label>
              </div>
            ))}
          </>)}

          <div className="pp-cols">
            <div className="pp-main">
              <p className="eb bl-eb-sec">SHOPPING LIST</p>
              <div className="pp-chips" role="group" aria-label="Filter">
                <button className={prepFilter === "all" ? "on" : ""} data-f="pf-all" onClick={() => setPrepFilter("all")}>All {items.length}</button>
                <button className={prepFilter === "buy" ? "on" : ""} data-f="pf-buy" onClick={() => setPrepFilter("buy")}>Buy {nBuy}</button>
                <button className={prepFilter === "check" ? "on" : ""} data-f="pf-check" onClick={() => setPrepFilter("check")}>Check {nCheck}</button>
              </div>
              {items.length === 0 && <div className="bl-emptytab">No ingredients yet. Add loaves on Plan.</div>}
              {groups.length > 0 && (
                <div className="pp-list">
                  {groups.map(([g, xs]) => (
                    <div key={g}>
                      <div className="pp-gh">{g}</div>
                      {xs.map((x) => {
                        const k = stOf(x.key);
                        return (
                          <div className="pp-li" key={x.key} data-item={x.name}>
                            <button className={"pp-st " + (k || "check")} data-f="pp-st" aria-label={x.name + ": " + stLabel[k] + ". Tap to change."} onClick={() => cycle(x.key)}>
                              {k === "have" && <svg width="22" height="22" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true"><path d="M4 9.5l3.5 3.5L14 5.5" /></svg>}
                              {k === "buy" && <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M5 8h14l-1.5 11h-11z" /><path d="M9 8a3 3 0 016 0" /></svg>}
                            </button>
                            <span className="pp-nm">{x.name}{eggCount(x.name, x.g) ? <em> · {eggCount(x.name, x.g)}</em> : null}</span>
                            <span className="pp-qt"><b>{fmtWt(x.g)}</b><i className={"pp-sl " + (k || "check")}>{stLabel[k]}</i></span>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
              {items.length > 0 && groups.length === 0 && <div className="bl-emptytab">Nothing in this filter.</div>}
            </div>
            <div className="pp-side">
              <div className="pp-dark"><span>This run needs</span><b>{nBuy} to buy</b><em>{nCheck} still to check · {nHave} on hand</em></div>
              <button className="pp-link" data-f="open-shop" onClick={() => goHomeTab("shop")}><span>{waiting} {waiting === 1 ? "item" : "items"} waiting in Shop</span><b>Open Shop</b></button>
              {runTypes.length > 1 && (<>
                <p className="eb bl-eb-sec">SHOW LIST FOR</p>
                {[["all", "All recipes", "Add them together"], ...runTypes.map((x) => [String(x.ti), x.t.name || "Recipe", "Show list for this recipe"])].map(([k, nm, sub]) => (
                  <button key={k} className={"pp-pick" + (String(prepShow) === k ? " on" : "")} data-f={"ps-" + k} onClick={() => setPrepShow(k === "all" ? "all" : Number(k))}><span><b>{nm}</b><i>{String(prepShow) === k ? "Showing now" : sub}</i></span></button>
                ))}
              </>)}
            </div>
          </div>

          <details className="bl-adv" data-k="prepmore"><summary>Run details <span>totals, dough buffer, stock, vessels, bake notes</span></summary>
            {<div className="bl-rep-stats">
                        <div className="bl-rep-stat"><div className="v">{report.totalLoaves}</div><div className="l">Loaves</div></div>
                        <div className="bl-rep-stat"><div className="v">{plan.list.length}</div><div className="l">Batches</div></div>
                        <div className="bl-rep-stat"><div className="v">{fmtKg(report.totalDough)}</div><div className="l">Total dough</div></div>
                        <div className="bl-rep-stat"><div className="v">{fmtClock(startMin)}</div><div className="l">First start</div></div>
                        <div className="bl-rep-stat"><div className="v">{fmtClock(startMin + lastEnd)}</div><div className="l">Shaping done</div></div>
                        <div className="bl-rep-stat"><div className="v">{fmtDur(totalActiveMin)}</div><div className="l">Hands-on</div></div>
                      </div>}
            {<><div className="bl-dbuf">
            <label className="bl-dbuf-tog"><input type="checkbox" checked={doughBuffer} onChange={(e) => setDoughBuffer(e.target.checked)} /><span>Dough buffer — mix extra to cover bowl / bench loss</span></label>
            {doughBuffer && <span className="bl-dbuf-pct"><input type="number" min="0" max="25" step="0.5" value={doughBufferPct} onChange={(e) => setDoughBufferPct(Math.max(0, Math.min(25, Number(e.target.value) || 0)))} /><em>%</em></span>}
            {doughBuffer && (() => {
              const flourMode = mixerFlourCapG > 0;
              const over = plan.list.map((b, i) => (flourMode ? b.grossFlour > mixerFlourCapG + 0.5 : (maxBatch > 0 && b.dough > maxBatch)) ? ("B" + (i + 1)) : null).filter(Boolean);
              return over.length > 0 ? <div className="bl-dbuf-warn">Over the {flourMode ? fmtKg(mixerFlourCapG) + " flour limit" : fmtKg(maxBatch) + " mixer"} at this buffer: {over.join(" · ")} — trim the buffer or split the batch.</div> : null;
            })()}
          </div>
          {modules.pantry && <div className="bl-card sc-card" data-k="stock">
            <div className="ch">Stock check <span className="ch-sub">this run vs your Pantry counts</span></div>
            {pantry.length === 0 ? (
              <div className="sc-empty">Nothing in the Pantry yet, so there’s nothing to check. <button className="pt-link" onClick={goPantry}>Open Pantry</button></div>
            ) : (<>
              {deduction && <div className="sc-note">This run is already deducted from stock, so this shows your counts as they were before it.</div>}
              {stockRows.length === 0 ? <div className="sc-empty">No Pantry items are used by this run yet.</div> : stockRows.map((r) => (
                <div className={"sc-row " + r.status} key={r.id} data-row={r.item.name} data-status={r.status}>
                  <span className="sc-name">{r.item.name}</span>
                  <span className="sc-nums">need {qtyText(r.need, r.item)} · have {qtyText(r.have, r.item)}</span>
                  <span className="sc-flag">
                    {r.status === "short" && <>short — buy {r.packs > 0 ? r.packs + " × " + r.item.packSize + " " + r.item.packUnit : qtyText(r.buyBase, r.item)}</>}
                    {r.status === "low" && <>low after run — buy {r.packs > 0 ? r.packs + " × " + r.item.packSize + " " + r.item.packUnit : qtyText(r.buyBase, r.item)}</>}
                    {r.status === "ok" && "ok"}
                    {r.orderBy && <em className={r.overdue ? "late" : ""}> · order by {r.orderBy}{r.overdue ? " (past)" : ""}</em>}
                  </span>
                </div>
              ))}
              {(() => {
                const un = runCosts.missing.filter((m) => m.reason === "not in Pantry" && m.name.indexOf("Levain flour") !== 0);
                const lv = runCosts.missing.some((m) => m.name.indexOf("Levain flour") === 0);
                return (<>
                  {un.length > 0 && <div className="sc-missing" data-k="unmatched">Not in Pantry (not checked or costed): {un.map((m) => m.name + " " + fmtG(m.grams) + " g").join(", ")}. <button className="pt-link" onClick={() => addMissingToPantry(un.map((m) => m.name))}>Add to Pantry</button></div>}
                  {lv && <div className="sc-missing">The levain build’s flour isn’t counted yet — choose what your levain is fed with in <button className="pt-link" onClick={goPantry}>Pantry</button>.</div>}
                </>);
              })()}
            </>)}
          </div>}</>}
            <div className="bl-rep-grid">
            <div className="bl-card">
              <div className="ch">Ingredients to have on hand</div>
              {report.ingList.length === 0 ? <div className="bl-line"><span className="nm" style={{ opacity: .6 }}>No ingredients yet</span></div> : (() => {
                let lastCat = null; const catName = { flour: "Flours", liquid: "Water · Salt · Levain", inc: "Inclusions" };
                return report.ingList.map((x, idx) => {
                  const head = x.cat !== lastCat; lastCat = x.cat;
                  return (<React.Fragment key={idx}>
                    {head && <div className="bl-line cat">{catName[x.cat]}</div>}
                    <div className={"bl-line" + (x.name.toLowerCase() === "levain" ? " hi" : "")}><span className="nm">{x.name}</span><span className="v">{fmtWt(x.g)}{eggCount(x.name, x.g) ? <em className="bl-eggnote"> · {eggCount(x.name, x.g)}</em> : null}</span></div>
                  </React.Fragment>);
                });
              })()}
            </div>
            <div>
              <div className="bl-card" style={{ marginBottom: 16 }}>
                <div className="ch">Proofing containers (one per loaf)</div>
                {Object.keys(report.bann).length === 0 ? <div className="bl-line"><span className="nm" style={{ opacity: .6 }}>—</span></div> :
                  Object.entries(report.bann).map(([sh, n]) => <div className="bl-line" key={sh}><span className="nm">{proofInfo(sh).count}</span><span className="v">{n}</span></div>)}
              </div>
              <div className="bl-card">
                <div className="ch">Hand-mix / bulk vessels</div>
                {report.vessels.length === 0 ? <div className="bl-line"><span className="nm" style={{ opacity: .6 }}>—</span></div> :
                  report.vessels.map((v) => <div className="bl-line" key={v.i}><span className="nm">B{v.i + 1} · {v.name} ({v.size} loaves)</span><span className="v">≥ {v.liters} L</span></div>)}
              </div>
            </div>
          </div>
          <div className="bl-card" style={{ marginTop: 16 }}>
            <div className="ch">Bake notes — saved to the recipe</div>
            {types.map((t, ti) => (
              <div className="bl-notes-row" key={ti}>
                <div className="bl-notes-hd">
                  <span className="bl-notes-nm">{t.name}</span>
                  {!(slots[ti] && slots[ti].coreRecipeId) && <span className="bl-notes-warn">this run only — not linked to a core recipe</span>}
                </div>
                <BufferedInput className="bl-notes-ta" rows={3} value={t.notes || ""} onCommit={(v) => setRecipeNotes(ti, v)} placeholder="What happened, what to change next time…" />
              </div>
            ))}
          </div>
          <div className="bl-note">Vessel size assumes ~{BULK_HEADROOM}× dough volume for bulk expansion plus hand-mixing room, at ~{DOUGH_DENSITY} g/mL dough density — both adjustable. Levain total is what you’ll need to build ahead. Banneton counts assume one per loaf with no reuse across staggered proofs.</div>
          </details>
          <div className="pp-cont"><button className="bl-sheet-done" data-f="to-levain" onClick={() => goTab("levain")}>Continue to Levain</button></div>
        </div>
        );
      })()}

      {/* ---------- TAB 3: LEVAIN ---------- */}
      {tab === "levain" && (() => {
        const nth = (gi) => { const ti = plan.list[gi].ti; const all = plan.list.map((b, i) => ({ b, i })).filter((x) => x.b.ti === ti); return all.length > 1 ? " " + (all.findIndex((x) => x.i === gi) + 1) : ""; };
        const mixName = (gi) => (types[plan.list[gi].ti].name || "Recipe") + nth(gi);
        const sigAt = (g) => levSigOf(types[plan.list[g].ti]);
        // Any mixes can be combined, as long as they use the same levain settings as the first one ticked.
        const tickState = (gi) => (!combSel.length || combSel.includes(gi) || sigAt(gi) === sigAt(combSel[0])) ? { ok: true } : { ok: false, why: "Different levain settings." };
        // Ticking a mix that is already combined ticks the whole group with it, so a third mix can be added to a pair.
        // A saved group id can outlive the mixes it was made for (plan or levain settings changed since). Only mixes that really share a build count as a group, so stale ids never tick strangers.
        const sameBuild = (ks, gi) => (ks[gi] ? ks.map((k, g) => (k === ks[gi] && sigAt(g) === sigAt(gi) ? g : -1)).filter((g) => g >= 0) : [gi]);
        const pruneComb = (c) => { const ks = levKeysOf(c, plan.list.length), out = ks.slice(); ks.forEach((k, g) => { if (k && sameBuild(ks, g).length < 2) out[g] = null; }); return levKeysToSave(out); };
        const toggleTick = (gi) => { const ks = levKeysOf(levComb, plan.list.length), mem = sameBuild(ks, gi); setCombSel((c) => (c.includes(gi) ? c.filter((x) => mem.indexOf(x) < 0) : [...c, ...mem.filter((x) => c.indexOf(x) < 0)])); };
        const confirmComb = () => { if (combSel.length < 2) return; const id = "g:" + uid(); setLevComb((c) => { const k = levKeysOf(c, plan.list.length); combSel.forEach((g) => { k[g] = id; }); return pruneComb(levKeysToSave(k)); }); setCombMode(false); setCombSel([]); };
        const splitGroup = (items) => setLevComb((c) => { const k = levKeysOf(c, plan.list.length); items.forEach((x) => { k[x.gi] = null; }); return pruneComb(levKeysToSave(k)); });
        const cards = [];
        levainPlan.builds.forEach((bd, bi) => {
          const inner = bd.items.slice().sort((a, b) => a.gi - b.gi).map((it) => {
            const gi = it.gi;
            return (
              <div className="lv-mix" key={gi} data-k="levmix">
                <div className="lv-top"><b>{mixName(gi)}</b><span className="lv-tag">{types[plan.list[gi].ti].levSeedName || starter.name}</span></div>
                <div className="lv-sub"><span>Levain {bi + 1}</span><b>{fmtG(it.levW + (it.lsgW || 0))} g</b></div>
                {combMode && (() => { const ts = tickState(gi); return (
                  <div className="lv-ticks">
                    <label className={"lv-chk" + (ts.ok ? "" : " dis")}><input type="checkbox" data-f={"comb-chk-" + gi} checked={combSel.includes(gi)} disabled={!ts.ok} onChange={() => toggleTick(gi)} /><span>Combine this mix</span></label>
                    {!ts.ok && <p className="lv-hint" data-k="levdiff">{ts.why}</p>}
                  </div>); })()}
              </div>
            );
          });
          cards.push(bd.items.length > 1
            ? <div className="lv-group" key={bi} data-k="levgroup"><div className="lv-gh"><span>LEVAIN {bi + 1} · combined</span><b>{fmtG(bd.M + (bd.sugarL || 0))} g</b></div>{inner}{!combMode && <button type="button" className="lv-split" data-f={"comb-split-" + bi} onClick={() => splitGroup(bd.items)}>Split apart</button>}</div>
            : <React.Fragment key={bi}>{inner}</React.Fragment>);
        });
        return (
        <div className="bl-levain2" data-k="levain2">
          {levainPlan.builds.length === 0 ? (
            <div className="bl-emptytab">Set loaf counts on Plan to see the levain builds.</div>
          ) : (
            <div className="lv-cols">
              <div className="lv-left">
                <p className="eb bl-eb-sec">MIXES, IN ORDER</p>
                <p className="lv-hint">Combine mixes to feed them from one levain build.</p>
                {plan.list.length > 1 && (combMode ? (
                  <div className="lv-combbar" data-k="combbar">
                    <span>{combSel.length < 2 ? "Tick the mixes to combine." : combSel.length + " mixes ticked."}</span>
                    <button type="button" className="lv-cbtn go" data-f="comb-confirm" disabled={combSel.length < 2} onClick={confirmComb}>Combine {combSel.length >= 2 ? combSel.length + " mixes" : ""}</button>
                    <button type="button" className="lv-cbtn" data-f="comb-cancel" onClick={() => { setCombMode(false); setCombSel([]); }}>Cancel</button>
                  </div>
                ) : <button type="button" className="lv-cbtn start" data-f="comb-start" onClick={() => { setCombMode(true); setCombSel([]); setLevComb((c) => pruneComb(c)); }}>Combine</button>)}
                {cards}
              </div>
              <div className="lv-right">
                <p className="eb bl-eb-sec">LEVAIN BUILDS</p>
                {levainPlan.builds.map((bd, bi) => {
                  const need = bd.items.reduce((a, x) => a + x.levW + (x.lsgW || 0), 0);
                  const buf = (bd.M + (bd.sugarL || 0)) - need;
                  return (
                    <div className="lv-build" key={bi} data-k="levbuild">
                      <p className="lv-bt">{"Levain " + (bi + 1) + " · " + (types[bd.ti].levSeedName || starter.name)}</p>
                      <p className="lv-big">{fmtG(bd.M + (bd.sugarL || 0))} g</p>
                      <p className="lv-bs">{bd.buffered ? fmtG(need) + " g needed + " + fmtG(buf) + " g buffer" : "For " + bd.items.slice().sort((a, b) => a.gi - b.gi).map((x) => mixName(x.gi)).join(" and ")}</p>
                      <label className="lv-buf lbuffer-tog"><input type="checkbox" data-f="levBufTab" checked={bd.buffered} onChange={() => toggleLevBuffer(bd.key)} /><span>Buffer for spillage and bucket loss</span>
                        {bd.buffered && <span className="lbuffer-pct"><input type="number" min="0" step="0.5" value={levBufferPct[bd.key] ?? 2} onChange={(e) => setLevBufferPct((r) => ({ ...r, [bd.key]: e.target.value }))} /><span>%</span></span>}
                      </label>
                      <div className="lv-rows lmix">
                        <div className="lv-r ing"><span>{types[bd.ti].levSeedName || "Mature starter"}</span><span>{fmtG(bd.seedL)} g</span></div>
                        {(() => { const t0 = types[bd.ti], own = !(bd.sugarL > 0) && !(t0.levSeedName && t0.levSeedName !== starter.name); if (!own) return <div className="lv-r ing"><span>Flour</span><span>{fmtG(bd.flourL)} g</span></div>;
                          const tot = LEV_FLOUR_MIX.reduce((a, x) => a + x.p, 0); let left = Math.round(bd.flourL);
                          return LEV_FLOUR_MIX.map((x, k) => { const g = k === LEV_FLOUR_MIX.length - 1 ? left : Math.round(bd.flourL * x.p / tot); left -= g; return <div className="lv-r ing" data-k="levflour" key={x.name}><span>{x.name}<small style={{ opacity: .55, fontSize: ".85em" }}> · {x.p} part{x.p === 1 ? "" : "s"}</small></span><span>{fmtG(g)} g</span></div>; }); })()}
                        <div className="lv-r ing"><span>Water</span><span>{fmtG(bd.waterL)} g</span></div>
                        {bd.sugarL > 0 && <div className="lv-r ing" data-k="levsugarrow"><span>{bd.sugarName}</span><span>{fmtG(bd.sugarL)} g</span></div>}
                        <div className="lv-r" data-k="levfinish"><span>Finished levain</span><b>{Math.round(bd.finishHyd * 10) / 10}% (seed {bd.seedHyd}%)</b></div>
                        <div className="lv-r ing tot"><span>Total levain{bd.buffered ? " · +" + bd.bufPct + "%" : ""}</span><span>{fmtG(bd.M + (bd.sugarL || 0))} g</span></div>
                      </div>
                      {bd.wetSeed && <div className="lv-warn" data-k="levwet">The seed ({bd.seedHyd}%) is wetter than the {bd.H}% target, so no water is added and the levain finishes at {Math.round(bd.finishHyd * 10) / 10}%.</div>}
                    </div>
                  );
                })}
                <button className="pf2-link" data-f="levain-settings" onClick={() => { lastLib.current = "starter"; setHomeTab("starter"); setView("home"); }}><span><b>Levain settings</b><small>{starter.name} · {starter.refHyd}% hydration. Edit on Starters</small></span><i aria-hidden="true">›</i></button>
              </div>
            </div>
          )}
          <div className="pp-cont"><button className="bl-sheet-done" data-f="to-mix" onClick={() => goTab("build")}>Continue to Mix</button></div>
        </div>
        );
      })()}

      {/* ---------- TAB 4: BATCH BUILDS / AUTOLYSE ---------- */}
      {tab === "build" && (
        <div className="bl-panel">
          {plan.list.length === 0 ? (
            <div className="bl-emptytab">Set loaf counts in Plan to generate mixes.</div>
          ) : (() => {
            const pend = plan.list.map((_, k) => k).filter((k) => !doneBatches.includes(k));
            const fi = activeBatch != null && pend.includes(activeBatch) ? activeBatch : (pend.length ? pend[0] : null);
            const builtList = doneBatches.filter((d) => d < plan.list.length);
            const nB = plan.list.length, nDone = builtList.length;
                        const nextI = pend.length ? pend[0] : null;
                        const renderCard = (i) => {
              const b = plan.list[i];
              const t = types[b.ti];
              const sa = scaldAmounts(t, b);
              // the scald is pre-made, so it is ONE ingredient at the bench: flour + liquid together
              const cols = (() => { const L = benchLines(t, b); if (!sa) return L; const out = []; let put = false; L.forEach((l) => { if (l.key === "scf" || l.key === "scw" || l.key === "scl" || l.key === "scx" || (sa.sc.exKeys[l.key])) { if (!put) { out.push({ key: "scald", name: "Scald", g: sa.dough, premade: true }); put = true; } } else out.push(l); }); return out; })();
              const levN = (levainPlan.builds || []).findIndex((bd) => bd.items.some((x) => x.gi === i)) + 1;
              const base = schedule[i] ? schedule[i].base : 0;
              const mixStart = base + ((t && t.autolyse != null ? +t.autolyse : +params.autolyse) || 0);
              return (
                <div className="bl-build active mx-card" key={i} data-k="mixcard" data-i={i}>
                  <div className="mx-hd"><div className="mx-titlerow"><InlineName as="h2" value={t.name} onCommit={(v) => renameDraft(b.ti, v)} placeholder="Recipe name" />{levN > 0 && <span className="mx-tag" data-k="levtag">Levain {levN}</span>}<span className="mx-tag hyd" data-k="hydtag">Hydration {Math.round(trueHydration(t) * 10) / 10}%</span></div><span className="mx-sub">{b.size} {b.size === 1 ? "loaf" : "loaves"} · {fmtG(b.totalFlour)} g flour · {fmtG(b.dough)} g dough · {proofInfo(t.shape).label}</span></div>
                  <div className="mx-cells">
                    <div><small>Autolyse</small><b>{fmtClock(startMin + base)}</b></div>
                    <div><small>Mix</small><b>{fmtClock(startMin + mixStart)}</b></div>
                    <div className="mx-ddt" data-k="mxddt"><small>Dough temp (°{tempUnit})</small><TempInput className="mx-ddt-in" dataF="mx-ddt" valueC={t.ddt ?? DDT_DEFAULT_C} tempUnit={tempUnit} onChangeC={(c) => setDraft(b.ti, { ddt: c })} /></div>
                  </div>
                  {(() => {
                    if (!sa) return null; const sc = sa.sc;
                    return (
                      <div className="bl-scald-call" data-k="scaldcall">
                        <b>{sc.flourOn ? "Cook first — scald." : "Soak first — scald."}</b> {[sc.flourOn ? fmtG(sa.cookFl) + " g " + sc.flourName : null, ...sa.ex.map((x) => fmtG(x.cookG) + " g " + x.name), fmtG(sa.cookLq) + " g " + sc.liquidName.toLowerCase()].filter(Boolean).join(" + ")}{sa.buf > 0 ? " (includes a " + sa.buf + "% buffer; " + fmtG(sa.dough) + " g goes in the dough)" : ""}.{" "}
                          {!sc.flourOn ? "Pour the just-boiled liquid over " + joinAnd(sa.ex.map((x) => x.name.toLowerCase())) + ", stir, cover and let it sit." : sc.method === "poured" ? "Pour the just-boiled liquid over the flour and mix to a paste." : "Whisk over medium heat to " + showTemp(65) + " until it thickens like pudding."} Cool fully before mixing (make it ahead; the fridge is fine).
                        </div>
                    );
                  })()}
                  <div className="mx-ings">
                    {(() => {
                      const row = (l) => { const wk = i + ":" + l.key, on = !!weighed[wk]; return (
                      <div className={"ing" + (on ? " on" : "")} key={l.key}>
                        <button className="mx-tick" data-f="weigh" aria-label={(on ? "Unmark " : "Mark ") + l.name + " weighed"} aria-pressed={on} onClick={() => setWeighed((w) => ({ ...w, [wk]: !w[wk] }))}>{on ? "✓" : ""}</button>
                        <span className="nm">{l.name}</span>
                        <span className="g">{fmtG(l.g)} g{l.key === "water" && mixWaterTemp != null ? <em className="bl-watertemp"> · {showTemp(mixWaterTemp)}</em> : null}{l.sugarG ? <em className="bl-when" data-k="levsugartag"> · incl. {fmtG(l.sugarG)} g sugar</em> : null}{l.premade ? <em className="bl-when" data-k="scaldtag"> · pre-made</em> : null}{eggCount(l.name, l.g) ? <em className="bl-eggnote"> · {eggCount(l.name, l.g)}</em> : null}{l.endTag ? <em className="bl-when" data-k="whentag"> · end of mix</em> : null}</span>
                      </div>); };
                      const nF = Math.max(0, Math.floor(+params.folds || 0)), aMin = Math.max(0, Math.round((t && t.autolyse != null ? +t.autolyse : +params.autolyse) || 0));
                      const sl = { scald: [], autolyse: [], mix: [], fold1: [], fold2: [], fold3: [], end: [] };
                      cols.forEach((l) => { const pl = placeLine(t, l, groupOf, nF); (sl[pl.w] || sl.mix).push(pl.w === "end" ? { ...l, endTag: true } : l); });
                      const premade = sl.scald; // the one pre-made scald line sits with the autolyse
                      const mixRows = [...sl.mix, ...sl.end];
                      const bands = [];
                      if (aMin > 0) { const au = [...sl.autolyse, ...premade]; if (au.length) bands.push({ k: "autolyse", label: "Autolyse · " + aMin + " min", rows: au }); if (mixRows.length) bands.push({ k: "mix", label: "Final mix", rows: mixRows }); }
                      else bands.push({ k: "mix", label: "Main mix", rows: [...sl.autolyse, ...premade, ...mixRows] });
                      [1, 2, 3].forEach((k) => { if (sl["fold" + k].length) bands.push({ k: "fold" + k, label: "Fold " + k, rows: sl["fold" + k] }); });
                      return bands.map((bd) => (
                        <div className="mx-band" key={bd.k} data-k="mixband" data-band={bd.k}>
                          <div className="mx-bandhd">{bd.label}</div>
                          {bd.rows.map(row)}
                        </div>));
                    })()}
                  </div>
                  <div className="mx-tots">
                    <div className="ing tot"><span className="nm">Total flour</span><span className="g">{fmtG(b.totalFlour)} g</span></div>
                    <div className="ing tot"><span className="nm">Total water</span><span className="g">{fmtG(b.totalWater)} g{(b.weights.scx || 0) > 0 ? <em className="bl-when" data-k="soaknote"> · + {fmtG(b.weights.scx)} g soak</em> : null}</span></div>
                  </div>
                  {aiOn && <button className="bl-helpbtn ai-btn" data-f="help" onClick={(e) => { e.stopPropagation(); setHelpOpen(i); }}><AiSpark />Help{(helpChats[helpKey(plan, i)] || []).length ? " · " + (helpChats[helpKey(plan, i)] || []).length : ""}</button>}
                </div>
              );
            };
            return (
              <div className={"mx-body" + (mixAll && nB > 1 ? " mx-all" : "")} data-k="mixbody">

              <div className="mx-prog" data-k="mixprog">
                <div className="mx-prog-top"><b>{nDone} of {nB} {nB === 1 ? "mix" : "mixes"} built</b><span>{nextI != null ? "Next up: " + types[plan.list[nextI].ti].name : "All built"}</span></div>
                <div className="mx-bar"><i style={{ width: (nB ? (nDone / nB) * 100 : 0) + "%" }} /></div>
                {doneBatches.length > 0 && <button className="mx-reset" data-f="reset-progress" onClick={() => { setDoneBatches([]); setActiveBatch(null); }}>Reset progress</button>}
              </div>
              <div className="mx-chips">
                <button className={"mx-chip" + (mixWaterTemp != null ? " set" : "")} data-f="mixwater" onClick={() => setCalcOpen(true)}>
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0Z"/></svg>
                  {mixWaterTemp != null ? "Mix water " + showTemp(mixWaterTemp) : "Mix water temp"}
                </button>
                {nB > 1 && <button className={"mx-chip viewall" + (mixAll ? " on" : "")} data-f="mix-view-all" aria-pressed={mixAll} onClick={toggleMixAll}>
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
                  {mixAll ? "One at a time" : "View all"}
                </button>}
                {mixWaterTemp != null && <button className="mx-chip x" aria-label="Clear mix water" onClick={() => setMixWaterTemp(null)}>×</button>}
                <button className={"mx-chip awake" + (stayAwake ? " on" : "")} aria-pressed={stayAwake} data-f="awake" onClick={() => setStayAwake((v) => !v)}>
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
                  Screen awake
                </button>
              </div>
            
                {stayAwake && (
            <div className={"bl-awake-note" + (wakeMode === "none" ? " bad" : "")}>
              {wakeMode === "lock" && "Screen stays on while this page is open."}
              {wakeMode === "video" && "Screen stays on while this page is open (compatibility mode)."}
              {wakeMode === "" && "Starting…"}
              {wakeMode === "none" && "Couldn’t keep the screen on from here. On iPhone: Settings › Display & Brightness › Auto-Lock › Never, while you mix."}
            </div>
          )}
                <div className="mx-col-l">
                  {fi != null && pend.length > 1 && (
                    <div className="mx-others" data-k="mixothers">
                      <span className="mx-lab">Other mixes</span>
                      {pend.filter((k) => k !== fi).map((k) => <button key={k} className="mx-other" data-f="focus-mix" data-i={k} onClick={() => setActiveBatch(k)}>B{k + 1} · {types[plan.list[k].ti].name} · {plan.list[k].size}</button>)}
                    </div>
                  )}
                  {builtList.length > 0 && <div className="mx-lab">Built</div>}
                  {builtList.map((i) => (
                    <div className="mx-built" key={i} data-k="mixbuilt">
                      <span className="mx-tick on" aria-hidden="true">✓</span>
                      <span className="mx-bn"><b>{types[plan.list[i].ti].name}</b><small>B{i + 1} · {plan.list[i].size} {plan.list[i].size === 1 ? "loaf" : "loaves"}</small></span>
                      <button className="mx-undo" data-f="undo" onClick={() => { setDoneBatches((d) => d.filter((x) => x !== i)); setActiveBatch(i); }}>Undo</button>
                    </div>
                  ))}
                  <button className="mx-row" data-f="printLabels" onClick={() => setLabelOpen(true)}><span><b>Print labels</b><small>One per batch</small></span><i aria-hidden="true">›</i></button>
                  <button className="mx-row" data-f="printMixSheets" onClick={() => setMixSheetOpen(true)}><span><b>Print mix sheets</b><small>Batch sheets for the bench</small></span><i aria-hidden="true">›</i></button>
                </div>
                <div className="mx-col-r">
                  {mixAll && nB > 1 ? (
                    <div className="mx-grid" data-k="mixall">
                      {plan.list.map((_, i) => { const isDone = doneBatches.includes(i); return (
                        <div className={"mx-cardwrap" + (isDone ? " built" : "")} key={i} data-k="mixallcard" data-i={i}>
                          {isDone && <div className="mx-builtflag">Built ✓</div>}
                          {renderCard(i)}
                          {isDone
                            ? <button className="mx-cardbtn undo" data-f="undo-card" onClick={() => setDoneBatches((d) => d.filter((x) => x !== i))}>Undo — reopen</button>
                            : <button className="mx-cardbtn" data-f="done-card" onClick={() => setDoneBatches((d) => (d.includes(i) ? d : [...d, i]))}>Done — built ✓</button>}
                        </div>); })}
                    </div>
                  ) : fi != null ? <>
                    <div className="mx-lab">Next up</div>
                    {renderCard(fi)}
                    <div className="mx-donebar"><button className="bl-donebtn" data-f="done-mix" onClick={() => completeAndNext(fi)}>Done — built ✓</button></div>
                  </> : <div className="bl-emptytab" data-k="mixalldone">All mixes are built. Undo one to reopen it.</div>}
                </div>
              </div>
            );
          })()}
          {calcOpen && <DoughTempCalc tempUnit={tempUnit} uToC={uToC} cToU={cToU} initial={calcInputs} current={mixWaterTemp} onApply={(c, inputs) => { setMixWaterTemp(c); setCalcInputs(inputs); }} onClose={() => setCalcOpen(false)} />}
        </div>
      )}

      {/* ---------- TAB 4: BAKE · NOW & NEXT ---------- */}
      {tab === "fold" && modules.fold && (() => {
        const liveSpan = Math.max(lastEnd, 60);
        const nowOff = nowMin - startMin;
        const nowX = LIVE_LABEL + Math.min(Math.max(nowOff, 0), liveSpan) * LIVE_PX;
        const ticks = []; for (let t = 0; t <= liveSpan + 30; t += 30) ticks.push(t);
        const rows = schedule.length;
        const rowH = liveFull ? Math.max(36, Math.min(110, Math.floor((vh - 165) / Math.max(rows, 1)))) : LIVE_ROW;
        const barH = Math.max(22, Math.min(42, rowH - 18));
        const barTop = (rowH - barH) / 2;
        const innerH = LIVE_AXIS + rows * rowH;
        const status = nowOff < 0
          ? <>Day starts at <b>{fmtClock(startMin)}</b> — in {fmtDelta(-nowOff)}</>
          : !live.hero ? <>All folding &amp; shaping complete</>
          : (live.hero.startOff - live.nowOff <= 0
            ? <><span className="dot" />Now: <b>B{live.hero.batch + 1} {live.hero.name}</b></>
            : <>Next: <b>B{live.hero.batch + 1} {live.hero.name}</b> in {fmtDelta(live.hero.startOff - live.nowOff)}</>);
        return (
          <div className={"bl-panel lv-screen" + (liveFull ? " full" : "")}>
            <div className="bl-live-top">
              <div className="bl-clock">{fmtClock(nowMin)}<small>now · day start {fmtClock(startMin)}</small></div>
              <div className="bl-livebtns">
                <button className={"bl-anchor" + (follow ? " ghost" : "")} onClick={() => { setFollow(true); centerNow(); }}>{follow ? "● Live" : "Jump to now"}</button>
                <button className="bl-anchor ghost" onClick={() => setLiveFull((f) => !f)}>{liveFull ? "⤡ Minimize" : "⤢ Full screen"}</button>
                {!mixed && <button className="bl-anchor" onClick={() => { anchorNow(); setMixed(true); setFollow(true); setRecal(false); }}>Mix Now</button>}
                <button className={"bl-anchor" + (recal ? "" : " ghost")} onClick={() => { const nx = !recal; setRecal(nx); if (nx) setFollow(false); }}>{recal ? "✓ Done" : "↔ Recalibrate"}</button>
              </div>
            </div>
            <div className="bl-livestatus">{status}</div>
            {recal && <div className="bl-recalhint">↔ Drag a batch row to slide its cycle — line up the phase you’re actually in with the red now-line. Saves to the schedule.</div>}

            <div className="lv-wrap" ref={liveRef} onScroll={onLiveScroll}>
              <div className="lv-inner" style={{ width: LIVE_LABEL + liveSpan * LIVE_PX + 24, height: innerH }}>
                <div className="lv-axis">
                  {ticks.map((t) => <div className="lv-tick" key={t} style={{ left: LIVE_LABEL + t * LIVE_PX }}>{fmtClock(startMin + t)}</div>)}
                </div>
                {schedule.map((row, b) => {
                  const info = plan.list[b];
                  return (
                    <div className={"lv-row" + (recal ? " recal" : "")} key={b} style={{ height: rowH }}
                      onPointerDown={recal ? (e) => liveDown(e, b) : undefined} onPointerMove={recal ? liveMove : undefined}
                      onPointerUp={recal ? liveUp : undefined} onPointerCancel={recal ? liveUp : undefined}>
                      <div className="lv-label"><span className="b">B{b + 1}</span><span className="s">{info ? info.name : ""}</span></div>
                      {row.blocks.map((bl, i) => {
                        const w = bl.min * LIVE_PX;
                        const cx = LIVE_LABEL + (bl.startOff + bl.min / 2) * LIVE_PX;
                        const inside = w >= bl.name.length * 5.2 + 10;
                        return (
                          <React.Fragment key={i}>
                            <div className={"lv-bar " + (bl.active ? "a" : "p")} style={{ left: LIVE_LABEL + bl.startOff * LIVE_PX, width: Math.max(w, 2), top: barTop, height: barH }}>
                              {inside && <span className="lv-lab in">{bl.name}</span>}
                            </div>
                            {!inside && <span className="lv-lab above" style={{ left: cx, top: Math.max(1, barTop - 11) }}>{bl.name}</span>}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  );
                })}
                <div className="lv-now" style={{ left: nowX, height: innerH }}>
                  <span className="lv-nowtag">{fmtClock(nowMin)}</span>
                </div>
              </div>
            </div>
            <div className="bl-note">Live view — the red line is now, held about a third in from the left. Full screen fits all batches at once; scroll to look around; “Jump to now” re-centers. Read-only.</div>
          </div>
        );
      })()}

      {/* ---------- TAB 6: BAKE ---------- */}
      {tab === "bake" && (modules.bake || modules.orders) && (
        <div data-k="baketab">
          <div className="bl-panel ord-panel">
            <h3>Bake schedule</h3>
            <div className="ord-set">
              <div className="bl-field ord-t"><label>Final bake out by</label><input data-f="bakeOutBy" type="time" value={bakeOutBy} onChange={(e) => setBakeOutBy(e.target.value || "07:00")} /></div>
              <p className="ord-note ord-oven" data-k="orderoven">{oven ? <React.Fragment>{oven.name}: {oven.boule || "–"} per load · {oven.preheatMin ?? 45} min preheat · {oven.recoverMin ?? 7} min recovery. Change the oven on Plan, the times on Equipment.</React.Fragment> : <React.Fragment>No oven picked on Plan, so loads use {params.ovenCap || 1} loaves, {params.preheatMin ?? 45} min preheat and {params.recoverMin ?? 7} min recovery.</React.Fragment>}</p>
            </div>
            {(() => {
              const used = Array.from(new Set(orders.filter((o) => (+o.qty || 0) > 0).map((o) => o.bread))), rows = [];
              slots.forEach((sl, i) => { if (used.indexOf(slotKeyOf(sl, i)) === -1 || !types[i]) return; const core = sl.coreRecipeId ? coreRecipes.find((x) => x.id === sl.coreRecipeId) : null; const t = types[i]; const same = !core || (+core.bakeTemp || 245) === (+t.bakeTemp || 245) && (+core.bakeMin || 45) === (+t.bakeMin || 45) && (+core.steamMin || 0) === (+t.steamMin || 0); rows.push({ i, t, core, same }); });
              if (!rows.length) return null;
              return (
                <div className="ord-bakes" data-k="bakesettings">
                  {rows.map((r) => (
                    <div className={"ord-bk" + (r.same ? "" : " diff")} key={r.i} data-k="bakesetting">
                      <span><b>{r.t.name}</b> bakes {r.t.bakeMin ?? 45} min at {showTemp(r.t.bakeTemp ?? 245)}</span>
                      {!r.same && <span className="ord-bkd">Library recipe: {r.core.bakeMin ?? 45} min at {showTemp(r.core.bakeTemp ?? 245)}. <button data-f={"useLibBake-" + r.i} onClick={() => patchSlot(r.i, (sl) => ({ ...sl, draft: { ...sl.draft, bakeTemp: r.core.bakeTemp, bakeMin: r.core.bakeMin, steamMin: r.core.steamMin } }))}>Use library settings</button></span>}
                    </div>
                  ))}
                </div>);
            })()}
            {orderSched.days.length === 0 ? <p className="ord-note" data-k="nobake">Enter orders with a bread and a quantity to see the bake schedule.</p> : (
              <React.Fragment>
                {orderSched.days.map((d) => <BakeChart key={d.day || "x"} d={d} types={types} fmtTemp={showTemp} ovenName={oven ? oven.name : ""} overflowName={ovf ? ovf.name : ""} overflowN={overflowCap(ovf)} done={bakeDone} onToggle={toggleBake} />)}
                <button className="bl-sheet-done ord-print" data-f="orderPrint" onClick={() => setOrderSheetOpen(true)}>Print bake schedule</button>
              </React.Fragment>
            )}
          </div>
          {modules.bake && (
        <div className="bl-panel">
            <h3>Bake — set dates on each recipe card in Plan</h3>
            <div className="bl-cond">
              {oven
                ? <div className="bl-field2 eq-ro"><label>Loaves per load</label><div className="eq-roval" data-k="ovensum">{oven.name}: {oven.boule || "–"} boules/ovals · {oven.pullman1 || "–"} 1 lb Pullmans · {oven.pullman2 || "–"} 2 lb Pullmans <span>(change the oven on the Plan tab)</span></div></div>
                : <div className="bl-field2"><label>Loaves per load</label><input type="number" min="1" value={params.ovenCap ?? 2} onChange={(e) => setP("ovenCap", e.target.value)} /></div>}
              {oven
                ? <div className="bl-field2 eq-ro"><label>Preheat · recovery</label><div className="eq-roval" data-k="ovenheat">{oven.preheatMin ?? 45} min preheat · {oven.recoverMin ?? 7} min recovery <span>(set on the Equipment tab)</span></div></div>
                : <React.Fragment>
                  <div className="bl-field2"><label>Preheat (min)</label><input type="number" min="0" value={params.preheatMin ?? 45} onChange={(e) => setP("preheatMin", e.target.value)} /></div>
                  <div className="bl-field2"><label>Recover between (min)</label><input type="number" min="0" value={params.recoverMin ?? 7} onChange={(e) => setP("recoverMin", e.target.value)} /></div>
                </React.Fragment>}
              {bakePlan.notes.length > 0 && <div className="eq-warn eq-bakenote" data-k="ovennotes">{bakePlan.notes.join(" ")}</div>}
            </div>
            {types.map((t, ti) => (plan.summaries[ti] && plan.summaries[ti].loaves > 0 ? (
              <div className="bl-levparams" key={ti}>
                <span className="nm">{t.name} <em className="bl-ordbadge">bake #{t.bakeOrder || ti + 1}</em></span>
                <div className="bl-field2"><label>Bake temp (°{tempUnit})</label><input type="number" value={Math.round(cToU(t.bakeTemp ?? 245))} onChange={(e) => setDraft(ti, { bakeTemp: uToC(Number(e.target.value) || 0) })} /></div>
                <div className="bl-field2"><label>Bake time (min)</label><input type="number" min="1" value={t.bakeMin ?? 45} onChange={(e) => setDraft(ti, { bakeMin: Math.max(1, Number(e.target.value) || 0) })} /></div>
                <div className="bl-field2"><label>Steam (min)</label><input type="number" min="0" value={t.steamMin ?? 20} onChange={(e) => setDraft(ti, { steamMin: Math.max(0, Number(e.target.value) || 0) })} /></div>
              </div>
            ) : null))}
  
            {bakePlan.pool.length > 0 && (
              <div className="bl-pool">
                <div className="bl-pool-hd">Shaped pool — loaves across all bake dates</div>
                {bakePlan.pool.map((p) => (
                  <div className={"bl-pool-row" + (p.remaining < 0 ? " over" : "")} key={p.ti}>
                    <span className="pr-nm">{p.name}</span>
                    <span className="pr-fig">{p.allocated} / {p.shaped} scheduled</span>
                    <span className={"pr-rem" + (p.remaining < 0 ? " over" : p.remaining === 0 ? " done" : "")}>{p.remaining < 0 ? `${-p.remaining} over` : p.remaining === 0 ? "all placed" : `${p.remaining} unplaced`}</span>
                  </div>
                ))}
              </div>
            )}
  
            {bakePlan.dateSchedules.length === 0 ? (
              <div className="bl-emptytab">Add bake sessions to your recipe cards in Plan to build an oven schedule.</div>
            ) : (
              <div className="bl-date-schedules">
                {bakePlan.dateSchedules.map((ds) => {
                  const bs = parseTime(bakeDateTimes[ds.date] || "08:00");
                  return (
                    <div className="bl-datesect" key={ds.date}>
                      <div className="bl-datesect-hd">
                        <span className="ds-date">{ds.date}</span>
                        <div className="ss-start"><label>Oven on</label><input type="time" value={bakeDateTimes[ds.date] || "08:00"} onChange={(e) => setOvenTime(ds.date, e.target.value)} /></div>
                      </div>
                      {ds.loadCount === 0 && !(ds.overflow && ds.overflow.length) ? <div className="bl-sessempty">No loaves for this date.</div> : (<>
                        {ds.loadCount > 0 && <div className="bl-preheat">Oven on <b>{fmtClock(bs)}</b> · preheat {bakePlan.preheat} min → first load <b>{fmtClock(bs + ds.firstIn)}</b> · last out <b>{fmtClock(bs + ds.lastOut)}</b> · {fmtDur(ds.lastOut)} running · {ds.loadCount} {ds.loadCount === 1 ? "load" : "loads"} / {ds.totalLoaves} loaves</div>}
                        {ds.items && ds.items.length > 0 && (
                          <div className="bl-profiles">
                            <span className="bl-prof-lbl">bake profiles:</span>
                            {ds.items.map((it, k) => (
                              <span key={k} className="bl-prof">{it.name} ({it.loaves}) · {showTemp(it.temp)} · {it.bakeMin}m · {it.steamMin}m steam</span>
                            ))}
                          </div>
                        )}
                        <div className="bl-loads">
                          {ds.sched.map((ld, idx) => (
                            <React.Fragment key={idx}>
                              {idx > 0 && bakePlan.recover > 0 && <div className="bl-recover">↻ recover {bakePlan.recover} min</div>}
                              <div className={"bl-load" + (bakeDone[ds.date + "|m" + ld.i] ? " lo-done" : "")}>
                                <div className="lo-no">{ld.i + 1}</div>
                                <button type="button" className={"ob-ck lo-ck" + (bakeDone[ds.date + "|m" + ld.i] ? " on" : "")} role="checkbox" aria-checked={!!bakeDone[ds.date + "|m" + ld.i]} aria-label={"Bake " + (ld.i + 1) + " done"} data-f="bakeDone" onClick={() => toggleBake(ds.date + "|m" + ld.i)}>{bakeDone[ds.date + "|m" + ld.i] ? "✓" : ""}</button>
                                <div className="lo-body">
                                  <div className="lo-hd"><span className="lo-nm">{ld.label}</span><span className="lo-n">{ld.n} {ld.n === 1 ? "loaf" : "loaves"}{oven ? " · " + Math.round(ld.fill * 100) + "% full" : ""}</span><span className="lo-temp">{showTemp(ld.temp)}</span></div>
                                  <div className="lo-bar">
                                    {ld.steamMin > 0 && <div className="seg steam" style={{ flexGrow: ld.steamMin }} title="steam" />}
                                    {ld.bakeMin - ld.steamMin > 0 && <div className="seg vent" style={{ flexGrow: ld.bakeMin - ld.steamMin }} title="dry (steam released)" />}
                                  </div>
                                  <div className="lo-times">
                                    <span>in <b>{fmtClock(bs + ld.startOff)}</b></span>
                                    {ld.steamMin > 0 && ld.steamMin < ld.bakeMin && <span className="vent">release {fmtClock(bs + ld.ventOff)}</span>}
                                    <span>out <b>{fmtClock(bs + ld.endOff)}</b></span>
                                  </div>
                                </div>
                              </div>
                            </React.Fragment>
                          ))}
                        </div>
                        {ovf && !(ds.overflow && ds.overflow.length) && <p className="ord-note" data-k="ovfnone">Overflow oven: {ovf.name}{overflowCap(ovf) > 0 ? " takes loads of " + overflowCap(ovf) + " or fewer. None of this day's loads are that small, so nothing moved." : " has no boule number set on the Equipment tab."}</p>}
                        {ds.overflow && ds.overflow.length > 0 && (
                          <div className="bl-ovf" data-k="ovfloads">
                            <p className="eb bl-eb-sec">{(ovf ? ovf.name : "Overflow oven").toUpperCase()} · YOUR TIMING</p>
                            {ds.overflow.map((ld) => (
                              <div className={"bl-load" + (bakeDone[ds.date + "|o" + ld.i] ? " lo-done" : "")} key={"o" + ld.i} data-k="ovfload">
                                <div className="lo-no">D{ld.i + 1}</div>
                                <button type="button" className={"ob-ck lo-ck" + (bakeDone[ds.date + "|o" + ld.i] ? " on" : "")} role="checkbox" aria-checked={!!bakeDone[ds.date + "|o" + ld.i]} aria-label={"Overflow load " + (ld.i + 1) + " done"} data-f="bakeDone" onClick={() => toggleBake(ds.date + "|o" + ld.i)}>{bakeDone[ds.date + "|o" + ld.i] ? "✓" : ""}</button>
                                <div className="lo-body">
                                  <div className="lo-hd"><span className="lo-nm">{ld.label}</span><span className="lo-n">{ld.n} {ld.n === 1 ? "loaf" : "loaves"}</span><span className="lo-temp">{showTemp(ld.temp)}</span></div>
                                  <div className="lo-times"><span>{ld.bakeMin} min{ld.steamMin > 0 && ld.steamMin < ld.bakeMin ? " · lid on " + ld.steamMin + " min" : ""}</span></div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {(() => {
                          const isToday = ds.date === todayISO();
                          const bakeSpan = Math.max(ds.lastOut, 60);
                          const nowOff = nowMin - bs;
                          const nowX = LIVE_LABEL + Math.min(Math.max(nowOff, 0), bakeSpan) * LIVE_PX;
                          const ticks = []; for (let tk = 0; tk <= bakeSpan + 30; tk += 30) ticks.push(tk);
                          const rows = [];
                          if (bakePlan.preheat > 0) rows.push({ tag: "Oven", sub: "preheat", blocks: [{ startOff: 0, min: bakePlan.preheat, name: "preheat", type: "pre" }] });
                          ds.sched.forEach((ld) => {
                            const blocks = [{ startOff: ld.startOff, min: Math.max(1, ld.ventOff - ld.startOff), name: "steam", type: "steam" }];
                            if (ld.endOff > ld.ventOff) blocks.push({ startOff: ld.ventOff, min: ld.endOff - ld.ventOff, name: "dry", type: "dry" });
                            rows.push({ tag: "#" + (ld.i + 1), sub: ld.label + " · " + ld.n + "×", blocks });
                          });
                          const rowH = LIVE_ROW, barH = 24, barTop = (rowH - barH) / 2;
                          const innerH = LIVE_AXIS + rows.length * rowH;
                          return (
                            <div className="bl-bakegantt-wrap">
                              <div className="lv-wrap bake" ref={(el) => { bakeRefs.current[ds.date] = el; }}>
                                <div className="lv-inner" style={{ width: LIVE_LABEL + bakeSpan * LIVE_PX + 24, height: innerH }}>
                                  <div className="lv-axis">
                                    {ticks.map((tk) => <div className="lv-tick" key={tk} style={{ left: LIVE_LABEL + tk * LIVE_PX }}>{fmtClock(bs + tk)}</div>)}
                                  </div>
                                  {rows.map((row, ri) => (
                                    <div className="lv-row" key={ri} style={{ height: rowH }}>
                                      <div className="lv-label"><span className="b">{row.tag}</span><span className="s">{row.sub}</span></div>
                                      {row.blocks.map((bl, i) => {
                                        const w = bl.min * LIVE_PX;
                                        const cx = LIVE_LABEL + (bl.startOff + bl.min / 2) * LIVE_PX;
                                        const inside = w >= bl.name.length * 5.2 + 10;
                                        return (
                                          <React.Fragment key={i}>
                                            <div className={"lv-bar " + bl.type} style={{ left: LIVE_LABEL + bl.startOff * LIVE_PX, width: Math.max(w, 2), top: barTop, height: barH }}>
                                              {inside && <span className="lv-lab in">{bl.name}</span>}
                                            </div>
                                            {!inside && <span className="lv-lab above" style={{ left: cx, top: Math.max(1, barTop - 11) }}>{bl.name}</span>}
                                          </React.Fragment>
                                        );
                                      })}
                                    </div>
                                  ))}
                                  {isToday && (
                                    <div className="lv-now" style={{ left: nowX, height: innerH }}>
                                      <span className="lv-nowtag">{fmtClock(nowMin)}</span>
                                    </div>
                                  )}
                                </div>
                              </div>
                              <div className="bl-bakegantt-foot">
                                {isToday ? <button className="bl-anchor ghost" onClick={() => centerBake(ds.date, bs)}>Jump to now</button> : <span className="bg-foot-note">Scheduled for {ds.date}</span>}
                                <div className="bgleg"><span className="bgk pre">preheat</span><span className="bgk steam">steam</span><span className="bgk dry">dry</span></div>
                              </div>
                            </div>
                          );
                        })()}
                      </>)}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="bl-note">Bake sessions are set on each recipe card in <b>Plan</b>: a date per session, loaves split across them (first session is the remainder). The Bake tab groups everything by date — if two recipes share a date, their loads are sequenced together on one oven that day. Oven-on time is set here per date. Loads pool recipes that bake identically (same temp, time, and steam) and fill up to your loaves-per-load capacity; recipes with different bake settings stay in separate loads.</div>
          </div>
          )}
        </div>
      )}

      {/* ---------- TAB 7: FOOD SAFETY ---------- */}
      {/* the timers stay mounted for the whole run so the clock and alarm keep going on other tabs; a finished timer pops up over whatever tab you are on. Leaving the run stops them. */}
      {modules.timers && <TimerTab batches={plan.list} types={types} params={params} dayId={currentDayId} stayAwake={stayAwake} setStayAwake={setStayAwake} wakeMode={wakeMode} active={tab === "timers"} onOpen={() => goTab("timers")} />}
      {tab === "costs" && modules.costs && (
        <CostsTab res={costLock ? costLock.result : runCosts} locked={!!costLock} lockedAt={costLock ? costLock.at : 0}
          hours={costLock ? costLock.result.inputs.rentalHours : rentalHours} setHours={setRentalHours}
          rate={costLock ? costLock.result.inputs.rate : rentalRate} setRate={setRentalRate} defaultRate={costSettings.rentalRate}
          setSold={(ti, v) => setSoldLoaves((m) => ({ ...m, [ti]: v }))} setPrice={(ti, v) => setDraft(ti, { price: v })}
          onLock={lockCosts} onUnlock={unlockCosts} deduction={deduction} onDeduct={deductRun} onUndo={undoDeduction}
          onOpenPantry={goPantry} pantryCount={pantry.length} />
      )}
      {hover && !drag && (
        <div className="bl-tip" style={{ left: hover.x, top: hover.y }}>
          <div className="b">Batch {hover.batch + 1}{hover.type ? ` · ${hover.type}` : ""}</div>
          <div className="n">{hover.name}</div>
          <div className="d">{fmtDur(hover.min)} · {fmtClock(startMin + hover.s)}–{fmtClock(startMin + hover.e)}</div>
          {hover.hit && <div className="x">⚠ collision</div>}
        </div>
      )}
      </>)}

      {delTarget && (
        <div className="bl-modal-overlay" onClick={() => setDelTarget(null)}>
          <div className="bl-modal bl-confirm" onClick={(e) => e.stopPropagation()}>
            <h3>{delTarget.kind === "bulk" ? "Delete " + delTarget.ids.length + " recipe" + (delTarget.ids.length === 1 ? "" : "s") + "?" : delTarget.kind === "day" ? "Delete run?" : "Delete recipe?"}</h3>
            {delTarget.kind === "bulk" ? (() => { const nm = delTarget.ids.map((id) => { const r = coreRecipes.find((x) => x.id === id) || remixes.find((x) => x.id === id); return r ? (r.name || "Untitled") : null; }).filter(Boolean); const inRun = delTarget.ids.filter((id) => openRunRecipeIds.has(id)).length; return (<>
              <ul className="rc-delist" data-k="dellist">{nm.slice(0, 8).map((n, i) => <li key={i}>{n}</li>)}{nm.length > 8 && <li>…and {nm.length - 8} more</li>}</ul>
              <p>These will be permanently removed. This can’t be undone.{inRun ? " " + inRun + " of them " + (inRun === 1 ? "is" : "are") + " in the open run; the run keeps its own copy." : ""}</p></>); })() : <p>“<b>{delTarget.name || "Untitled"}</b>” will be permanently removed. This can’t be undone.</p>}
            <div className="bl-confirm-acts">
              <button className="bl-confirm-cancel" onClick={() => setDelTarget(null)}>Cancel</button>
              <button className="bl-confirm-del" onClick={() => { if (delTarget.kind === "bulk") deleteBulk(delTarget.ids); else if (delTarget.kind === "day") delDay(delTarget.id); else if (delTarget.kind === "remix") deleteRemix(delTarget.id); else deleteCoreRecipe(delTarget.id); setDelTarget(null); }}>Delete</button>
            </div>
          </div>
        </div>
      )}
      {revertTarget && (() => {
        const cur = coreRecipes.find((x) => x.id === revertTarget.id); if (!cur || !cur.prev) return null;
        return (
          <div className="bl-modal-overlay" data-k="revertmodal" onClick={() => setRevertTarget(null)}>
            <div className="bl-modal bl-confirm" role="dialog" aria-modal="true" aria-label="Revert recipe" onClick={(e) => e.stopPropagation()}>
              <h3>Revert recipe?</h3>
              <p>“<b>{cur.name || "Untitled"}</b>” goes back to how it was before your last save{cur.prevAt ? <> (the version from {fmtStamp(cur.prevAt)})</> : ""}. The version saved {fmtStamp(cur.updatedAt)} is replaced.</p>
              <p className="bl-confirm-warn"><b>This can’t be undone.</b> Once you revert, the current version is gone for good and there is no older version to go back to. Your bake notes are kept. If the run you have open is still using the current version, it switches back too.</p>
              <div className="bl-confirm-acts">
                <button className="bl-confirm-cancel" data-f="revert-cancel" onClick={() => setRevertTarget(null)}>Cancel</button>
                <button className="bl-confirm-del" data-f="revert-confirm" onClick={() => { revertCoreRecipe(cur.id); setRevertTarget(null); }}>Revert</button>
              </div>
            </div>
          </div>
        );
      })()}

    {aboutOpen && <AboutSheet build={BUILD_ID} stats={{ recipes: coreRecipes.length, runs: days.length, open: days.filter((d) => !d.complete).length, customers: customers.length, unit: tempUnit, ai: aiOn }} onClose={() => setAboutOpen(false)} />}
    <nav className="bl-dnav" data-k="destnav" aria-label="Main">
      <div className="dn-brand"><button type="button" className="dn-logo-btn" data-f="logo" aria-label="About BakeLab" onClick={() => setAboutOpen(true)}><img className="dn-logo-w" src={LOGO_WORD} alt="BakeLab" width="150" height="44" /><img className="dn-logo-b" src={LOGO_BTN} alt="BakeLab" width="44" height="44" /></button></div>
      {[["today", "Today"], ["plan", "Plan"], ["shop", "Shop"], ["library", "Library"]].map(([k, l]) => (
        <button key={k} className={"dn" + (dest === k ? " on" : "")} data-f={"dest-" + k} data-tip={l} aria-label={l} aria-current={dest === k ? "page" : undefined} onClick={() => railGo(k)}>{DEST_ICONS[k]}<span className="dn-l">{l}</span>{k === "today" && remDue.length > 0 && <i className="rm-badge rail" data-k="railbadge" aria-label={remDue.length + " reminders due"}>{remDue.length}</i>}</button>
      ))}
      <div className="dn-spacer" />
      <button className="dn-pref dn-theme" data-f="theme-toggle" data-tip={isDark ? "Light mode" : "Dark mode"} aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"} aria-pressed={isDark} onClick={toggleTheme}>{isDark ? SUN_ICON : MOON_ICON}<span className="dn-l">{isDark ? "Light mode" : "Dark mode"}</span></button>
      <button className={"dn-pref dn-prefs" + (view === "home" && homeTab === "prefs" ? " on" : "")} data-f="dest-prefs" data-tip="Preferences" aria-label="Preferences" onClick={() => railGo("prefs")}>{GEAR_ICON}<span className="dn-l">Preferences</span><span className="dn-s">Prefs</span></button>
      <button className="dn-pref dn-collapse" data-f="nav-collapse" data-tip={navCollapsed ? "Expand menu" : "Collapse menu"} aria-label={navCollapsed ? "Expand menu" : "Collapse menu"} aria-pressed={navCollapsed} onClick={toggleNav}>
        <svg width="24" height="24" viewBox="-1 -1 26 26" fill="none" stroke="currentColor" strokeWidth="2.17" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /><path d={navCollapsed ? "M14 9l3 3-3 3" : "M17 9l-3 3 3 3"} /></svg><span className="dn-l">Collapse</span>
      </button>
    </nav>
    </div>

    {aiOn && helpOpen !== null && plan.list[helpOpen] && (() => {
      const i = helpOpen, b = plan.list[i], t = types[b.ti], key = helpKey(plan, i);
      const bd = (levainPlan.builds || []).find((x) => x.items.some((it) => it.gi === i));
      const lev = bd ? { feedAt: fmtClock(startMin + levainPlan.feedOff), peakBy: fmtClock(startMin + bd.peakOff), buildTime: fmtDur(Math.round(bd.retarded ? bd.baseAdjMin : bd.desired)), levainTemp: showTemp(bd.Tlev), buildWaterTemp: showTemp(bd.Twater), coldRetard: !!bd.retarded, buildSharedBy: bd.name, seedGrams: Math.round(bd.seedL), flourGrams: Math.round(bd.flourL), waterGrams: Math.round(bd.waterL), sugarGrams: Math.round(bd.sugarL || 0), totalLevainGrams: Math.round(bd.M + (bd.sugarL || 0)) } : null;
      const ctx = mixHelpContext({ b, i, total: plan.list.length, t, params, groupOf, showTemp, waterTemp: mixWaterTemp, startMin, base: schedule[i] ? schedule[i].base : 0, nowClock: fmtClock(nowMin), runName: dayName, runDate: dayDate, tempUnit, starterName: starter.name, ambientTemp, starterTemp, lev, done: doneBatches.includes(i), active: activeBatch === i });
      return <MixHelpPanel key={key} title={"B" + (i + 1) + " · " + t.name} ctx={ctx} messages={helpChats[key] || []} onMessages={(ms) => setHelpChats((h) => ({ ...h, [key]: ms.slice(-HELP_MAX_MSGS) }))} onClose={() => setHelpOpen(null)} />;
    })()}
    {ordFetch.prev && (() => {
      const pv = ordFetch.prev, breadsNow = slots.map((sl, i) => ({ key: slotKeyOf(sl, i), name: (types[i] && types[i].name) || "Bread" }));
      const use = pv.parsed.lines.filter((l) => pv.map[l.label]), skipped = pv.parsed.lines.length - use.length, tot = use.reduce((a, l) => a + l.qty, 0);
      const setMap = (lab, k) => setOrdFetch((c) => ({ ...c, prev: { ...c.prev, map: { ...c.prev.map, [lab]: k } } }));
      const setStore = (st, patch) => setOrdFetch((c) => ({ ...c, prev: { ...c.prev, stores: { ...c.prev.stores, [st]: { ...c.prev.stores[st], ...patch } } } }));
      const prior = orders.filter((o) => o.src === "sheet").length;
      return (
        <div className="bl-modal-overlay ord-prev" data-k="orderpreview" role="dialog" aria-label="Orders from the sheet">
          <div className="bl-modal bl-confirm ord-prevcard">
            <h3>Orders from the sheet</h3>
            <p className="ord-note">{pv.parsed.lines.length} lines · {pv.parsed.lines.reduce((a, l) => a + l.qty, 0)} loaves. Nothing changes until you press Import.</p>
            <p className="eb bl-eb-sec">WHICH BREAD IS WHICH</p>
            {pv.parsed.labels.map((lab) => (
              <div className="ord-map" key={lab} data-k="ordmap"><span>{lab}</span><select data-f={"ordMap-" + lab} value={pv.map[lab] || ""} onChange={(e) => setMap(lab, e.target.value)}><option value="">Skip this one</option>{breadsNow.map((b) => <option key={b.key} value={b.key}>{b.name}</option>)}</select></div>
            ))}
            <p className="eb bl-eb-sec">CUSTOMERS AND DELIVERY TIMES</p>
            {pv.parsed.stores.map((st) => { const days = Array.from(new Set(pv.parsed.lines.filter((l) => l.store === st).map((l) => l.day))); return (
              <div className="ord-store" key={st} data-k="ordstore">
                <div className="bl-field"><label>{st}</label><input data-f={"ordStoreName-" + st} value={pv.stores[st].name} onChange={(e) => setStore(st, { name: e.target.value })} aria-label={"Name to use for " + st} /></div>
                {days.map((d) => <div className="bl-field" key={d}><label>{d} {fmtShortDay(dateForDay(d, dayDate))} delivery</label><input data-f={"ordStoreTime-" + st + "-" + d} type="time" value={pv.stores[st].times[d] || ""} onChange={(e) => setStore(st, { times: { ...pv.stores[st].times, [d]: e.target.value } })} /></div>)}
              </div>); })}
            <p className="ord-note" data-k="ordsummary">{tot} loaves in {use.length} order lines will be imported{skipped ? ", " + skipped + " skipped" : ""}. {prior ? "This replaces the " + prior + " line" + (prior === 1 ? "" : "s") + " from the last fetch; orders you typed yourself stay." : "Orders you typed yourself stay."}</p>
            <div className="bl-confirm-acts">
              <button className="bl-confirm-cancel" data-f="ordPrevCancel" onClick={() => setOrdFetch({ busy: false, err: "", prev: null })}>Cancel</button>
              <button className="bl-confirm-del ord-import" data-f="ordImport" disabled={!use.length} onClick={importOrderSheet}>Import orders</button>
            </div>
          </div>
        </div>
      );
    })()}
    {orderSheetOpen && (
      <div className="label-print-overlay" data-k="bakesheet">
        <div className="label-print-ui">
          <div className="lpu-title">Bake schedule<small>Letter, landscape · {orderSched.days.length} page{orderSched.days.length === 1 ? "" : "s"}</small></div>
          <div className="lpu-spacer" />
          <button className="lpu-print" data-f="bakeSheetPrint" onClick={() => window.print()}>Print / Save PDF</button>
          <button className="lpu-close" data-f="bakeSheetClose" onClick={() => setOrderSheetOpen(false)} aria-label="Close">×</button>
        </div>
        <div className="label-stage"><div className="label-sheets">
          {orderSched.days.map((d) => (
            <div className="label-sheet ob-page" key={d.day || "x"} style={{ width: "11in", minHeight: "8.5in", boxSizing: "border-box", padding: "0.6in" }}>
              <BakeChart d={d} types={types} fmtTemp={showTemp} ovenName={oven ? oven.name : ""} overflowName={ovf ? ovf.name : ""} overflowN={overflowCap(ovf)} done={bakeDone} onToggle={toggleBake} />
            </div>
          ))}
        </div></div>
      </div>
    )}
    {mixSheetOpen && (() => {
      const total = (plan.list || []).length;
      const all = (plan.list || []).map((b, i) => mixSheetData({ b, i, total, t: types[b.ti], params, groupOf, showTemp, waterTemp: mixWaterTemp, mixDay: dayDate }));
      const shown = all.filter((L, i) => mixSheetOff.indexOf(i) === -1);
      const two = msPer === 2, PG = two ? MS_PAGE2 : MS_PAGE;
      const fy = (PG.h - MS_FORM.h) / 2;
      const fxs = two ? [(PG.w - (2 * MS_FORM.w + MS_PAGE2.gap)) / 2, (PG.w - (2 * MS_FORM.w + MS_PAGE2.gap)) / 2 + MS_FORM.w + MS_PAGE2.gap] : [(PG.w - MS_FORM.w) / 2];
      const pages = []; for (let k = 0; k < shown.length; k += fxs.length) pages.push(shown.slice(k, k + fxs.length));
      return (
        <div className="label-print-overlay" data-k="mixsheets">
          <div className="label-print-ui">
            <div className="lpu-title">Mix sheets<small>4&quot;×6.5&quot; portrait · {shown.length} sheet{shown.length === 1 ? "" : "s"} · {two ? "two per page, landscape" : "one per page"}</small></div>
            <div className="ms-per" role="group" aria-label="Sheets per page" data-k="msper">
              <button className={!two ? "on" : ""} data-f="ms-per-1" aria-pressed={!two} onClick={() => chooseMsPer(1)}>1 per page</button>
              <button className={two ? "on" : ""} data-f="ms-per-2" aria-pressed={two} onClick={() => chooseMsPer(2)}>2 per page</button>
            </div>
            <div className="lpu-spacer" />
            <button className="lpu-print" data-f="mixSheetPrint" disabled={shown.length === 0} onClick={() => window.print()}>Print / Save PDF</button>
            <button className="lpu-close" onClick={() => setMixSheetOpen(false)} aria-label="Close">×</button>
          </div>
          <div className="label-print-hint">Set the print dialog to <b>100% scale</b>, <b>margins: None</b> on Letter paper{two ? " (the page prints landscape, two sheets across)" : ""}, and tick <b>Background graphics</b> so the dark badges print. Cut through the crop marks: each pair of matching ticks marks one edge of the 4&quot; × 6.5&quot; sheet.{two ? " The two sheets touch, so the middle is a single cut." : ""}</div>
          <div className="label-copies">
            <span className="lcp-hd">Print</span>
            {all.map((L, i) => (
              <label className="lcp-item" key={i}>
                <input type="checkbox" data-f={"ms-pick-" + i} checked={mixSheetOff.indexOf(i) === -1} onChange={() => setMixSheetOff((st) => st.indexOf(i) !== -1 ? st.filter((x) => x !== i) : [...st, i])} />
                <span>B{L.n}</span>
              </label>
            ))}
          </div>
          <div className="label-stage">
            <div className="label-sheets">
              {shown.length === 0 && <div className="label-print-hint">No sheets selected.</div>}
              {pages.map((grp, pi) => (
                <React.Fragment key={pi}>
                {grp.map((L) => (
                  <React.Fragment key={L.n}>
                  {L.warns.map((w, wi) => <div className="label-print-hint ms-warn" data-k="mswhen" key={wi}>B{L.n}: {w}</div>)}
                  {mixSheetOver[L.n] && <div className="label-print-hint ms-warn" data-k="mswarn">B{L.n}: more than fits on this sheet, even at the smallest type. The lowest rows may be cut off, so check the preview below. Trim or combine ingredients before printing.</div>}
                  </React.Fragment>
                ))}
                <div className="label-sheet ms-page" data-k="mspage" data-per={fxs.length} style={{ width: PG.w + "in", height: PG.h + "in", position: "relative" }}>
                  {grp.map((L, gi) => (
                    <React.Fragment key={L.n}>
                      {cropMarkRects(fxs[gi], fy, MS_FORM.w, MS_FORM.h, undefined, undefined, undefined, two && grp.length > 1 ? { dropLeft: gi === 1, dropRightH: gi === 0 } : {}).map((m, mi) => <div className="ms-crop" key={mi} style={{ left: m.left + "in", top: m.top + "in", width: m.width + "in", height: m.height + "in" }} />)}
                      <div data-k="msslot" style={{ position: "absolute", left: fxs[gi] + "in", top: fy + "in", width: MS_FORM.w + "in", height: MS_FORM.h + "in" }}>
                        <MixSheetForm L={L} tempUnit={tempUnit} onFit={onMixFit} />
                      </div>
                    </React.Fragment>
                  ))}
                </div>
                </React.Fragment>
              ))}
            </div>
          </div>
        </div>
      );
    })()}
    {labelOpen && (() => {
      const P = AVERY_6468;
      const data = (plan.list || []).map((b, i) => {
        const t = types[b.ti];
        return { n: i + 1, name: t.name, size: b.size, dough: b.dough, totalFlour: b.totalFlour, totalWater: b.totalWater, lines: benchLines(t, b).map((l) => ({ name: l.name, g: l.g })) };
      });
      const expanded = [];
      data.forEach((L, i) => { const c = Math.max(1, Math.min(10, Math.floor(+labelCopies[i] || 1))); for (let k = 0; k < c; k++) expanded.push(L); });
      const per = Math.max(1, P.cols * P.rows);
      const skip = labelSkip.filter((p) => p >= 0 && p < per);
      const sheets = [];
      let di = 0, sx = 0;
      while (true) {
        const cells = [];
        for (let p = 0; p < per; p++) {
          const blocked = sx === 0 && skip.indexOf(p) !== -1;
          cells.push((!blocked && di < expanded.length) ? expanded[di++] : null);
        }
        sheets.push(cells);
        sx++;
        if (di >= expanded.length) break;
      }
      const sheetStyle = { width: P.pageW + "in", height: P.pageH + "in", boxSizing: "border-box", paddingTop: `calc(${P.top}in + ${labelOffY}mm)`, paddingLeft: `calc(${P.left}in + ${labelOffX}mm)` };
      const gridStyle = { display: "grid", gridTemplateColumns: `repeat(${P.cols}, ${P.labelW}in)`, gridAutoRows: `${P.labelH}in`, columnGap: `${P.hGut}in`, rowGap: `${P.vGut}in` };
      return (
        <div className="label-print-overlay">
          <div className="label-print-ui">
            <div className="lpu-title">Bucket labels<small>Avery 6468 · 2&quot;×4&quot; · {expanded.length} label{expanded.length === 1 ? "" : "s"} · {sheets.length} sheet{sheets.length === 1 ? "" : "s"}</small></div>
            <label className="lpu-ctl sm">Nudge&nbsp;→<input type="number" step="0.5" value={labelOffX} onChange={(e) => setLabelOffX(+e.target.value || 0)} /><em>mm</em></label>
            <label className="lpu-ctl sm">Nudge&nbsp;↓<input type="number" step="0.5" value={labelOffY} onChange={(e) => setLabelOffY(+e.target.value || 0)} /><em>mm</em></label>
            <div className="lpu-spacer" />
            <button className="lpu-print" onClick={() => window.print()}>Print / Save PDF</button>
            <button className="lpu-close" onClick={() => setLabelOpen(false)} aria-label="Close">×</button>
          </div>
          <div className="label-print-hint">Set the print dialog to <b>100% scale</b> and <b>margins: None</b>. Run one test sheet on plain paper held against a label sheet; if it's off, nudge in mm above.</div>
          <div className="label-copies">
            <span className="lcp-hd">Copies</span>
            {data.map((L, i) => (
              <label className="lcp-item" key={i}>
                <span>B{L.n}</span>
                <input type="number" min="1" max="10" value={labelCopies[i] ?? 1} onChange={(e) => setLabelCopies((st) => ({ ...st, [i]: Math.max(1, Math.min(10, Number(e.target.value) || 1)) }))} />
              </label>
            ))}
            {Object.keys(labelCopies).some((k) => (+labelCopies[k] || 1) > 1) && <button className="lsm-reset" onClick={() => setLabelCopies({})}>×1 all</button>}
          </div>
          <div className="label-skipmap">
            <div className="lsm-hd">
              <span>Sheet 1 — untick any label already peeled off</span>
              {skip.length > 0 && <button className="lsm-reset" onClick={() => setLabelSkip([])}>All present</button>}
            </div>
            <div className="lsm-grid" style={{ gridTemplateColumns: "repeat(" + P.cols + ", 1fr)" }}>
              {Array.from({ length: per }, (_, p) => {
                const off = skip.indexOf(p) !== -1;
                return (
                  <label className={"lsm-cell" + (off ? " off" : "")} key={p}>
                    <input type="checkbox" checked={!off} onChange={() => setLabelSkip((st) => st.indexOf(p) !== -1 ? st.filter((x) => x !== p) : [...st, p])} />
                    <span>{p + 1}</span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="label-stage">
            <div className="label-sheets">
              {sheets.map((sheet, si) => (
                <div className="label-sheet" key={si} style={sheetStyle}>
                  <div style={gridStyle}>
                    {sheet.map((L, ci) => L === null ? <div className="label-cell" key={ci} /> : (
                      <div className="label-cell" key={ci}>
                        <div className="lc-left">
                          <span className="lc-n">B{L.n}</span>
                          <span className="lc-name">{L.name}</span>
                          <span className="lc-tot"><span>Flour <b>{fmtG(L.totalFlour)} g</b></span><span>Water <b>{fmtG(L.totalWater)} g</b></span></span>
                        </div>
                        <div className="lc-right">
                          <div className="lc-lines">
                            {L.lines.map((ln, j) => <div className="lc-line" key={j}><span className="lc-ing">{ln.name}</span><span className="lc-g">{fmtG(ln.g)} g</span></div>)}
                          </div>
                          <div className="lc-foot"><span className="pnum">{L.size}</span> loaves · <span className="pnum">{fmtG(L.dough)}</span> g dough</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    })()}
    </>
  );
}


class AppBoundary extends React.Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  componentDidCatch(err, info) { try { console.error("BakeLab crashed:", err, info && info.componentStack); } catch (e) {} }
  render() {
    const err = this.state.err;
    if (!err) return this.props.children;
    const msg = String((err && (err.stack || err.message)) || err).slice(0, 1800);
    const resetPos = () => { try { localStorage.removeItem(LASTLOC_KEY); } catch (e) {} location.reload(); };
    return (
      <div style={{ minHeight: "100vh", background: "#F5F0E6", color: "#1F1A15", padding: "32px 20px", fontFamily: "system-ui,sans-serif" }} data-k="crash">
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <h1 style={{ fontSize: 26, margin: "0 0 8px" }}>BakeLab hit a snag</h1>
          <p style={{ fontSize: 16, lineHeight: 1.5, margin: "0 0 16px" }}>Your recipes and runs are saved. Reloading usually fixes it. If it keeps happening, tap “Reset screen position” and send me the details below.</p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
            <button onClick={() => location.reload()} style={{ height: 52, padding: "0 22px", borderRadius: 14, border: "none", background: "#1F1A15", color: "#fff", font: "700 17px system-ui", cursor: "pointer" }}>Reload</button>
            <button onClick={resetPos} style={{ height: 52, padding: "0 22px", borderRadius: 14, border: "1.5px solid #1F1A15", background: "transparent", color: "#1F1A15", font: "700 17px system-ui", cursor: "pointer" }}>Reset screen position</button>
          </div>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 13, background: "#fff", border: "1px solid #DDD3C2", borderRadius: 12, padding: 14 }}>{"Build " + BUILD_ID + "\n" + msg}</pre>
        </div>
      </div>
    );
  }
}

export default function App() { return <AppBoundary><AppInner /></AppBoundary>; }
