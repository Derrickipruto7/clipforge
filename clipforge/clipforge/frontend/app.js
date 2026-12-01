/* ClipForge front-end — no build step, no dependencies. */
"use strict";

// ───────────────────────────── helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const uid = () => Math.random().toString(36).slice(2, 9);

function fmt(s) {
  if (!isFinite(s)) s = 0;
  const m = Math.floor(s / 60);
  const r = (s - m * 60).toFixed(1).padStart(4, "0");
  return `${m}:${r}`;
}
function fmtShort(s) {
  s = Math.round(s);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function toast(msg, isErr = false) {
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), isErr ? 6000 : 3000);
}
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : undefined,
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
  });
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) {
    let d = data && data.detail;
    if (Array.isArray(d)) d = d.map((x) => x.msg).join("; ");
    throw new Error(d || `Request failed (${res.status})`);
  }
  return data;
}
function setProgress(box, pct, msg) {
  box.hidden = false;
  $(".bar", box).style.width = clamp(pct, 0, 100) + "%";
  $(".progress-text", box).textContent = msg || Math.round(pct) + "%";
}
function pollJob(id, onTick) {
  return new Promise((resolve, reject) => {
    const t = setInterval(async () => {
      try {
        const j = await api("/api/jobs/" + id);
        onTick && onTick(j);
        if (j.status === "done") { clearInterval(t); resolve(j); }
        else if (j.status === "error") { clearInterval(t); reject(new Error(j.message)); }
      } catch (e) { clearInterval(t); reject(e); }
    }, 600);
  });
}

// ───────────────────────────── state
const AR = { "9:16": [9, 16], "1:1": [1, 1], "4:5": [4, 5], "16:9": [16, 9] };
const LOOK_CSS = {
  none: "", vivid: "saturate(1.4) contrast(1.1)", cinematic: "contrast(1.15) saturate(.9)",
  bw: "grayscale(1)", warm: "sepia(.25) saturate(1.2)",
};
const TEXT_STYLES = {
  bold: { size: 84, color: "#ffffff", bgOn: false },
  highlight: { size: 70, color: "#000000", bgOn: true, bg: "#ffe600", bgOpacity: 1 },
  box: { size: 60, color: "#ffffff", bgOn: true, bg: "#000000", bgOpacity: 0.6 },
  minimal: { size: 46, color: "#ffffff", bgOn: false },
};

const S = { media: null, e: null, sel: null, hist: [], fut: [], loop: false, thumbToken: 0 };
let lastKey = "", lastT = 0;

const defaultEdit = (dur) => ({
  start: 0, end: Math.min(dur, 60), aspect: "9:16", fit: "blur", pan: 0.5, speed: 1, volume: 1,
  fade: 0, look: "none", preset: "balanced", credit: "", texts: [],
});
const dur = () => (S.media && S.media.duration) || vid.duration || 0;
const outDur = () => (S.e.end - S.e.start) / S.e.speed;

const vid = $("#vid"), bgvid = $("#bgvid"), frame = $("#frame"), stage = $("#stage");
const track = $("#track");

// edit() = apply a change, coalescing rapid changes with the same key into one undo step
function edit(fn, key = "") {
  const now = Date.now();
  if (key !== lastKey || now - lastT > 700) {
    S.hist.push(JSON.stringify(S.e));
    if (S.hist.length > 100) S.hist.shift();
    S.fut = [];
  }
  lastKey = key; lastT = now;
  fn(S.e);
  render(); persist();
}
function undo() {
  if (!S.hist.length) return;
  S.fut.push(JSON.stringify(S.e));
  S.e = JSON.parse(S.hist.pop()); lastKey = "";
  if (!S.e.texts.find((t) => t.id === S.sel)) S.sel = null;
  render(); persist();
}
function redo() {
  if (!S.fut.length) return;
  S.hist.push(JSON.stringify(S.e));
  S.e = JSON.parse(S.fut.pop()); lastKey = "";
  render(); persist();
}
function persist() {
  if (!S.media) return;
  try { localStorage.setItem("clipforge:" + S.media.id, JSON.stringify(S.e)); } catch { /* ignore */ }
}

