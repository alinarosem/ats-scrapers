"""HTTP API for ats-scrapers, plus the static testbench UI.

Run locally from the repository root::

    python -m uvicorn service.api:app --reload --port 3000

Configuration is read from the environment (see ``Settings``) so the same
image runs in development and on Coolify.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import logging
import math
import os
import re
import threading
import time
import uuid
from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import Depends, FastAPI, Header, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from ats_scrapers import __version__ as library_version
from ats_scrapers import get_scraper_for_url, resolve_careers_url
from ats_scrapers.exceptions import ATSScrapersError

SERVICE_VERSION = "1.0.0"
WEB_DIR = Path(__file__).resolve().parent / "web"

logger = logging.getLogger("ats_api")


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        logger.warning("Ignoring %s=%r (not an integer)", name, raw)
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        logger.warning("Ignoring %s=%r (not a number)", name, raw)
        return default


@dataclass(frozen=True)
class Settings:
    """Runtime configuration, all from environment variables."""

    #: Comma-separated list of accepted API keys (``ATS_API_KEYS``).
    api_keys: tuple[str, ...] = field(default_factory=tuple)
    #: Hard ceiling for one scrape, in seconds (``ATS_SCRAPE_TIMEOUT``).
    scrape_timeout: float = 120.0
    #: Scrapes allowed to run at the same time (``ATS_MAX_CONCURRENT``).
    max_concurrent: int = 4
    #: Requests per minute per key, 0 disables (``ATS_RATE_LIMIT_PER_MINUTE``).
    rate_limit_per_minute: int = 30
    #: Allowed browser origins (``ATS_CORS_ORIGINS``, comma separated or ``*``).
    cors_origins: tuple[str, ...] = ("*",)

    @classmethod
    def from_env(cls) -> Settings:
        raw_keys = os.environ.get("ATS_API_KEYS") or os.environ.get("ATS_API_KEY") or ""
        keys = tuple(k.strip() for k in raw_keys.split(",") if k.strip())
        raw_origins = os.environ.get("ATS_CORS_ORIGINS", "*")
        origins = tuple(o.strip() for o in raw_origins.split(",") if o.strip()) or ("*",)
        return cls(
            api_keys=keys,
            scrape_timeout=_env_float("ATS_SCRAPE_TIMEOUT", 120.0),
            max_concurrent=max(1, _env_int("ATS_MAX_CONCURRENT", 4)),
            rate_limit_per_minute=max(0, _env_int("ATS_RATE_LIMIT_PER_MINUTE", 30)),
            cors_origins=origins,
        )


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class ApiError(Exception):
    """An error rendered as ``{"ok": false, "error": {...}}``."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        hint: str | None = None,
        headers: dict[str, str] | None = None,
        dependencies: list[str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.hint = hint
        self.headers = headers or {}
        self.dependencies = dependencies or []


# ---------------------------------------------------------------------------
# Optional scraping dependencies
# ---------------------------------------------------------------------------

# The image installs the lightweight scraper dependencies only. When a board
# fails (or silently skips work) because httpcloak / cloakbrowser / playwright
# is missing, the response must say so: otherwise the potential fix is easily
# forgotten. Patterns match the library's own error and warning wording.
_OPTIONAL_DEPENDENCIES: tuple[tuple[re.Pattern[str], tuple[str, ...]], ...] = (
    (re.compile(r"httpcloak", re.IGNORECASE), ("httpcloak",)),
    (
        re.compile(r"cloakbrowser|browser required|playwright", re.IGNORECASE),
        ("cloakbrowser", "playwright"),
    ),
)

_DEPENDENCY_SETUP = {
    "httpcloak": "add httpcloak to service/requirements.txt",
    "cloakbrowser": (
        "add cloakbrowser + playwright to service/requirements.txt (and Chromium's "
        "system libraries to the Dockerfile)"
    ),
    "playwright": (
        "add cloakbrowser + playwright to service/requirements.txt (and Chromium's "
        "system libraries to the Dockerfile)"
    ),
}


def _missing_dependencies(text: str) -> list[str]:
    """Optional dependency names mentioned in an error or warning message."""
    found: list[str] = []
    for pattern, names in _OPTIONAL_DEPENDENCIES:
        if pattern.search(text):
            for name in names:
                if name not in found:
                    found.append(name)
    return found


def _dependency_hint(dependencies: list[str]) -> str | None:
    if not dependencies:
        return None
    steps = " and ".join(dict.fromkeys(_DEPENDENCY_SETUP[d] for d in dependencies))
    return (
        "This board needs optional scraping dependencies that are not enabled in "
        f"this deployment: {', '.join(dependencies)}. Investigate enabling them to "
        f"overcome this error - {steps}."
    )


_SCRAPE_SCOPE: ContextVar[str | None] = ContextVar("ats_scrape_scope", default=None)


class _WarningCollector(logging.Handler):
    """Collect ``ats_scrapers`` warnings emitted during one scrape.

    The library logs (rather than raises) when a browser-backed scraper is
    skipped, so its warnings are the only signal that a result is incomplete.
    Records are scoped per request so concurrent scrapes don't mix.
    """

    def __init__(self) -> None:
        super().__init__(level=logging.WARNING)
        self._messages: dict[str, list[str]] = {}
        self._lock = threading.Lock()

    def emit(self, record: logging.LogRecord) -> None:
        scope = _SCRAPE_SCOPE.get()
        if scope is None:
            return
        try:
            message = record.getMessage()
        except Exception:
            return
        with self._lock:
            bucket = self._messages.setdefault(scope, [])
            if message not in bucket and len(bucket) < 25:
                bucket.append(message)

    def drain(self, scope: str) -> list[str]:
        with self._lock:
            return self._messages.pop(scope, [])


_WARNING_COLLECTOR = _WarningCollector()
logging.getLogger("ats_scrapers").addHandler(_WARNING_COLLECTOR)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _ats_name(ats: object) -> str:
    """Readable name for an ``ATSType`` (enum member or plain string)."""
    return str(getattr(ats, "value", ats))


def _hash_key(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


_BLOCKED_HOST_SUFFIXES = (".local", ".localhost", ".internal", ".home.arpa", ".lan")


def _validate_url(raw: str) -> str:
    """Accept only public http(s) URLs, so the API can't be pointed inward."""
    url = raw.strip()
    if not url:
        raise ApiError(400, "invalid_url", "The URL is empty.", "Paste a careers page URL.")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ApiError(
            400,
            "invalid_url",
            "Only absolute http(s) URLs are supported.",
            "For example: https://jobs.ashbyhq.com/openai",
        )
    if parsed.username or parsed.password:
        raise ApiError(400, "invalid_url", "URLs with credentials are not supported.")
    host = parsed.hostname.lower().rstrip(".")
    if host == "localhost" or host.endswith(_BLOCKED_HOST_SUFFIXES):
        raise ApiError(400, "invalid_url", "Only public URLs are supported.")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ApiError(400, "invalid_url", "Only public URLs are supported.")
    return url


class SlidingWindowLimiter:
    """In-memory per-key sliding window. One process, no persistence."""

    def __init__(self, limit: int, window_seconds: float = 60.0) -> None:
        self.limit = limit
        self.window = window_seconds
        self._hits: dict[str, deque[float]] = {}
        self._lock = asyncio.Lock()

    async def retry_after(self, key: str) -> float | None:
        """Record a hit, or return seconds to wait when the key is over its limit."""
        if self.limit <= 0:
            return None
        now = time.monotonic()
        hashed = _hash_key(key)
        async with self._lock:
            hits = self._hits.setdefault(hashed, deque())
            while hits and now - hits[0] > self.window:
                hits.popleft()
            if len(hits) >= self.limit:
                return self.window - (now - hits[0])
            hits.append(now)
            if len(self._hits) > 1024:  # keep the table from growing forever
                for other in [k for k, v in self._hits.items() if not v]:
                    del self._hits[other]
            return None


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------


class ScrapeRequest(BaseModel):
    url: str = Field(
        min_length=1,
        max_length=2048,
        description="Public careers page URL, e.g. https://jobs.ashbyhq.com/openai",
    )
    include_descriptions: bool = Field(
        default=True,
        description="Fetch each posting's detail page for its description (slower, fuller).",
    )
    limit: int | None = Field(
        default=None,
        ge=1,
        le=1000,
        description="Return at most this many postings (all are still scraped).",
    )


# ---------------------------------------------------------------------------
# App
# ---------------------------------------------------------------------------


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    limiter = SlidingWindowLimiter(settings.rate_limit_per_minute)
    semaphore = asyncio.Semaphore(settings.max_concurrent)

    app = FastAPI(
        title="ats-scrapers API",
        version=SERVICE_VERSION,
        description=(
            "Scrape a public ATS careers page into structured job data.\n\n"
            "Authenticate with `X-API-Key: <key>` or `Authorization: Bearer <key>`."
        ),
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
    )
    app.state.settings = settings

    if settings.cors_origins != ("*",):
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(settings.cors_origins),
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["X-API-Key", "Authorization", "Content-Type", "Accept"],
            expose_headers=["X-Request-ID"],
            max_age=86400,
        )
    else:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["X-API-Key", "Authorization", "Content-Type", "Accept"],
            expose_headers=["X-Request-ID"],
            max_age=86400,
        )

    @app.middleware("http")
    async def request_context(request: Request, call_next: Any) -> Any:
        request_id = uuid.uuid4().hex[:12]
        request.state.request_id = request_id
        response = await call_next(request)
        response.headers["X-Request-ID"] = request_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    @app.exception_handler(ApiError)
    async def api_error_handler(request: Request, exc: ApiError) -> JSONResponse:
        body: dict[str, Any] = {
            "ok": False,
            "request_id": getattr(request.state, "request_id", None),
            "error": {"code": exc.code, "message": exc.message},
        }
        if exc.hint:
            body["error"]["hint"] = exc.hint
        if exc.dependencies:
            body["error"]["dependencies"] = exc.dependencies
        headers = dict(exc.headers)
        headers["X-Request-ID"] = getattr(request.state, "request_id", "")
        return JSONResponse(body, status_code=exc.status_code, headers=headers)

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        field = ".".join(str(part) for part in first.get("loc", ()) if part != "body")
        message = first.get("msg", "Invalid request.")
        return JSONResponse(
            {
                "ok": False,
                "request_id": getattr(request.state, "request_id", None),
                "error": {
                    "code": "invalid_request",
                    "message": f"{field}: {message}" if field else message,
                },
            },
            status_code=422,
        )

    async def require_api_key(
        x_api_key: str | None = Header(default=None, alias="X-API-Key"),
        authorization: str | None = Header(default=None),
    ) -> str:
        key = (x_api_key or "").strip()
        if not key and authorization:
            scheme, _, value = authorization.partition(" ")
            if scheme.lower() == "bearer":
                key = value.strip()
        valid = bool(key) and any(hmac.compare_digest(key, known) for known in settings.api_keys)
        if not valid:
            raise ApiError(
                401,
                "unauthorized",
                "Missing or invalid API key.",
                "Send it as X-API-Key: <key> or Authorization: Bearer <key>.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return key

    @app.get("/health", tags=["meta"], summary="Liveness probe")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "library_version": library_version}

    @app.get("/api", tags=["meta"], summary="Service information")
    async def api_info() -> dict[str, Any]:
        return {
            "name": "ats-scrapers API",
            "service_version": SERVICE_VERSION,
            "library_version": library_version,
            "docs": "/api/docs",
            "endpoints": {
                "POST /api/scrape": "Scrape a careers URL (requires API key).",
                "GET /api/validate": "Check an API key (requires API key).",
                "GET /health": "Liveness probe (public).",
            },
        }

    @app.get("/api/validate", tags=["auth"], summary="Validate an API key")
    async def validate(api_key: str = Depends(require_api_key)) -> dict[str, Any]:
        return {"ok": True, "valid": True, "library_version": library_version}

    @app.post("/api/scrape", tags=["scrape"], summary="Scrape an ATS careers URL")
    async def scrape(
        body: ScrapeRequest,
        request: Request,
        api_key: str = Depends(require_api_key),
    ) -> JSONResponse:
        wait = await limiter.retry_after(api_key)
        if wait is not None:
            seconds = max(1, math.ceil(wait))
            raise ApiError(
                429,
                "rate_limited",
                "Too many requests for this API key.",
                f"Retry in {seconds}s.",
                headers={"Retry-After": str(seconds)},
            )

        url = _validate_url(body.url)
        resolved = resolve_careers_url(url)
        if resolved is None:
            raise ApiError(
                422,
                "unrecognized_url",
                "No known ATS matches this URL.",
                "Paste a careers page from a supported ATS (Greenhouse, Lever, Ashby, "
                "Workday, SmartRecruiters, iCIMS, …). Custom-domain careers sites "
                "can't be resolved from the URL alone.",
            )

        request_id = request.state.request_id
        ats = _ats_name(resolved.ats)
        logger.info(
            "scrape start id=%s ats=%s slug=%s host=%s",
            request_id,
            ats,
            resolved.slug,
            urlparse(url).hostname,
        )
        started = time.perf_counter()
        jobs: list[Any] = []
        failure: Exception | None = None
        token = _SCRAPE_SCOPE.set(request_id)
        try:
            async with semaphore:
                scraper = get_scraper_for_url(url, include_descriptions=body.include_descriptions)
                jobs = await asyncio.wait_for(scraper.afetch(), timeout=settings.scrape_timeout)
        except Exception as exc:
            failure = exc
        finally:
            _SCRAPE_SCOPE.reset(token)
            warnings = _WARNING_COLLECTOR.drain(request_id)

        dependencies = _missing_dependencies(
            " ".join([str(failure) if failure is not None else "", *warnings])
        )
        dependency_hint = _dependency_hint(dependencies)
        if dependency_hint:
            logger.warning(
                "scrape dependency hint id=%s ats=%s deps=%s",
                request_id,
                ats,
                ",".join(dependencies),
            )

        if failure is not None:
            if isinstance(failure, TimeoutError):
                logger.warning("scrape timeout id=%s ats=%s", request_id, ats)
                raise ApiError(
                    504,
                    "timeout",
                    f"The ATS did not finish within {int(settings.scrape_timeout)}s.",
                    "Some boards are large or slow. Try again, or paste a more specific board URL.",
                )
            if isinstance(failure, ATSScrapersError):
                logger.warning("scrape failed id=%s ats=%s error=%r", request_id, ats, str(failure))
                raise ApiError(
                    502,
                    "scrape_failed",
                    str(failure) or failure.__class__.__name__,
                    dependency_hint
                    or (
                        "The board may be blocking requests, empty, or no longer on "
                        "that URL. Open the URL in a browser to check."
                    ),
                    dependencies=dependencies,
                )
            if isinstance(failure, ModuleNotFoundError) and dependency_hint:
                logger.warning(
                    "scrape missing dependency id=%s ats=%s module=%s",
                    request_id,
                    ats,
                    failure.name,
                )
                raise ApiError(
                    502,
                    "scrape_failed",
                    f"Missing Python package: {failure.name or failure}.",
                    dependency_hint,
                    dependencies=dependencies,
                )
            logger.error("scrape crashed id=%s ats=%s", request_id, ats, exc_info=failure)
            raise ApiError(
                500,
                "internal_error",
                "The scrape crashed unexpectedly.",
                "Try again; if it keeps happening the URL may hit an unsupported edge case.",
            )

        duration_ms = round((time.perf_counter() - started) * 1000)
        payload = [job.model_dump(mode="json") for job in jobs]
        if body.limit is not None:
            payload = payload[: body.limit]
        logger.info(
            "scrape done id=%s ats=%s count=%d total=%d ms=%d",
            request_id,
            ats,
            len(payload),
            len(jobs),
            duration_ms,
        )
        result: dict[str, Any] = {
            "ok": True,
            "request_id": request_id,
            "source_url": url,
            "ats": ats,
            "slug": resolved.slug,
            "count": len(payload),
            "total_count": len(jobs),
            "duration_ms": duration_ms,
            "library_version": library_version,
            "include_descriptions": body.include_descriptions,
            "warnings": warnings,
            "jobs": payload,
        }
        if dependencies:
            result["missing_dependencies"] = dependencies
        return JSONResponse(result)

    # --- Static testbench -------------------------------------------------

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return FileResponse(WEB_DIR / "index.html")

    @app.get("/favicon.svg", include_in_schema=False)
    async def favicon() -> FileResponse:
        return FileResponse(WEB_DIR / "favicon.svg", media_type="image/svg+xml")

    app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")

    return app


app = create_app()
