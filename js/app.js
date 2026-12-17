// ============================================================================
// Catch v0 — dashboard application (vanilla JS, hash-routed SPA)
// ----------------------------------------------------------------------------
// Views:
//   #/            home: create bin, manage "your bins" (localStorage)
//   #/b/<token>   bin dashboard: live hit list + payload inspector
//
// Every view renders explicit empty / loading / error states. All server- or
// webhook-supplied strings go through textContent — never innerHTML.
// ============================================================================

import { CONFIG, hasRealtimeKey } from "./config.js";
import { ApiError, createBin, getBin, listRequests, getRequest } from "./api.js";
import { RealtimeBin } from "./realtime.js";

// ---------------------------------------------------------------------------
// tiny DOM helpers
// ---------------------------------------------------------------------------
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

const $app = document.getElementById("app");

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------
function fmtBytes(n) {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtTime(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "—";
  }
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return "—";
  }
}

function countdownText(expiresIso) {
  const ms = new Date(expiresIso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m left`;
  if (h > 0) return `${h}h ${m}m left`;
  if (m > 0) return `${m}m ${sec}s left`;
  return `${sec}s left`;
}

const METHOD_CLASS = {
  GET: "m-get", POST: "m-post", PUT: "m-put", PATCH: "m-patch",
  DELETE: "m-delete", HEAD: "m-head", OPTIONS: "m-other",
};

async function copyText(text, btn) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // fallback for non-secure contexts
    try {
      const ta = el("textarea", { style: "position:fixed;opacity:0" });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { /* give up below */ }
  }
  if (btn) {
    const original = btn.textContent;
    btn.textContent = ok ? "Copied!" : "Copy failed";
    btn.classList.toggle("copied", ok);
    setTimeout(() => { btn.textContent = original; btn.classList.remove("copied"); }, 1500);
  }
}

// ---------------------------------------------------------------------------
// your-bins store (localStorage)
// ---------------------------------------------------------------------------
const STORE_KEY = "catch.bins.v1";

function loadBins() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((b) => b && typeof b.token === "string") : [];
  } catch {
    return [];
  }
}

function saveBin(entry) {
  const bins = loadBins().filter((b) => b.token !== entry.token);
  bins.unshift(entry);
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(bins.slice(0, 50)));
  } catch { /* storage full/blocked — non-fatal */ }
}

function webhookUrlFor(token) {
  return `${CONFIG.apiBase}/${token}`;
}

// ---------------------------------------------------------------------------
// shared state containers (empty / loading / error)
// ---------------------------------------------------------------------------
function stateBox(kind, title, detail, actionLabel, onAction) {
  const box = el("div", { class: `state state-${kind}` },
    el("div", { class: "state-icon" }, kind === "error" ? "⚠" : kind === "empty" ? "◌" : "…"),
    el("div", { class: "state-title" }, title),
    detail ? el("div", { class: "state-detail" }, detail) : null,
    onAction ? el("button", { class: "btn small", onclick: onAction }, actionLabel) : null,
  );
  return box;
}

function errorDetail(err) {
  if (err instanceof ApiError) {
    if (err.kind === "expired") return "This bin has expired and its data was purged.";
    if (err.kind === "notfound") return "Check the URL — bin tokens are case-sensitive.";
    return err.message;
  }
  return err?.message ?? String(err);
}

// ---------------------------------------------------------------------------
// view: home
// ---------------------------------------------------------------------------
function renderHome() {
  const root = clear($app);

  const formError = el("div", { class: "inline-error", hidden: true });
  const createBtn = el("button", { class: "btn primary", type: "submit" }, "Create bin");
  const labelInput = el("input", {
    type: "text", id: "bin-label", maxlength: "200",
    placeholder: "e.g. stripe-prod (optional)",
  });
  const ttlSelect = el("select", { id: "bin-ttl" },
    el("option", { value: "1" }, "1 hour"),
    el("option", { value: "24" }, "24 hours"),
    el("option", { value: "72", selected: "selected" }, "72 hours (default)"),
    el("option", { value: "168" }, "7 days"),
  );

  const resultCard = el("div", { class: "bin-card", hidden: true });

  const form = el("form", {
    class: "panel",
    onsubmit: async (ev) => {
      ev.preventDefault();
      formError.hidden = true;
      createBtn.disabled = true;
      createBtn.textContent = "Creating…";
      try {
        const ttl = Number(ttlSelect.value) || 72;
        const label = labelInput.value.trim() || undefined;
        const bin = await createBin({ label, ttl_hours: ttl });
        saveBin({ token: bin.token, label: bin.label ?? label ?? null, created_at: bin.created_at, expires_at: bin.expires_at });
        labelInput.value = "";
        showCreatedBin(bin);
        renderBinList();
      } catch (err) {
        formError.textContent = `Could not create bin: ${errorDetail(err)}`;
        formError.hidden = false;
      } finally {
        createBtn.disabled = false;
        createBtn.textContent = "Create bin";
      }
    },
  },
    el("h2", {}, "New bin"),
    el("div", { class: "field" },
      el("label", { for: "bin-label" }, "Label"),
      labelInput,
    ),
    el("div", { class: "field" },
      el("label", { for: "bin-ttl" }, "Expires after"),
      ttlSelect,
    ),
    formError,
    createBtn,
  );

  function showCreatedBin(bin) {
    clear(resultCard);
    const url = webhookUrlFor(bin.token);
    resultCard.hidden = false;
    resultCard.append(
      el("div", { class: "bin-card-head" },
        el("h2", {}, bin.label ? `Bin “${bin.label}”` : "Your bin is ready"),
        el("span", { class: "pill" }, `expires ${fmtDateTime(bin.expires_at)}`),
      ),
      el("div", { class: "url-row" },
        el("code", { class: "url" }, url),
        el("button", { class: "btn small", onclick: (e) => copyText(url, e.currentTarget) }, "Copy URL"),
      ),
      el("div", { class: "bin-card-actions" },
        el("a", { class: "btn", href: `#/b/${bin.token}` }, "Open dashboard"),
        el("button", {
          class: "btn",
          onclick: () => copyText(`curl -X POST ${url} -d '{"hello":"catch"}' -H 'content-type: application/json'`),
        }, "Copy curl test"),
      ),
      el("p", { class: "hint" },
        "Point any webhook at this URL. Every request is captured and streamed live to the dashboard. No signup, no auth headers."),
    );
  }

  const listWrap = el("div", { class: "panel" }, el("h2", {}, "Your bins"), el("div", { id: "bin-list" }));

  function renderBinList() {
    const wrap = document.getElementById("bin-list");
    if (!wrap) return;
    clear(wrap);
    const bins = loadBins();
    if (bins.length === 0) {
      wrap.append(stateBox("empty", "No bins yet", "Bins you create are remembered in this browser only."));
      return;
    }
    for (const b of bins) {
      const expired = new Date(b.expires_at).getTime() <= Date.now();
      wrap.append(
        el("div", { class: `bin-row${expired ? " expired" : ""}` },
          el("div", { class: "bin-row-main" },
            el("span", { class: "bin-row-label" }, b.label || "(no label)"),
            el("code", { class: "bin-row-token" }, b.token.slice(0, 12) + "…"),
          ),
          el("div", { class: "bin-row-meta" },
            expired ? el("span", { class: "pill bad" }, "expired") : el("span", { class: "pill" }, countdownText(b.expires_at)),
          ),
          el("div", { class: "bin-row-actions" },
            el("a", { class: "btn small", href: `#/b/${b.token}` }, "Open"),
            el("button", { class: "btn small", onclick: (e) => copyText(webhookUrlFor(b.token), e.currentTarget) }, "Copy URL"),
          ),
        ),
      );
    }
  }

  root.append(
    el("div", { class: "view" },
      el("p", { class: "lede" }, "Catch is a request bin: point any webhook at a unique URL and watch payloads arrive live. Bins expire automatically."),
      form,
      resultCard,
      listWrap,
    ),
  );
  renderBinList();
}