// ───────────────────────────── views
function show(view) {
  for (const v of ["import", "edit", "export"]) $("#view-" + v).hidden = v !== view;
  const order = ["import", "edit", "export"];
  $$("#steps li").forEach((li) => {
    const i = order.indexOf(li.dataset.step);
    li.classList.toggle("active", li.dataset.step === view);
    li.classList.toggle("done", i < order.indexOf(view));
  });
  $("#btn-new").hidden = view === "import";
  $("#btn-undo").hidden = $("#btn-redo").hidden = view !== "edit";
  if (view === "edit") requestAnimationFrame(() => { layoutFrame(); buildRuler(); render(); });
  if (view !== "edit") vid.pause();
}

// ───────────────────────────── import view
$$("#import-tabs .tab").forEach((b) =>
  b.addEventListener("click", () => {
    $$("#import-tabs .tab").forEach((x) => x.classList.toggle("active", x === b));
    $("#tab-link").hidden = b.dataset.tab !== "link";
    $("#tab-file").hidden = b.dataset.tab !== "file";
  })
);

const urlEl = $("#url"), rightsEl = $("#rights"), importBtn = $("#btn-import");
function updateImportBtn() { importBtn.disabled = !(urlEl.value.trim().startsWith("http") && rightsEl.checked); }
urlEl.addEventListener("input", updateImportBtn);
rightsEl.addEventListener("change", updateImportBtn);

let infoTimer = null;
urlEl.addEventListener("input", () => {
  clearTimeout(infoTimer);
  $("#info-card").hidden = true;
  const url = urlEl.value.trim();
  if (!url.startsWith("http")) return;
  infoTimer = setTimeout(async () => {
    try {
      const i = await api("/api/info", { method: "POST", body: { url } });
      $("#info-thumb").src = i.thumbnail || "";
      $("#info-title").textContent = i.title;
      $("#info-meta").textContent = [i.uploader, i.duration ? fmtShort(i.duration) : ""].filter(Boolean).join(" · ");
      const b = $("#info-license");
      const cc = /creative commons/i.test(i.license || "");
      b.hidden = false;
      b.className = "badge " + (cc ? "ok" : "warn");
      b.textContent = cc ? "Creative Commons — reuse allowed, credit the creator" : "Standard license — only continue if you have permission";
      $("#info-card").hidden = false;
    } catch (e) { /* the import step will surface real errors */ }
  }, 700);
});

importBtn.addEventListener("click", async () => {
  importBtn.disabled = true;
  const box = $("#import-progress");
  setProgress(box, 2, "Starting…");
  try {
    const { job_id } = await api("/api/import", {
      method: "POST",
      body: { url: urlEl.value.trim(), quality: $("#quality").value, confirm_rights: rightsEl.checked },
    });
    const job = await pollJob(job_id, (j) => setProgress(box, j.progress, j.message));
    box.hidden = true;
    openMedia(job.result);
  } catch (e) {
    box.hidden = true;
    toast(e.message, true);
  } finally { updateImportBtn(); }
});

