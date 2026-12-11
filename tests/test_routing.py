"""Unit tests for EmergencyNet seed topology and routing engine."""

from backend.routing import (
    calculate_congestion,
    calculate_distance,
    calculate_link_cost,
    detect_disconnected_components,
    explain_route,
    find_shortest_path,
    is_link_usable,
)
from backend.seed import get_initial_links, get_initial_nodes, get_initial_topology


def test_seed_topology_counts_ranges_and_batteries():
    nodes = get_initial_nodes()
    links = get_initial_links()

    assert len(nodes) == 10
    assert len(links) == 13

    expected_ids = {"CC", "T1", "R1", "R2", "R3", "H", "S1", "S2", "V1", "V2"}
    assert {n["id"] for n in nodes} == expected_ids

    nodes_map = {n["id"]: n for n in nodes}
    assert nodes_map["T1"]["range"] == 2000.0
    for relay_id in ("R1", "R2", "R3"):
        assert nodes_map[relay_id]["range"] == 800.0
    for village_id in ("V1", "V2"):
        assert nodes_map[village_id]["range"] == 500.0

    low_battery_relays = [
        n for n in nodes if n["type"] == "relay" and n["battery"] == 30.0
    ]
    assert len(low_battery_relays) == 1
    assert all(
        n["battery"] == 100.0 for n in nodes if n["id"] != low_battery_relays[0]["id"]
    )

    for link in links:
        u = nodes_map[link["source"]]
        v = nodes_map[link["target"]]
        dist = calculate_distance(u, v)
        assert dist <= min(u["range"], v["range"])
        assert is_link_usable(link, nodes_map, message_size=0.0)


def test_congestion_and_link_cost_formula():
    link = {
        "id": "CC-R1",
        "source": "CC",
        "target": "R1",
        "bandwidth": 1000.0,
        "latency": 60.0,
        "packet_loss": 5.0,
        "current_load": 500.0,
        "active": True,
    }
    assert calculate_congestion(link) == 0.5
    # 60 * (1 + 2 * 0.5) + 5 * 5 = 120 + 25 = 145
    assert calculate_link_cost(link) == 145.0


def test_healthy_cc_to_h_uses_cc_t1_h():
    nodes, links = get_initial_topology()
    result = find_shortest_path(nodes, links, "CC", "H", message_size=100.0)

    assert result["found"] is True
    assert result["path"] == ["CC", "T1", "H"]
    assert result["links"] == ["CC-T1", "T1-H"]
    assert result["total_cost"] == 50.0
    assert result["delivery_probability"] == round(0.99 * 0.99, 4)


def test_disabling_t1_reroutes_cc_r1_r2_h():
    nodes, links = get_initial_topology()
    nodes["T1"]["active"] = False

    explained = explain_route(nodes, links, "CC", "H", message_size=100.0)
    current = explained["current"]

    assert current["found"] is True
    assert current["path"] == ["CC", "R1", "R2", "H"]
    assert explained["rerouted"] is True
    assert explained["healthy_path"] == ["CC", "T1", "H"]
    assert "CC-T1-H" in explained["explanation"]
    assert "CC-R1-R2-H" in explained["explanation"]
    assert "T1" in explained["explanation"]


def test_disabling_r3_disconnects_v2():
    nodes, links = get_initial_topology()
    nodes["R3"]["active"] = False

    bfs = detect_disconnected_components(nodes, links, root="CC")
    assert bfs["all_connected"] is False
    assert "V2" in bfs["disconnected_nodes"]
    assert ["V2"] in bfs["disconnected_components"]

    route_to_v2 = explain_route(nodes, links, "CC", "V2", message_size=50.0)
    assert route_to_v2["current"]["found"] is False
    assert "R3" in route_to_v2["explanation"]


def test_saturated_links_are_skipped():
    nodes, links = get_initial_topology()
    # Saturate T1-H so adding 200 kbps exceeds its 5000 kbps bandwidth
    for link in links:
        if link["id"] == "T1-H":
            link["current_load"] = 4900.0

    # 200 kbps cannot fit on T1-H (4900 + 200 > 5000) -> must skip T1-H
    result = find_shortest_path(nodes, links, "CC", "H", message_size=200.0)
    assert result["found"] is True
    assert "T1-H" not in result["links"]
    assert result["path"] != ["CC", "T1", "H"]

    # Saturate R3-V2 completely so no path can carry 100 kbps to V2
    for link in links:
        if link["id"] == "R3-V2":
            link["current_load"] = 250.0
    blocked = find_shortest_path(nodes, links, "CC", "V2", message_size=100.0)
    assert blocked["found"] is False


def test_battery_and_range_failures_make_links_unavailable():
    nodes, links = get_initial_topology()

    # Battery failure on T1 makes all T1 links unusable and forces reroute
    nodes["T1"]["battery"] = 0.0
    t1_h = next(l for l in links if l["id"] == "T1-H")
    assert is_link_usable(t1_h, nodes) is False

    rerouted = find_shortest_path(nodes, links, "CC", "H")
    assert rerouted["found"] is True
    assert rerouted["path"] == ["CC", "R1", "R2", "H"]

    # Range failure: move V2 far out of R3 range (800m) and V2 range (500m)
    nodes2, links2 = get_initial_topology()
    nodes2["V2"]["x"] = 5000.0
    r3_v2 = next(l for l in links2 if l["id"] == "R3-V2")
    assert is_link_usable(r3_v2, nodes2) is False

    bfs = detect_disconnected_components(nodes2, links2, root="CC")
    assert "V2" in bfs["disconnected_nodes"]
