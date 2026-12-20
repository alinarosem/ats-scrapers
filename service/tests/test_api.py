"""Tests for the API's optional-dependency call-outs.

Run from the repository root::

    pytest service/tests
"""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient

import service.api as api
from ats_scrapers.exceptions import ScraperError

API_KEY = "ats_test_key"
HEADERS = {"X-API-Key": API_KEY}
BOARD_URL = "https://jobs.ashbyhq.com/acme"


class _FakeScraper:
    def __init__(
        self,
        *,
        jobs: list[object] | None = None,
        error: Exception | None = None,
        warning: str | None = None,
    ) -> None:
        self._jobs = jobs or []
        self._error = error
        self._warning = warning

    async def afetch(self) -> list[object]:
        if self._warning:
            logging.getLogger("ats_scrapers.scrapers.tesla").warning(self._warning)
        if self._error:
            raise self._error
        return self._jobs


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("ATS_API_KEYS", API_KEY)
    return TestClient(api.create_app(api.Settings.from_env()))


def install_scraper(monkeypatch: pytest.MonkeyPatch, **kwargs: object) -> None:
    monkeypatch.setattr(api, "get_scraper_for_url", lambda url, **options: _FakeScraper(**kwargs))


def test_browser_warning_is_surfaced(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    install_scraper(
        monkeypatch,
        warning=(
            "Tesla: browser required - install cloakbrowser "
            "(`pip install ats-scrapers[scrapers]`) to enable. Skipping."
        ),
    )
    response = client.post("/api/scrape", json={"url": BOARD_URL}, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["warnings"]
    assert data["missing_dependencies"] == ["cloakbrowser", "playwright"]


def test_clean_scrape_has_no_dependency_fields(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_scraper(monkeypatch)
    data = client.post("/api/scrape", json={"url": BOARD_URL}, headers=HEADERS).json()
    assert data["ok"] is True
    assert data["warnings"] == []
    assert "missing_dependencies" not in data


def test_httpcloak_error_gets_dependency_hint(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_scraper(
        monkeypatch,
        error=ScraperError(
            "Ashby: https://jobs.ashbyhq.com/acme returned 403 - the load balancer "
            "is blocking plain HTTP clients (install httpcloak to enable escalation)"
        ),
    )
    response = client.post("/api/scrape", json={"url": BOARD_URL}, headers=HEADERS)
    assert response.status_code == 502
    error = response.json()["error"]
    assert error["code"] == "scrape_failed"
    assert error["dependencies"] == ["httpcloak"]
    assert "httpcloak" in error["hint"]
    assert "Investigate enabling" in error["hint"]


def test_missing_httpcloak_module_gets_dependency_hint(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_scraper(
        monkeypatch,
        error=ModuleNotFoundError("No module named 'httpcloak'", name="httpcloak"),
    )
    response = client.post("/api/scrape", json={"url": BOARD_URL}, headers=HEADERS)
    assert response.status_code == 502
    error = response.json()["error"]
    assert error["dependencies"] == ["httpcloak"]
    assert "httpcloak" in error["hint"]


def test_unrelated_error_keeps_generic_hint(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_scraper(monkeypatch, error=ScraperError("the board exploded"))
    response = client.post("/api/scrape", json={"url": BOARD_URL}, headers=HEADERS)
    assert response.status_code == 502
    error = response.json()["error"]
    assert "dependencies" not in error
    assert "Open the URL in a browser" in error["hint"]
