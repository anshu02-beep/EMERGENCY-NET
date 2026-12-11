/**
 * EmergencyNet Multi-Page Command Centre Controller
 * Single source of truth: FastAPI backend REST APIs.
 */
(function () {
  "use strict";

  const NODE_TYPE_LABELS = {
    command_center: "Control Centre",
    tower: "Cellular Tower",
    relay: "Relay Station",
    hospital: "Hospital",
    shelter: "Emergency Shelter",
    village: "Village Settlement",
  };

  const PAGES = [
    "overview",
    "twin",
    "infrastructure",
    "comms",
    "simulation",
    "reports",
  ];

  const appState = {
    currentPage: "overview",
    network: null,
    messagesData: null,
    lastMessage: null,
    selectedItem: null, // { kind: 'node' | 'link', id: string }
    twin: null,
    busy: false,
    pendingModalFn: null,
    msgFilter: "ALL",
    eventFilter: "ALL",
    selectedBufferNode: "R2",
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(val) {
    return String(val ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function showToast(msg, kind = "info") {
    const bar = $("toast-bar");
    bar.className = `toast-bar visible ${kind}`;
    $("toast-text").textContent = msg;
    $("toast-meta").textContent = appState.busy ? "Working..." : "";
  }

  function setBusy(busy, msg = "") {
    appState.busy = busy;
    document.querySelectorAll("button[data-lockable]").forEach((b) => {
      b.disabled = busy;
    });
    if (busy) {
      showToast(msg || "Syncing with backend...", "info");
    }
  }

  async function apiRequest(url, options = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch (_e) {
      payload = null;
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      if (payload && payload.detail) {
        msg = Array.isArray(payload.detail)
          ? payload.detail.map((d) => d.msg || JSON.stringify(d)).join("; ")
          : String(payload.detail);
      }
      throw new Error(msg);
    }
    return payload;
  }

  /* ---------------- NAVIGATION ---------------- */
  function navigateTo(page) {
    if (!PAGES.includes(page)) page = "overview";
    appState.currentPage = page;
    window.location.hash = page;

    document.querySelectorAll(".page-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === `page-${page}`);
    });
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.page === page);
    });

    $("nav-links").classList.remove("open");

    if (page === "twin" && appState.twin) {
      setTimeout(() => appState.twin.resize(), 30);
    }
  }

  /* ---------------- MODAL ---------------- */
  function openConfirmModal(title, body, onConfirm) {
    $("modal-title").textContent = title;
    $("modal-body").textContent = body;
    appState.pendingModalFn = onConfirm;
    $("confirm-modal").classList.add("open");
  }

  function closeConfirmModal() {
    $("confirm-modal").classList.remove("open");
    appState.pendingModalFn = null;
  }

  /* ---------------- SHARED GEOGRAPHICAL SVG RENDERER ---------------- */
  function buildGeoSvg(network, options = {}) {
    const { showFloodOverlay = false, showIsolationOverlay = false } = options;
    const nodesById = Object.fromEntries(network.nodes.map((n) => [n.id, n]));
    const disconnected = new Set(network.connectivity?.disconnected_nodes || []);
    const highlightLinks = new Set(appState.lastMessage?.links_used || []);

    const sx = (x) => ((x - 80) / 1820) * 800;
    const sy = (y) => ((y - 90) / 760) * 340;

    let svg = `<svg viewBox="0 0 800 340" class="geo-preview-svg" aria-label="Geographical Network Map">`;
    // Natural background terrain & contour bands
    svg += `<rect width="800" height="340" fill="#DDE8DA"/>`;
    svg += `<path d="M0,45 Q220,15 410,55 T800,35 L800,0 L0,0 Z" fill="#C7D7C3"/>`;
    svg += `<path d="M0,290 Q240,255 480,295 T800,275 L800,340 L0,340 Z" fill="#CFDDCB"/>`;
    // River
    svg += `<path d="M0,108 Q160,48 250,42 T480,95 T800,82" fill="none" stroke="#258F91" stroke-width="14" stroke-opacity="0.68" stroke-linecap="round"/>`;

    // Flood overlay around T1 when scenario is tower_flooded or T1 down
    const t1 = nodesById.T1;
    if (showFloodOverlay && t1 && (network.scenario === "tower_flooded" || !t1.active)) {
      const fx = sx(t1.x);
      const fy = sy(t1.y);
      svg += `<ellipse cx="${fx}" cy="${fy}" rx="74" ry="44" fill="#258F91" fill-opacity="0.38" stroke="#E6A23C" stroke-width="2" stroke-dasharray="5,4"/>`;
      svg += `<text x="${fx}" y="${fy + 34}" text-anchor="middle" font-size="11" font-weight="700" fill="#8A5610">FLOOD ZONE (T1)</text>`;
    }

    // Isolation zone overlay around disconnected nodes
    if (showIsolationOverlay && disconnected.size > 0) {
      disconnected.forEach((nid) => {
        const dn = nodesById[nid];
        if (!dn) return;
        const dx = sx(dn.x);
        const dy = sy(dn.y);
        svg += `<circle cx="${dx}" cy="${dy}" r="36" fill="#D9534F" fill-opacity="0.16" stroke="#D9534F" stroke-width="2" stroke-dasharray="4,3"/>`;
      });
    }

    // Links
    network.links.forEach((lnk) => {
      const a = nodesById[lnk.source];
      const b = nodesById[lnk.target];
      if (!a || !b) return;
      let stroke = "#258F91";
      let width = 2.4;
      let dash = "";
      if (highlightLinks.has(lnk.id)) {
        stroke = "#2B8CBE";
        width = 4.5;
      } else if (!lnk.active) {
        stroke = "#7A8680";
        dash = 'stroke-dasharray="5,4"';
        width = 1.8;
      } else if (!lnk.usable) {
        stroke = "#D9534F";
        dash = 'stroke-dasharray="5,4"';
        width = 2.0;
      } else if (lnk.congestion >= 0.4) {
        stroke = "#E6A23C";
        width = 3.2;
      }
      svg += `<line x1="${sx(a.x)}" y1="${sy(a.y)}" x2="${sx(b.x)}" y2="${sy(b.y)}" stroke="${stroke}" stroke-width="${width}" ${dash}/>`;
    });

    // Nodes
    network.nodes.forEach((n) => {
      const cx = sx(n.x);
      const cy = sy(n.y);
      const offline = !n.active || n.battery <= 0;
      const isDisc = disconnected.has(n.id);
      const fill = offline ? "#7A8680" : isDisc ? "#D9534F" : "#245B45";
      svg += `<circle cx="${cx}" cy="${cy}" r="11" fill="${fill}" stroke="#F4F6F1" stroke-width="2.2"/>`;
      svg += `<text x="${cx}" y="${cy - 15}" text-anchor="middle" font-size="11" font-weight="700" fill="#1B2A22">${escapeHtml(n.id)} (${Math.round(n.battery)}%)</text>`;
    });

    svg += `</svg>`;
    return svg;
  }

  /* ---------------- RENDER TOPBAR ---------------- */
  function renderTopbar(network) {
    const conn = network.connectivity;
    const disc = conn.disconnected_nodes || [];
    const stats = network.stats;

    $("top-tick").textContent = `Tick ${network.tick}`;
    $("top-scenario").textContent = `Scenario: ${network.scenario}`;

    const statusEl = $("top-status");
    if (conn.all_connected && stats.active_nodes === stats.total_nodes) {
      statusEl.className = "meta-pill status-ok";
      statusEl.innerHTML = `<span class="dot"></span>Operational`;
    } else if (conn.all_connected) {
      statusEl.className = "meta-pill status-warn";
      statusEl.innerHTML = `<span class="dot"></span>Degraded (Rerouting)`;
    } else {
      statusEl.className = "meta-pill status-danger";
      statusEl.innerHTML = `<span class="dot"></span>${disc.length} Disconnected`;
    }
  }

  /* ---------------- PAGE 1: COMMAND OVERVIEW ---------------- */
  function renderOverviewPage(network, messagesData) {
    const stats = network.stats;
    const disc = network.connectivity?.disconnected_nodes || [];
    const healthLabel =
      disc.length > 0
        ? "Critical"
        : stats.active_nodes < stats.total_nodes || stats.usable_links < stats.total_links
        ? "Degraded"
        : "Healthy";

    $("ov-health").textContent = healthLabel;
    $("ov-health").style.color =
      healthLabel === "Healthy"
        ? "var(--forest)"
        : healthLabel === "Degraded"
        ? "var(--amber)"
        : "var(--red)";
    $("ov-tick").textContent = network.tick;
    $("ov-nodes").textContent = `${stats.active_nodes} / ${stats.total_nodes}`;
    $("ov-links").textContent = `${stats.usable_links} / ${stats.total_links}`;
    $("ov-delivered").textContent = stats.delivered_messages;
    $("ov-queued").textContent = stats.queued_messages;
    $("ov-disconnected").textContent = disc.length;
    $("ov-disconnected-note").textContent = disc.length ? disc.join(", ") : "All nodes reachable";

    $("ov-geo-preview").innerHTML = buildGeoSvg(network, {
      showFloodOverlay: true,
      showIsolationOverlay: true,
    });

    const latestEvents = (network.events || []).slice(0, 8);
    $("ov-events").innerHTML = latestEvents.length
      ? latestEvents
          .map(
            (ev) => `
          <div class="event-row">
            <div class="event-row-head">
              <strong>${escapeHtml(ev.event_type)}</strong>
              <span>Tick ${ev.tick}</span>
            </div>
            <div>${escapeHtml(ev.description)}</div>
          </div>`
          )
          .join("")
      : `<div style="color:var(--text-muted);font-size:0.84rem;">No events recorded.</div>`;
  }

  /* ---------------- PAGE 2: 3D DIGITAL TWIN INSPECTOR ---------------- */
  function renderTwinInspector() {
    const box = $("twin-inspector");
    const network = appState.network;
    if (!network || !appState.selectedItem) {
      box.innerHTML = `<div style="font-size:0.84rem;color:var(--text-muted);">Click any 3D structure or communication link on the map to inspect live backend telemetry and toggle status.</div>`;
      return;
    }

    const { kind, id } = appState.selectedItem;
    if (kind === "node") {
      const node = network.nodes.find((n) => n.id === id);
      if (!node) return;
      const isDisc = (network.connectivity?.disconnected_nodes || []).includes(node.id);
      const incidentLoad = network.links
        .filter((l) => l.source === node.id || l.target === node.id)
        .reduce((acc, l) => acc + l.current_load, 0);
      const buf = network.node_buffers?.[node.id] || { count: 0, messages: [] };
      const adjLinks = network.links.filter(
        (l) => l.source === node.id || l.target === node.id
      );

      box.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>${escapeHtml(node.id)} — ${escapeHtml(node.name)}</strong>
          <span class="badge ${node.active ? (isDisc ? "badge-danger" : "badge-ok") : "badge-muted"}">
            ${node.active ? (isDisc ? "Disconnected" : "Active") : "Disabled"}
          </span>
        </div>
        <div class="inspector-kv">
          <div class="inspector-cell"><span>Category</span><strong>${escapeHtml(NODE_TYPE_LABELS[node.type] || node.type)}</strong></div>
          <div class="inspector-cell"><span>Battery</span><strong>${node.battery.toFixed(1)}%</strong></div>
          <div class="inspector-cell"><span>Range</span><strong>${node.range} m</strong></div>
          <div class="inspector-cell"><span>Incident Load</span><strong>${incidentLoad.toFixed(0)} kbps</strong></div>
          <div class="inspector-cell"><span>Buffered Msgs</span><strong style="color:${buf.count ? "var(--amber)" : "var(--forest-dark)"};">${buf.count}</strong></div>
          <div class="inspector-cell"><span>Reachable</span><strong>${isDisc ? "No" : "Yes"}</strong></div>
        </div>
        <div style="font-size:0.78rem;">
          <strong>Connections:</strong>
          ${adjLinks
            .map(
              (l) =>
                `<span class="badge ${l.usable ? "badge-ok" : l.active ? "badge-danger" : "badge-muted"}" style="margin:2px;">${escapeHtml(l.id)}</span>`
            )
            .join("")}
        </div>
        ${
          buf.count > 0
            ? `<div style="font-size:0.78rem;background:var(--sand-light);padding:7px;border-radius:5px;">
                <strong>Stored in ${escapeHtml(node.id)} Buffer:</strong>
                ${buf.messages
                  .map(
                    (bm) =>
                      `<div style="margin-top:3px;">#${bm.id} ${escapeHtml(bm.source)}&rarr;${escapeHtml(bm.target)} [${escapeHtml(bm.priority)}] (retries: ${bm.retries})</div>`
                  )
                  .join("")}
              </div>`
            : ""
        }
        <button class="btn ${node.active ? "btn-red" : "btn-forest"}" data-lockable="1" id="twin-toggle-selected">
          ${node.active ? "Disable Node" : "Enable Node"}
        </button>
      `;
      $("twin-toggle-selected").addEventListener("click", () => toggleNode(node.id));
    } else if (kind === "link") {
      const link = network.links.find((l) => l.id === id);
      if (!link) return;
      box.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>Link ${escapeHtml(link.id)}</strong>
          <span class="badge ${link.usable ? "badge-ok" : link.active ? "badge-danger" : "badge-muted"}">
            ${link.usable ? "Usable" : link.active ? "Unavailable" : "Disabled"}
          </span>
        </div>
        <div class="inspector-kv">
          <div class="inspector-cell"><span>Endpoints</span><strong>${escapeHtml(link.source)} &harr; ${escapeHtml(link.target)}</strong></div>
          <div class="inspector-cell"><span>Bandwidth</span><strong>${link.bandwidth} kbps</strong></div>
          <div class="inspector-cell"><span>Current Load</span><strong>${link.current_load} kbps</strong></div>
          <div class="inspector-cell"><span>Congestion</span><strong>${(link.congestion * 100).toFixed(1)}%</strong></div>
          <div class="inspector-cell"><span>Latency</span><strong>${link.latency} ms</strong></div>
          <div class="inspector-cell"><span>Packet Loss</span><strong>${link.packet_loss}%</strong></div>
          <div class="inspector-cell"><span>Link Cost</span><strong>${link.cost}</strong></div>
        </div>
        <button class="btn ${link.active ? "btn-red" : "btn-forest"}" data-lockable="1" id="twin-toggle-selected">
          ${link.active ? "Disable Link" : "Enable Link"}
        </button>
      `;
      $("twin-toggle-selected").addEventListener("click", () => toggleLink(link.id));
    }
  }

  function renderTwinRouteCard() {
    const el = $("twin-route-card");
    const msg = appState.lastMessage;
    if (!msg) {
      el.innerHTML = `<div style="font-size:0.83rem;color:var(--text-muted);">No message dispatched yet. Use Communication Centre to animate a live route.</div>`;
      return;
    }
    const routeText = msg.path && msg.path.length ? msg.path.join(" -> ") : "Queued (no path)";
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span class="badge ${msg.status === "DELIVERED" ? "badge-ok" : "badge-warn"}">${escapeHtml(msg.status)}</span>
        <span class="badge badge-info">${escapeHtml(msg.priority)}</span>
      </div>
      <div style="font-size:0.82rem;margin-top:6px;"><strong>${escapeHtml(msg.source)} &rarr; ${escapeHtml(msg.target)}</strong> (${msg.size} kbps)</div>
      <div style="font-size:0.82rem;color:var(--teal);font-weight:700;margin-top:3px;">${escapeHtml(routeText)}</div>
      <div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">${escapeHtml(msg.reason)}</div>
    `;
  }

  /* ---------------- PAGE 3: NETWORK INFRASTRUCTURE ---------------- */
  function renderInfrastructurePage(network) {
    const conn = network.connectivity;
    const disc = conn.disconnected_nodes || [];
    $("infra-connectivity-banner").innerHTML = conn.all_connected
      ? `<span class="badge badge-ok">All 10 Nodes Reachable from CC</span> <span style="font-size:0.83rem;color:var(--text-muted);">BFS connectivity check confirmed full mesh reachability.</span>`
      : `<span class="badge badge-danger">Disconnected Component(s) Detected</span> <span style="font-size:0.83rem;">Unreachable from CC: <strong>${escapeHtml(disc.join(", "))}</strong></span>`;

    // Nodes table
    $("infra-nodes-body").innerHTML = network.nodes
      .map((n) => {
        const isDisc = disc.includes(n.id);
        const incidentLoad = network.links
          .filter((l) => l.source === n.id || l.target === n.id)
          .reduce((acc, l) => acc + l.current_load, 0);
        const batColor = n.battery <= 0 ? "var(--red)" : n.battery <= 30 ? "var(--amber)" : "var(--forest)";
        const statusBadge = !n.active
          ? `<span class="badge badge-muted">Disabled</span>`
          : n.battery <= 0
          ? `<span class="badge badge-danger">0% Battery</span>`
          : isDisc
          ? `<span class="badge badge-danger">Disconnected</span>`
          : `<span class="badge badge-ok">Active</span>`;

        return `
          <tr>
            <td><strong>${escapeHtml(n.id)}</strong></td>
            <td>${escapeHtml(n.name)}</td>
            <td>${escapeHtml(NODE_TYPE_LABELS[n.type] || n.type)}</td>
            <td>${statusBadge}</td>
            <td>
              <span class="meter"><span class="meter-fill" style="width:${n.battery}%;background:${batColor};"></span></span>
              ${n.battery.toFixed(1)}%
            </td>
            <td>${incidentLoad.toFixed(0)} kbps</td>
            <td>${n.range} m</td>
            <td>(${n.x}, ${n.y})</td>
            <td>
              <button class="btn btn-sm ${n.active ? "btn-red" : "btn-forest"}" data-lockable="1" data-toggle-node="${escapeHtml(n.id)}">
                ${n.active ? "Disable" : "Enable"}
              </button>
            </td>
          </tr>`;
      })
      .join("");

    // Links table
    $("infra-links-body").innerHTML = network.links
      .map((l) => {
        const congPct = (l.congestion * 100).toFixed(1);
        const congColor = l.congestion >= 0.8 ? "var(--red)" : l.congestion >= 0.4 ? "var(--amber)" : "var(--teal)";
        const statusBadge = !l.active
          ? `<span class="badge badge-muted">Disabled</span>`
          : !l.usable
          ? `<span class="badge badge-danger">Unavailable</span>`
          : l.congestion >= 0.4
          ? `<span class="badge badge-warn">Congested</span>`
          : `<span class="badge badge-ok">Usable</span>`;

        return `
          <tr>
            <td><strong>${escapeHtml(l.id)}</strong></td>
            <td>${escapeHtml(l.source)} &harr; ${escapeHtml(l.target)}</td>
            <td>${statusBadge}</td>
            <td>${l.bandwidth} kbps</td>
            <td>${l.current_load} kbps</td>
            <td>
              <span class="meter"><span class="meter-fill" style="width:${Math.min(100, l.congestion * 100)}%;background:${congColor};"></span></span>
              ${congPct}%
            </td>
            <td>${l.latency} ms</td>
            <td>${l.packet_loss}%</td>
            <td>${l.cost}</td>
            <td>
              <button class="btn btn-sm ${l.active ? "btn-red" : "btn-forest"}" data-lockable="1" data-toggle-link="${escapeHtml(l.id)}">
                ${l.active ? "Disable" : "Enable"}
              </button>
            </td>
          </tr>`;
      })
      .join("");
  }

  /* ---------------- PAGE 4: COMMUNICATION CENTRE ---------------- */
  function populateCommsSelectors(nodes) {
    const src = $("comms-source");
    const dst = $("comms-target");
    if (src.options.length > 0) return;

    nodes.forEach((n) => {
      src.add(new Option(`${n.id} — ${n.name}`, n.id));
      dst.add(new Option(`${n.id} — ${n.name}`, n.id));
    });
    src.value = "CC";
    dst.value = "H";
  }

  function renderDeliveryResult(msg) {
    const box = $("comms-result");
    if (!msg) {
      box.innerHTML = `<div style="font-size:0.85rem;color:var(--text-muted);">Send a message to compute shortest path, delay, delivery probability, and routing explanation via the backend.</div>`;
      return;
    }

    const hasPath = Array.isArray(msg.path) && msg.path.length > 0;
    const statusClass =
      msg.status === "DELIVERED"
        ? "badge-ok"
        : msg.status === "QUEUED" || msg.status === "FORWARDING"
        ? "badge-warn"
        : "badge-danger";
    const delayStr = msg.delay_ms !== null && msg.delay_ms !== undefined ? `${msg.delay_ms} ms` : "Pending";
    const probStr = `${(msg.delivery_probability * 100).toFixed(2)}%`;
    const ackText = msg.ack_received
      ? `Confirmed (${msg.ack_at ? msg.ack_at.slice(11, 19) + " UTC" : "ACK"})`
      : "Pending Destination ACK";
    const routeLabel =
      msg.status === "DELIVERED"
        ? hasPath
          ? msg.path.join(" -> ")
          : "Delivered"
        : hasPath
        ? `Forwarded to ${msg.current_node} (${msg.path.join(" -> ")})`
        : `Buffered at ${msg.current_node || msg.source}`;

    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span class="badge ${statusClass}" style="font-size:0.84rem;padding:4px 11px;">${escapeHtml(msg.status)}</span>
        <span class="badge badge-info">Priority: ${escapeHtml(msg.priority)}</span>
      </div>
      <div class="inspector-kv">
        <div class="inspector-cell"><span>Source &rarr; Destination</span><strong>${escapeHtml(msg.source)} &rarr; ${escapeHtml(msg.target)} (${msg.size} kbps)</strong></div>
        <div class="inspector-cell"><span>Route / Storage Node</span><strong>${escapeHtml(routeLabel)}</strong></div>
        <div class="inspector-cell"><span>Current Holder</span><strong>${escapeHtml(msg.current_node || msg.source)}</strong></div>
        <div class="inspector-cell"><span>Destination ACK</span><strong>${escapeHtml(ackText)}</strong></div>
        <div class="inspector-cell"><span>Delivery Delay</span><strong>${escapeHtml(delayStr)}</strong></div>
        <div class="inspector-cell"><span>Delivery Probability</span><strong>${escapeHtml(probStr)}</strong></div>
        <div class="inspector-cell"><span>Retries / Max</span><strong>${msg.retries} / ${msg.max_retries || 15}</strong></div>
        <div class="inspector-cell"><span>TTL Window</span><strong>${msg.ttl_ticks || 10} ticks (created t=${msg.tick_created})</strong></div>
      </div>
      <div class="explanation-note">
        <strong>${msg.status === "DELIVERED" ? "Routing Explanation:" : "Queue / Status Reason:"}</strong>
        ${escapeHtml(msg.reason)}
      </div>
      <div>
        <button class="btn btn-teal btn-sm" id="btn-view-in-twin">Visualize Route in 3D Digital Twin</button>
      </div>
    `;

    $("btn-view-in-twin").addEventListener("click", () => {
      if (appState.twin) appState.twin.visualizeMessage(msg);
      navigateTo("twin");
    });
  }

  function renderBufferMonitor(network, messagesData) {
    const msgs = messagesData.messages || [];
    const queued = msgs.filter((m) => m.status === "QUEUED" || m.status === "FORWARDING");
    const delivered = msgs.filter((m) => m.status === "DELIVERED");
    const recovered = delivered.filter((m) => m.retries > 0);
    const awaitingRetry = queued.length;
    const prioOrder = { Critical: 0, High: 1, Normal: 2 };
    const sortedPending = [...queued].sort(
      (a, b) => (prioOrder[a.priority] ?? 2) - (prioOrder[b.priority] ?? 2) || a.id - b.id
    );
    const highestPending = sortedPending[0] ? `#${sortedPending[0].id} (${sortedPending[0].priority})` : "None";
    const oldestPending = queued.length ? `#${queued[queued.length - 1].id} (t=${queued[queued.length - 1].tick_created})` : "None";
    const totalRetries = msgs.reduce((acc, m) => acc + (m.retries || 0), 0);
    const lastAttempt = msgs.reduce(
      (maxT, m) => (m.last_attempt_tick !== null && m.last_attempt_tick > maxT ? m.last_attempt_tick : maxT),
      -1
    );

    $("buf-recovered-badge").textContent = `${recovered.length} recovered`;
    $("buf-kpis").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">Queued</div><div class="kpi-val">${queued.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">Delivered</div><div class="kpi-val">${delivered.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">Awaiting Retry</div><div class="kpi-val">${awaitingRetry}</div></div>
      <div class="kpi-box"><div class="kpi-label">Recovered</div><div class="kpi-val">${recovered.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">Highest Priority</div><div class="kpi-val" style="font-size:0.95rem;">${escapeHtml(highestPending)}</div></div>
      <div class="kpi-box"><div class="kpi-label">Oldest Pending</div><div class="kpi-val" style="font-size:0.95rem;">${escapeHtml(oldestPending)}</div></div>
      <div class="kpi-box"><div class="kpi-label">Retry Attempts</div><div class="kpi-val">${totalRetries}</div><div class="kpi-note">${lastAttempt >= 0 ? `Last tick ${lastAttempt}` : "No retries yet"}</div></div>
    `;

    const buffers = network.node_buffers || {};
    $("buf-node-buttons").innerHTML = network.nodes
      .map((n) => {
        const cnt = buffers[n.id]?.count || 0;
        const activeCls = appState.selectedBufferNode === n.id ? "btn-forest" : cnt > 0 ? "btn-amber" : "";
        return `<button type="button" class="btn btn-sm ${activeCls}" data-buffer-node="${escapeHtml(n.id)}">${escapeHtml(n.id)} (${cnt})</button>`;
      })
      .join("");

    const selId = appState.selectedBufferNode || "R2";
    const selBuf = buffers[selId] || { node_id: selId, count: 0, messages: [] };
    $("buf-node-detail").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>Node ${escapeHtml(selId)} Pending Buffer</strong>
        <span class="badge ${selBuf.count > 0 ? "badge-warn" : "badge-ok"}">${selBuf.count} stored</span>
      </div>
      ${
        selBuf.count > 0
          ? selBuf.messages
              .map(
                (m) => `
              <div class="event-row">
                <div class="event-row-head">
                  <strong>#${m.id} ${escapeHtml(m.source)} &rarr; ${escapeHtml(m.target)} (${m.size} kbps)</strong>
                  <span class="badge ${m.priority === "Critical" ? "badge-danger" : m.priority === "High" ? "badge-warn" : "badge-info"}">${escapeHtml(m.priority)}</span>
                </div>
                <div style="font-size:0.78rem;color:var(--text-muted);">
                  Retries: ${m.retries} &bull; TTL: ${m.ttl_ticks} ticks (created t=${m.tick_created}) &bull; ${escapeHtml(m.reason)}
                </div>
              </div>`
              )
              .join("")
          : `<div style="font-size:0.83rem;color:var(--text-muted);">No messages currently buffered at ${escapeHtml(selId)}.</div>`
      }
    `;
  }

  function renderCommsPage(messagesData) {
    const list = messagesData.messages || [];
    const queued = list.filter((m) => m.status === "QUEUED" || m.status === "FORWARDING");

    $("comms-pending-count").textContent = `${queued.length} queued`;
    $("comms-pending-list").innerHTML = queued.length
      ? queued
          .map(
            (m) => `
          <div class="event-row">
            <div class="event-row-head">
              <strong>#${m.id} ${escapeHtml(m.source)} &rarr; ${escapeHtml(m.target)} (${m.size} kbps) &bull; At ${escapeHtml(m.current_node || m.source)}</strong>
              <span class="badge ${m.priority === "Critical" ? "badge-danger" : m.priority === "High" ? "badge-warn" : "badge-info"}">${escapeHtml(m.priority)}</span>
            </div>
            <div style="color:var(--text-muted);font-size:0.79rem;">Retries: ${m.retries}/${m.max_retries || 15} &bull; TTL: ${m.ttl_ticks || 10}t &bull; ${escapeHtml(m.reason)}</div>
          </div>`
          )
          .join("")
      : `<div style="font-size:0.83rem;color:var(--text-muted);">No pending messages in store-and-forward queue.</div>`;

    $("comms-history-count").textContent = `${list.length} total`;
    $("comms-history-body").innerHTML = list.length
      ? list
          .map((m) => {
            const pathText = m.path && m.path.length ? m.path.join(" -> ") : `At ${m.current_node || m.source}`;
            const routeText = m.status === "DELIVERED" ? pathText : `[${m.current_node || m.source}] ${pathText}`;
            const delayText = m.delay_ms !== null && m.delay_ms !== undefined ? `${m.delay_ms} ms` : "—";
            const statusCls =
              m.status === "DELIVERED"
                ? "badge-ok"
                : m.status === "QUEUED" || m.status === "FORWARDING"
                ? "badge-warn"
                : "badge-danger";
            return `
              <tr data-inspect-msg="${m.id}" style="cursor:pointer;" title="Click to inspect & visualize in 3D">
                <td>#${m.id}</td>
                <td>${escapeHtml(m.source)} &rarr; ${escapeHtml(m.target)}</td>
                <td><span class="badge ${m.priority === "Critical" ? "badge-danger" : m.priority === "High" ? "badge-warn" : "badge-info"}">${escapeHtml(m.priority)}</span></td>
                <td><span class="badge ${statusCls}">${escapeHtml(m.status)}</span></td>
                <td>${escapeHtml(routeText)}</td>
                <td>${m.retries}</td>
                <td>${escapeHtml(delayText)}</td>
              </tr>`;
          })
          .join("")
      : `<tr><td colspan="7" style="color:var(--text-muted);">No messages dispatched yet.</td></tr>`;

    if (appState.network) {
      renderBufferMonitor(appState.network, messagesData);
    }
  }

  /* ---------------- PAGE 5: DISASTER SIMULATION ---------------- */
  function renderSimulationPage(network, messagesData) {
    document.querySelectorAll("[data-scenario-btn]").forEach((card) => {
      const cardEl = card.closest(".scenario-card");
      if (cardEl) {
        cardEl.classList.toggle("active", card.dataset.scenarioBtn === network.scenario);
      }
    });

    $("sim-geo-map").innerHTML = buildGeoSvg(network, {
      showFloodOverlay: true,
      showIsolationOverlay: true,
    });

    const nodesById = Object.fromEntries(network.nodes.map((n) => [n.id, n]));
    const t1 = nodesById.T1;
    const r3 = nodesById.R3;
    const v2 = nodesById.V2;
    const disc = network.connectivity?.disconnected_nodes || [];
    const affectedT1Links = network.links.filter((l) => l.source === "T1" || l.target === "T1");
    const queuedMsgs = (messagesData.messages || []).filter((m) => m.status === "QUEUED");
    const reroutedMsgs = (messagesData.messages || []).filter((m) => m.rerouted);

    $("sim-impact-panel").innerHTML = `
      <div class="inspector-kv">
        <div class="inspector-cell"><span>Active Scenario</span><strong>${escapeHtml(network.scenario)}</strong></div>
        <div class="inspector-cell"><span>Simulation Tick</span><strong>${network.tick}</strong></div>
        <div class="inspector-cell"><span>Tower T1 Status</span><strong>${t1?.active ? "Online" : "Offline (Flooded/Down)"}</strong></div>
        <div class="inspector-cell"><span>Relay R3 Status</span><strong>${r3?.active ? `Online (${r3.battery}%)` : "Offline"}</strong></div>
        <div class="inspector-cell"><span>Village V2 Reachable</span><strong>${disc.includes("V2") ? "Disconnected" : "Connected"}</strong></div>
        <div class="inspector-cell"><span>Queued Messages</span><strong>${queuedMsgs.length}</strong></div>
      </div>
      <div style="font-size:0.81rem;">
        <strong>T1 Incident Links:</strong>
        ${affectedT1Links
          .map(
            (l) =>
              `<span class="badge ${l.usable ? "badge-ok" : "badge-danger"}" style="margin:2px;">${escapeHtml(l.id)}: ${l.usable ? "Usable" : "Down"}</span>`
          )
          .join("")}
      </div>
      ${
        reroutedMsgs.length
          ? `<div class="explanation-note"><strong>Latest Backend Reroute:</strong> ${escapeHtml(reroutedMsgs[0].path.join(" -> "))} — ${escapeHtml(reroutedMsgs[0].reason)}</div>`
          : `<div class="explanation-note">Send a message in Communication Centre or trigger a scenario to observe backend rerouting or store-and-forward queuing.</div>`
      }
    `;
  }

  /* ---------------- PAGE 6: REPORTS & EVENT LOGS ---------------- */
  function renderReportsPage(network, messagesData) {
    const msgs = messagesData.messages || [];
    const total = msgs.length;
    const delivered = msgs.filter((m) => m.status === "DELIVERED").length;
    const queued = msgs.filter((m) => m.status === "QUEUED").length;
    const rerouted = msgs.filter((m) => m.rerouted).length;
    const failed = msgs.filter((m) => m.status === "FAILED").length;
    const delRate = total ? ((delivered / total) * 100).toFixed(1) : "0.0";

    const byPriority = {
      Critical: msgs.filter((m) => m.priority === "Critical").length,
      High: msgs.filter((m) => m.priority === "High").length,
      Normal: msgs.filter((m) => m.priority === "Normal").length,
    };

    $("rep-summary-bars").innerHTML = `
      <div class="inspector-kv" style="margin-bottom:10px;">
        <div class="inspector-cell"><span>Total Messages</span><strong>${total}</strong></div>
        <div class="inspector-cell"><span>Delivery Rate</span><strong>${delRate}%</strong></div>
        <div class="inspector-cell"><span>Delivered / Queued / Failed</span><strong>${delivered} / ${queued} / ${failed}</strong></div>
        <div class="inspector-cell"><span>Rerouted Deliveries</span><strong>${rerouted}</strong></div>
      </div>
      <div class="bar-list">
        ${[
          ["Delivered", delivered, "var(--forest)"],
          ["Queued", queued, "var(--amber)"],
          ["Failed", failed, "var(--red)"],
          ["Critical", byPriority.Critical, "var(--red)"],
          ["High", byPriority.High, "var(--amber)"],
          ["Normal", byPriority.Normal, "var(--teal)"],
        ]
          .map(([label, val, color]) => {
            const pct = total ? Math.round((val / total) * 100) : 0;
            return `
              <div class="bar-row">
                <span>${label}</span>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${color};"></div></div>
                <span>${val} (${pct}%)</span>
              </div>`;
          })
          .join("")}
      </div>
    `;

    $("rep-battery-bars").innerHTML = `
      <div class="bar-list">
        ${network.nodes
          .map((n) => {
            const color = !n.active
              ? "#7A8680"
              : n.battery <= 30
              ? "var(--amber)"
              : "var(--forest)";
            return `
              <div class="bar-row">
                <strong>${escapeHtml(n.id)}</strong>
                <div class="bar-track"><div class="bar-fill" style="width:${n.battery}%;background:${color};"></div></div>
                <span>${n.battery.toFixed(0)}%</span>
              </div>`;
          })
          .join("")}
      </div>
    `;

    // Filtered Message Table
    const filteredMsgs = msgs.filter((m) => {
      if (appState.msgFilter === "DELIVERED") return m.status === "DELIVERED";
      if (appState.msgFilter === "QUEUED") return m.status === "QUEUED" || m.status === "FORWARDING";
      if (appState.msgFilter === "EXPIRED") return m.status === "EXPIRED";
      if (appState.msgFilter === "FAILED") return m.status === "FAILED";
      if (appState.msgFilter === "REROUTED") return m.rerouted;
      return true;
    });

    $("rep-messages-body").innerHTML = filteredMsgs.length
      ? filteredMsgs
          .map(
            (m) => `
          <tr>
            <td>#${m.id}</td>
            <td>${escapeHtml(m.source)} &rarr; ${escapeHtml(m.target)}</td>
            <td><span class="badge ${m.priority === "Critical" ? "badge-danger" : m.priority === "High" ? "badge-warn" : "badge-info"}">${escapeHtml(m.priority)}</span></td>
            <td><span class="badge ${m.status === "DELIVERED" ? "badge-ok" : m.status === "QUEUED" ? "badge-warn" : "badge-danger"}">${escapeHtml(m.status)}</span></td>
            <td>${escapeHtml(m.path && m.path.length ? m.path.join(" -> ") : `At ${m.current_node || m.source}`)}</td>
            <td>${m.delay_ms !== null && m.delay_ms !== undefined ? `${m.delay_ms} ms` : "—"}</td>
            <td style="max-width:300px;">${escapeHtml(m.reason)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="7" style="color:var(--text-muted);">No matching messages.</td></tr>`;

    // Filtered Event Timeline
    const events = network.events || [];
    const RECOVERY_TYPES = new Set([
      "MESSAGE_STORED",
      "MESSAGE_QUEUED",
      "MESSAGE_RETRIED",
      "MESSAGE_DELIVERED",
      "MESSAGE_EXPIRED",
      "MESSAGE_FAILED",
      "NODE_TOGGLE",
      "LINK_TOGGLE",
      "DUPLICATE_PREVENTED",
    ]);
    const filteredEvents = events.filter((ev) => {
      if (appState.eventFilter === "RECOVERY_TIMELINE") return RECOVERY_TYPES.has(ev.event_type);
      if (appState.eventFilter === "FAILURES") {
        return (
          ev.event_type === "BATTERY_DEPLETED" ||
          ev.event_type === "MESSAGE_EXPIRED" ||
          ev.event_type === "MESSAGE_FAILED" ||
          ev.description.includes("disabled") ||
          ev.event_type === "MESSAGE_QUEUED"
        );
      }
      if (appState.eventFilter === "RECOVERIES") {
        return ev.description.includes("activated") || ev.event_type === "MESSAGE_RETRIED";
      }
      if (appState.eventFilter === "MESSAGES") {
        return ev.event_type.startsWith("MESSAGE_");
      }
      if (appState.eventFilter === "SCENARIOS") {
        return ["SCENARIO", "TICK", "RESET", "SEED"].includes(ev.event_type);
      }
      return true;
    });

    $("rep-events-list").innerHTML = filteredEvents.length
      ? filteredEvents
          .map(
            (ev) => `
          <div class="event-row">
            <div class="event-row-head">
              <strong>${escapeHtml(ev.event_type)}</strong>
              <span>Tick ${ev.tick} &bull; ${escapeHtml(ev.created_at.slice(11, 19))} UTC</span>
            </div>
            <div>${escapeHtml(ev.description)}</div>
          </div>`
          )
          .join("")
      : `<div style="color:var(--text-muted);font-size:0.83rem;">No matching events.</div>`;

    const recoveryEvents = events.filter((ev) => RECOVERY_TYPES.has(ev.event_type));
    $("rep-recovery-count").textContent = `${recoveryEvents.length} recovery events`;
    $("rep-recovery-timeline").innerHTML = recoveryEvents.length
      ? recoveryEvents
          .map(
            (ev) => `
          <div class="event-row">
            <div class="event-row-head">
              <strong>${escapeHtml(ev.event_type)}</strong>
              <span>Tick ${ev.tick} &bull; ${escapeHtml(ev.created_at.slice(11, 19))} UTC</span>
            </div>
            <div>${escapeHtml(ev.description)}</div>
          </div>`
          )
          .join("")
      : `<div style="color:var(--text-muted);font-size:0.83rem;">No Store-and-Forward or recovery events recorded yet.</div>`;
  }

  /* ---------------- REFRESH & API ACTIONS ---------------- */
  function renderAll() {
    const network = appState.network;
    const messagesData = appState.messagesData;
    if (!network || !messagesData) return;

    renderTopbar(network);
    populateCommsSelectors(network.nodes);
    renderOverviewPage(network, messagesData);
    renderInfrastructurePage(network);
    renderCommsPage(messagesData);
    renderSimulationPage(network, messagesData);
    renderReportsPage(network, messagesData);
    renderTwinInspector();
    renderTwinRouteCard();

    if (appState.twin) {
      appState.twin.updateNetwork(network);
    }
  }

  async function refreshAll() {
    const [network, messagesData] = await Promise.all([
      apiRequest("/api/network"),
      apiRequest("/api/messages"),
    ]);
    appState.network = network;
    appState.messagesData = messagesData;
    renderAll();
    return { network, messagesData };
  }

  async function toggleNode(nodeId) {
    if (appState.busy) return;
    setBusy(true, `Toggling node ${nodeId}...`);
    try {
      const res = await apiRequest(`/api/nodes/${encodeURIComponent(nodeId)}/toggle`, {
        method: "POST",
      });
      await refreshAll();
      const delivered = res.retry?.delivered?.length || 0;
      if (delivered > 0 && appState.twin) {
        const lastDelivered = res.retry.delivered[res.retry.delivered.length - 1];
        appState.lastMessage = lastDelivered;
        appState.twin.visualizeMessage(lastDelivered);
        renderTwinRouteCard();
      }
      showToast(
        `Node ${nodeId} ${res.node.active ? "enabled" : "disabled"}.${delivered ? ` Retry delivered ${delivered} queued message(s).` : ""}`,
        "success"
      );
    } catch (err) {
      showToast(`Node toggle failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function toggleLink(linkId) {
    if (appState.busy) return;
    setBusy(true, `Toggling link ${linkId}...`);
    try {
      const res = await apiRequest(`/api/links/${encodeURIComponent(linkId)}/toggle`, {
        method: "POST",
      });
      await refreshAll();
      const delivered = res.retry?.delivered?.length || 0;
      if (delivered > 0 && appState.twin) {
        const lastDelivered = res.retry.delivered[res.retry.delivered.length - 1];
        appState.lastMessage = lastDelivered;
        appState.twin.visualizeMessage(lastDelivered);
        renderTwinRouteCard();
      }
      showToast(
        `Link ${linkId} ${res.link.active ? "enabled" : "disabled"}.${delivered ? ` Retry delivered ${delivered} queued message(s).` : ""}`,
        "success"
      );
    } catch (err) {
      showToast(`Link toggle failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function sendMessage(e) {
    e.preventDefault();
    if (appState.busy) return;
    const source = $("comms-source").value;
    const target = $("comms-target").value;
    const priority = $("comms-priority").value;
    const size = Number($("comms-size").value);
    const ttlTicks = Number($("comms-ttl").value || 10);
    const content = $("comms-content").value.trim();

    if (source === target) {
      showToast("Source and destination nodes must be different.", "error");
      return;
    }
    if (!Number.isFinite(size) || size <= 0) {
      showToast("Message size must be a positive number (kbps).", "error");
      return;
    }
    if (!Number.isFinite(ttlTicks) || ttlTicks < 1) {
      showToast("TTL must be at least 1 simulation tick.", "error");
      return;
    }

    const clientMsgId = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setBusy(true, `Dispatching ${priority} message (${source} -> ${target})...`);
    try {
      const res = await apiRequest("/api/messages", {
        method: "POST",
        body: JSON.stringify({
          source,
          target,
          priority,
          size,
          ttl_ticks: ttlTicks,
          content,
          client_msg_id: clientMsgId,
        }),
      });
      appState.lastMessage = res.message;
      renderDeliveryResult(res.message);
      await refreshAll();
      if (appState.twin) appState.twin.visualizeMessage(res.message);
      showToast(
        `Message #${res.message.id} ${res.message.status}${res.message.path.length ? ` via ${res.message.path.join(" -> ")}` : ""}.`,
        res.message.status === "DELIVERED" ? "success" : "error"
      );
    } catch (err) {
      showToast(`Dispatch failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function runStressTest() {
    if (appState.busy) return;
    setBusy(true, "Running 10-message Normal priority stress test...");
    try {
      const res = await apiRequest("/api/stress-test", { method: "POST" });
      const last = res.messages[res.messages.length - 1];
      if (last) {
        appState.lastMessage = last;
        renderDeliveryResult(last);
      }
      await refreshAll();
      if (appState.twin && last) appState.twin.visualizeMessage(last);
      showToast(
        `Stress test complete: ${res.sent} sent (${res.delivered} delivered, ${res.queued} queued).`,
        "success"
      );
    } catch (err) {
      showToast(`Stress test failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function applyScenario(name) {
    if (appState.busy) return;
    setBusy(true, `Applying scenario '${name}'...`);
    try {
      const res = await apiRequest(`/api/scenario/${encodeURIComponent(name)}`, {
        method: "POST",
      });
      if (appState.twin) appState.twin.clearRouteHighlight();
      await refreshAll();
      const delivered = res.retry?.delivered?.length || 0;
      showToast(
        `Scenario '${res.scenario}' active: ${res.description}.${delivered ? ` Delivered ${delivered} queued message(s).` : ""}`,
        "success"
      );
    } catch (err) {
      showToast(`Scenario failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function advanceTick() {
    if (appState.busy) return;
    setBusy(true, "Advancing simulation tick...");
    try {
      const res = await apiRequest("/api/tick", { method: "POST" });
      await refreshAll();
      const delivered = res.retry?.delivered?.length || 0;
      if (delivered > 0 && appState.twin) {
        const last = res.retry.delivered[res.retry.delivered.length - 1];
        appState.lastMessage = last;
        appState.twin.visualizeMessage(last);
        renderTwinRouteCard();
      }
      showToast(
        `Simulation Tick ${res.tick}: cleared loads, drained batteries, delivered ${delivered} queued message(s).`,
        "success"
      );
    } catch (err) {
      showToast(`Tick failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function resetSimulation() {
    if (appState.busy) return;
    setBusy(true, "Resetting EmergencyNet database...");
    try {
      await apiRequest("/api/reset", { method: "POST" });
      appState.lastMessage = null;
      appState.selectedItem = null;
      if (appState.twin) appState.twin.clearRouteHighlight();
      renderDeliveryResult(null);
      await refreshAll();
      showToast("Network reset to healthy 10-node, 13-link baseline.", "success");
    } catch (err) {
      showToast(`Reset failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  /* ---------------- EVENT WIRING & BOOTSTRAP ---------------- */
  function wireEvents() {
    $("nav-toggle").addEventListener("click", () => {
      $("nav-links").classList.toggle("open");
    });

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => navigateTo(btn.dataset.page));
    });

    $("ov-open-twin").addEventListener("click", () => navigateTo("twin"));
    $("sim-open-twin").addEventListener("click", () => navigateTo("twin"));

    // 3D Twin toolbar
    $("twin-reset-cam").addEventListener("click", () => appState.twin && appState.twin.resetCamera());
    $("twin-top-view").addEventListener("click", () => appState.twin && appState.twin.setTopDownView());
    $("twin-clear-route").addEventListener("click", () => {
      if (appState.twin) appState.twin.clearRouteHighlight();
    });

    document.querySelectorAll("[data-layer]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (appState.twin) appState.twin.setLayerVisible(cb.dataset.layer, cb.checked);
      });
    });

    // Infrastructure delegated table buttons
    $("infra-nodes-body").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-toggle-node]");
      if (!btn || appState.busy) return;
      const nodeId = btn.dataset.toggleNode;
      const node = appState.network.nodes.find((n) => n.id === nodeId);
      const action = node?.active ? "Disable" : "Enable";
      openConfirmModal(
        `${action} Node ${nodeId}?`,
        `${action} ${node?.name || nodeId} in the backend database and recompute network connectivity?`,
        () => toggleNode(nodeId)
      );
    });

    $("infra-links-body").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-toggle-link]");
      if (!btn || appState.busy) return;
      const linkId = btn.dataset.toggleLink;
      const link = appState.network.links.find((l) => l.id === linkId);
      const action = link?.active ? "Disable" : "Enable";
      openConfirmModal(
        `${action} Link ${linkId}?`,
        `${action} bidirectional link ${linkId} in the backend database and retry queued messages?`,
        () => toggleLink(linkId)
      );
    });

    // Comms page
    $("comms-form").addEventListener("submit", sendMessage);
    $("comms-stress-btn").addEventListener("click", runStressTest);
    $("buf-node-buttons").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-buffer-node]");
      if (!btn || !appState.network || !appState.messagesData) return;
      appState.selectedBufferNode = btn.dataset.bufferNode;
      renderBufferMonitor(appState.network, appState.messagesData);
    });
    $("comms-history-body").addEventListener("click", (e) => {
      const row = e.target.closest("[data-inspect-msg]");
      if (!row || !appState.messagesData) return;
      const msgId = Number(row.dataset.inspectMsg);
      const msg = appState.messagesData.messages.find((m) => m.id === msgId);
      if (!msg) return;
      appState.lastMessage = msg;
      renderDeliveryResult(msg);
      if (appState.twin) appState.twin.visualizeMessage(msg);
      renderTwinRouteCard();
    });

    // Simulation page
    document.querySelectorAll("[data-scenario-btn]").forEach((btn) => {
      btn.addEventListener("click", () => applyScenario(btn.dataset.scenarioBtn));
    });
    $("sim-tick-btn").addEventListener("click", advanceTick);
    $("sim-reset-btn").addEventListener("click", resetSimulation);

    // Reports filters
    $("rep-msg-filter").addEventListener("change", (e) => {
      appState.msgFilter = e.target.value;
      renderReportsPage(appState.network, appState.messagesData);
    });
    $("rep-event-filter").addEventListener("change", (e) => {
      appState.eventFilter = e.target.value;
      renderReportsPage(appState.network, appState.messagesData);
    });

    // Modal
    $("modal-cancel").addEventListener("click", closeConfirmModal);
    $("modal-confirm").addEventListener("click", async () => {
      const fn = appState.pendingModalFn;
      closeConfirmModal();
      if (fn) await fn();
    });

    window.addEventListener("hashchange", () => {
      const h = window.location.hash.replace("#", "");
      if (PAGES.includes(h) && h !== appState.currentPage) {
        navigateTo(h);
      }
    });
  }

  async function init() {
    wireEvents();

    appState.twin = new window.EmergencyTwin3D($("twin-canvas"), {
      onSelectNode: (nodeId) => {
        appState.selectedItem = { kind: "node", id: nodeId };
        renderTwinInspector();
        const node = appState.network?.nodes.find((n) => n.id === nodeId);
        if (!node || appState.busy) return;
        const action = node.active ? "Disable" : "Enable";
        openConfirmModal(
          `${action} Node ${node.id}?`,
          `${node.name} (${NODE_TYPE_LABELS[node.type] || node.type}) — Battery: ${node.battery}%, Range: ${node.range}m. ${action} this node via backend API?`,
          () => toggleNode(node.id)
        );
      },
      onSelectLink: (linkId) => {
        appState.selectedItem = { kind: "link", id: linkId };
        renderTwinInspector();
        const link = appState.network?.links.find((l) => l.id === linkId);
        if (!link || appState.busy) return;
        const action = link.active ? "Disable" : "Enable";
        openConfirmModal(
          `${action} Link ${link.id}?`,
          `Bandwidth: ${link.bandwidth} kbps, Load: ${link.current_load} kbps, Latency: ${link.latency} ms, Loss: ${link.packet_loss}%. ${action} this link via backend API?`,
          () => toggleLink(link.id)
        );
      },
    });

    const initialHash = window.location.hash.replace("#", "");
    if (PAGES.includes(initialHash)) {
      navigateTo(initialHash);
    } else {
      navigateTo("overview");
    }

    setBusy(true, "Connecting to EmergencyNet backend...");
    try {
      await apiRequest("/api/health");
      const { network } = await refreshAll();
      showToast(
        `Connected to EmergencyNet (${network.nodes.length} nodes, ${network.links.length} links loaded).`,
        "success"
      );
    } catch (err) {
      showToast(`Backend connection failed: ${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  window.addEventListener("DOMContentLoaded", init);
})();
