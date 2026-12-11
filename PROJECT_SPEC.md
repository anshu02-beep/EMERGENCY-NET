# EmergencyNet – Disaster-Resilient Emergency Communication Simulator

## Project Specification

### Tech Stack
- **Backend:** Python, FastAPI, Uvicorn
- **Database:** SQLite via Python standard library `sqlite3`
- **Frontend:** HTML, CSS, vanilla JavaScript, `vis-network` (CDN)
- **Testing:** `pytest` (with `httpx` for FastAPI `TestClient`)
- **Constraints:** No React, no external APIs, no unnecessary dependencies.

### Target Project Structure
```text
EmergencyNet/
  backend/
    main.py
    routing.py
    db.py
    seed.py
  frontend/
    index.html
  tests/
    test_routing.py
    test_api.py
  PROJECT_SPEC.md
  requirements.txt
  README.md
  .env.example
  .gitignore
```

### Core Requirements
1. **Nodes:** Exactly 10 nodes: `CC`, `T1`, `R1`, `R2`, `R3`, `H`, `S1`, `S2`, `V1`, `V2`.
2. **Links:** Exactly 13 bidirectional links.
3. **Node Properties:** `type`, coordinates (`x`, `y`), `battery`, communication `range`, and `active` status.
4. **Link Properties:** `bandwidth`, `latency`, `packet_loss`, `current_load`, and `active` status.
5. **Shortest-Path Routing:** Dijkstra shortest-path routing.
6. **Connectivity Analysis:** BFS disconnected-component detection.
7. **Cost Model:** Latency, congestion, and packet-loss-aware link cost.
8. **Capacity Validation:** Bandwidth capacity validation.
9. **Message Priorities:** `Critical`, `High`, and `Normal` message priorities.
10. **Queueing & Retries:** Store-and-forward message queue and automatic retry.
11. **Delivery Metrics & Explainability:** Delivery delay, delivery probability, and routing explanation.
12. **Interactive Controls:** Interactive topology visualization and node/link failure controls.
13. **Scenarios & Simulation Loop:** Three disaster scenarios and reset/tick controls.
14. **Persistence:** SQLite persistence (`sqlite3`).
15. **Verification:** Real backend APIs and automated tests (`pytest`).
16. **Deployment:** Deployment-ready FastAPI application.

### Engineering Rules
- Backend performs all routing calculations.
- Frontend must call real backend APIs; never fake delivery or simulate API responses solely in JavaScript.
- Keep implementation minimal, readable, and free of unnecessary files or dependencies.
- Verify features with automated tests before considering them complete.

---

## Detailed Network Specifications

### 1. Nodes (10 Total)
| ID | Name / Role | Type | Coordinates `(x, y)` (m) | Range (m) | Initial Battery (%) | Active |
|----|-------------|------|--------------------------|-----------|---------------------|--------|
| `CC` | Command Center | `command_center` | `(200, 450)` | 2000 | 100 | `True` |
| `T1` | Telecom Tower 1 | `tower` | `(600, 200)` | 2000 | 100 | `True` |
| `H` | General Hospital | `hospital` | `(1150, 200)` | 1000 | 100 | `True` |
| `R1` | Relay 1 | `relay` | `(550, 600)` | 800 | 100 | `True` |
| `R2` | Relay 2 | `relay` | `(1100, 600)` | 800 | 100 | `True` |
| `R3` | Relay 3 | `relay` | `(1450, 600)` | 800 | 30 | `True` |
| `S1` | Shelter 1 | `shelter` | `(700, 500)` | 800 | 100 | `True` |
| `S2` | Shelter 2 | `shelter` | `(900, 750)` | 800 | 100 | `True` |
| `V1` | Village 1 | `village` | `(850, 380)` | 500 | 100 | `True` |
| `V2` | Village 2 | `village` | `(1750, 600)` | 500 | 100 | `True` |

- Towers range: `2000m`, Relays range: `800m`, Villages range: `500m`, Command Center range: `2000m`, Hospital range: `1000m`, Shelters range: `800m`.
- All batteries start at `100%`, except relay `R3` starting at `30%`.

### 2. Bidirectional Links (13 Total)
| Link ID | Endpoints | Bandwidth (kbps) | Latency (ms) | Packet Loss (%) | Initial Load (kbps) | Active |
|---------|-----------|------------------|--------------|-----------------|---------------------|--------|
| `CC-T1` | `CC` ↔ `T1` | 10000 | 20 | 1.0 | 0 | `True` |
| `T1-H` | `T1` ↔ `H` | 5000 | 20 | 1.0 | 0 | `True` |
| `T1-S1` | `T1` ↔ `S1` | 5000 | 25 | 2.0 | 0 | `True` |
| `T1-V1` | `T1` ↔ `V1` | 2000 | 30 | 2.0 | 0 | `True` |
| `CC-R1` | `CC` ↔ `R1` | 1000 | 60 | 5.0 | 0 | `True` |
| `R1-R2` | `R1` ↔ `R2` | 1000 | 70 | 6.0 | 0 | `True` |
| `R2-H` | `R2` ↔ `H` | 1000 | 60 | 5.0 | 0 | `True` |
| `R1-S1` | `R1` ↔ `S1` | 800 | 80 | 7.0 | 0 | `True` |
| `S1-S2` | `S1` ↔ `S2` | 500 | 70 | 6.0 | 0 | `True` |
| `S2-R2` | `S2` ↔ `R2` | 500 | 80 | 7.0 | 0 | `True` |
| `V1-R2` | `V1` ↔ `R2` | 500 | 80 | 8.0 | 0 | `True` |
| `R2-R3` | `R2` ↔ `R3` | 500 | 90 | 8.0 | 0 | `True` |
| `R3-V2` | `R3` ↔ `V2` | 300 | 90 | 8.0 | 0 | `True` |

### 3. Link Usability & Cost Rules
- **Link Usability:** A link `(u, v)` is usable for a message of `message_size` (kbps) if and only if:
  1. `link.active == True`
  2. `node_u.active == True` and `node_v.active == True`
  3. `node_u.battery > 0` and `node_v.battery > 0`
  4. Euclidean distance `dist(u, v) <= min(node_u.range, node_v.range)`
  5. `link.current_load + message_size <= link.bandwidth`
- **Congestion:** `congestion = current_load / bandwidth` (0 if `bandwidth <= 0`).
- **Link Cost:** `cost = latency * (1 + 2 * congestion) + 5 * packet_loss_percentage`.
- **Routing:** Dijkstra's shortest-path algorithm using `cost` as edge weight.
- **Disconnected Components:** BFS starting from `CC` over usable links (ignoring message-size saturation or with `message_size=0`, and optionally reporting reachability) to detect all nodes disconnected from `CC`.
- **Rerouting Explanation:** Compares the healthy baseline route (when all nodes/links are active, zero load, healthy battery) with the current computed route, explaining why rerouting or failure occurred.
