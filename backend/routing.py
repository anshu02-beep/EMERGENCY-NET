"""Routing, usability, cost, BFS connectivity, and explanation engine."""

from collections import deque
import heapq
import math
from typing import Iterable

from backend.seed import get_initial_topology


def calculate_distance(node_a: dict, node_b: dict) -> float:
    """Return Euclidean distance in meters between two nodes."""
    return math.hypot(node_a["x"] - node_b["x"], node_a["y"] - node_b["y"])


def calculate_congestion(link: dict) -> float:
    """Return link congestion ratio current_load / bandwidth."""
    bandwidth = link["bandwidth"]
    if bandwidth <= 0:
        return 1.0
    return max(0.0, link["current_load"] / bandwidth)


def calculate_link_cost(link: dict) -> float:
    """Return latency, congestion, and packet-loss-aware link cost."""
    congestion = calculate_congestion(link)
    return link["latency"] * (1.0 + 2.0 * congestion) + 5.0 * link["packet_loss"]


def evaluate_link_usability(
    link: dict,
    nodes: dict[str, dict],
    message_size: float = 0.0,
) -> tuple[bool, str | None]:
    """Check whether a link can carry a message of message_size kbps."""
    src_id = link["source"]
    dst_id = link["target"]
    if src_id not in nodes or dst_id not in nodes:
        return False, f"Link {link['id']} references unknown endpoint"

    node_a = nodes[src_id]
    node_b = nodes[dst_id]

    if not link["active"]:
        return False, f"Link {link['id']} is inactive"
    if not node_a["active"]:
        return False, f"Node {src_id} is inactive"
    if not node_b["active"]:
        return False, f"Node {dst_id} is inactive"
    if node_a["battery"] <= 0:
        return False, f"Node {src_id} battery depleted"
    if node_b["battery"] <= 0:
        return False, f"Node {dst_id} battery depleted"

    distance = calculate_distance(node_a, node_b)
    if distance > node_a["range"]:
        return (
            False,
            f"Distance {distance:.1f}m exceeds {src_id} range ({node_a['range']:.0f}m)",
        )
    if distance > node_b["range"]:
        return (
            False,
            f"Distance {distance:.1f}m exceeds {dst_id} range ({node_b['range']:.0f}m)",
        )

    if link["current_load"] + message_size > link["bandwidth"]:
        return (
            False,
            f"Link {link['id']} saturated ({link['current_load']:.0f}+{message_size:.0f} > {link['bandwidth']:.0f} kbps)",
        )

    return True, None


def is_link_usable(
    link: dict,
    nodes: dict[str, dict],
    message_size: float = 0.0,
) -> bool:
    """Return True if the link is usable for the given message size."""
    usable, _ = evaluate_link_usability(link, nodes, message_size)
    return usable


def _normalize_nodes(nodes: dict[str, dict] | Iterable[dict]) -> dict[str, dict]:
    if isinstance(nodes, dict):
        return nodes
    return {node["id"]: node for node in nodes}


def _build_adjacency(
    nodes: dict[str, dict],
    links: list[dict],
    message_size: float = 0.0,
) -> dict[str, list[tuple[str, dict, float]]]:
    adjacency: dict[str, list[tuple[str, dict, float]]] = {nid: [] for nid in nodes}
    for link in links:
        if not is_link_usable(link, nodes, message_size):
            continue
        cost = calculate_link_cost(link)
        u, v = link["source"], link["target"]
        adjacency[u].append((v, link, cost))
        adjacency[v].append((u, link, cost))
    return adjacency


