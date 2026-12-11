"""SQLite persistence layer for EmergencyNet using Python's sqlite3."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3

from backend.seed import get_initial_links, get_initial_nodes

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB_PATH = PROJECT_ROOT / "emergencynet.db"

PRIORITY_ORDER = {"Critical": 0, "High": 1, "Normal": 2}


def get_db_path() -> str:
    """Return configured SQLite database path."""
    return os.environ.get("EMERGENCYNET_DB_PATH", str(DEFAULT_DB_PATH))


def get_connection(db_path: str | None = None) -> sqlite3.Connection:
    """Open a SQLite connection with Row factory enabled."""
    conn = sqlite3.connect(db_path or get_db_path())
    conn.row_factory = sqlite3.Row
    return conn


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _create_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS nodes (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT NOT NULL,
            x REAL NOT NULL,
            y REAL NOT NULL,
            battery REAL NOT NULL,
            range REAL NOT NULL,
            active INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS links (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            bandwidth REAL NOT NULL,
            latency REAL NOT NULL,
            packet_loss REAL NOT NULL,
            current_load REAL NOT NULL,
            active INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            priority TEXT NOT NULL,
            size REAL NOT NULL,
            content TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            path TEXT NOT NULL DEFAULT '[]',
            links_used TEXT NOT NULL DEFAULT '[]',
            delay_ms REAL,
            delivery_probability REAL NOT NULL DEFAULT 0.0,
            total_cost REAL,
            rerouted INTEGER NOT NULL DEFAULT 0,
            reason TEXT NOT NULL DEFAULT '',
            retries INTEGER NOT NULL DEFAULT 0,
            tick_created INTEGER NOT NULL DEFAULT 0,
            tick_delivered INTEGER,
            created_at TEXT NOT NULL,
            current_node TEXT,
            previous_node TEXT,
            hop_history TEXT NOT NULL DEFAULT '[]',
            ttl_ticks INTEGER NOT NULL DEFAULT 10,
            max_retries INTEGER NOT NULL DEFAULT 15,
            last_attempt_tick INTEGER,
            ack_received INTEGER NOT NULL DEFAULT 0,
            ack_at TEXT,
            client_msg_id TEXT
        );

        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tick INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            description TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sim_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            tick INTEGER NOT NULL DEFAULT 0,
            scenario TEXT NOT NULL DEFAULT 'normal'
        );
        """
    )


def _seed_initial_data(conn: sqlite3.Connection) -> None:
    for node in get_initial_nodes():
        conn.execute(
            """
            INSERT INTO nodes (id, name, type, x, y, battery, range, active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                node["id"],
                node["name"],
                node["type"],
                node["x"],
                node["y"],
                node["battery"],
                node["range"],
                1 if node["active"] else 0,
            ),
        )

    for link in get_initial_links():
        conn.execute(
            """
            INSERT INTO links (id, source, target, bandwidth, latency, packet_loss, current_load, active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                link["id"],
                link["source"],
                link["target"],
                link["bandwidth"],
                link["latency"],
                link["packet_loss"],
                link["current_load"],
                1 if link["active"] else 0,
            ),
        )

    conn.execute(
        "INSERT OR REPLACE INTO sim_state (id, tick, scenario) VALUES (1, 0, 'normal')"
    )


