/* Testbench for the ats-scrapers API.
 *
 * Vanilla JS, no framework, no build step for the logic. All scraped data is
 * untrusted: it is only ever inserted with textContent, never innerHTML.
 */
"use strict";

(() => {
  // ---------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------

  const STORAGE_KEY = "atsbench.apiKey";
  const STORAGE_URL = "atsbench.url";
  const PAGE_SIZE = 50;
  const nf = new Intl.NumberFormat();

  const ICONS = {
    chevron:
      '<svg class="h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    external:
      '<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>',
    copy: '<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    download:
      '<svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>',
    search:
      '<svg class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
    alert:
      '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
    info:
      '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>',
  };

  const BADGE_TONES = {
    zinc: "bg-zinc-100 text-zinc-600 ring-zinc-200/70",
    emerald: "bg-emerald-50 text-emerald-700 ring-emerald-100",
    indigo: "bg-indigo-50 text-indigo-600 ring-indigo-100",
    amber: "bg-amber-50 text-amber-700 ring-amber-100",
  };

  // ---------------------------------------------------------------------
  // State and shortcuts
  // ---------------------------------------------------------------------

  const state = {
    result: null,
    jobs: [],
    filtered: [],
    rendered: 0,
    tab: "postings",
    filter: "",
    loading: false,
    controller: null,
    timer: null,
    startedAt: 0,
  };

  const $ = (id) => document.getElementById(id);
  const urlInput = $("url");
  const keyInput = $("api-key");
  const descriptionsInput = $("include-descriptions");
  const output = $("output");
  const toastEl = $("toast");

  // ---------------------------------------------------------------------
  // Small DOM / format helpers
  // ---------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function icon(name) {
    const span = document.createElement("span");
    span.className = "contents";
    span.innerHTML = ICONS[name]; // trusted, static markup only
    return span;
  }

  function badge(text, tone = "zinc") {
    const span = el(
      "span",
      "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset " +
        (BADGE_TONES[tone] || BADGE_TONES.zinc),
      text,
    );
    return span;
  }

  function humanize(value) {
    if (!value) return "";
    return String(value)
      .replaceAll("_", " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function fmtDate(value) {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function fmtDuration(ms) {
    if (typeof ms !== "number") return "";
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
  }

  function plural(count, one, many) {
    return count === 1 ? one : many;
  }

  let toastTimer = null;
  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.remove("opacity-0", "translate-y-2");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add("opacity-0", "translate-y-2");
    }, 2200);
  }

  async function copyText(text, message = "Copied to clipboard") {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    toast(message);
  }

  function downloadJson(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function resultFilename(extra = "") {
    const ats = state.result?.ats || "ats";
    const slug = (state.result?.slug || "board").replace(/[^a-z0-9._-]+/gi, "-").slice(0, 60);
    const day = new Date().toISOString().slice(0, 10);
    return `${ats}-${slug}${extra}-${day}.json`;
  }

  // ---------------------------------------------------------------------
  // Key handling
  // ---------------------------------------------------------------------

  const KEY_STATES = {
    hidden: ["hidden", ""],
    checking: ["flex items-center gap-1 text-zinc-400", "Checking…"],
    valid: ["flex items-center gap-1 text-emerald-600", "✓ Valid"],
    invalid: ["flex items-center gap-1 text-red-500", "✗ Invalid"],
    error: ["flex items-center gap-1 text-zinc-400", "? Unreachable"],
  };

  function setKeyState(name) {
    const [className, label] = KEY_STATES[name] || KEY_STATES.hidden;
    const node = $("key-state");
    node.className = className;
    node.textContent = label;
  }

  async function checkKey() {
    const key = keyInput.value.trim();
    if (!key) {
      setKeyState("hidden");
      return;
    }
    setKeyState("checking");
    try {
      const res = await fetch("/api/validate", {
        headers: { "X-API-Key": key },
        cache: "no-store",
      });
      if (res.ok) setKeyState("valid");
      else if (res.status === 401) setKeyState("invalid");
      else setKeyState("error");
    } catch {
      setKeyState("error");
    }
  }

  // ---------------------------------------------------------------------
  // Health
  // ---------------------------------------------------------------------

  async function pingHealth() {
    const dot = $("api-status-dot");
    const label = $("api-status-text");
    try {
      const res = await fetch("/health", { cache: "no-store" });
      const data = await res.json();
      dot.className = "h-1.5 w-1.5 rounded-full bg-emerald-500";
      label.textContent = "API online";
      if (data && data.library_version) {
        $("footer-version").textContent = ` v${data.library_version}`;
      }
    } catch {
      dot.className = "h-1.5 w-1.5 rounded-full bg-red-400";
      label.textContent = "API unreachable";
    }
  }

  // ---------------------------------------------------------------------
  // Loading / error / empty states
  // ---------------------------------------------------------------------

  function setSubmitLoading(loading) {
    $("submit").disabled = loading;
    $("submit-label").textContent = loading ? "Scraping…" : "Scrape";
    $("submit-spinner").classList.toggle("hidden", !loading);
    $("submit-arrow").classList.toggle("hidden", loading);
  }

  function stageFor(seconds) {
    if (seconds < 2) return "Resolving the board…";
    if (seconds < 8) return "Fetching postings…";
    if (seconds < 25) return "Reading the board…";
    return "Still scraping. Large boards can take a minute.";
  }

  function startTimer(startedAt) {
    state.startedAt = startedAt;
    state.timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      const elapsed = $("elapsed");
      const stage = $("stage");
      if (elapsed) elapsed.textContent = `${seconds}s`;
      if (stage) stage.textContent = stageFor(seconds);
    }, 250);
  }

  function stopTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function renderLoading(url) {
    output.replaceChildren();
    const card = el(
      "div",
      "rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm sm:p-6",
    );
    const head = el("div", "flex flex-wrap items-center justify-between gap-3");
    const left = el("div", "flex min-w-0 items-center gap-3");
    left.append(
      el(
        "span",
        "h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-zinc-200 border-t-zinc-900",
      ),
    );
    const text = el("div", "min-w-0");
    text.append(el("p", "text-sm font-medium text-zinc-900", "Scraping"));
    const host = el("p", "truncate font-mono text-[11px] text-zinc-400", url);
    text.append(host);
    left.append(text);
    const right = el("div", "flex items-center gap-3");
    right.append(el("span", "text-xs tabular-nums text-zinc-400", "0s"));
    right.firstChild.id = "elapsed";
    const cancel = el(
      "button",
      "rounded-lg border border-zinc-200 px-2.5 py-1 text-xs text-zinc-500 transition hover:bg-zinc-50 hover:text-zinc-800",
      "Cancel",
    );
    cancel.type = "button";
    cancel.addEventListener("click", () => state.controller?.abort());
    right.append(cancel);
    head.append(left, right);
    card.append(head);
    const stage = el("p", "mt-2 text-xs text-zinc-400", "Resolving the board…");
    stage.id = "stage";
    card.append(stage);
    const skeleton = el("div", "mt-5 space-y-2.5");
    for (let i = 0; i < 3; i += 1) {
      const row = el("div", "rounded-xl border border-zinc-100 p-4");
      row.append(el("div", "h-3 w-1/3 animate-pulse rounded bg-zinc-100"));
      row.append(el("div", "mt-2.5 h-2.5 w-1/2 animate-pulse rounded bg-zinc-100"));
      row.append(el("div", "mt-3 h-2 w-2/3 animate-pulse rounded bg-zinc-50"));
      skeleton.append(row);
    }
    card.append(skeleton);
    output.append(card);
  }

  const ERROR_TITLES = {
    unauthorized: "Unauthorized",
    invalid_url: "Invalid URL",
    unrecognized_url: "Unrecognized ATS",
    scrape_failed: "Scrape failed",
    timeout: "Timed out",
    rate_limited: "Rate limited",
    internal_error: "Server error",
    network_error: "Network error",
    request_failed: "Request failed",
  };

  function renderError(error) {
    output.replaceChildren();
    const detail = error.detail || {};
    const code = detail.code || "request_failed";
    const box = el("div", "rounded-2xl border border-red-200 bg-red-50/60 p-5 sm:p-6");
    const row = el("div", "flex gap-3");
    const mark = el("span", "mt-0.5 text-red-500");
    mark.append(icon("alert"));
    const body = el("div", "min-w-0");
    const head = el("div", "flex flex-wrap items-center gap-2");
    head.append(
      el(
        "p",
        "text-sm font-semibold text-red-900",
        ERROR_TITLES[code] || "Something went wrong",
      ),
      el(
        "span",
        "rounded bg-red-100 px-1.5 py-0.5 font-mono text-[10px] text-red-700",
        code,
      ),
    );
    body.append(head);
    body.append(
      el(
        "p",
        "mt-1 break-words text-sm leading-6 text-red-800/80",
        detail.message || error.message || "The request failed.",
      ),
    );
    if (detail.hint) {
      body.append(el("p", "mt-2 text-xs leading-5 text-red-700/70", detail.hint));
    }
    if (Array.isArray(detail.dependencies) && detail.dependencies.length) {
      const row = el("div", "mt-3 flex flex-wrap items-center gap-1.5");
      row.append(
        el(
          "span",
          "text-[10px] font-semibold uppercase tracking-wider text-red-700/60",
          "Investigate",
        ),
      );
      for (const dependency of detail.dependencies) row.append(badge(dependency, "amber"));
      body.append(row);
    }
    if (error.status) {
      body.append(el("p", "mt-2 font-mono text-[10px] text-red-700/50", `HTTP ${error.status}`));
    }
    row.append(mark, body);
    box.append(row);
    output.append(box);
  }

  // ---------------------------------------------------------------------
  // Result rendering
  // ---------------------------------------------------------------------

  function renderResult(data) {
    state.result = data;
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    state.filter = "";
    state.rendered = 0;
    state.tab = "postings";
    output.replaceChildren();

    const wrap = el("div", "space-y-4");

    // ---- Summary card
    const summary = el(
      "div",
      "flex flex-col gap-4 rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm sm:flex-row sm:items-center sm:justify-between",
    );
    const summaryLeft = el("div", "flex flex-wrap items-baseline gap-x-3 gap-y-1.5");
    summaryLeft.append(
      el("span", "text-2xl font-semibold tracking-tight text-zinc-900", nf.format(data.count ?? state.jobs.length)),
      el("span", "text-sm text-zinc-500", plural(data.count ?? 0, "posting", "postings")),
      badge(String(data.ats || "ATS").toUpperCase(), "indigo"),
      el("span", "font-mono text-xs text-zinc-400", data.slug || ""),
      el("span", "text-xs text-zinc-400", fmtDuration(data.duration_ms)),
    );
    const summaryRight = el("div", "flex flex-wrap items-center gap-2");
    const source = el(
      "a",
      "inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900",
    );
    source.href = data.source_url || "#";
    source.target = "_blank";
    source.rel = "noreferrer";
    source.append(document.createTextNode("Open source"), icon("external"));
    const copyAll = el(
      "button",
      "inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900",
    );
    copyAll.type = "button";
    copyAll.append(icon("copy"), document.createTextNode("Copy JSON"));
    copyAll.addEventListener("click", () =>
      copyText(JSON.stringify(state.result, null, 2), "Full response copied"),
    );
    const downloadAll = el(
      "button",
      "inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800",
    );
    downloadAll.type = "button";
    downloadAll.append(icon("download"), document.createTextNode("Download"));
    downloadAll.addEventListener("click", () =>
      downloadJson(resultFilename(), state.result),
    );
    summaryRight.append(source, copyAll, downloadAll);
    summary.append(summaryLeft, summaryRight);
    wrap.append(summary);

    // ---- Dependency / warning notice
    const missing = Array.isArray(data.missing_dependencies) ? data.missing_dependencies : [];
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    if (missing.length || warnings.length) {
      const notice = el(
        "div",
        "flex gap-3 rounded-xl border p-4 " +
          (missing.length
            ? "border-amber-200 bg-amber-50/70"
            : "border-zinc-200 bg-white"),
      );
      const mark = el("span", missing.length ? "mt-0.5 text-amber-500" : "mt-0.5 text-zinc-400");
      mark.append(icon("info"));
      const bodyBox = el("div", "min-w-0 flex-1");
      if (missing.length) {
        bodyBox.append(
          el(
            "p",
            "text-xs font-semibold text-amber-900",
            `Optional scraping dependencies unavailable: ${missing.join(", ")}`,
          ),
          el(
            "p",
            "mt-0.5 text-[11px] leading-5 text-amber-800/80",
            "Results may be incomplete. Investigate enabling them in the deployment to overcome this.",
          ),
        );
      } else {
        bodyBox.append(
          el(
            "p",
            "text-xs font-semibold text-zinc-700",
            `${warnings.length} library ${plural(warnings.length, "warning", "warnings")}`,
          ),
        );
      }
      if (warnings.length) {
        const details = el("details", "mt-2");
        details.append(
          el("summary", "cursor-pointer text-[11px] font-medium text-zinc-500", "Show warnings"),
        );
        const list = el("ul", "mt-1.5 space-y-1");
        for (const warning of warnings) {
          list.append(
            el("li", "break-words font-mono text-[10px] leading-4 text-zinc-500", warning),
          );
        }
        details.append(list);
        bodyBox.append(details);
      }
      notice.append(mark, bodyBox);
      wrap.append(notice);
    }

    // ---- Toolbar: tabs + filter
    const toolbar = el("div", "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between");
    const tabs = el("div", "inline-flex w-fit rounded-lg bg-zinc-100 p-1");
    const tabButtons = {};
    for (const [id, label] of [
      ["postings", "Postings"],
      ["json", "JSON"],
    ]) {
      const btn = el(
        "button",
        "rounded-md px-3 py-1.5 text-xs font-medium transition",
        label,
      );
      btn.type = "button";
      btn.dataset.tab = id;
      btn.addEventListener("click", () => showTab(id));
      tabButtons[id] = btn;
      tabs.append(btn);
    }
    const filterWrap = el("div", "relative w-full sm:w-64");
    filterWrap.id = "filter-wrap";
    const filter = el(
      "input",
      "h-9 w-full rounded-lg border border-zinc-200 bg-white pl-8 pr-8 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10",
    );
    filter.id = "filter";
    filter.type = "search";
    filter.placeholder = "Filter by title, company, location…";
    filter.addEventListener("input", () => {
      state.filter = filter.value;
      applyFilter();
    });
    filterWrap.append(icon("search"), filter);
    toolbar.append(tabs, filterWrap);
    wrap.append(toolbar);

    // ---- Postings panel
    const postingsPanel = el("div", "space-y-2.5");
    postingsPanel.id = "tab-postings";
    const list = el("div", "space-y-2.5");
    list.id = "job-list";
    const more = el(
      "button",
      "hidden w-full rounded-xl border border-dashed border-zinc-300 px-4 py-3 text-xs font-medium text-zinc-500 transition hover:border-zinc-400 hover:bg-white hover:text-zinc-800",
    );
    more.id = "load-more";
    more.type = "button";
    more.addEventListener("click", () => appendJobs());
    postingsPanel.append(list, more);

    // ---- JSON panel (filled lazily)
    const jsonPanel = el("div", "hidden");
    jsonPanel.id = "tab-json";
    const pre = el(
      "pre",
      "max-h-[70vh] overflow-auto rounded-2xl bg-zinc-950 p-5 font-mono text-[11px] leading-relaxed text-zinc-100 sm:text-xs",
    );
    pre.id = "json-view";
    jsonPanel.append(pre);

    wrap.append(postingsPanel, jsonPanel);
    output.append(wrap);

    const showTab = (id) => {
      state.tab = id;
      for (const [key, btn] of Object.entries(tabButtons)) {
        btn.className =
          "rounded-md px-3 py-1.5 text-xs font-medium transition " +
          (key === id
            ? "bg-white text-zinc-900 shadow-sm"
            : "text-zinc-500 hover:text-zinc-800");
      }
      postingsPanel.classList.toggle("hidden", id !== "postings");
      jsonPanel.classList.toggle("hidden", id !== "json");
      filterWrap.classList.toggle("hidden", id !== "postings");
      if (id === "json" && !pre.textContent) {
        pre.textContent = JSON.stringify(state.result, null, 2);
      }
    };
    showTab("postings");

    state.filtered = state.jobs.slice();
    appendJobs();
  }

  function applyFilter() {
    const list = $("job-list");
    const query = state.filter.trim().toLowerCase();
    state.filtered = query
      ? state.jobs.filter((job) =>
          [job.title, job.company, job.location, job.department, job.team, job.ats_id]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(query)),
        )
      : state.jobs.slice();
    state.rendered = 0;
    list.replaceChildren();
    appendJobs();
  }

  function appendJobs() {
    const list = $("job-list");
    const more = $("load-more");
    if (!list) return;
    const next = Math.min(state.rendered + PAGE_SIZE, state.filtered.length);
    const fragment = document.createDocumentFragment();
    for (let i = state.rendered; i < next; i += 1) {
      fragment.append(jobCard(state.filtered[i], i));
    }
    list.append(fragment);
    state.rendered = next;

    const remaining = state.filtered.length - state.rendered;
    more.classList.toggle("hidden", remaining <= 0);
    if (remaining > 0) {
      more.textContent = `Show ${Math.min(PAGE_SIZE, remaining)} more · ${nf.format(remaining)} remaining`;
    }

    if (state.filtered.length === 0) {
      const empty = el(
        "div",
        "rounded-xl border border-dashed border-zinc-200 px-5 py-10 text-center",
      );
      empty.append(
        el("p", "text-sm font-medium text-zinc-600", "No postings match this filter"),
        el("p", "mt-1 text-xs text-zinc-400", "Try a different title, company or location."),
      );
      list.append(empty);
    }
  }

  function jobBadges(job) {
    const out = [];
    if (job.is_remote) out.push(["Remote", "emerald"]);
    if (job.workplace_type) out.push([humanize(job.workplace_type), "zinc"]);
    if (job.employment_type) out.push([humanize(job.employment_type), "zinc"]);
    if (job.department) out.push([job.department, "indigo"]);
    if (job.salary_summary) out.push([job.salary_summary, "amber"]);
    return out;
  }

  function jobCard(job) {
    const card = el(
      "article",
      "overflow-hidden rounded-xl border border-zinc-200 bg-white transition hover:border-zinc-300",
    );

    const toggle = el(
      "button",
      "flex w-full items-start justify-between gap-4 p-4 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500/40 sm:p-5",
    );
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");

    const main = el("div", "min-w-0");
    main.append(el("span", "block truncate text-sm font-medium text-zinc-900", job.title || "Untitled role"));
    const sub = [job.company, job.location].filter(Boolean).join(" · ");
    if (sub) main.append(el("span", "mt-1 block truncate text-xs text-zinc-500", sub));
    const chips = jobBadges(job);
    if (chips.length) {
      const row = el("span", "mt-3 flex flex-wrap gap-1.5");
      for (const [text, tone] of chips) row.append(badge(text, tone));
      main.append(row);
    }

    const chevronWrap = icon("chevron");
    const chevron = chevronWrap.firstElementChild;
    toggle.append(main, chevronWrap);

    const details = el("div", "hidden border-t border-zinc-100 px-4 pb-5 pt-4 sm:px-5");

    if (job.description) {
      details.append(
        el("p", "text-[11px] font-semibold uppercase tracking-wider text-zinc-400", "Description"),
      );
      details.append(
        el(
          "div",
          "mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-sm leading-relaxed text-zinc-600",
          job.description,
        ),
      );
    }

    const meta = [
      ["ATS", job.ats_type],
      ["ATS ID", job.ats_id],
      ["Global ID", job.global_id],
      ["Department", job.department],
      ["Team", job.team],
      ["Salary", job.salary_summary],
      ["Language", job.language],
      ["Posted", fmtDate(job.posted_at)],
      ["Updated", fmtDate(job.source_updated_at)],
      ["Fetched", fmtDate(job.fetched_at)],
    ].filter(([, value]) => value);

    if (meta.length) {
      const grid = el("dl", "mt-4 grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2");
      for (const [label, value] of meta) {
        const row = el("div", "flex min-w-0 gap-2");
        row.append(el("dt", "w-20 shrink-0 text-zinc-400", label));
        row.append(el("dd", "min-w-0 break-words text-zinc-700", value));
        grid.append(row);
      }
      details.append(grid);
    }

    const links = [];
    if (job.url) links.push(["Posting", job.url]);
    if (job.apply_url && job.apply_url !== job.url) links.push(["Apply", job.apply_url]);
    if (links.length) {
      const row = el("div", "mt-3 flex flex-wrap gap-4 text-xs");
      for (const [label, href] of links) {
        const a = el("a", "inline-flex items-center gap-1 font-medium text-indigo-600 hover:text-indigo-700");
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer";
        a.append(document.createTextNode(label), icon("external"));
        row.append(a);
      }
      details.append(row);
    }

    if (job.raw && typeof job.raw === "object" && Object.keys(job.raw).length) {
      const raw = el("details", "mt-4 rounded-lg bg-zinc-50 px-3 py-2");
      raw.append(el("summary", "cursor-pointer text-xs font-medium text-zinc-500", "Provider-specific data"));
      const pre = el(
        "pre",
        "mt-2 max-h-52 overflow-auto font-mono text-[11px] leading-relaxed text-zinc-600",
        JSON.stringify(job.raw, null, 2),
      );
      raw.append(pre);
      details.append(raw);
    }

    const actions = el("div", "mt-4 flex justify-end");
    const copy = el(
      "button",
      "inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-50 hover:text-zinc-800",
    );
    copy.type = "button";
    copy.append(icon("copy"), document.createTextNode("Copy job JSON"));
    copy.addEventListener("click", () => copyText(JSON.stringify(job, null, 2), "Job JSON copied"));
    actions.append(copy);
    details.append(actions);

    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      details.classList.toggle("hidden", open);
      if (chevron) chevron.style.transform = open ? "" : "rotate(180deg)";
    });

    card.append(toggle, details);
    return card;
  }

  // ---------------------------------------------------------------------
  // Scrape
  // ---------------------------------------------------------------------

  function restoreOutput() {
    if (state.result) renderResult(state.result);
    else {
      output.replaceChildren();
      $("features").classList.remove("hidden");
    }
  }

  async function runScrape(event) {
    event?.preventDefault();
    if (state.loading) return;

    const url = urlInput.value.trim();
    const key = keyInput.value.trim();
    if (!url) {
      urlInput.focus();
      toast("Paste a careers URL first");
      return;
    }
    if (!key) {
      keyInput.focus();
      toast("Add your API key");
      return;
    }

    try {
      localStorage.setItem(STORAGE_KEY, key);
      localStorage.setItem(STORAGE_URL, url);
    } catch {
      /* private mode: ignore */
    }

    state.loading = true;
    state.controller = new AbortController();
    $("features").classList.add("hidden");
    setSubmitLoading(true);
    renderLoading(url);
    startTimer(Date.now());

    try {
      const res = await fetch("/api/scrape", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": key },
        body: JSON.stringify({
          url,
          include_descriptions: descriptionsInput.checked,
        }),
        signal: state.controller.signal,
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON error page */
      }
      if (!res.ok || !data || data.ok !== true) {
        const error = new Error(data?.error?.message || `Request failed (HTTP ${res.status})`);
        error.detail = data?.error;
        error.status = res.status;
        throw error;
      }
      renderResult(data);
      toast(`${nf.format(data.count)} ${plural(data.count, "posting", "postings")} scraped`);
    } catch (error) {
      if (error.name === "AbortError") {
        toast("Cancelled");
        restoreOutput();
      } else if (error instanceof TypeError) {
        renderError({
          message: "Could not reach the API.",
          detail: { code: "network_error", hint: "Check your connection and that the service is running." },
        });
      } else {
        renderError(error);
      }
    } finally {
      state.loading = false;
      state.controller = null;
      stopTimer();
      setSubmitLoading(false);
    }
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  function init() {
    try {
      keyInput.value = localStorage.getItem(STORAGE_KEY) || "";
      urlInput.value = localStorage.getItem(STORAGE_URL) || "";
    } catch {
      /* ignore */
    }

    $("scrape-form").addEventListener("submit", runScrape);

    document.querySelectorAll(".example-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        urlInput.value = chip.dataset.url;
        urlInput.focus();
      });
    });

    $("toggle-key").addEventListener("click", () => {
      const show = keyInput.type === "password";
      keyInput.type = show ? "text" : "password";
      $("eye-icon").classList.toggle("hidden", show);
      $("eye-off-icon").classList.toggle("hidden", !show);
      $("toggle-key").setAttribute("aria-label", show ? "Hide API key" : "Show API key");
    });

    $("check-key").addEventListener("click", checkKey);

    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") runScrape();
    });

    pingHealth();
    if (keyInput.value.trim()) checkKey();
  }

  init();
})();