def find_shortest_path(
    nodes: dict[str, dict] | Iterable[dict],
    links: list[dict],
    source: str,
    target: str,
    message_size: float = 0.0,
) -> dict:
    """Run Dijkstra shortest path over usable bidirectional links."""
    nodes_map = _normalize_nodes(nodes)
    if message_size < 0:
        raise ValueError("message_size must be non-negative")

    if source not in nodes_map or target not in nodes_map:
        return {
            "found": False,
            "path": [],
            "links": [],
            "total_cost": None,
            "total_latency_ms": None,
            "estimated_delay_ms": None,
            "delivery_probability": 0.0,
            "reason": "Unknown source or target node",
        }

    src_node = nodes_map[source]
    dst_node = nodes_map[target]
    if not src_node["active"] or src_node["battery"] <= 0:
        reason = (
            f"Source {source} is inactive"
            if not src_node["active"]
            else f"Source {source} battery depleted"
        )
        return {
            "found": False,
            "path": [],
            "links": [],
            "total_cost": None,
            "total_latency_ms": None,
            "estimated_delay_ms": None,
            "delivery_probability": 0.0,
            "reason": reason,
        }

    if not dst_node["active"] or dst_node["battery"] <= 0:
        reason = (
            f"Target {target} is inactive"
            if not dst_node["active"]
            else f"Target {target} battery depleted"
        )
        return {
            "found": False,
            "path": [],
            "links": [],
            "total_cost": None,
            "total_latency_ms": None,
            "estimated_delay_ms": None,
            "delivery_probability": 0.0,
            "reason": reason,
        }

    if source == target:
        return {
            "found": True,
            "path": [source],
            "links": [],
            "total_cost": 0.0,
            "total_latency_ms": 0.0,
            "estimated_delay_ms": 0.0,
            "delivery_probability": 1.0,
            "reason": None,
        }

    adjacency = _build_adjacency(nodes_map, links, message_size)
    dist: dict[str, float] = {source: 0.0}
    heap: list[tuple[float, int, list[str], list[dict]]] = [(0.0, 0, [source], [])]

    while heap:
        curr_cost, _, path, used_links = heapq.heappop(heap)
        curr_node = path[-1]
        if curr_node == target:
            total_latency = sum(lnk["latency"] for lnk in used_links)
            estimated_delay = sum(
                lnk["latency"] * (1.0 + calculate_congestion(lnk))
                for lnk in used_links
            )
            delivery_prob = 1.0
            for lnk in used_links:
                delivery_prob *= max(0.0, 1.0 - lnk["packet_loss"] / 100.0)

            return {
                "found": True,
                "path": path,
                "links": [lnk["id"] for lnk in used_links],
                "total_cost": round(curr_cost, 4),
                "total_latency_ms": round(total_latency, 2),
                "estimated_delay_ms": round(estimated_delay, 2),
                "delivery_probability": round(delivery_prob, 4),
                "reason": None,
            }

        if curr_cost > dist.get(curr_node, float("inf")):
            continue

        for neighbor, link, edge_cost in adjacency[curr_node]:
            if neighbor in path:
                continue
            new_cost = curr_cost + edge_cost
            if new_cost < dist.get(neighbor, float("inf")):
                dist[neighbor] = new_cost
                heapq.heappush(
                    heap,
                    (new_cost, len(path), path + [neighbor], used_links + [link]),
                )

    return {
        "found": False,
        "path": [],
        "links": [],
        "total_cost": None,
        "total_latency_ms": None,
        "estimated_delay_ms": None,
        "delivery_probability": 0.0,
        "reason": f"No usable path from {source} to {target}",
    }


