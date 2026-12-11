"""FastAPI backend and REST APIs for EmergencyNet."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import math
from pathlib import Path
import threading

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from backend import db
from backend.routing import (
    calculate_congestion,
    calculate_link_cost,
    detect_disconnected_components,
    explain_route,
    find_progressive_store_node,
    is_link_usable,
)
from backend.seed import get_initial_links, get_initial_nodes

_SIM_LOCK = threading.Lock()

PROJECT_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_INDEX = PROJECT_ROOT / "frontend" / "index.html"

PRIORITY_CANONICAL = {
    "critical": "Critical",
    "high": "High",
    "normal": "Normal",
}

BATTERY_DRAIN_PER_TICK = {
    "command_center": 0.5,
    "tower": 1.0,
    "hospital": 1.0,
    "shelter": 1.0,
    "village": 1.0,
    "relay": 2.0,
}

VALID_SCENARIOS = {
    "normal": "All nodes and links operational",
    "tower_flooded": "Tower T1 flooded and offline",
    "village_cut_off": "Relay R3 offline, disconnecting Village V2",
}


class MessageCreateRequest(BaseModel):
    source: str = Field(..., min_length=1)
    target: str = Field(..., min_length=1)
    priority: str = Field(default="Normal")
    size: float
    content: str = Field(default="")
    ttl_ticks: int = Field(default=10, ge=1, le=200)
    max_retries: int = Field(default=15, ge=1, le=200)
    client_msg_id: str | None = Field(default=None)

    @field_validator("source", "target")
    @classmethod
    def strip_node_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Node ID cannot be empty")
        return cleaned

    @field_validator("priority")
    @classmethod
    def validate_priority(cls, value: str) -> str:
        key = value.strip().lower()
        if key not in PRIORITY_CANONICAL:
            raise ValueError("Priority must be one of: Critical, High, Normal")
        return PRIORITY_CANONICAL[key]

    @field_validator("size")
    @classmethod
    def validate_size(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0:
            raise ValueError("Message size must be a positive number (kbps)")
        return float(value)


def _build_network_snapshot(conn) -> dict:
    nodes = db.get_nodes(conn)
    links = db.get_links(conn)
    sim_state = db.get_sim_state(conn)
    nodes_map = {n["id"]: n for n in nodes}

    enriched_links = []
    usable_count = 0
    for link in links:
        usable = is_link_usable(link, nodes_map, message_size=0.0)
        if usable:
            usable_count += 1
        enriched_links.append(
            {
                **link,
                "congestion": round(calculate_congestion(link), 4),
                "cost": round(calculate_link_cost(link), 2),
                "usable": usable,
            }
        )

    connectivity = detect_disconnected_components(nodes_map, links, root="CC")
    messages = db.get_messages(conn)
    delivered_count = sum(1 for m in messages if m["status"] == "DELIVERED")
    queued_count = sum(1 for m in messages if m["status"] in ("QUEUED", "FORWARDING"))
    expired_count = sum(1 for m in messages if m["status"] == "EXPIRED")
    failed_count = sum(1 for m in messages if m["status"] == "FAILED")
    recovered_count = sum(
        1 for m in messages if m["status"] == "DELIVERED" and m["retries"] > 0
    )
    active_nodes = sum(1 for n in nodes if n["active"] and n["battery"] > 0)
    node_buffers = db.get_node_buffers(conn)

    return {
        "nodes": nodes,
        "links": enriched_links,
        "connectivity": connectivity,
        "tick": sim_state["tick"],
        "scenario": sim_state["scenario"],
        "events": db.get_events(conn, limit=50),
        "node_buffers": node_buffers,
        "stats": {
            "total_nodes": len(nodes),
            "active_nodes": active_nodes,
            "total_links": len(links),
            "usable_links": usable_count,
            "delivered_messages": delivered_count,
            "queued_messages": queued_count,
            "expired_messages": expired_count,
            "failed_messages": failed_count,
            "recovered_messages": recovered_count,
        },
    }


def _apply_link_loads(conn, links_by_id: dict[str, dict], link_ids: list[str], size: float) -> None:
    for link_id in link_ids:
        link = links_by_id[link_id]
        link["current_load"] = round(link["current_load"] + size, 4)
        conn.execute(
            "UPDATE links SET current_load = ? WHERE id = ?",
            (link["current_load"], link_id),
        )


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _merge_path(existing_path: list[str], next_segment: list[str]) -> list[str]:
    if not existing_path:
        return list(next_segment)
    if next_segment and existing_path[-1] == next_segment[0]:
        return existing_path + next_segment[1:]
    return existing_path + next_segment


def _retry_queued_messages(conn, current_tick: int) -> dict:
    queued = db.get_queued_messages_ordered(conn, current_tick=current_tick)
    if not queued:
        return {
            "retried_count": 0,
            "delivered": [],
            "still_queued": [],
            "expired": [],
            "failed": [],
        }

    nodes = db.get_nodes(conn)
    links = db.get_links(conn)
    nodes_map = {n["id"]: n for n in nodes}
    links_by_id = {lnk["id"]: lnk for lnk in links}

    delivered: list[dict] = []
    still_queued: list[dict] = []
    expired: list[dict] = []
    failed: list[dict] = []

    for msg in queued:
        # Guard against re-processing already acknowledged/finalized messages
        if msg["ack_received"] or msg["status"] in ("DELIVERED", "EXPIRED", "FAILED"):
            continue

        hop_history = list(msg.get("hop_history") or [])

        # Check TTL expiration
        if current_tick - msg["tick_created"] >= msg["ttl_ticks"]:
            reason = (
                f"Expired after {msg['ttl_ticks']} ticks TTL while buffered at "
                f"{msg['current_node']}"
            )
            hop_history.append(
                {
                    "node": msg["current_node"],
                    "action": "EXPIRED",
                    "tick": current_tick,
                    "timestamp": _utc_now(),
                }
            )
            updated = db.update_message_delivery(
                conn,
                msg["id"],
                status="EXPIRED",
                path=msg["path"],
                links_used=msg["links_used"],
                delay_ms=None,
                delivery_probability=0.0,
                total_cost=None,
                rerouted=msg["rerouted"],
                reason=reason,
                retries=msg["retries"],
                tick_delivered=None,
                current_node=msg["current_node"],
                previous_node=msg["previous_node"],
                hop_history=hop_history,
                last_attempt_tick=current_tick,
                ack_received=False,
                ack_at=None,
            )
            db.log_event(
                conn,
                current_tick,
                "MESSAGE_EXPIRED",
                f"{msg['priority']} message #{msg['id']} expired at {msg['current_node']} (TTL {msg['ttl_ticks']} ticks)",
            )
            expired.append(updated)
            continue

        # Check retry limit
        if msg["retries"] >= msg["max_retries"]:
            reason = (
                f"Exceeded max retries ({msg['max_retries']}) while buffered at "
                f"{msg['current_node']}"
            )
            hop_history.append(
                {
                    "node": msg["current_node"],
                    "action": "FAILED",
                    "tick": current_tick,
                    "timestamp": _utc_now(),
                }
            )
            updated = db.update_message_delivery(
                conn,
                msg["id"],
                status="FAILED",
                path=msg["path"],
                links_used=msg["links_used"],
                delay_ms=None,
                delivery_probability=0.0,
                total_cost=None,
                rerouted=msg["rerouted"],
                reason=reason,
                retries=msg["retries"],
                tick_delivered=None,
                current_node=msg["current_node"],
                previous_node=msg["previous_node"],
                hop_history=hop_history,
                last_attempt_tick=current_tick,
                ack_received=False,
                ack_at=None,
            )
            db.log_event(
                conn,
                current_tick,
                "MESSAGE_FAILED",
                f"{msg['priority']} message #{msg['id']} failed after {msg['retries']} retries at {msg['current_node']}",
            )
            failed.append(updated)
            continue

        retries = msg["retries"] + 1
        holder = msg["current_node"] or msg["source"]
        result = explain_route(
            nodes_map, links, holder, msg["target"], msg["size"]
        )
        route = result["current"]

        if route["found"]:
            _apply_link_loads(conn, links_by_id, route["links"], msg["size"])
            full_path = _merge_path(msg["path"], route["path"])
            full_links = list(msg["links_used"]) + list(route["links"])
            prev_node = full_path[-2] if len(full_path) >= 2 else holder
            ack_time = _utc_now()
            hop_history.append(
                {
                    "node": msg["target"],
                    "action": "FORWARDED_AND_ACK",
                    "from": holder,
                    "via": route["path"],
                    "tick": current_tick,
                    "timestamp": ack_time,
                }
            )
            recovery_note = (
                f"Recovered from buffer at {holder} via {'-'.join(route['path'])}; "
                f"Destination ACK received from {msg['target']}. {result['explanation']}"
            )
            updated = db.update_message_delivery(
                conn,
                msg["id"],
                status="DELIVERED",
                path=full_path,
                links_used=full_links,
                delay_ms=route["estimated_delay_ms"],
                delivery_probability=route["delivery_probability"],
                total_cost=route["total_cost"],
                rerouted=result["rerouted"] or (holder != msg["source"]),
                reason=recovery_note,
                retries=retries,
                tick_delivered=current_tick,
                current_node=msg["target"],
                previous_node=prev_node,
                hop_history=hop_history,
                last_attempt_tick=current_tick,
                ack_received=True,
                ack_at=ack_time,
            )
            db.log_event(
                conn,
                current_tick,
                "MESSAGE_RETRIED",
                f"Recovered {msg['priority']} message #{msg['id']} from {holder} -> {msg['target']} via {'-'.join(route['path'])} (ACK confirmed)",
            )
            delivered.append(updated)
        else:
            visited = set(msg["path"] or [holder])
            progressive = find_progressive_store_node(
                nodes_map,
                links,
                holder,
                msg["target"],
                msg["size"],
                visited_nodes=visited,
            )
            if progressive is not None:
                _apply_link_loads(conn, links_by_id, progressive["links"], msg["size"])
                next_holder = progressive["store_node"]
                new_path = _merge_path(msg["path"], progressive["path"])
                new_links = list(msg["links_used"]) + list(progressive["links"])
                prev_node = new_path[-2] if len(new_path) >= 2 else holder
                hop_history.append(
                    {
                        "node": next_holder,
                        "action": "BUFFERED",
                        "from": holder,
                        "via": progressive["path"],
                        "tick": current_tick,
                        "timestamp": _utc_now(),
                    }
                )
                reason = (
                    f"Buffered at {next_holder} (forwarded {'-'.join(progressive['path'])}); "
                    f"awaiting downstream recovery: {result['explanation']}"
                )
                updated = db.update_message_delivery(
                    conn,
                    msg["id"],
                    status="QUEUED",
                    path=new_path,
                    links_used=new_links,
                    delay_ms=None,
                    delivery_probability=0.0,
                    total_cost=None,
                    rerouted=True,
                    reason=reason,
                    retries=retries,
                    tick_delivered=None,
                    current_node=next_holder,
                    previous_node=prev_node,
                    hop_history=hop_history,
                    last_attempt_tick=current_tick,
                    ack_received=False,
                    ack_at=None,
                )
                db.log_event(
                    conn,
                    current_tick,
                    "MESSAGE_STORED",
                    f"Message #{msg['id']} forwarded {holder} -> {next_holder} and stored in {next_holder} buffer",
                )
                still_queued.append(updated)
            else:
                reason = f"Buffered at {holder}; {result['explanation']}"
                updated = db.update_message_delivery(
                    conn,
                    msg["id"],
                    status="QUEUED",
                    path=msg["path"],
                    links_used=msg["links_used"],
                    delay_ms=None,
                    delivery_probability=0.0,
                    total_cost=None,
                    rerouted=msg["rerouted"],
                    reason=reason,
                    retries=retries,
                    tick_delivered=None,
                    current_node=holder,
                    previous_node=msg["previous_node"],
                    hop_history=hop_history,
                    last_attempt_tick=current_tick,
                    ack_received=False,
                    ack_at=None,
                )
                still_queued.append(updated)

    return {
        "retried_count": len(queued),
        "delivered": delivered,
        "still_queued": still_queued,
        "expired": expired,
        "failed": failed,
    }


def _send_single_message(conn, payload: MessageCreateRequest) -> tuple[dict, bool]:
    nodes = db.get_nodes(conn)
    links = db.get_links(conn)
    nodes_map = {n["id"]: n for n in nodes}
    links_by_id = {lnk["id"]: lnk for lnk in links}
    sim_state = db.get_sim_state(conn)
    current_tick = sim_state["tick"]

    if payload.source not in nodes_map:
        raise HTTPException(
            status_code=422, detail=f"Unknown source node '{payload.source}'"
        )
    if payload.target not in nodes_map:
        raise HTTPException(
            status_code=422, detail=f"Unknown destination node '{payload.target}'"
        )
    if payload.source == payload.target:
        raise HTTPException(
            status_code=422, detail="Source and destination nodes must be different"
        )

    # Duplicate prevention via optional client_msg_id
    if payload.client_msg_id:
        existing = db.get_message_by_client_id(conn, payload.client_msg_id)
        if existing is not None:
            db.log_event(
                conn,
                current_tick,
                "DUPLICATE_PREVENTED",
                f"Duplicate request ignored for client_msg_id={payload.client_msg_id} (existing message #{existing['id']})",
            )
            return existing, True

    result = explain_route(
        nodes_map, links, payload.source, payload.target, payload.size
    )
    route = result["current"]
    now = _utc_now()

    if route["found"]:
        _apply_link_loads(conn, links_by_id, route["links"], payload.size)
        prev_node = route["path"][-2] if len(route["path"]) >= 2 else payload.source
        hop_history = [
            {
                "node": payload.source,
                "action": "CREATED",
                "tick": current_tick,
                "timestamp": now,
            },
            {
                "node": payload.target,
                "action": "DELIVERED_AND_ACK",
                "from": prev_node,
                "via": route["path"],
                "tick": current_tick,
                "timestamp": now,
            },
        ]
        saved = db.insert_message(
            conn,
            {
                "source": payload.source,
                "target": payload.target,
                "priority": payload.priority,
                "size": payload.size,
                "content": payload.content,
                "status": "DELIVERED",
                "path": route["path"],
                "links_used": route["links"],
                "delay_ms": route["estimated_delay_ms"],
                "delivery_probability": route["delivery_probability"],
                "total_cost": route["total_cost"],
                "rerouted": result["rerouted"],
                "reason": f"{result['explanation']} Destination ACK received from {payload.target}.",
                "retries": 0,
                "tick_created": current_tick,
                "tick_delivered": current_tick,
                "current_node": payload.target,
                "previous_node": prev_node,
                "hop_history": hop_history,
                "ttl_ticks": payload.ttl_ticks,
                "max_retries": payload.max_retries,
                "last_attempt_tick": current_tick,
                "ack_received": True,
                "ack_at": now,
                "client_msg_id": payload.client_msg_id,
            },
        )
        db.log_event(
            conn,
            current_tick,
            "MESSAGE_DELIVERED",
            f"{payload.priority} message #{saved['id']} ({payload.source}->{payload.target}, {payload.size:.0f} kbps) delivered via {'-'.join(route['path'])} (ACK confirmed)",
        )
    else:
        progressive = find_progressive_store_node(
            nodes_map,
            links,
            payload.source,
            payload.target,
            payload.size,
            visited_nodes={payload.source},
        )
        if progressive is not None:
            _apply_link_loads(conn, links_by_id, progressive["links"], payload.size)
            holder = progressive["store_node"]
            prev_node = (
                progressive["path"][-2]
                if len(progressive["path"]) >= 2
                else payload.source
            )
            hop_history = [
                {
                    "node": payload.source,
                    "action": "CREATED",
                    "tick": current_tick,
                    "timestamp": now,
                },
                {
                    "node": holder,
                    "action": "BUFFERED",
                    "from": prev_node,
                    "via": progressive["path"],
                    "tick": current_tick,
                    "timestamp": now,
                },
            ]
            reason = (
                f"Buffered at {holder} (forwarded {'-'.join(progressive['path'])}); "
                f"awaiting downstream recovery: {result['explanation']}"
            )
            saved = db.insert_message(
                conn,
                {
                    "source": payload.source,
                    "target": payload.target,
                    "priority": payload.priority,
                    "size": payload.size,
                    "content": payload.content,
                    "status": "QUEUED",
                    "path": progressive["path"],
                    "links_used": progressive["links"],
                    "delay_ms": None,
                    "delivery_probability": 0.0,
                    "total_cost": None,
                    "rerouted": True,
                    "reason": reason,
                    "retries": 0,
                    "tick_created": current_tick,
                    "tick_delivered": None,
                    "current_node": holder,
                    "previous_node": prev_node,
                    "hop_history": hop_history,
                    "ttl_ticks": payload.ttl_ticks,
                    "max_retries": payload.max_retries,
                    "last_attempt_tick": current_tick,
                    "ack_received": False,
                    "ack_at": None,
                    "client_msg_id": payload.client_msg_id,
                },
            )
            db.log_event(
                conn,
                current_tick,
                "MESSAGE_STORED",
                f"{payload.priority} message #{saved['id']} forwarded {'-'.join(progressive['path'])} and buffered at {holder}",
            )
        else:
            hop_history = [
                {
                    "node": payload.source,
                    "action": "QUEUED_AT_SOURCE",
                    "tick": current_tick,
                    "timestamp": now,
                }
            ]
            saved = db.insert_message(
                conn,
                {
                    "source": payload.source,
                    "target": payload.target,
                    "priority": payload.priority,
                    "size": payload.size,
                    "content": payload.content,
                    "status": "QUEUED",
                    "path": [],
                    "links_used": [],
                    "delay_ms": None,
                    "delivery_probability": 0.0,
                    "total_cost": None,
                    "rerouted": False,
                    "reason": f"Buffered at {payload.source}; {result['explanation']}",
                    "retries": 0,
                    "tick_created": current_tick,
                    "tick_delivered": None,
                    "current_node": payload.source,
                    "previous_node": None,
                    "hop_history": hop_history,
                    "ttl_ticks": payload.ttl_ticks,
                    "max_retries": payload.max_retries,
                    "last_attempt_tick": current_tick,
                    "ack_received": False,
                    "ack_at": None,
                    "client_msg_id": payload.client_msg_id,
                },
            )
            db.log_event(
                conn,
                current_tick,
                "MESSAGE_QUEUED",
                f"{payload.priority} message #{saved['id']} ({payload.source}->{payload.target}, {payload.size:.0f} kbps) queued at {payload.source}: {result['explanation']}",
            )

    return saved, False


def create_app(db_path: str | None = None) -> FastAPI:
    """Create and configure the EmergencyNet FastAPI application."""
    resolved_db_path = db_path

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        db.init_db(resolved_db_path)
        yield

    application = FastAPI(
        title="EmergencyNet Simulator",
        description="Disaster-Resilient Emergency Communication Simulator",
        version="1.0.0",
        lifespan=lifespan,
    )
    db.init_db(resolved_db_path)

    def open_conn():
        return db.get_connection(resolved_db_path)

    @application.get("/", include_in_schema=False)
    def serve_frontend():
        if FRONTEND_INDEX.exists():
            return FileResponse(FRONTEND_INDEX)
        return HTMLResponse(
            "<h1>EmergencyNet API Running</h1><p>Frontend not yet built.</p>"
        )

    @application.get("/api/health")
    def health_check():
        conn = open_conn()
        try:
            sim_state = db.get_sim_state(conn)
            nodes_count = conn.execute("SELECT COUNT(*) FROM nodes").fetchone()[0]
            links_count = conn.execute("SELECT COUNT(*) FROM links").fetchone()[0]
            return {
                "status": "ok",
                "tick": sim_state["tick"],
                "scenario": sim_state["scenario"],
                "nodes_count": nodes_count,
                "links_count": links_count,
            }
        finally:
            conn.close()

    @application.get("/api/network")
    def get_network():
        conn = open_conn()
        try:
            return _build_network_snapshot(conn)
        finally:
            conn.close()

    @application.post("/api/nodes/{node_id}/toggle")
    def toggle_node(node_id: str):
        with _SIM_LOCK:
            conn = open_conn()
            try:
                node = db.get_node(conn, node_id)
                if node is None:
                    raise HTTPException(status_code=404, detail=f"Node '{node_id}' not found")

                new_active = not node["active"]
                conn.execute(
                    "UPDATE nodes SET active = ? WHERE id = ?",
                    (1 if new_active else 0, node_id),
                )
                sim_state = db.get_sim_state(conn)
                status_word = "activated" if new_active else "disabled"
                db.log_event(
                    conn,
                    sim_state["tick"],
                    "NODE_TOGGLE",
                    f"Node {node_id} {status_word}",
                )
                retry_summary = _retry_queued_messages(conn, sim_state["tick"])
                conn.commit()
                return {
                    "node": db.get_node(conn, node_id),
                    "retry": retry_summary,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/links/{link_id}/toggle")
    def toggle_link(link_id: str):
        with _SIM_LOCK:
            conn = open_conn()
            try:
                link = db.get_link(conn, link_id)
                if link is None:
                    raise HTTPException(status_code=404, detail=f"Link '{link_id}' not found")

                new_active = not link["active"]
                conn.execute(
                    "UPDATE links SET active = ? WHERE id = ?",
                    (1 if new_active else 0, link_id),
                )
                sim_state = db.get_sim_state(conn)
                status_word = "activated" if new_active else "disabled"
                db.log_event(
                    conn,
                    sim_state["tick"],
                    "LINK_TOGGLE",
                    f"Link {link_id} {status_word}",
                )
                retry_summary = _retry_queued_messages(conn, sim_state["tick"])
                conn.commit()
                return {
                    "link": db.get_link(conn, link_id),
                    "retry": retry_summary,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/messages")
    def create_message(payload: MessageCreateRequest):
        with _SIM_LOCK:
            conn = open_conn()
            try:
                saved, duplicate_prevented = _send_single_message(conn, payload)
                conn.commit()
                return {
                    "message": saved,
                    "duplicate_prevented": duplicate_prevented,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/messages/{message_id}/retry")
    def retry_single_message(message_id: int):
        with _SIM_LOCK:
            conn = open_conn()
            try:
                row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
                if row is None:
                    raise HTTPException(status_code=404, detail=f"Message #{message_id} not found")
                msg = db._row_to_message(row)
                if msg["ack_received"] or msg["status"] in ("DELIVERED", "EXPIRED", "FAILED"):
                    return {
                        "retried": False,
                        "duplicate_prevented": True,
                        "message": msg,
                        "network": _build_network_snapshot(conn),
                    }
                sim_state = db.get_sim_state(conn)
                retry_summary = _retry_queued_messages(conn, sim_state["tick"])
                conn.commit()
                updated_row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
                return {
                    "retried": True,
                    "duplicate_prevented": False,
                    "message": db._row_to_message(updated_row),
                    "retry": retry_summary,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.get("/api/messages")
    def list_messages():
        conn = open_conn()
        try:
            messages = db.get_messages(conn)
            delivered = sum(1 for m in messages if m["status"] == "DELIVERED")
            queued = sum(1 for m in messages if m["status"] in ("QUEUED", "FORWARDING"))
            expired = sum(1 for m in messages if m["status"] == "EXPIRED")
            failed = sum(1 for m in messages if m["status"] == "FAILED")
            return {
                "messages": messages,
                "total": len(messages),
                "delivered": delivered,
                "queued": queued,
                "expired": expired,
                "failed": failed,
            }
        finally:
            conn.close()

    def _run_stress_test_impl():
        with _SIM_LOCK:
            conn = open_conn()
            try:
                sim_state = db.get_sim_state(conn)
                batch = [
                    MessageCreateRequest(
                        source="CC",
                        target="H",
                        priority="Normal",
                        size=750.0,
                        content=f"Stress supply update #{i}",
                    )
                    for i in range(1, 9)
                ] + [
                    MessageCreateRequest(
                        source="CC",
                        target="V2",
                        priority="Normal",
                        size=200.0,
                        content=f"Stress village bulletin #{i}",
                    )
                    for i in range(9, 11)
                ]

                results = [_send_single_message(conn, req)[0] for req in batch]
                delivered_now = sum(1 for m in results if m["status"] == "DELIVERED")
                queued_now = sum(1 for m in results if m["status"] in ("QUEUED", "FORWARDING"))
                db.log_event(
                    conn,
                    sim_state["tick"],
                    "STRESS_TEST",
                    f"Stress test sent 10 Normal messages ({delivered_now} delivered, {queued_now} queued)",
                )
                conn.commit()
                return {
                    "sent": len(results),
                    "delivered": delivered_now,
                    "queued": queued_now,
                    "messages": results,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/stress-test")
    def run_stress_test():
        return _run_stress_test_impl()

    @application.post("/api/messages/stress-test", include_in_schema=False)
    def run_stress_test_alias():
        return _run_stress_test_impl()

    @application.post("/api/scenario/{name}")
    def apply_scenario(name: str):
        scenario_key = name.strip().lower()
        if scenario_key not in VALID_SCENARIOS:
            raise HTTPException(
                status_code=422,
                detail=f"Unknown scenario '{name}'. Valid scenarios: {', '.join(VALID_SCENARIOS)}",
            )

        with _SIM_LOCK:
            conn = open_conn()
            try:
                for node in get_initial_nodes():
                    active = True
                    if scenario_key == "tower_flooded" and node["id"] == "T1":
                        active = False
                    elif scenario_key == "village_cut_off" and node["id"] == "R3":
                        active = False
                    conn.execute(
                        "UPDATE nodes SET active = ?, battery = ? WHERE id = ?",
                        (1 if active else 0, node["battery"], node["id"]),
                    )

                for link in get_initial_links():
                    conn.execute(
                        "UPDATE links SET active = 1, current_load = 0.0 WHERE id = ?",
                        (link["id"],),
                    )

                sim_state = db.update_sim_state(conn, scenario=scenario_key)
                db.log_event(
                    conn,
                    sim_state["tick"],
                    "SCENARIO",
                    f"Applied scenario '{scenario_key}': {VALID_SCENARIOS[scenario_key]}",
                )
                retry_summary = _retry_queued_messages(conn, sim_state["tick"])
                conn.commit()
                return {
                    "scenario": scenario_key,
                    "description": VALID_SCENARIOS[scenario_key],
                    "retry": retry_summary,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/tick")
    def advance_tick():
        with _SIM_LOCK:
            conn = open_conn()
            try:
                sim_state = db.get_sim_state(conn)
                new_tick = sim_state["tick"] + 1
                db.update_sim_state(conn, tick=new_tick)

                conn.execute("UPDATE links SET current_load = 0.0")

                nodes = db.get_nodes(conn)
                depleted_nodes: list[str] = []
                for node in nodes:
                    if node["active"] and node["battery"] > 0:
                        drain = BATTERY_DRAIN_PER_TICK.get(node["type"], 1.0)
                        new_battery = max(0.0, round(node["battery"] - drain, 2))
                        conn.execute(
                            "UPDATE nodes SET battery = ? WHERE id = ?",
                            (new_battery, node["id"]),
                        )
                        if new_battery == 0.0:
                            depleted_nodes.append(node["id"])
                            db.log_event(
                                conn,
                                new_tick,
                                "BATTERY_DEPLETED",
                                f"Node {node['id']} battery depleted to 0%",
                            )

                retry_summary = _retry_queued_messages(conn, new_tick)
                db.log_event(
                    conn,
                    new_tick,
                    "TICK",
                    f"Tick {new_tick}: cleared loads, drained batteries, retried {retry_summary['retried_count']} queued ({len(retry_summary['delivered'])} delivered, {len(retry_summary['expired'])} expired)",
                )
                conn.commit()
                return {
                    "tick": new_tick,
                    "depleted_nodes": depleted_nodes,
                    "retry": retry_summary,
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    @application.post("/api/reset")
    def reset_simulation():
        with _SIM_LOCK:
            db.reset_db(resolved_db_path)
            conn = open_conn()
            try:
                return {
                    "status": "reset",
                    "network": _build_network_snapshot(conn),
                }
            finally:
                conn.close()

    application.mount(
        "/static",
        StaticFiles(directory=str(PROJECT_ROOT)),
        name="static",
    )

    return application


app = create_app()