def _migrate_schema(conn: sqlite3.Connection) -> None:
    """Safely migrate existing SQLite messages table without deleting records."""
    existing_cols = {
        row["name"] for row in conn.execute("PRAGMA table_info(messages)").fetchall()
    }
    migrations = [
        ("current_node", "TEXT"),
        ("previous_node", "TEXT"),
        ("hop_history", "TEXT NOT NULL DEFAULT '[]'"),
        ("ttl_ticks", "INTEGER NOT NULL DEFAULT 10"),
        ("max_retries", "INTEGER NOT NULL DEFAULT 15"),
        ("last_attempt_tick", "INTEGER"),
        ("ack_received", "INTEGER NOT NULL DEFAULT 0"),
        ("ack_at", "TEXT"),
        ("client_msg_id", "TEXT"),
    ]
    for col_name, col_def in migrations:
        if col_name not in existing_cols:
            conn.execute(f"ALTER TABLE messages ADD COLUMN {col_name} {col_def}")

    conn.execute(
        """
        UPDATE messages
        SET current_node = CASE
            WHEN status = 'DELIVERED' THEN target
            ELSE source
        END
        WHERE current_node IS NULL
        """
    )
    conn.execute(
        """
        UPDATE messages
        SET ack_received = 1
        WHERE status = 'DELIVERED' AND ack_received = 0
        """
    )
    conn.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_msg_id
        ON messages(client_msg_id)
        WHERE client_msg_id IS NOT NULL
        """
    )


def init_db(db_path: str | None = None) -> None:
    """Create schema and seed initial topology only if database is empty."""
    conn = get_connection(db_path)
    try:
        _create_schema(conn)
        _migrate_schema(conn)
        count = conn.execute("SELECT COUNT(*) FROM nodes").fetchone()[0]
        if count == 0:
            _seed_initial_data(conn)
            conn.execute(
                """
                INSERT INTO events (tick, event_type, description, created_at)
                VALUES (0, 'SEED', 'Initialized 10 nodes and 13 bidirectional links', ?)
                """,
                (_utc_now(),),
            )
        else:
            state_row = conn.execute("SELECT id FROM sim_state WHERE id = 1").fetchone()
            if state_row is None:
                conn.execute(
                    "INSERT INTO sim_state (id, tick, scenario) VALUES (1, 0, 'normal')"
                )
        conn.commit()
    finally:
        conn.close()


def reset_db(db_path: str | None = None) -> None:
    """Clear all runtime data and restore initial seed topology."""
    conn = get_connection(db_path)
    try:
        _create_schema(conn)
        _migrate_schema(conn)
        conn.execute("DELETE FROM messages")
        conn.execute("DELETE FROM events")
        conn.execute("DELETE FROM links")
        conn.execute("DELETE FROM nodes")
        _seed_initial_data(conn)
        conn.execute(
            """
            INSERT INTO events (tick, event_type, description, created_at)
            VALUES (0, 'RESET', 'Simulation reset to initial healthy topology', ?)
            """,
            (_utc_now(),),
        )
        conn.commit()
    finally:
        conn.close()


def _row_to_node(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "type": row["type"],
        "x": float(row["x"]),
        "y": float(row["y"]),
        "battery": float(row["battery"]),
        "range": float(row["range"]),
        "active": bool(row["active"]),
    }


def _row_to_link(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "source": row["source"],
        "target": row["target"],
        "bandwidth": float(row["bandwidth"]),
        "latency": float(row["latency"]),
        "packet_loss": float(row["packet_loss"]),
        "current_load": float(row["current_load"]),
        "active": bool(row["active"]),
    }


def _row_to_message(row: sqlite3.Row) -> dict:
    keys = row.keys()
    hop_raw = row["hop_history"] if "hop_history" in keys else "[]"
    return {
        "id": row["id"],
        "source": row["source"],
        "target": row["target"],
        "priority": row["priority"],
        "size": float(row["size"]),
        "content": row["content"],
        "status": row["status"],
        "path": json.loads(row["path"]),
        "links_used": json.loads(row["links_used"]),
        "delay_ms": float(row["delay_ms"]) if row["delay_ms"] is not None else None,
        "delivery_probability": float(row["delivery_probability"]),
        "total_cost": float(row["total_cost"]) if row["total_cost"] is not None else None,
        "rerouted": bool(row["rerouted"]),
        "reason": row["reason"],
        "retries": int(row["retries"]),
        "tick_created": int(row["tick_created"]),
        "tick_delivered": (
            int(row["tick_delivered"]) if row["tick_delivered"] is not None else None
        ),
        "created_at": row["created_at"],
        "current_node": (
            row["current_node"]
            if "current_node" in keys and row["current_node"]
            else row["source"]
        ),
        "previous_node": row["previous_node"] if "previous_node" in keys else None,
        "hop_history": json.loads(hop_raw or "[]"),
        "ttl_ticks": int(row["ttl_ticks"]) if "ttl_ticks" in keys else 10,
        "max_retries": int(row["max_retries"]) if "max_retries" in keys else 15,
        "last_attempt_tick": (
            int(row["last_attempt_tick"])
            if "last_attempt_tick" in keys and row["last_attempt_tick"] is not None
            else None
        ),
        "ack_received": bool(row["ack_received"]) if "ack_received" in keys else False,
        "ack_at": row["ack_at"] if "ack_at" in keys else None,
        "client_msg_id": row["client_msg_id"] if "client_msg_id" in keys else None,
    }


def _row_to_event(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "tick": int(row["tick"]),
        "event_type": row["event_type"],
        "description": row["description"],
        "created_at": row["created_at"],
    }


def get_nodes(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM nodes ORDER BY rowid").fetchall()
    return [_row_to_node(r) for r in rows]


def get_node(conn: sqlite3.Connection, node_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
    return _row_to_node(row) if row else None


def get_links(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM links ORDER BY rowid").fetchall()
    return [_row_to_link(r) for r in rows]


def get_link(conn: sqlite3.Connection, link_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM links WHERE id = ?", (link_id,)).fetchone()
    return _row_to_link(row) if row else None


def get_sim_state(conn: sqlite3.Connection) -> dict:
    row = conn.execute("SELECT tick, scenario FROM sim_state WHERE id = 1").fetchone()
    if row is None:
        return {"tick": 0, "scenario": "normal"}
    return {"tick": int(row["tick"]), "scenario": row["scenario"]}


def update_sim_state(
    conn: sqlite3.Connection,
    *,
    tick: int | None = None,
    scenario: str | None = None,
) -> dict:
    current = get_sim_state(conn)
    new_tick = current["tick"] if tick is None else tick
    new_scenario = current["scenario"] if scenario is None else scenario
    conn.execute(
        "INSERT OR REPLACE INTO sim_state (id, tick, scenario) VALUES (1, ?, ?)",
        (new_tick, new_scenario),
    )
    return {"tick": new_tick, "scenario": new_scenario}


def log_event(
    conn: sqlite3.Connection,
    tick: int,
    event_type: str,
    description: str,
) -> dict:
    now = _utc_now()
    cur = conn.execute(
        """
        INSERT INTO events (tick, event_type, description, created_at)
        VALUES (?, ?, ?, ?)
        """,
        (tick, event_type, description, now),
    )
    return {
        "id": cur.lastrowid,
        "tick": tick,
        "event_type": event_type,
        "description": description,
        "created_at": now,
    }


def get_events(conn: sqlite3.Connection, limit: int = 50) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)
    ).fetchall()
    return [_row_to_event(r) for r in rows]


def insert_message(conn: sqlite3.Connection, msg: dict) -> dict:
    now = _utc_now()
    cur = conn.execute(
        """
        INSERT INTO messages (
            source, target, priority, size, content, status, path, links_used,
            delay_ms, delivery_probability, total_cost, rerouted, reason,
            retries, tick_created, tick_delivered, created_at,
            current_node, previous_node, hop_history, ttl_ticks, max_retries,
            last_attempt_tick, ack_received, ack_at, client_msg_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            msg["source"],
            msg["target"],
            msg["priority"],
            msg["size"],
            msg.get("content", ""),
            msg["status"],
            json.dumps(msg.get("path", [])),
            json.dumps(msg.get("links_used", [])),
            msg.get("delay_ms"),
            msg.get("delivery_probability", 0.0),
            msg.get("total_cost"),
            1 if msg.get("rerouted") else 0,
            msg.get("reason", ""),
            msg.get("retries", 0),
            msg.get("tick_created", 0),
            msg.get("tick_delivered"),
            now,
            msg.get("current_node", msg["source"]),
            msg.get("previous_node"),
            json.dumps(msg.get("hop_history", [])),
            msg.get("ttl_ticks", 10),
            msg.get("max_retries", 15),
            msg.get("last_attempt_tick"),
            1 if msg.get("ack_received") else 0,
            msg.get("ack_at"),
            msg.get("client_msg_id"),
        ),
    )
    row = conn.execute("SELECT * FROM messages WHERE id = ?", (cur.lastrowid,)).fetchone()
    return _row_to_message(row)