def detect_disconnected_components(
    nodes: dict[str, dict] | Iterable[dict],
    links: list[dict],
    root: str = "CC",
) -> dict:
    """Use BFS from root to find reachable nodes and disconnected components."""
    nodes_map = _normalize_nodes(nodes)
    adjacency = _build_adjacency(nodes_map, links, message_size=0.0)

    reachable: set[str] = set()
    root_node = nodes_map.get(root)
    if root_node and root_node["active"] and root_node["battery"] > 0:
        queue = deque([root])
        reachable.add(root)
        while queue:
            curr = queue.popleft()
            for neighbor, _, _ in adjacency[curr]:
                if neighbor not in reachable:
                    reachable.add(neighbor)
                    queue.append(neighbor)

    disconnected_nodes = sorted(nid for nid in nodes_map if nid not in reachable)
    visited_disconnected: set[str] = set()
    components: list[list[str]] = []

    for nid in disconnected_nodes:
        if nid in visited_disconnected:
            continue
        node = nodes_map[nid]
        if not node["active"] or node["battery"] <= 0:
            visited_disconnected.add(nid)
            components.append([nid])
            continue

        comp: list[str] = []
        queue = deque([nid])
        visited_disconnected.add(nid)
        while queue:
            curr = queue.popleft()
            comp.append(curr)
            for neighbor, _, _ in adjacency[curr]:
                if neighbor not in reachable and neighbor not in visited_disconnected:
                    visited_disconnected.add(neighbor)
                    queue.append(neighbor)
        components.append(sorted(comp))

    return {
        "root": root,
        "reachable": sorted(reachable),
        "disconnected_nodes": disconnected_nodes,
        "disconnected_components": components,
        "all_connected": len(disconnected_nodes) == 0,
    }


def _find_link_between(links: list[dict], u: str, v: str) -> dict | None:
    for link in links:
        if (link["source"] == u and link["target"] == v) or (
            link["source"] == v and link["target"] == u
        ):
            return link
    return None


def _diagnose_path_issues(
    healthy_path: list[str],
    nodes_map: dict[str, dict],
    links: list[dict],
    message_size: float,
) -> list[str]:
    reasons: list[str] = []
    for i in range(len(healthy_path) - 1):
        u, v = healthy_path[i], healthy_path[i + 1]
        link = _find_link_between(links, u, v)
        if link is None:
            reasons.append(f"Link {u}-{v} missing")
            continue
        usable, reason = evaluate_link_usability(link, nodes_map, message_size)
        if not usable and reason:
            reasons.append(reason)
        elif link["current_load"] > 0:
            congestion = calculate_congestion(link) * 100.0
            reasons.append(f"Link {link['id']} congested ({congestion:.0f}% load)")
    return reasons


def explain_route(
    nodes: dict[str, dict] | Iterable[dict],
    links: list[dict],
    source: str,
    target: str,
    message_size: float = 0.0,
) -> dict:
    """Compute current and healthy baseline routes with a human-readable explanation."""
    nodes_map = _normalize_nodes(nodes)
    healthy_nodes, healthy_links = get_initial_topology()

    healthy = find_shortest_path(healthy_nodes, healthy_links, source, target, message_size)
    current = find_shortest_path(nodes_map, links, source, target, message_size)

    healthy_str = "-".join(healthy["path"]) if healthy["found"] else "unavailable"

    if current["found"]:
        current_str = "-".join(current["path"])
        if healthy["found"] and current["path"] == healthy["path"]:
            explanation = (
                f"Using healthy baseline route {current_str} "
                f"(cost {current['total_cost']:.2f}, delay {current['estimated_delay_ms']:.1f} ms)."
            )
            rerouted = False
        else:
            reasons = (
                _diagnose_path_issues(healthy["path"], nodes_map, links, message_size)
                if healthy["found"]
                else []
            )
            cause_text = "; ".join(reasons) if reasons else "link cost or load shifted"
            explanation = (
                f"Rerouted from healthy path {healthy_str} to {current_str} "
                f"because {cause_text} "
                f"(cost {current['total_cost']:.2f} vs baseline {healthy['total_cost']:.2f})."
            )
            rerouted = True
    else:
        rerouted = False
        reasons = (
            _diagnose_path_issues(healthy["path"], nodes_map, links, message_size)
            if healthy["found"]
            else []
        )
        if current["reason"] and current["reason"] not in reasons:
            reasons.append(current["reason"])
        cause_text = "; ".join(reasons) if reasons else "no connected usable links"
        explanation = (
            f"Delivery failed from {source} to {target}. "
            f"Healthy baseline route was {healthy_str}; blocked because {cause_text}."
        )

    return {
        "source": source,
        "target": target,
        "message_size": message_size,
        "rerouted": rerouted,
        "healthy_path": healthy["path"],
        "healthy_cost": healthy["total_cost"],
        "current": current,
        "explanation": explanation,
    }


