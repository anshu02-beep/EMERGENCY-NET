"""API and SQLite persistence tests for EmergencyNet using pytest and httpx."""

import pytest
from fastapi.testclient import TestClient

from backend.main import create_app


@pytest.fixture()
def db_file(tmp_path):
    return str(tmp_path / "test_emergencynet.db")


@pytest.fixture()
def client(db_file):
    app = create_app(db_path=db_file)
    with TestClient(app) as test_client:
        yield test_client


def test_health_and_network_endpoints(client):
    health = client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "ok"
    assert body["nodes_count"] == 10
    assert body["links_count"] == 13
    assert body["tick"] == 0
    assert body["scenario"] == "normal"

    net = client.get("/api/network")
    assert net.status_code == 200
    data = net.json()
    assert len(data["nodes"]) == 10
    assert len(data["links"]) == 13
    assert data["connectivity"]["all_connected"] is True
    assert data["stats"]["active_nodes"] == 10
    assert data["stats"]["usable_links"] == 13

    root_page = client.get("/")
    assert root_page.status_code == 200


def test_message_validation_returns_422(client):
    bad_cases = [
        {"source": "UNKNOWN", "target": "H", "priority": "Normal", "size": 50},
        {"source": "CC", "target": "UNKNOWN", "priority": "Normal", "size": 50},
        {"source": "CC", "target": "CC", "priority": "Normal", "size": 50},
        {"source": "CC", "target": "H", "priority": "Urgent", "size": 50},
        {"source": "CC", "target": "H", "priority": "Normal", "size": 0},
        {"source": "CC", "target": "H", "priority": "Normal", "size": -25},
    ]
    for payload in bad_cases:
        resp = client.post("/api/messages", json=payload)
        assert resp.status_code == 422, f"Expected 422 for {payload}, got {resp.status_code}"


def test_send_message_delivery_and_load_update(client):
    resp = client.post(
        "/api/messages",
        json={
            "source": "CC",
            "target": "H",
            "priority": "High",
            "size": 500,
            "content": "Dispatch medical team",
        },
    )
    assert resp.status_code == 200
    msg = resp.json()["message"]
    assert msg["status"] == "DELIVERED"
    assert msg["priority"] == "High"
    assert msg["path"] == ["CC", "T1", "H"]
    assert msg["delay_ms"] == 40.0
    assert msg["delivery_probability"] == round(0.99 * 0.99, 4)

    links_by_id = {lnk["id"]: lnk for lnk in resp.json()["network"]["links"]}
    assert links_by_id["CC-T1"]["current_load"] == 500.0
    assert links_by_id["T1-H"]["current_load"] == 500.0

    listing = client.get("/api/messages")
    assert listing.status_code == 200
    assert listing.json()["total"] == 1
    assert listing.json()["delivered"] == 1
    assert listing.json()["queued"] == 0


def test_node_and_link_toggles_queue_and_autoretry(client):
    # Disable R3 so V2 is cut off
    toggle_r3 = client.post("/api/nodes/R3/toggle")
    assert toggle_r3.status_code == 200
    assert toggle_r3.json()["node"]["active"] is False
    assert "V2" in toggle_r3.json()["network"]["connectivity"]["disconnected_nodes"]

    # Send message to V2 -> must be QUEUED, not discarded
    queued_resp = client.post(
        "/api/messages",
        json={"source": "CC", "target": "V2", "priority": "Critical", "size": 100},
    )
    assert queued_resp.status_code == 200
    queued_msg = queued_resp.json()["message"]
    assert queued_msg["status"] == "QUEUED"
    assert "R3" in queued_msg["reason"]

    # Re-enable R3 -> automatic retry delivers the queued message
    restore_r3 = client.post("/api/nodes/R3/toggle")
    assert restore_r3.status_code == 200
    assert restore_r3.json()["node"]["active"] is True
    assert len(restore_r3.json()["retry"]["delivered"]) == 1
    assert restore_r3.json()["retry"]["delivered"][0]["id"] == queued_msg["id"]
    assert restore_r3.json()["retry"]["delivered"][0]["status"] == "DELIVERED"

    # Toggle link T1-H off -> CC->H reroutes without T1-H
    toggle_link = client.post("/api/links/T1-H/toggle")
    assert toggle_link.status_code == 200
    assert toggle_link.json()["link"]["active"] is False

    rerouted_resp = client.post(
        "/api/messages",
        json={"source": "CC", "target": "H", "priority": "Normal", "size": 100},
    )
    assert rerouted_resp.status_code == 200
    assert rerouted_resp.json()["message"]["status"] == "DELIVERED"
    assert rerouted_resp.json()["message"]["rerouted"] is True
    assert "T1-H" not in rerouted_resp.json()["message"]["links_used"]

    # Unknown node / link returns 404
    assert client.post("/api/nodes/NOPE/toggle").status_code == 404
    assert client.post("/api/links/NOPE/toggle").status_code == 404