function uploadFile(file) {
  return new Promise((resolve, reject) => {
    const box = $("#upload-progress");
    const fd = new FormData();
    fd.append("file", file);
    const x = new XMLHttpRequest();
    x.open("POST", "/api/upload");
    x.upload.onprogress = (ev) => ev.lengthComputable && setProgress(box, (ev.loaded / ev.total) * 100, `Uploading… ${Math.round((ev.loaded / ev.total) * 100)}%`);
    x.onload = () => {
      box.hidden = true;
      let j = null; try { j = JSON.parse(x.responseText); } catch { /* ignore */ }
      if (x.status < 300 && j) resolve(j);
      else reject(new Error((j && typeof j.detail === "string" && j.detail) || "Upload failed"));
    };
    x.onerror = () => { box.hidden = true; reject(new Error("Upload failed — is the server running?")); };
    setProgress(box, 0, "Uploading…");
    x.send(fd);
  });
}
async function handleFile(f) {
  if (!f) return;
  try { openMedia(await uploadFile(f)); } catch (e) { toast(e.message, true); }
}
const drop = $("#drop");
$("#file").addEventListener("change", (e) => handleFile(e.target.files[0]));
["dragenter", "dragover"].forEach((n) => drop.addEventListener(n, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((n) => drop.addEventListener(n, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => handleFile(e.dataTransfer.files[0]));

async function loadRecent() {
  try {
    const items = await api("/api/library");
    $("#recent").hidden = !items.length;
    const list = $("#recent-list");
    list.innerHTML = "";
    for (const m of items) {
      const b = document.createElement("button");
      b.className = "recent-item";
      b.innerHTML = `<b></b><span class="muted">${fmtShort(m.duration)}</span>`;
      $("b", b).textContent = m.title;
      b.addEventListener("click", () => openMedia(m));
      list.appendChild(b);
    }
  } catch { /* ignore */ }
}
(async function health() {
  try {
    const h = await api("/api/health");
    if (!h.ok) $("#health-note").textContent = "⚠ " + h.error;
  } catch { $("#health-note").textContent = "⚠ Can't reach the ClipForge server."; }
})();

// ───────────────────────────── open a project
function openMedia(meta) {
  S.media = meta;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem("clipforge:" + meta.id) || "null"); } catch { /* ignore */ }
  S.e = saved && saved.end <= meta.duration + 0.5 ? { ...defaultEdit(meta.duration), ...saved } : defaultEdit(meta.duration);
  if (!S.e.credit && meta.origin === "link" && meta.uploader) {
    S.e.credit = `Video: ${meta.uploader}` + (/creative commons/i.test(meta.license || "") ? " · CC BY" : "");
  }
  S.sel = null; S.hist = []; S.fut = []; lastKey = "";
  const src = `/media/${meta.id}/video`;
  vid.src = src; bgvid.src = src;
  vid.load(); bgvid.load();
  show("edit");
  vid.onloadedmetadata = () => { vid.currentTime = S.e.start; buildRuler(); render(); makeThumbs(src); };
}

// ───────────────────────────── layout
function layoutFrame() {
  if (!S.e) return;
  const [aw, ah] = AR[S.e.aspect];
  const sw = stage.clientWidth - 24, sh = stage.clientHeight - 24;
  if (sw <= 0 || sh <= 0) return;
  let w = Math.min(sw, (sh * aw) / ah);
  const h = (w * ah) / aw;
  frame.style.width = Math.round(w) + "px";
  frame.style.height = Math.round(h) + "px";
}
new ResizeObserver(() => { layoutFrame(); buildRuler(); renderOverlay(); }).observe(stage);

function buildRuler() {
  const d = dur(); const r = $("#ruler");
  r.innerHTML = "";
  if (!d || !track.clientWidth) return;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
  const maxTicks = Math.max(4, Math.floor(track.clientWidth / 70));
  const step = steps.find((s) => d / s <= maxTicks) || 3600;
  for (let t = 0; t <= d; t += step) {
    const s = document.createElement("span");
    s.style.left = (t / d) * 100 + "%";
    s.textContent = fmtShort(t);
    r.appendChild(s);
  }
}

async function makeThumbs(src) {
  const token = ++S.thumbToken;
  const box = $("#thumbs"); box.innerHTML = "";
  try {
    const v = document.createElement("video");
    v.muted = true; v.preload = "auto"; v.src = src;
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = rej; });
    const n = 12, c = document.createElement("canvas");
    c.width = 160; c.height = Math.round(160 * (v.videoHeight / v.videoWidth)) || 90;
    const ctx = c.getContext("2d");
    for (let i = 0; i < n; i++) {
      if (token !== S.thumbToken) return;
      v.currentTime = ((i + 0.5) / n) * dur();
      await new Promise((res) => { v.onseeked = res; });
      ctx.drawImage(v, 0, 0, c.width, c.height);
      const img = new Image();
      img.src = c.toDataURL("image/jpeg", 0.6);
      box.appendChild(img);
    }
  } catch { /* thumbnails are optional */ }
}

