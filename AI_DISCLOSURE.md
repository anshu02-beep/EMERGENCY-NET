# AI Disclosure

## Development Assistance
This project (**EmergencyNet — Disaster-Resilient Emergency Communication Simulator & 3D Digital Twin**) was built using **Google Antigravity IDE** with AI coding assistance for:

- Scaffolding and implementing the FastAPI backend (`backend/main.py`), SQLite persistence and schema migration (`backend/db.py`), topology seed data (`backend/seed.py`), and Dijkstra/BFS/Store-and-Forward routing logic (`backend/routing.py`).
- Building the 6-page vanilla HTML/CSS/JavaScript dashboard and Three.js 3D geographical visualization (`frontend/index.html`, `frontend/styles.css`, `frontend/twin3d.js`, `frontend/app.js`).
- Drafting automated unit/API tests (`tests/test_routing.py`, `tests/test_api.py`) and project documentation (`README.md`, `PROJECT_SPEC.md`).

## Human Direction & Review
All project specifications, 10-node / 13-link topology constraints, link cost and delivery formulas, Store-and-Forward requirements, disaster scenarios, architectural approvals, and repository setup were specified and reviewed by the repository owner (`anshu02-beep`).

## Runtime Behavior
**EmergencyNet does not use any AI models, LLMs, or external APIs at runtime.** All routing decisions, BFS connectivity checks, Store-and-Forward buffering, priority queues, TTL expirations, and delivery metrics are computed deterministically by the local Python backend and persisted in SQLite.