def test_priority_retry_order_and_tick_behavior(client):
    # Take R3 offline to queue messages in reverse priority order
    client.post("/api/nodes/R3/toggle")

    m_normal = client.post(
        "/api/messages",
        json={"source": "CC", "target": "V2", "priority": "Normal", "size": 150},
    ).json()["message"]
    m_high = client.post(
        "/api/messages",
        json={"source": "CC", "target": "V2", "priority": "High", "size": 100},
    ).json()["message"]
    m_critical = client.post(
        "/api/messages",
        json={"source": "CC", "target": "V2", "priority": "Critical", "size": 100},
    ).json()["message"]

    assert all(m["status"] == "QUEUED" for m in (m_normal, m_high, m_critical))

    # Restore R3: R3-V2 has 300 kbps capacity.
    # Critical (100) + High (100) = 200 <= 300 deliver first; Normal (150) stays QUEUED!
    restore = client.post("/api/nodes/R3/toggle").json()
    delivered_ids = [m["id"] for m in restore["retry"]["delivered"]]
    still_queued_ids = [m["id"] for m in restore["retry"]["still_queued"]]

    assert delivered_ids == [m_critical["id"], m_high["id"]]
    assert still_queued_ids == [m_normal["id"]]

    # Advance tick: clears loads, drains battery, retries and delivers Normal message
    tick_resp = client.post("/api/tick")
    assert tick_resp.status_code == 200
    tick_data = tick_resp.json()
    assert tick_data["tick"] == 1
    assert [m["id"] for m in tick_data["retry"]["delivered"]] == [m_normal["id"]]

    nodes_by_id = {n["id"]: n for n in tick_data["network"]["nodes"]}
    assert nodes_by_id["R3"]["battery"] == 28.0
    assert nodes_by_id["T1"]["battery"] == 99.0


def test_stress_test_and_scenarios_and_reset(client):
    stress = client.post("/api/stress-test")
    assert stress.status_code == 200
    sdata = stress.json()
    assert sdata["sent"] == 10
    assert sdata["delivered"] >= 1
    assert sdata["queued"] >= 1
    assert all(m["priority"] == "Normal" for m in sdata["messages"])

    # Scenarios
    flooded = client.post("/api/scenario/tower_flooded")
    assert flooded.status_code == 200
    assert flooded.json()["scenario"] == "tower_flooded"
    flooded_nodes = {n["id"]: n for n in flooded.json()["network"]["nodes"]}
    assert flooded_nodes["T1"]["active"] is False

    cutoff = client.post("/api/scenario/village_cut_off")
    assert cutoff.status_code == 200
    assert cutoff.json()["scenario"] == "village_cut_off"
    assert "V2" in cutoff.json()["network"]["connectivity"]["disconnected_nodes"]

    normal = client.post("/api/scenario/normal")
    assert normal.status_code == 200
    assert normal.json()["network"]["connectivity"]["all_connected"] is True

    assert client.post("/api/scenario/invalid_one").status_code == 422

    # Reset clears messages, restores tick=0, normal scenario
    reset = client.post("/api/reset")
    assert reset.status_code == 200
    assert reset.json()["network"]["tick"] == 0
    assert reset.json()["network"]["scenario"] == "normal"
    assert client.get("/api/messages").json()["total"] == 0


def test_sqlite_persists_across_app_restart(db_file):
    app1 = create_app(db_path=db_file)
    with TestClient(app1) as c1:
        c1.post("/api/nodes/T1/toggle")
        c1.post(
            "/api/messages",
            json={"source": "CC", "target": "H", "priority": "Critical", "size": 100},
        )
        c1.post("/api/tick")

    # Simulate full server restart with a brand new FastAPI app instance on the same DB file
    app2 = create_app(db_path=db_file)
    with TestClient(app2) as c2:
        net = c2.get("/api/network").json()
        nodes_by_id = {n["id"]: n for n in net["nodes"]}
        assert nodes_by_id["T1"]["active"] is False
        assert net["tick"] == 1

        msgs = c2.get("/api/messages").json()
        assert msgs["total"] == 1
        assert msgs["messages"][0]["path"] == ["CC", "R1", "R2", "H"]