// ───────────────────────────── render
function bindSeg(sel, key, parse = (v) => v) {
  $(sel).addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-v]");
    if (b) edit((e) => { e[key] = parse(b.dataset.v); }, key);
  });
}
bindSeg("#aspect-chips", "aspect");
bindSeg("#fit-seg", "fit");
bindSeg("#looks", "look");
bindSeg("#speed-seg", "speed", parseFloat);
bindSeg("#preset-seg", "preset");

$("#pan").addEventListener("input", (e) => edit((s) => { s.pan = e.target.value / 100; }, "pan"));
$("#fade").addEventListener("input", (e) => edit((s) => { s.fade = e.target.value / 10; }, "fade"));
$("#volume").addEventListener("input", (e) => edit((s) => { s.volume = e.target.value / 100; }, "volume"));
$("#credit").addEventListener("input", (e) => edit((s) => { s.credit = e.target.value; }, "credit"));

function activeSet(sel, value) {
  $$(sel + " [data-v]").forEach((b) => b.classList.toggle("active", b.dataset.v === String(value)));
}
function setIfIdle(el, v) { if (document.activeElement !== el) el.value = v; }

function render() {
  if (!S.e || !S.media) return;
  const e = S.e, d = dur() || 1;

  activeSet("#aspect-chips", e.aspect); activeSet("#fit-seg", e.fit); activeSet("#looks", e.look);
  activeSet("#speed-seg", e.speed); activeSet("#preset-seg", e.preset);
  $("#pan-wrap").hidden = e.fit !== "fill";
  $("#pan-val").textContent = e.pan < 0.4 ? "left" : e.pan > 0.6 ? "right" : "center";
  setIfIdle($("#pan"), Math.round(e.pan * 100));
  setIfIdle($("#fade"), Math.round(e.fade * 10));
  $("#fade-val").textContent = e.fade ? e.fade.toFixed(1) + " s" : "Off";
  setIfIdle($("#volume"), Math.round(e.volume * 100));
  $("#volume-val").textContent = Math.round(e.volume * 100) + "%";
  setIfIdle($("#credit"), e.credit);

  frame.className = "frame fit-" + e.fit;
  layoutFrame();
  const filt = LOOK_CSS[e.look] || "";
  vid.style.filter = filt;
  bgvid.style.filter = `blur(22px) brightness(.8) ${filt}`;
  vid.style.objectPosition = e.fit === "fill" ? `${e.pan * 100}% 50%` : "50% 50%";
  vid.playbackRate = e.speed; bgvid.playbackRate = e.speed;
  vid.volume = clamp(e.volume, 0, 1);

  // timeline
  const sp = (e.start / d) * 100, ep = (e.end / d) * 100;
  $("#h-start").style.left = sp + "%"; $("#h-end").style.left = ep + "%";
  $("#sel").style.left = sp + "%"; $("#sel").style.width = ep - sp + "%";
  $("#dim-l").style.width = sp + "%"; $("#dim-r").style.width = 100 - ep + "%";
  renderLane();

  // right panel
  const len = outDur();
  $("#sum-len").textContent = fmtShort(len) + (len < 10 ? ` (${len.toFixed(1)}s)` : "");
  $("#sum-fmt").textContent = e.aspect;
  const lim = $("#limits"); lim.innerHTML = "";
  if (e.aspect === "9:16") {
    for (const [name, max] of [["Shorts", 180], ["Reels", 90], ["TikTok", 600]]) {
      const ok = len <= max;
      const b = document.createElement("span");
      b.className = "badge " + (ok ? "ok" : "warn");
      b.textContent = `${name} ${ok ? "✓" : "✕ over " + fmtShort(max)}`;
      lim.appendChild(b);
    }
  } else {
    lim.innerHTML = '<span class="badge">Tip: 9:16 is best for Shorts / Reels / TikTok</span>';
  }

  renderTextPanel();
  renderOverlay();
}