BUFFER_ELIGIBLE_TYPES = {
    "command_center",
    "tower",
    "relay",
    "shelter",
    "village",
}


def _healthy_hop_distances_to(target: str) -> dict[str, int]:
    """Compute baseline shortest hop count to target on the healthy topology."""
    healthy_nodes, healthy_links = get_initial_topology()
    adj: dict[str, list[str]] = {nid: [] for nid in healthy_nodes}
    for link in healthy_links:
        adj[link["source"]].append(link["target"])
        adj[link["target"]].append(link["source"])

    dists: dict[str, int] = {}
    if target not in adj:
        return dists
    q = deque([target])
    dists[target] = 0
    while q:
        curr = q.popleft()
        for nbr in adj[curr]:
            if nbr not in dists:
                dists[nbr] = dists[curr] + 1
                q.append(nbr)
    return dists


def find_progressive_store_node(
    nodes: dict[str, dict] | Iterable[dict],
    links: list[dict],
    current_node: str,
    target: str,
    message_size: float = 0.0,
    visited_nodes: set[str] | None = None,
) -> dict | None:
    """Find the best reachable intermediate buffer node strictly closer to target.

    Returns a dict with store_node, path, links, total_cost, estimated_delay_ms,
    delivery_probability, or None if no further progressive hop is possible.
    """
    nodes_map = _normalize_nodes(nodes)
    if current_node not in nodes_map or target not in nodes_map:
        return None
    curr_obj = nodes_map[current_node]
    dst_obj = nodes_map[target]
    if not curr_obj["active"] or curr_obj["battery"] <= 0:
        return None

    visited = set(visited_nodes or set())
    visited.add(current_node)

    hop_dists = _healthy_hop_distances_to(target)
    curr_hop = hop_dists.get(current_node, 10**6)
    curr_euclid = calculate_distance(curr_obj, dst_obj)

    best_candidate: tuple[tuple[int, int, float, float], dict, str] | None = None

    for cand_id, cand in nodes_map.items():
        if cand_id in visited or cand_id == target:
            continue
        if not cand["active"] or cand["battery"] <= 0:
            continue
        if cand["type"] not in BUFFER_ELIGIBLE_TYPES:
            continue

        cand_hop = hop_dists.get(cand_id, 10**6)
        cand_euclid = calculate_distance(cand, dst_obj)
        # Require strict topological/spatial progress toward target to prevent loops
        if cand_hop > curr_hop:
            continue
        if cand_hop == curr_hop and cand_euclid >= curr_euclid - 1.0:
            continue

        route = find_shortest_path(nodes_map, links, current_node, cand_id, message_size)
        if not route["found"] or len(route["path"]) < 2:
            continue

        # Never step through already-visited nodes on the partial path
        if any(hop in (visited - {current_node}) for hop in route["path"][1:]):
            continue

        relay_bonus = 0 if cand["type"] == "relay" else 1
        score = (cand_hop, relay_bonus, cand_euclid, route["total_cost"] or 0.0)
        if best_candidate is None or score < best_candidate[0]:
            best_candidate = (score, route, cand_id)

    if best_candidate is None:
        return None

    _, best_route, store_id = best_candidate
    return {
        "store_node": store_id,
        "path": best_route["path"],
        "links": best_route["links"],
        "total_cost": best_route["total_cost"],
        "estimated_delay_ms": best_route["estimated_delay_ms"],
        "delivery_probability": best_route["delivery_probability"],
    }
