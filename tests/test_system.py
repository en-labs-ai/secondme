"""Smoke tests for the built-in health and system endpoints."""

from secondme.api.app import STATIC_DIR


def test_health_endpoint(client):
    response = client.get("/health")
    assert response.status_code == 200


def test_system_info(client):
    response = client.get("/api/v1/system/info")
    assert response.status_code == 200
    body = response.json()
    assert body["success"] is True
    assert "integrations" in body["data"]


def test_the_window_can_read_the_compressed_pages(client):
    """A browser asks for "br". An answer it can't unpack leaves the whole window blank."""
    script = (STATIC_DIR / "app.js").read_text(encoding="utf-8")
    for accepts in ("br", "gzip, deflate, br, zstd"):
        answer = client.get("/static/app.js", headers={"Accept-Encoding": accepts})
        assert answer.content.decode("utf-8", "replace").replace("\r\n", "\n") == script, answer.headers.get("content-encoding")