// ───────────────────────────── text overlays
const overlayEls = new Map(), laneEls = new Map();

function addText(style = "bold") {
  const id = uid();
  const base = { id, text: "Your text", start: 0, end: Math.min(4, outDur()), x: 0.5, y: 0.75, size: 84, color: "#ffffff", bgOn: false, bg: "#000000", bgOpacity: 0.55 };
  edit((e) => { e.texts.push({ ...base, ...TEXT_STYLES[style] }); }, "addtext" + id);
  S.sel = id;
  setTool("text"); render();
  const ta = $("#t-text"); ta.focus(); ta.select();
}
$("#add-text").addEventListener("click", () => addText());
$("#style-row").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-style]");
  if (!b) return;
  const t = selText();
  if (!t) return addText(b.dataset.style);
  edit(() => Object.assign(t, TEXT_STYLES[b.dataset.style]), "style" + t.id);
});
const selText = () => S.e && S.e.texts.find((t) => t.id === S.sel);

function bindTextField(id, apply, evt = "input") {
  $(id).addEventListener(evt, (ev) => {
    const t = selText();
    if (t) edit(() => apply(t, ev.target), id + t.id);
  });
}
bindTextField("#t-text", (t, el) => { t.text = el.value; });
bindTextField("#t-size", (t, el) => { t.size = +el.value; });
bindTextField("#t-color", (t, el) => { t.color = el.value; });
bindTextField("#t-bgon", (t, el) => { t.bgOn = el.checked; }, "change");
bindTextField("#t-bg", (t, el) => { t.bg = el.value; t.bgOn = true; });
bindTextField("#t-start", (t, el) => { t.start = clamp(+el.value || 0, 0, outDur()); if (t.end <= t.start) t.end = Math.min(outDur(), t.start + 0.5); }, "change");
bindTextField("#t-end", (t, el) => { t.end = clamp(+el.value || 0, t.start + 0.1, outDur() + 5); }, "change");
$("#t-delete").addEventListener("click", () => {
  const t = selText();
  if (t) { edit((e) => { e.texts = e.texts.filter((x) => x.id !== t.id); }, "del" + t.id); S.sel = null; render(); }
});

function renderTextPanel() {
  const list = $("#text-list"); list.innerHTML = "";
  for (const t of S.e.texts) {
    const li = document.createElement("li");
    li.textContent = t.text.split("\n")[0] || "(empty)";
    li.classList.toggle("sel", t.id === S.sel);
    li.addEventListener("click", () => { S.sel = t.id; render(); });
    list.appendChild(li);
  }
  const t = selText();
  $("#text-editor").hidden = !t;
  if (!t) return;
  setIfIdle($("#t-text"), t.text);
  setIfIdle($("#t-size"), t.size); $("#t-size-val").textContent = t.size;
  setIfIdle($("#t-color"), t.color);
  $("#t-bgon").checked = t.bgOn; setIfIdle($("#t-bg"), t.bg);
  setIfIdle($("#t-start"), t.start.toFixed(1)); setIfIdle($("#t-end"), t.end.toFixed(1));
}

function reconcile(map, container, items, create) {
  const ids = new Set(items.map((i) => i.id));
  for (const [id, el] of map) if (!ids.has(id)) { el.remove(); map.delete(id); }
  for (const it of items) {
    if (!map.has(it.id)) { const el = create(it); map.set(it.id, el); container.appendChild(el); }
  }
}