// ---------------------------------------------------------------------------
// view: bin dashboard
// ---------------------------------------------------------------------------
function renderBinView(token) {
  const root = clear($app);

  const view = el("div", { class: "view bin-view" });
  root.append(view);

  // --- stop any previous realtime subscription for a previous bin ---
  if (window.__catchRt) { window.__catchRt.stop(); window.__catchRt = null; }
  clearInterval(window.__catchCountdown);

  const localBins = loadBins();
  if (!localBins.some((b) => b.token === token)) {
    saveBin({ token, label: null, created_at: null, expires_at: null });
  }

  // ---------------- header ----------------
  const header = el("div", { class: "panel bin-header" },
    stateBox("loading", "Loading bin…"),
  );

  // ---------------- connection banner ----------------
  const banner = el("div", { class: "banner", hidden: true });

  // ---------------- hit list ----------------
  const listState = el("div", { class: "hit-list-state" });
  const listWrap = el("div", { class: "panel hit-panel" },
    el("div", { class: "panel-head" },
      el("h2", {}, "Hits"),
      el("span", { class: "hit-count", id: "hit-count" }, ""),
      el("button", {
        class: "btn small", id: "refresh-btn",
        onclick: () => refreshHits(),
      }, "Refresh"),
    ),
    banner,
    listState,
  );

  // ---------------- inspector ----------------
  const inspector = el("div", { class: "panel inspector" },
    el("div", { class: "panel-head" }, el("h2", {}, "Payload inspector")),
    el("div", { class: "inspector-body" },
      stateBox("empty", "Nothing selected", "Pick a hit from the list to inspect its full payload, headers and metadata."),
    ),
  );
  const inspectorBody = inspector.querySelector(".inspector-body");

  // ---------------- data ----------------
  let meta = null;
  let hits = [];           // newest first
  const seenIds = new Set();
  let selectedId = null;
  let hitsLoading = false;

  function setBanner(status) {
    if (status === "disabled") {
      banner.hidden = false;
      clear(banner);
      banner.classList.add("warn");
      banner.append(
        "Live streaming is not configured (anon key missing in js/config.js). ",
        el("strong", {}, "Use Refresh to pull new hits."),
      );
    } else if (status === "live") {
      banner.hidden = true;
    } else if (status === "offline") {
      banner.hidden = false;
      clear(banner);
      banner.classList.add("warn");
      banner.textContent = "Live connection lost — reconnecting…";
    } else if (status === "connecting") {
      banner.hidden = false;
      clear(banner);
      banner.classList.remove("bad", "warn");
      banner.textContent = "Connecting to live stream…";
    }
    const dot = document.getElementById("live-dot");
    if (dot) dot.dataset.status = status;
  }

  function renderHeader() {
    clear(header);
    if (!meta) {
      header.append(stateBox("loading", "Loading bin…"));
      return;
    }
    const url = webhookUrlFor(token);
    header.append(
      el("div", { class: "bin-header-top" },
        el("div", {},
          el("h2", {}, meta.label ? `Bin “${meta.label}”` : "Bin dashboard"),
          el("div", { class: "subtle" }, `created ${fmtDateTime(meta.created_at)}`),
        ),
        el("div", { class: "live-indicator" },
          el("span", { class: "live-dot", id: "live-dot", dataset: { status: "connecting" } }),
          el("span", { id: "live-label" }, "live"),
        ),
      ),
      el("div", { class: "url-row" },
        el("code", { class: "url" }, url),
        el("button", { class: "btn small", onclick: (e) => copyText(url, e.currentTarget) }, "Copy URL"),
        el("a", { class: "btn small", href: "#/" }, "Home"),
      ),
      el("div", { class: "expiry-row" },
        el("span", { class: "pill", id: "countdown", dataset: { expires: meta.expires_at } }, countdownText(meta.expires_at)),
        el("span", { class: "subtle" }, `expires ${fmtDateTime(meta.expires_at)}`),
      ),
    );
  }

  function hitRow(hit, { isNew = false } = {}) {
    const method = (hit.method || "?").toUpperCase();
    return el("button", {
      class: `hit-row${hit.id === selectedId ? " selected" : ""}${isNew ? " hit-new" : ""}`,
      dataset: { id: String(hit.id) },
      onclick: () => selectHit(hit.id),
    },
      el("span", { class: `method ${METHOD_CLASS[method] || "m-other"}` }, method),
      el("span", { class: "hit-path", title: hit.path }, hit.path || "/"),
      el("span", { class: "hit-meta" },
        hit.truncated ? el("span", { class: "pill bad", title: "payload exceeded 10 MB and was truncated" }, "truncated") : null,
        el("span", {}, fmtBytes(hit.size_bytes)),
        el("span", {}, fmtTime(hit.received_at)),
      ),
    );
  }

  function renderHits() {
    clear(listState);
    if (hitsLoading && hits.length === 0) {
      listState.append(
        el("div", { class: "skeleton-row" }), el("div", { class: "skeleton-row" }),
        el("div", { class: "skeleton-row" }), el("div", { class: "skeleton-row" }),
      );
      return;
    }
    if (hits.length === 0) {
      listState.append(stateBox("empty", "No hits yet",
        "Point a webhook (or the curl command from the home page) at the bin URL — captured requests appear here instantly."));
      return;
    }
    const list = el("div", { class: "hit-list", role: "list" },
      hits.map((h) => hitRow(h)),
    );
    listState.append(list);
    const count = document.getElementById("hit-count");
    if (count) count.textContent = `${hits.length} captured`;
  }

  function prependHit(hit) {
    if (seenIds.has(hit.id)) return; // dedupe across reconnects
    seenIds.add(hit.id);
    hits.unshift(hit);
    hits = hits.slice(0, 500);
    const listEl = listState.querySelector(".hit-list");
    if (!listEl) { renderHits(); return; }
    listEl.prepend(hitRow(hit, { isNew: true }));
    const count = document.getElementById("hit-count");
    if (count) count.textContent = `${hits.length} captured`;
  }

  async function refreshHits() {
    hitsLoading = true;
    try {
      const body = await listRequests(token, { limit: 100 });
      hits = body.requests ?? [];
      seenIds.clear();
      for (const h of hits) seenIds.add(h.id);
      renderHits();
    } catch (err) {
      clear(listState);
      listState.append(stateBox("error", "Could not load hits", errorDetail(err), "Retry", () => { refreshHits(); }));
    } finally {
      hitsLoading = false;
    }
  }

  // ---------------- inspector ----------------
  let bodyView = "pretty"; // pretty | raw

  async function selectHit(id) {
    selectedId = id;
    for (const row of listState.querySelectorAll(".hit-row")) {
      row.classList.toggle("selected", row.dataset.id === String(id));
    }
    clear(inspectorBody);
    inspectorBody.append(stateBox("loading", "Loading payload…"));
    try {
      const body = await getRequest(token, id);
      renderInspector(body.request);
    } catch (err) {
      clear(inspectorBody);
      inspectorBody.append(stateBox("error", "Could not load payload", errorDetail(err), "Retry", () => selectHit(id)));
    }
  }

  function renderInspector(req) {
    clear(inspectorBody);
    if (!req) {
      inspectorBody.append(stateBox("error", "Payload missing"));
      return;
    }
    const metaRows = [
      ["Method", req.method],
      ["Path", req.path],
      ["Received", fmtDateTime(req.received_at)],
      ["Content-Type", req.content_type || "—"],
      ["Size", fmtBytes(req.size_bytes)],
      ["Truncated", req.truncated ? "yes (capped at 10 MB)" : "no"],
      ["Body encoding", req.body_encoding || "utf8"],
    ];

    let bodyText = req.body ?? "";
    if (req.body_encoding === "base64") {
      try { bodyText = atob(bodyText); } catch { bodyText = "(undecodable base64)"; }
    }
    let pretty = null;
    try {
      pretty = JSON.stringify(JSON.parse(bodyText), null, 2);
    } catch {
      pretty = null; // not JSON — pretty view falls back to raw
    }
    const showPretty = bodyView === "pretty" && pretty !== null;
    const shown = showPretty ? pretty : (bodyText || "(empty body)");

    const toggle = pretty !== null
      ? el("div", { class: "seg" },
          el("button", {
            class: bodyView === "pretty" ? "seg-btn on" : "seg-btn",
            onclick: () => { bodyView = "pretty"; renderInspector(req); },
          }, "JSON"),
          el("button", {
            class: bodyView === "raw" ? "seg-btn on" : "seg-btn",
            onclick: () => { bodyView = "raw"; renderInspector(req); },
          }, "Raw"),
        )
      : null;

    inspectorBody.append(
      el("table", { class: "kv" },
        metaRows.map(([k, v]) => el("tr", {},
          el("td", { class: "kv-k" }, k),
          el("td", { class: "kv-v" }, String(v)),
        )),
      ),
      el("h3", {}, "Headers"),
      el("table", { class: "kv" },
        Object.entries(req.headers ?? {}).map(([k, v]) => el("tr", {},
          el("td", { class: "kv-k" }, k),
          el("td", { class: "kv-v break" }, String(v)),
        )),
      ),
      el("div", { class: "inspector-body-head" },
        el("h3", {}, "Body"),
        toggle,
        el("button", { class: "btn small", onclick: (e) => copyText(shown, e.currentTarget) }, "Copy body"),
      ),
      el("pre", { class: "body-pre" }, shown),
    );
  }

  // ---------------- boot ----------------
  async function boot() {
    renderHeader();
    renderHits(); // loading skeleton
    // meta + hits in parallel
    const metaP = getBin(token).catch((err) => { throw err; });
    metaP.then((body) => {
      meta = body.bin;
      renderHeader();
      startCountdown();
    }).catch((err) => {
      clear(header);
      const kind = err instanceof ApiError && err.kind === "expired" ? "expired" : "error";
      header.append(
        kind === "expired"
          ? stateBox("empty", "This bin has expired", "Expired bins and their requests are purged automatically.", "Create a new bin", () => { location.hash = "#/"; })
          : stateBox("error", "Could not load bin", errorDetail(err), "Retry", () => { location.reload(); }),
      );
    });

    await refreshHits();

    // live stream
    const rt = new RealtimeBin({
      binToken: token,
      onHit: (data) => prependHit(data),
      onStatus: (status) => {
        setBanner(status);
        const label = document.getElementById("live-label");
        if (label) label.textContent = status === "live" ? "live" : status === "connecting" ? "connecting…" : status === "disabled" ? "no live stream" : "reconnecting…";
      },
    });
    window.__catchRt = rt;
    rt.start();
  }

  function startCountdown() {
    clearInterval(window.__catchCountdown);
    window.__catchCountdown = setInterval(() => {
      const node = document.getElementById("countdown");
      if (!node || !meta) return;
      const text = countdownText(meta.expires_at);
      node.textContent = text;
      if (text === "expired") node.classList.add("bad");
    }, 1000);
  }

  boot();
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------
function route() {
  const hash = location.hash || "#/";
  const binMatch = hash.match(/^#\/b\/([A-Za-z0-9_-]{8,64})\/?$/);
  if (binMatch) {
    renderBinView(binMatch[1]);
    return;
  }
  if (hash === "#/" || hash === "" || hash === "#") {
    if (window.__catchRt) { window.__catchRt.stop(); window.__catchRt = null; }
    clearInterval(window.__catchCountdown);
    renderHome();
    return;
  }
  // unknown route -> error state
  clear($app);
  $app.append(el("div", { class: "view" },
    stateBox("error", "Page not found", `Unknown route: ${hash}`, "Go home", () => { location.hash = "#/"; }),
  ));
}

window.addEventListener("hashchange", route);
route();