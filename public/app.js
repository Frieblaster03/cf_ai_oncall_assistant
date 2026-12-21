// Chat UI for the on-call assistant. Vanilla JS, no build step: served as a static
// asset by the same Worker. Talks to /api/* (JSON) and /api/incidents/:id/ws (WebSocket).
// Event shapes match ServerEvent / ClientEvent in src/lib/types.ts.

const $ = (id) => document.getElementById(id);
const els = {
  list: $("incident-list"),
  newForm: $("new-incident"),
  newTitle: $("new-title"),
  header: $("incident-header"),
  title: $("incident-title"),
  status: $("incident-status"),
  id: $("incident-id"),
  conn: $("conn"),
  resolveBtn: $("resolve-btn"),
  empty: $("empty"),
  messages: $("messages"),
  composer: $("composer"),
  input: $("input"),
  sendBtn: $("send-btn"),
  hint: $("composer-hint"),
  pm: $("postmortem"),
  pmDetails: $("postmortem-details"),
  pmLabel: $("postmortem-label"),
  pmBody: $("postmortem-body"),
  dialog: $("resolve-dialog"),
  fixNote: $("fix-note"),
  toast: $("toast"),
};

const state = {
  incidents: [],
  current: null, // IncidentDetail
  ws: null,
  streamingEl: null, // assistant bubble currently receiving tokens
  streamText: "",
  pendingMemory: [], // matches announced before the answer streams
  retry: 0,
};

// ------------------------------------------------------------------ API

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ------------------------------------------------------------- Sidebar

async function loadIncidents() {
  state.incidents = await api("/api/incidents");
  renderSidebar();
}

function renderSidebar() {
  els.list.replaceChildren();
  if (state.incidents.length === 0) {
    const li = document.createElement("li");
    li.className = "empty-list";
    li.textContent = "No incidents yet. Quiet pager.";
    els.list.append(li);
    return;
  }
  for (const inc of state.incidents) {
    const li = document.createElement("li");
    li.className = inc.status + (state.current?.id === inc.id ? " active" : "");
    li.innerHTML = `<span class="dot"></span><span class="t"></span><span class="meta"></span>`;
    li.querySelector(".t").textContent = inc.title;
    li.querySelector(".meta").textContent =
      `${inc.id} · ${fmtDate(inc.createdAt)}` + (inc.status === "resolved" ? " · resolved" : "");
    li.title = inc.fixNote ? `Fix: ${inc.fixNote}` : inc.title;
    li.onclick = () => (location.hash = inc.id);
    els.list.append(li);
  }
}

els.newForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = els.newTitle.value.trim();
  if (!title) return;
  try {
    const inc = await api("/api/incidents", { method: "POST", body: JSON.stringify({ title }) });
    els.newTitle.value = "";
    await loadIncidents();
    location.hash = inc.id;
    setTimeout(() => els.input.focus(), 50);
  } catch (err) {
    toast(err.message);
  }
});

// ------------------------------------------------------- Open incident

async function openIncident(id) {
  closeSocket();
  if (!id) return showEmpty();
  try {
    state.current = await api(`/api/incidents/${id}`);
  } catch (err) {
    toast(err.message);
    return showEmpty();
  }
  els.empty.hidden = true;
  els.header.hidden = false;
  els.composer.hidden = false;
  renderHeader();
  renderPostmortem();
  els.messages.replaceChildren();
  for (const m of state.current.messages) appendMessage(m);
  scrollToBottom();
  renderSidebar();
  connect(id);
}

function showEmpty() {
  state.current = null;
  els.empty.hidden = false;
  els.header.hidden = true;
  els.composer.hidden = true;
  els.pm.hidden = true;
  els.messages.replaceChildren();
  renderSidebar();
}

function renderHeader() {
  const inc = state.current;
  els.title.textContent = inc.title;
  els.id.textContent = inc.id;
  els.status.textContent = inc.status;
  els.status.className = `status-pill ${inc.status}`;
  els.resolveBtn.hidden = inc.status === "resolved";
  els.hint.textContent =
    inc.status === "resolved"
      ? `Resolved ${fmtDate(inc.resolvedAt)} · fix: ${inc.fixNote}`
      : "Logs stay in this incident's Durable Object.";
}