function renderOverlay() {
  if (!S.e || !S.media) return;
  const overlay = $("#overlay");
  const fw = frame.clientWidth, fh = frame.clientHeight;
  const unit = Math.min(fw, fh) / 1080;
  const tOut = clamp((vid.currentTime - S.e.start) / S.e.speed, 0, outDur());
  reconcile(overlayEls, overlay, S.e.texts, (t) => {
    const el = document.createElement("div");
    el.className = "t-item";
    el.addEventListener("pointerdown", (ev) => startTextDrag(ev, t.id, el));
    return el;
  });
  for (const t of S.e.texts) {
    const el = overlayEls.get(t.id);
    const active = tOut >= t.start && tOut <= t.end;
    const selected = t.id === S.sel;
    el.style.display = active || selected ? "block" : "none";
    el.style.opacity = active ? 1 : 0.45;
    el.classList.toggle("selected", selected);
    if (el.textContent !== t.text) el.textContent = t.text;
    const px = t.size * unit;
    el.style.fontSize = px + "px";
    el.style.color = t.color;
    el.style.left = t.x * 100 + "%"; el.style.top = t.y * 100 + "%";
    el.style.transform = `translate(${-t.x * 100}%, ${-t.y * 100}%)`;
    if (t.bgOn) {
      const r = parseInt(t.bg.slice(1, 3), 16), g = parseInt(t.bg.slice(3, 5), 16), b = parseInt(t.bg.slice(5, 7), 16);
      el.style.background = `rgba(${r},${g},${b},${t.bgOpacity})`;
      el.style.padding = Math.max(6, Math.floor(t.size / 4)) * unit + "px";
      el.style.textShadow = "none";
      el.style.boxSizing = "content-box";
    } else {
      const o = Math.max(2, t.size / 20) * unit;
      el.style.background = "none"; el.style.padding = "0";
      el.style.textShadow = `${-o}px ${-o}px 0 #000d, ${o}px ${-o}px 0 #000d, ${-o}px ${o}px 0 #000d, ${o}px ${o}px 0 #000d, 0 ${o}px 0 #000d, 0 ${-o}px 0 #000d`;
    }
  }
}

function startTextDrag(ev, id, el) {
  ev.preventDefault();
  S.sel = id; setTool("text"); render();
  el.setPointerCapture(ev.pointerId);
  const t = selText(); if (!t) return;
  const fw = frame.clientWidth, fh = frame.clientHeight;
  const tw = el.offsetWidth, th = el.offsetHeight;
  const sx = ev.clientX, sy = ev.clientY, x0 = t.x * (fw - tw), y0 = t.y * (fh - th);
  const move = (e) => {
    const nx = (fw - tw) > 1 ? clamp((x0 + e.clientX - sx) / (fw - tw), 0, 1) : 0.5;
    const ny = (fh - th) > 1 ? clamp((y0 + e.clientY - sy) / (fh - th), 0, 1) : 0.5;
    edit(() => { t.x = nx; t.y = ny; }, "drag" + id);
  };
  const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
  el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
}

// text bars on the timeline (positions are in source time: start + t*speed)
function renderLane() {
  const lane = $("#textlane"), d = dur() || 1, e = S.e;
  reconcile(laneEls, lane, e.texts, (t) => {
    const el = document.createElement("div");
    el.className = "tbar";
    el.innerHTML = '<i class="l"></i><span></span><i class="r"></i>';
    el.addEventListener("pointerdown", (ev) => startBarDrag(ev, t.id, el));
    return el;
  });
  for (const t of e.texts) {
    const el = laneEls.get(t.id);
    const a = e.start + t.start * e.speed, b = e.start + t.end * e.speed;
    el.style.left = (a / d) * 100 + "%";
    el.style.width = Math.max(0.8, ((b - a) / d) * 100) + "%";
    el.classList.toggle("selected", t.id === S.sel);
    $("span", el).textContent = t.text.split("\n")[0];
  }
}
function startBarDrag(ev, id, el) {
  ev.preventDefault(); ev.stopPropagation();
  S.sel = id; setTool("text"); render();
  el.setPointerCapture(ev.pointerId);
  const t = selText(); if (!t) return;
  const mode = ev.target.classList.contains("l") ? "l" : ev.target.classList.contains("r") ? "r" : "m";
  const sx = ev.clientX, a0 = t.start, b0 = t.end, len = b0 - a0, W = track.clientWidth, od = outDur();
  const move = (e) => {
    const dt = ((e.clientX - sx) / W) * dur() / S.e.speed;
    edit(() => {
      if (mode === "m") { t.start = clamp(a0 + dt, 0, Math.max(0, od - len)); t.end = t.start + len; }
      else if (mode === "l") t.start = clamp(a0 + dt, 0, b0 - 0.2);
      else t.end = clamp(b0 + dt, a0 + 0.2, od);
    }, "bar" + id);
  };
  const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
  el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
}