def get_message_by_client_id(
    conn: sqlite3.Connection, client_msg_id: str
) -> dict | None:
    row = conn.execute(
        "SELECT * FROM messages WHERE client_msg_id = ?", (client_msg_id,)
    ).fetchone()
    return _row_to_message(row) if row else None


def get_messages(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM messages ORDER BY id DESC").fetchall()
    return [_row_to_message(r) for r in rows]


def get_queued_messages_ordered(
    conn: sqlite3.Connection, current_tick: int = 0
) -> list[dict]:
    """Return queued messages ordered by effective priority (with anti-starvation aging), then oldest first."""
    rows = conn.execute(
        """
        SELECT * FROM messages
        WHERE status IN ('QUEUED', 'FORWARDING')
        """
    ).fetchall()
    messages = [_row_to_message(r) for r in rows]

    def sort_key(msg: dict) -> tuple[int, int]:
        base_rank = PRIORITY_ORDER.get(msg["priority"], 2)
        age_ticks = max(0, current_tick - msg["tick_created"])
        age_boost = age_ticks // 4
        effective_rank = max(0, base_rank - age_boost)
        return (effective_rank, msg["id"])

    messages.sort(key=sort_key)
    return messages


def get_node_buffers(conn: sqlite3.Connection) -> dict[str, dict]:
    """Return pending queued message counts and summaries grouped by current_node."""
    nodes = get_nodes(conn)
    buffers: dict[str, dict] = {
        n["id"]: {
            "node_id": n["id"],
            "count": 0,
            "highest_priority": None,
            "oldest_tick": None,
            "messages": [],
        }
        for n in nodes
    }
    queued_rows = conn.execute(
        """
        SELECT * FROM messages
        WHERE status IN ('QUEUED', 'FORWARDING')
        ORDER BY id ASC
        """
    ).fetchall()
    for row in queued_rows:
        msg = _row_to_message(row)
        holder = msg["current_node"] or msg["source"]
        if holder not in buffers:
            continue
        entry = buffers[holder]
        entry["count"] += 1
        if entry["oldest_tick"] is None or msg["tick_created"] < entry["oldest_tick"]:
            entry["oldest_tick"] = msg["tick_created"]
        curr_best = entry["highest_priority"]
        if curr_best is None or PRIORITY_ORDER.get(msg["priority"], 2) < PRIORITY_ORDER.get(curr_best, 2):
            entry["highest_priority"] = msg["priority"]
        entry["messages"].append(
            {
                "id": msg["id"],
                "source": msg["source"],
                "target": msg["target"],
                "priority": msg["priority"],
                "size": msg["size"],
                "retries": msg["retries"],
                "ttl_ticks": msg["ttl_ticks"],
                "tick_created": msg["tick_created"],
                "reason": msg["reason"],
            }
        )
    return buffers


def update_message_delivery(
    conn: sqlite3.Connection,
    message_id: int,
    *,
    status: str,
    path: list[str],
    links_used: list[str],
    delay_ms: float | None,
    delivery_probability: float,
    total_cost: float | None,
    rerouted: bool,
    reason: str,
    retries: int,
    tick_delivered: int | None,
    current_node: str | None = None,
    previous_node: str | None = None,
    hop_history: list[dict] | None = None,
    last_attempt_tick: int | None = None,
    ack_received: bool | None = None,
    ack_at: str | None = None,
) -> dict:
    existing = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    existing_msg = _row_to_message(existing) if existing else {}
    resolved_current = (
        current_node
        if current_node is not None
        else existing_msg.get("current_node", existing_msg.get("source"))
    )
    resolved_prev = (
        previous_node
        if previous_node is not None
        else existing_msg.get("previous_node")
    )
    resolved_hops = (
        hop_history
        if hop_history is not None
        else existing_msg.get("hop_history", [])
    )
    resolved_ack = (
        ack_received
        if ack_received is not None
        else (status == "DELIVERED")
    )
    resolved_ack_at = (
        ack_at
        if ack_at is not None
        else (_utc_now() if status == "DELIVERED" and not existing_msg.get("ack_at") else existing_msg.get("ack_at"))
    )

    conn.execute(
        """
        UPDATE messages
        SET status = ?,
            path = ?,
            links_used = ?,
            delay_ms = ?,
            delivery_probability = ?,
            total_cost = ?,
            rerouted = ?,
            reason = ?,
            retries = ?,
            tick_delivered = ?,
            current_node = ?,
            previous_node = ?,
            hop_history = ?,
            last_attempt_tick = ?,
            ack_received = ?,
            ack_at = ?
        WHERE id = ?
        """,
        (
            status,
            json.dumps(path),
            json.dumps(links_used),
            delay_ms,
            delivery_probability,
            total_cost,
            1 if rerouted else 0,
            reason,
            retries,
            tick_delivered,
            resolved_current,
            resolved_prev,
            json.dumps(resolved_hops),
            last_attempt_tick,
            1 if resolved_ack else 0,
            resolved_ack_at,
            message_id,
        ),
    )
    row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    return _row_to_message(row)