function renderPostmortem() {
  const { postmortemStatus, postmortem } = state.current;
  els.pm.hidden = postmortemStatus === "none";
  if (postmortemStatus === "running") {
    els.pmLabel.textContent = "Postmortem · generating via Workflow…";
    els.pmBody.innerHTML = `<p class="dim">The PostmortemWorkflow is running. This updates live.</p>`;
  } else if (postmortemStatus === "failed") {
    els.pmLabel.textContent = "Postmortem · failed after retries";
    els.pmBody.innerHTML = `<p class="dim">Workers AI kept failing. Check the Workflow instance in the dashboard.</p>`;
  } else if (postmortemStatus === "complete") {
    els.pmLabel.textContent = "Postmortem";
    els.pmBody.innerHTML = renderMarkdown(postmortem || "");
  }
}

// ------------------------------------------------------------ WebSocket

function connect(id) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/incidents/${id}/ws`);
  state.ws = ws;
  setConn("connecting");

  ws.onopen = () => {
    state.retry = 0;
    setConn("up");
  };
  ws.onmessage = (e) => handleEvent(JSON.parse(e.data));
  ws.onclose = () => {
    if (state.ws !== ws) return; // replaced by another incident
    setConn("down");
    // Reconnect with backoff while this incident is still open.
    const delay = Math.min(1000 * 2 ** state.retry++, 15000);
    setTimeout(() => state.current?.id === id && state.ws === ws && connect(id), delay);
  };
}

function closeSocket() {
  const ws = state.ws;
  state.ws = null;
  if (ws) ws.close(1000, "switch");
  finishStreaming();
}

function setConn(s) {
  els.conn.className = `conn ${s === "up" ? "up" : s === "down" ? "down" : ""}`;
  els.conn.title = `WebSocket: ${s}`;
}

function handleEvent(ev) {
  switch (ev.type) {
    case "user_message":
      // The server echoes every user message to every socket (multi-responder sync).
      if (!els.messages.querySelector(`[data-id="${ev.message.id}"]`)) appendMessage(ev.message);
      setBusy(true);
      break;
    case "memory":
      state.pendingMemory = ev.matches;
      startStreaming();
      break;
    case "token":
      if (!state.streamingEl) startStreaming();
      state.streamText += String(ev.text ?? "");
      scheduleRender();
      break;
    case "done":
      finishStreaming(ev.message);
      setBusy(false);
      break;
    case "error":
      finishStreaming();
      setBusy(false);
      toast(ev.error);
      break;
    case "status":
      Object.assign(state.current, ev.incident, { postmortemStatus: ev.postmortemStatus });
      renderHeader();
      renderPostmortem();
      loadIncidents();
      break;
    case "postmortem":
      state.current.postmortem = ev.markdown;
      state.current.postmortemStatus = "complete";
      renderPostmortem();
      els.pmDetails.open = true;
      break;
  }
}

// -------------------------------------------------------------- Messages

els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  send();
});
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    send();
  }
});

function send() {
  const content = els.input.value.trim();
  if (!content || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify({ type: "user_message", content }));
  els.input.value = "";
  setBusy(true);
}

function setBusy(busy) {
  els.sendBtn.disabled = busy;
  els.sendBtn.textContent = busy ? "Thinking…" : "Send";
}

function appendMessage(m) {
  const el = messageShell(m.role);
  el.dataset.id = m.id;
  const bubble = el.querySelector(".bubble");
  if (m.role === "user") {
    bubble.textContent = m.content;
  } else {
    if (m.memory?.length) el.insertBefore(renderRecall(m.memory), bubble);
    bubble.innerHTML = renderMarkdown(m.content);
    wireCopyButtons(bubble);
  }
  els.messages.append(el);
  scrollToBottom();
  return el;
}

function messageShell(role) {
  const el = document.createElement("article");
  el.className = `msg ${role}`;
  el.innerHTML = `<div class="who">${role === "user" ? "you" : "assistant · llama-3.3-70b"}</div><div class="bubble${role === "assistant" ? " md" : ""}"></div>`;
  return el;
}

function startStreaming() {
  if (state.streamingEl) return;
  const el = messageShell("assistant");
  el.classList.add("streaming");
  if (state.pendingMemory.length) el.insertBefore(renderRecall(state.pendingMemory), el.querySelector(".bubble"));
  state.streamingEl = el;
  state.streamText = "";
  els.messages.append(el);
  scrollToBottom();
}

let renderQueued = false;
function scheduleRender() {
  // Re-render markdown at most once per frame while tokens stream in.
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (!state.streamingEl) return;
    state.streamingEl.querySelector(".bubble").innerHTML = renderMarkdown(state.streamText);
    scrollToBottom();
  });
}

function finishStreaming(message) {
  const el = state.streamingEl;
  state.streamingEl = null;
  state.pendingMemory = [];
  if (!el) return;
  el.classList.remove("streaming");
  if (message) {
    el.dataset.id = message.id;
    el.querySelector(".bubble").innerHTML = renderMarkdown(message.content);
    wireCopyButtons(el);
  } else if (!state.streamText) {
    el.remove();
  }
}

function renderRecall(matches) {
  const wrap = document.createElement("div");
  wrap.className = "recall";
  for (const m of matches) {
    const item = document.createElement("div");
    item.className = "recall-item";
    item.innerHTML = `<b>Recalled:</b> <span class="t"></span> <span class="dim">(${m.id}, resolved ${fmtDate(m.resolvedAt)}, score ${m.score})</span><br/>Fix: <span class="f"></span><div class="sig"></div>`;
    item.querySelector(".t").textContent = m.title;
    item.querySelector(".f").textContent = m.fixNote;
    item.querySelector(".sig").textContent = "shared: " + m.shared.slice(0, 8).join(" · ");
    item.style.cursor = "pointer";
    item.onclick = () => (location.hash = m.id);
    wrap.append(item);
  }
  return wrap;
}

// --------------------------------------------------------------- Resolve

els.resolveBtn.addEventListener("click", () => {
  els.fixNote.value = "";
  els.dialog.showModal();
  els.fixNote.focus();
});

els.dialog.addEventListener("close", async () => {
  if (els.dialog.returnValue !== "confirm" || !state.current) return;
  const fixNote = els.fixNote.value.trim();
  if (!fixNote) return;
  try {
    await api(`/api/incidents/${state.current.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ fixNote }),
    });
    // The DO broadcasts a `status` event; refresh anyway in case the socket is down.
    await openIncident(state.current.id);
  } catch (err) {
    toast(err.message);
  }
});

