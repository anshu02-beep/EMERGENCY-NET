# EmergencyNet — Disaster-Resilient Emergency Communication Simulator & 3D Digital Twin

EmergencyNet is a full-stack disaster communication simulator and 3D geographical digital twin built with **FastAPI**, **SQLite (`sqlite3`)**, **vanilla HTML/CSS/JavaScript**, and **Three.js**. It models resilient mesh communication across emergency infrastructure during node outages, link congestion, floods, and village isolation using Dijkstra shortest-path routing, BFS connectivity analysis, and distributed Store-and-Forward buffering with automatic recovery.

---

## Key Capabilities

- **10-Node, 13-Link Disaster Topology:** Models Command Center (`CC`), Cellular Tower (`T1`), Relays (`R1`, `R2`, `R3`), Hospital (`H`), Emergency Shelters (`S1`, `S2`), and Villages (`V1`, `V2`) with physically plausible coordinates, communication ranges (`2000m` tower, `800m` relays, `500m` villages), and battery reserves (`R3` starts at `30%`, others at `100%`).
- **Congestion- & Loss-Aware Dijkstra Routing:** Computes shortest paths over usable links validating active status, battery `> 0`, Euclidean range `<= min(range_a, range_b)`, and bandwidth admission (`current_load + message_size <= bandwidth`):
  - `congestion = current_load / bandwidth`
  - `link_cost = latency * (1 + 2 * congestion) + 5 * packet_loss`
  - `estimated_delay_ms = sum(latency * (1 + congestion))`
  - `delivery_probability = product(1 - packet_loss / 100)`
- **BFS Connectivity & Rerouting Explainability:** Detects components disconnected from `CC` and generates human-readable comparisons between the healthy baseline route and the active route.
- **Distributed Store-and-Forward & Automatic Recovery:**
  - When no end-to-end route exists, messages advance progressively to the closest reachable intermediate buffer node (`R1`, `R2`, `R3`, `T1`, `S1`, `S2`, `V1`, `V2`) without loops and persist in SQLite (`QUEUED`).
  - Automatic retry triggers on node/link toggles, scenario changes, and simulation ticks in priority order (`Critical > High > Normal`) with anti-starvation tick aging (`age_ticks // 4`).
  - Enforces destination acknowledgements (`ack_received`, `ack_at`), idempotent duplicate prevention (`client_msg_id` + retry guards), TTL expiration (`EXPIRED`), and retry limits (`FAILED`).
- **Nature-Inspired 6-Page 3D Digital Twin UI:**
  1. **Command Overview** — Operational KPIs, geographical preview, and latest events.
  2. **3D Digital Twin** — Three.js terrain, hydrology, roads, settlements, 10 distinct 3D node structures, 13 arched links, 8 toggleable layers, raycasting selection/toggles, packet delivery animation, amber buffer badges, disaster overlays, and 2D Canvas WebGL fallback.
  3. **Network Infrastructure** — Live node/link telemetry tables and toggle controls.
  4. **Communication Centre** — Priority dispatch, 10-message stress test, delivery result & ACK inspector, pending queue, and **Message Buffer Monitor**.
  5. **Disaster Simulation** — `NORMAL`, `TOWER FLOODED`, `VILLAGE CUT OFF`, `SIMULATION TICK`, and `RESET NETWORK` controls with flood/isolation map overlays.
  6. **Reports & Event Logs** — Delivery statistics, battery health bars, filterable logs, and **Network Recovery Timeline**.

---

## Project Structure

```text
EmergencyNet/
  backend/
    main.py          # FastAPI app, REST APIs, recovery orchestration, static/frontend serving
    routing.py       # Dijkstra routing, usability checks, BFS connectivity, progressive buffering
    db.py            # SQLite schema, safe in-place migration, persistence & queue queries
    seed.py          # Initial 10-node, 13-link topology seed data
  frontend/
    index.html       # 6-page application shell (Three.js r128 CDN + OrbitControls)
    styles.css       # Nature-meets-technology GIS styling & responsive layout
    twin3d.js        # Three.js 3D terrain/infrastructure scene & 2D fallback renderer
    app.js           # Multi-page state controller & backend API integration
  tests/
    test_routing.py  # Routing, cost, BFS, saturation, battery, and range unit tests
    test_api.py      # FastAPI endpoint & SQLite persistence integration tests
  PROJECT_SPEC.md    # Network topology & engineering specification
  requirements.txt   # fastapi, uvicorn, pytest, httpx
  .env.example       # Environment variable template
  .gitignore         # Ignored runtime/venv/db artifacts
  README.md          # Project documentation
```

---

## Setup & Running Locally

### 1. Create Virtual Environment & Install Dependencies
From inside `EmergencyNet/`:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

### 2. Start the FastAPI Server
```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

Open the application in your browser at:
`http://127.0.0.1:8000`

### 3. Run Unit Tests
```powershell
.\.venv\Scripts\python.exe -m pytest tests/test_routing.py -v
```

---

## REST API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` | Serves the 6-page 3D Digital Twin frontend (`frontend/index.html`) |
| `GET` | `/api/health` | Health status, current tick, active scenario, node/link counts |
| `GET` | `/api/network` | Full snapshot: 10 nodes, 13 enriched links, BFS connectivity, `node_buffers`, events, stats |
| `POST` | `/api/nodes/{node_id}/toggle` | Toggle node active state and automatically retry queued messages |
| `POST` | `/api/links/{link_id}/toggle` | Toggle link active state and automatically retry queued messages |
| `POST` | `/api/messages` | Validate & route message (`source`, `target`, `priority`, `size`, optional `ttl_ticks`, `client_msg_id`) |
| `POST` | `/api/messages/{message_id}/retry` | Retry a queued message (prevents duplicate delivery if already ACKed) |
| `GET` | `/api/messages` | List all messages and status totals (`delivered`, `queued`, `expired`, `failed`) |
| `POST` | `/api/stress-test` | Send 10 `Normal` messages to demonstrate congestion rerouting & queueing |
| `POST` | `/api/scenario/{name}` | Apply `normal`, `tower_flooded` (`T1` down), or `village_cut_off` (`R3` down) |
| `POST` | `/api/tick` | Advance tick, clear link loads, drain node batteries, expire TTLs, and retry queued messages |
| `POST` | `/api/reset` | Reset SQLite state to initial healthy topology (`tick = 0`, `scenario = normal`) |

---

## SQLite Persistence

State is persisted in `emergencynet.db` (configurable via `EMERGENCYNET_DB_PATH` in `.env`) across four core tables (`nodes`, `links`, `messages`, `events`) plus `sim_state`. Startup uses `init_db()` with `ALTER TABLE` schema migration so existing databases upgrade safely without losing queued messages or simulation history.

---

## AI Disclosure

AI coding assistance (Google Antigravity IDE) was used during development under the direction and review of the project author. EmergencyNet uses **no external AI/LLM APIs at runtime**. See [AI_DISCLOSURE.md](AI_DISCLOSURE.md) for full details.