// ───────────────────────────── tools nav
function setTool(name) {
  $$("#toolnav button").forEach((b) => b.classList.toggle("active", b.dataset.tool === name));
  $$(".tool").forEach((s) => (s.hidden = s.id !== "tool-" + name));
}
$("#toolnav").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-tool]"); if (b) setTool(b.dataset.tool);
});

// ───────────────────────────── timeline interactions
function dragHandle(el, which) {
  el.addEventListener("pointerdown", (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    el.setPointerCapture(ev.pointerId);
    const move = (e) => {
      const r = track.getBoundingClientRect();
      const t = clamp((e.clientX - r.left) / r.width, 0, 1) * dur();
      edit((s) => {
        if (which === "start") s.start = clamp(t, 0, s.end - 0.2);
        else s.end = clamp(t, s.start + 0.2, dur());
      }, which);
      vid.currentTime = which === "start" ? S.e.start : Math.max(S.e.start, S.e.end - 0.05);
    };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
  });
}
dragHandle($("#h-start"), "start");
dragHandle($("#h-end"), "end");

track.addEventListener("pointerdown", (ev) => {
  if (ev.target.closest(".handle")) return;
  track.setPointerCapture(ev.pointerId);
  const seek = (e) => {
    const r = track.getBoundingClientRect();
    vid.currentTime = clamp((e.clientX - r.left) / r.width, 0, 1) * dur();
  };
  seek(ev);
  const up = () => { track.removeEventListener("pointermove", seek); track.removeEventListener("pointerup", up); };
  track.addEventListener("pointermove", seek); track.addEventListener("pointerup", up);
});

// ───────────────────────────── playback
function togglePlay() {
  if (vid.paused) {
    if (vid.currentTime < S.e.start - 0.05 || vid.currentTime >= S.e.end - 0.05) vid.currentTime = S.e.start;
    vid.play().catch(() => {});
  } else vid.pause();
}
$("#btn-play").addEventListener("click", togglePlay);
vid.addEventListener("click", togglePlay);
vid.addEventListener("play", () => { bgvid.play().catch(() => {}); $("#btn-play").textContent = "❚❚"; });
vid.addEventListener("pause", () => { bgvid.pause(); $("#btn-play").textContent = "▶"; });
vid.addEventListener("seeked", () => { bgvid.currentTime = vid.currentTime; });
$("#btn-in").addEventListener("click", () => edit((s) => { s.start = clamp(vid.currentTime, 0, s.end - 0.2); }, "in"));
$("#btn-out").addEventListener("click", () => edit((s) => { s.end = clamp(vid.currentTime, s.start + 0.2, dur()); }, "out"));
$("#btn-loop").addEventListener("click", () => { S.loop = !S.loop; $("#btn-loop").style.color = S.loop ? "var(--accent)" : ""; });