// -------------------------------------------------------------- Helpers

function fmtDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

let toastTimer;
function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 5000);
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Minimal, safe Markdown renderer (everything is HTML-escaped first).
 * Handles fenced code, inline code, bold, headings, bullet/numbered lists, paragraphs:
 * enough for model output without pulling a dependency into a no-build UI.
 */
function renderMarkdown(src) {
  const out = [];
  const parts = src.split(/```/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      // Inside a fence: drop the language tag line.
      const code = part.replace(/^[\w+-]*\n/, "");
      out.push(`<pre><button class="copy" type="button">copy</button><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
      return;
    }
    let list = null;
    const flush = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    for (const raw of part.split("\n")) {
      const line = inline(escapeHtml(raw));
      let m;
      if ((m = raw.match(/^(#{1,3})\s+(.*)/))) {
        flush();
        out.push(`<h${m[1].length}>${inline(escapeHtml(m[2]))}</h${m[1].length}>`);
      } else if ((m = raw.match(/^\s*[-*]\s+(.*)/))) {
        if (list !== "ul") (flush(), out.push("<ul>"), (list = "ul"));
        out.push(`<li>${inline(escapeHtml(m[1]))}</li>`);
      } else if ((m = raw.match(/^\s*\d+[.)]\s+(.*)/))) {
        if (list !== "ol") (flush(), out.push("<ol>"), (list = "ol"));
        out.push(`<li>${inline(escapeHtml(m[1]))}</li>`);
      } else if (raw.trim() === "") {
        flush();
      } else {
        flush();
        out.push(`<p>${line}</p>`);
      }
    }
    flush();
  });
  return out.join("");
}

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function wireCopyButtons(root) {
  root.querySelectorAll("pre .copy").forEach((btn) => {
    btn.onclick = () => {
      navigator.clipboard?.writeText(btn.nextElementSibling.textContent);
      btn.textContent = "copied";
      setTimeout(() => (btn.textContent = "copy"), 1200);
    };
  });
}

// Copy buttons inside streamed content are wired on finish; delegate as a fallback.
els.messages.addEventListener("click", (e) => {
  const btn = e.target.closest?.("pre .copy");
  if (btn && !btn.onclick) navigator.clipboard?.writeText(btn.nextElementSibling.textContent);
});

// ------------------------------------------------------------------ Boot

window.addEventListener("hashchange", () => openIncident(location.hash.slice(1)));
loadIncidents()
  .then(() => openIncident(location.hash.slice(1)))
  .catch((err) => toast(`Failed to load incidents: ${err.message}`));