(function loop() {
  if (S.e && S.media && !$("#view-edit").hidden) {
    const t = vid.currentTime;
    if (!vid.paused && t >= S.e.end - 0.03) {
      if (S.loop) vid.currentTime = S.e.start; else { vid.pause(); vid.currentTime = S.e.end; }
    }
    if (S.e.fit === "blur" && Math.abs(bgvid.currentTime - t) > 0.3) bgvid.currentTime = t;
    $("#playhead").style.left = (t / (dur() || 1)) * 100 + "%";
    $("#time").textContent = `${fmt(t)} / ${fmt(dur())}  ·  clip ${fmt(outDur())}`;
    renderOverlay();
  }
  requestAnimationFrame(loop);
})();

// ───────────────────────────── undo/redo + keys
$("#btn-undo").addEventListener("click", undo);
$("#btn-redo").addEventListener("click", redo);
setInterval(() => {
  $("#btn-undo").disabled = !S.hist.length; $("#btn-redo").disabled = !S.fut.length;
}, 250);
document.addEventListener("keydown", (ev) => {
  if ($("#view-edit").hidden) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName) && ev.target.type !== "range";
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod && ev.key.toLowerCase() === "z") { ev.preventDefault(); ev.shiftKey ? redo() : undo(); return; }
  if (mod && ev.key.toLowerCase() === "y") { ev.preventDefault(); redo(); return; }
  if (typing) return;
  if (ev.code === "Space") { ev.preventDefault(); togglePlay(); }
  else if (ev.key === "i" || ev.key === "I") $("#btn-in").click();
  else if (ev.key === "o" || ev.key === "O") $("#btn-out").click();
  else if (ev.key === "ArrowLeft") { vid.currentTime = Math.max(0, vid.currentTime - (ev.shiftKey ? 1 : 1 / 25)); }
  else if (ev.key === "ArrowRight") { vid.currentTime = Math.min(dur(), vid.currentTime + (ev.shiftKey ? 1 : 1 / 25)); }
  else if (ev.key === "Delete" || ev.key === "Backspace") { if (selText()) $("#t-delete").click(); }
});

// ───────────────────────────── export
function payload() {
  const e = S.e;
  return {
    media_id: S.media.id, start: e.start, end: e.end, aspect: e.aspect, fit: e.fit, pan: e.pan,
    speed: e.speed, volume: e.volume, fade: e.fade, look: e.look, preset: e.preset,
    credit: e.credit.trim() || null,
    texts: e.texts.filter((t) => t.text.trim()).map((t) => ({
      text: t.text, start: t.start, end: t.end, x: t.x, y: t.y, size: t.size, color: t.color,
      bg: t.bgOn ? t.bg : null, bg_opacity: t.bgOpacity,
    })),
  };
}
$("#btn-export").addEventListener("click", async () => {
  vid.pause();
  show("export");
  $("#export-title").textContent = "Rendering your video…";
  $("#export-result").hidden = true; $("#export-error").hidden = true; $("#btn-back2").hidden = true;
  const box = $("#export-progress"); setProgress(box, 1, "Starting…");
  try {
    const { job_id } = await api("/api/export", { method: "POST", body: payload() });
    await pollJob(job_id, (j) => setProgress(box, j.progress, Math.round(j.progress) + "%"));
    box.hidden = true;
    $("#export-title").textContent = "Your video is ready 🎉";
    $("#result-vid").src = `/api/download/${job_id}?inline=true`;
    $("#btn-download").href = `/api/download/${job_id}`;
    $("#export-result").hidden = false;
  } catch (e) {
    box.hidden = true;
    $("#export-title").textContent = "Something went wrong";
    $("#export-error").textContent = e.message; $("#export-error").hidden = false;
    $("#btn-back2").hidden = false;
  }
});
const backToEdit = () => { $("#result-vid").pause(); show("edit"); };
$("#btn-back").addEventListener("click", backToEdit);
$("#btn-back2").addEventListener("click", backToEdit);
$("#btn-new").addEventListener("click", () => { vid.pause(); show("import"); loadRecent(); });

show("import");
loadRecent();
