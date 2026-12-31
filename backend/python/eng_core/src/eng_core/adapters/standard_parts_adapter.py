"""Standard CAD parts search, authenticated download, and project import adapter."""

from __future__ import annotations

import html as html_lib
import json
import os
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, cast
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urljoin, urlparse
from urllib.request import Request, urlopen

from ..models import Artifact, Quantity, RequirementResult, Spine
from ..spine import merged_parameters, requirement_rows, sha256_file, walk_nodes
from ..standard_parts import (
    DEFAULT_MANIFEST_FILENAME,
    DEFAULT_PARTS_DIR,
    DEFAULT_SCRIPTS_DIR,
    ImportedStandardPart,
    StandardPartDownload,
    StandardPartFormat,
    StandardPartRecord,
    StandardPartsManifest,
    extension_for_format,
    extract_cad_from_zip,
    infer_cad_format,
    load_standard_parts_manifest,
    render_step_loader_script,
    save_standard_parts_manifest,
    slugify_part_id,
    upsert_imported_part,
    validate_cad_payload,
    verify_cached_part,
)
from ..verification import evaluate_requirement, summarize_status
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    adapter_config,
    make_artifact,
    native_only_availability,
    safe_project_path,
)

THREEDFINDIT_BASE_URL = "https://www.3dfindit.com"
MISUMI_INCAD_BASE_URL = "https://uk.misumi-ec.com/eu/incadlibrary"
FREECAD_LIBRARY_REPO = "FreeCAD/FreeCAD-library"
FREECAD_LIBRARY_BRANCH = "master"
ELECTRONIC_PARTS_3D_REPO = "sin1n24/electronic-parts-3d"
ELECTRONIC_PARTS_3D_BRANCH = "main"
ELECTRONIC_PARTS_3D_CATALOG_PATHS = (
    "データ/library.json",
    "データ/m5stack.json",
    "データ/adafruit.json",
    "データ/waveshare.json",
    "データ/espressif.json",
    "データ/sin1s_studio.json",
)
GITHUB_API_BASE_URL = "https://api.github.com"
GITHUB_RAW_BASE_URL = "https://raw.githubusercontent.com"
GITHUB_WEB_BASE_URL = "https://github.com"
DEFAULT_PROVIDER = "auto"
DEFAULT_TIMEOUT_SECONDS = 30.0
DEFAULT_USER_AGENT = "eng-core-standard-parts/0.1.0"

_SENSITIVE_PARAM_KEYS = frozenset(
    {
        "api_key",
        "apikey",
        "token",
        "cookie",
        "cookies",
        "secret",
        "password",
        "authorization",
    }
)

_CLOUDFLARE_MARKERS = (
    "attention required! | cloudflare",
    "cf-browser-verification",
    "cloudflare ray id",
    "just a moment...",
)

_MISUMI_LOGIN_MARKERS = (
    "log in to download",
    "login to download",
    "member login",
    "vona2/login",
    "/login/",
)

_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
_META_DESC_RE = re.compile(
    r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
_MISUMI_DETAIL_LINK_RE = re.compile(
    r'href=["\']([^"\']*/incadlibrary/detail/(\d+)\.html)["\'][^>]*>(.*?)</a>',
    re.IGNORECASE | re.DOTALL,
)
_MISUMI_CAD_LINK_RE = re.compile(
    r'href=["\']([^"\']*(?:cad|download|step|stp|zip)[^"\']*)["\']',
    re.IGNORECASE,
)
_MISUMI_PART_CODE_RE = re.compile(r"\b([A-Z]{2,6}[0-9]{1,5}(?:-[A-Z0-9]{1,8})+)\b")
_HTML_TAG_RE = re.compile(r"<[^>]+>")


@dataclass(frozen=True)
class HttpResponse:
    status: int
    url: str
    headers: dict[str, str]
    body: bytes

    def header(self, name: str) -> str | None:
        target = name.casefold()
        for key, value in self.headers.items():
            if key.casefold() == target:
                return value
        return None


@dataclass(frozen=True)
class DownloadedCadPayload:
    filename: str
    format: StandardPartFormat
    data: bytes
    download_url: str
    content_type: str | None = None


HttpTransport = Callable[[str, Mapping[str, str], float], HttpResponse]


def _redact(text: str, secrets: tuple[str, ...]) -> str:
    redacted = text
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, "<redacted>")
    return redacted


def _default_http_transport(
    url: str, headers: Mapping[str, str], timeout: float
) -> HttpResponse:
    secrets = tuple(
        value
        for key, value in headers.items()
        if key.casefold() in ("authorization", "x-api-key", "cookie") and value
    )
    request = Request(url, headers=dict(headers), method="GET")
    try:
        with urlopen(request, timeout=timeout) as response:
            return HttpResponse(
                status=int(getattr(response, "status", 200)),
                url=str(response.geturl()),
                headers=dict(response.headers.items()),
                body=response.read(),
            )
    except HTTPError as exc:
        body = exc.read()
        return HttpResponse(
            status=int(exc.code),
            url=str(exc.geturl() or url),
            headers=dict(exc.headers.items()) if exc.headers else {},
            body=body,
        )
    except (URLError, TimeoutError, OSError) as exc:
        raise AdapterError(
            f"Standard parts HTTP request failed: {_redact(str(exc), secrets)}"
        ) from exc


def _is_cloudflare_challenge(response: HttpResponse) -> bool:
    if response.header("cf-mitigated"):
        return True
    head = response.body[:4096].decode("utf-8", errors="ignore").casefold()
    return any(marker in head for marker in _CLOUDFLARE_MARKERS)


def _strip_html(raw: str) -> str:
    cleaned = _HTML_TAG_RE.sub(" ", raw)
    return " ".join(html_lib.unescape(cleaned).split())


def _filename_from_response(
    response: HttpResponse, fallback_stem: str, fmt: StandardPartFormat
) -> str:
    disposition = response.header("content-disposition") or ""
    match = re.search(r'filename="?([^";]+)"?', disposition, re.IGNORECASE)
    if match:
        return Path(match.group(1)).name
    parsed = urlparse(response.url)
    candidate = Path(parsed.path).name
    if candidate and "." in candidate:
        return candidate
    return f"{slugify_part_id(fallback_stem)}{extension_for_format(fmt)}"


class StandardPartProvider(Protocol):
    name: str

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]: ...

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord: ...

    def download(
        self,
        record: StandardPartRecord,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> DownloadedCadPayload: ...


class ThreeDFinditProvider:
    """HTTP/API client for 3Dfindit (CADENAS) standard CAD parts."""

    name = "3dfindit"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        cookie: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        transport: HttpTransport = _default_http_transport,
    ) -> None:
        self._base_url = (
            base_url or os.environ.get("ENG_3DFINDIT_BASE_URL") or THREEDFINDIT_BASE_URL
        ).rstrip("/")
        self._api_key = api_key
        self._cookie = cookie
        self._timeout = timeout
        self._transport = transport

    def _credentials(self) -> tuple[str | None, str | None]:
        api_key = (
            self._api_key
            or os.environ.get("ENG_3DFINDIT_API_KEY")
            or os.environ.get("THREEDFINDIT_API_KEY")
        )
        cookie = (
            self._cookie
            or os.environ.get("ENG_3DFINDIT_COOKIE")
            or os.environ.get("THREEDFINDIT_COOKIE")
        )
        return (
            api_key.strip() if api_key else None,
            cookie.strip() if cookie else None,
        )

    def _headers(self, *, accept: str = "application/json") -> dict[str, str]:
        api_key, cookie = self._credentials()
        headers = {
            "Accept": accept,
            "User-Agent": DEFAULT_USER_AGENT,
        }
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
            headers["X-API-KEY"] = api_key
        if cookie:
            headers["Cookie"] = cookie
        return headers

    def has_credentials(self) -> bool:
        api_key, cookie = self._credentials()
        return bool(api_key or cookie)

    def _secrets(self) -> tuple[str, ...]:
        api_key, cookie = self._credentials()
        return tuple(item for item in (api_key, cookie) if item)

    def _check_response(self, response: HttpResponse, action: str) -> None:
        secrets = self._secrets()
        if _is_cloudflare_challenge(response):
            raise AdapterError(
                f"3Dfindit {action} was blocked by Cloudflare WAF (HTTP {response.status}). "
                "Configure an authenticated 3Dfindit/CADENAS API endpoint and credentials via "
                "ENG_3DFINDIT_API_KEY (and optionally ENG_3DFINDIT_BASE_URL or "
                "ENG_3DFINDIT_COOKIE), or use provider='local_cache' for offline parts."
            )
        if response.status in (401, 403):
            raise AdapterError(
                f"3Dfindit {action} requires authentication (HTTP {response.status}). "
                "Set ENG_3DFINDIT_API_KEY or ENG_3DFINDIT_COOKIE in the environment."
            )
        if response.status >= 400:
            snippet = _redact(
                response.body[:300].decode("utf-8", errors="replace").strip(),
                secrets,
            )
            raise AdapterError(
                f"3Dfindit {action} failed with HTTP {response.status}: {snippet}"
            )

    def _parse_json(self, response: HttpResponse, action: str) -> Any:
        self._check_response(response, action)
        try:
            return json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AdapterError(
                f"3Dfindit {action} returned non-JSON content "
                f"(content-type: {response.header('content-type') or 'unknown'}). "
                "Verify ENG_3DFINDIT_BASE_URL points to a 3Dfindit JSON API endpoint."
            ) from exc

    def _record_from_item(self, item: Mapping[str, Any]) -> StandardPartRecord:
        part_id = str(
            item.get("id")
            or item.get("part_id")
            or item.get("partId")
            or item.get("mident")
            or item.get("part_number")
            or ""
        ).strip()
        if not part_id:
            raise AdapterError("3Dfindit result item is missing an identifier")
        title = str(
            item.get("title") or item.get("name") or item.get("description") or part_id
        ).strip()
        source_url = item.get("url") or item.get("source_url") or item.get("pageUrl")
        if isinstance(source_url, str) and source_url.startswith("/"):
            source_url = urljoin(f"{self._base_url}/", source_url)
        downloads: list[StandardPartDownload] = []
        raw_downloads = item.get("downloads") or item.get("cad_files") or []
        if isinstance(raw_downloads, list):
            for entry in raw_downloads:
                if not isinstance(entry, Mapping):
                    continue
                dl_url = entry.get("url") or entry.get("download_url")
                if not isinstance(dl_url, str) or not dl_url.strip():
                    continue
                if dl_url.startswith("/"):
                    dl_url = urljoin(f"{self._base_url}/", dl_url)
                fmt_raw = str(entry.get("format") or "").strip().casefold()
                fmt = (
                    cast(StandardPartFormat, fmt_raw)
                    if fmt_raw in ("step", "iges", "stl", "obj", "gltf", "glb", "zip")
                    else infer_cad_format(
                        str(entry.get("filename") or dl_url),
                        content_type=str(entry.get("content_type") or ""),
                    )
                )
                downloads.append(
                    StandardPartDownload(
                        url=dl_url,
                        format=fmt,
                        filename=str(entry["filename"])
                        if entry.get("filename")
                        else None,
                        requires_auth=bool(entry.get("requires_auth", True)),
                        content_type=str(entry["content_type"])
                        if entry.get("content_type")
                        else None,
                    )
                )
        direct_dl = item.get("download_url") or item.get("step_url")
        if isinstance(direct_dl, str) and direct_dl.strip():
            if direct_dl.startswith("/"):
                direct_dl = urljoin(f"{self._base_url}/", direct_dl)
            if not any(d.url == direct_dl for d in downloads):
                downloads.append(
                    StandardPartDownload(
                        url=direct_dl,
                        format=infer_cad_format(direct_dl)
                        if infer_cad_format(direct_dl) != "unknown"
                        else "step",
                        requires_auth=True,
                    )
                )
        attributes = {
            str(k): v
            for k, v in (item.get("attributes") or {}).items()
            if isinstance(item.get("attributes"), Mapping)
        }
        return StandardPartRecord(
            part_id=part_id,
            provider=self.name,
            title=title,
            manufacturer=str(item["manufacturer"])
            if item.get("manufacturer")
            else None,
            part_number=str(item.get("part_number") or item.get("partNumber") or "")
            or None,
            category=str(item["category"]) if item.get("category") else None,
            description=str(item["description"]) if item.get("description") else None,
            source_url=str(source_url) if source_url else None,
            license=str(item["license"]) if item.get("license") else None,
            attributes=attributes,
            downloads=downloads,
        )

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]:
        params: dict[str, Any] = {
            "q": query,
            "limit": max(1, min(limit, 50)),
            "format": format_preference,
        }
        if filters:
            for key, value in filters.items():
                if value is not None:
                    params[str(key)] = value
        url = f"{self._base_url}/api/v1/parts/search?{urlencode(params)}"
        response = self._transport(url, self._headers(), self._timeout)
        payload = self._parse_json(response, "search")
        items = (
            payload.get("results") or payload.get("items") or payload.get("data") or []
            if isinstance(payload, Mapping)
            else payload
        )
        if not isinstance(items, list):
            raise AdapterError(
                "3Dfindit search payload did not contain a list of results"
            )
        return [
            self._record_from_item(item)
            for item in items[:limit]
            if isinstance(item, Mapping)
        ]

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord:
        if identifier.startswith(("http://", "https://")):
            url = identifier
        else:
            params = urlencode({"format": format_preference})
            url = f"{self._base_url}/api/v1/parts/{identifier}?{params}"
        response = self._transport(url, self._headers(), self._timeout)
        payload = self._parse_json(response, "part lookup")
        item = (
            payload.get("part") or payload.get("data") or payload
            if isinstance(payload, Mapping)
            else None
        )
        if not isinstance(item, Mapping):
            raise AdapterError("3Dfindit part lookup returned an invalid JSON object")
        return self._record_from_item(item)

    def download(
        self,
        record: StandardPartRecord,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> DownloadedCadPayload:
        chosen = _select_download(record.downloads, format_preference)
        if chosen is not None:
            url = chosen.url
        else:
            params = urlencode({"format": format_preference})
            url = f"{self._base_url}/api/v1/parts/{record.part_id}/download?{params}"

        response = self._transport(
            url,
            self._headers(accept="application/octet-stream, application/json"),
            self._timeout,
        )
        self._check_response(response, "CAD download")

        content_type = response.header("content-type") or ""
        if "json" in content_type.casefold():
            try:
                meta = json.loads(response.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise AdapterError(
                    "3Dfindit download returned malformed JSON metadata"
                ) from exc
            resolved_url = (
                meta.get("download_url") or meta.get("url")
                if isinstance(meta, Mapping)
                else None
            )
            if not isinstance(resolved_url, str) or not resolved_url.strip():
                raise AdapterError(
                    "3Dfindit download JSON response did not include a download_url"
                )
            if resolved_url.startswith("/"):
                resolved_url = urljoin(f"{self._base_url}/", resolved_url)
            response = self._transport(
                resolved_url,
                self._headers(accept="application/octet-stream, */*"),
                self._timeout,
            )
            self._check_response(response, "CAD file fetch")
            url = resolved_url
            content_type = response.header("content-type") or ""

        fmt = infer_cad_format(
            chosen.filename if chosen else None,
            content_type=content_type,
            data=response.body,
        )
        if fmt == "unknown" and chosen is not None:
            fmt = chosen.format
        if fmt == "unknown":
            fmt = format_preference
        filename = _filename_from_response(response, record.part_id, fmt)
        return DownloadedCadPayload(
            filename=filename,
            format=fmt,
            data=response.body,
            download_url=url,
            content_type=content_type or None,
        )


class MisumiIncadProvider:
    """HTTP client for MISUMI inCAD Library public metadata and authenticated CAD downloads."""

    name = "misumi_incad"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        cookie: str | None = None,
        token: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        transport: HttpTransport = _default_http_transport,
    ) -> None:
        self._base_url = (
            base_url or os.environ.get("ENG_MISUMI_BASE_URL") or MISUMI_INCAD_BASE_URL
        ).rstrip("/")
        self._cookie = cookie
        self._token = token
        self._timeout = timeout
        self._transport = transport

    def _credentials(self) -> tuple[str | None, str | None]:
        cookie = (
            self._cookie
            or os.environ.get("ENG_MISUMI_COOKIE")
            or os.environ.get("MISUMI_COOKIE")
        )
        token = (
            self._token
            or os.environ.get("ENG_MISUMI_TOKEN")
            or os.environ.get("MISUMI_TOKEN")
        )
        return (cookie.strip() if cookie else None, token.strip() if token else None)

    def _headers(
        self, *, accept: str = "text/html,application/xhtml+xml,*/*"
    ) -> dict[str, str]:
        cookie, token = self._credentials()
        headers = {
            "Accept": accept,
            "User-Agent": DEFAULT_USER_AGENT,
        }
        if cookie:
            headers["Cookie"] = cookie
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def has_credentials(self) -> bool:
        cookie, token = self._credentials()
        return bool(cookie or token)

    def _secrets(self) -> tuple[str, ...]:
        cookie, token = self._credentials()
        return tuple(item for item in (cookie, token) if item)

    def _detail_url(self, identifier: str) -> tuple[str, str]:
        cleaned = identifier.strip()
        if cleaned.startswith(("http://", "https://")):
            match = re.search(r"/detail/(\d+)\.html", cleaned)
            part_id = match.group(1) if match else slugify_part_id(cleaned)
            return part_id, cleaned
        digits = re.sub(r"^No\.?", "", cleaned, flags=re.IGNORECASE).strip()
        if digits.isdigit():
            digits = digits.zfill(6)
        return digits, f"{self._base_url}/detail/{digits}.html"

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]:
        del format_preference, filters
        url = f"{self._base_url}/"
        response = self._transport(url, self._headers(), self._timeout)
        if response.status >= 400:
            raise AdapterError(
                f"MISUMI inCAD index request failed with HTTP {response.status}"
            )
        html_text = response.body.decode("utf-8", errors="replace")
        tokens = [tok for tok in query.casefold().split() if tok]
        seen: set[str] = set()
        results: list[StandardPartRecord] = []
        for href, incad_id, inner_html in _MISUMI_DETAIL_LINK_RE.findall(html_text):
            if incad_id in seen:
                continue
            label = _strip_html(inner_html) or f"MISUMI inCAD No.{incad_id}"
            haystack = f"{incad_id} {label}".casefold()
            if tokens and not all(tok in haystack for tok in tokens):
                continue
            seen.add(incad_id)
            full_url = urljoin(f"{self._base_url}/", href)
            results.append(
                StandardPartRecord(
                    part_id=incad_id,
                    provider=self.name,
                    title=label,
                    manufacturer="MISUMI",
                    part_number=f"INCAD-{incad_id}",
                    category="inCAD Library",
                    source_url=full_url,
                    downloads=[
                        StandardPartDownload(
                            url=f"{self._base_url}/download/{incad_id}.zip",
                            format="zip",
                            filename=f"{incad_id}.zip",
                            requires_auth=True,
                        )
                    ],
                )
            )
            if len(results) >= limit:
                break
        return results

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord:
        del format_preference
        part_id, url = self._detail_url(identifier)
        response = self._transport(url, self._headers(), self._timeout)
        if response.status >= 400:
            raise AdapterError(
                f"MISUMI inCAD detail lookup for {part_id!r} failed with HTTP {response.status}"
            )
        html_text = response.body.decode("utf-8", errors="replace")
        title_match = _TITLE_RE.search(html_text)
        raw_title = (
            _strip_html(title_match.group(1))
            if title_match
            else f"MISUMI inCAD No.{part_id}"
        )
        title = raw_title.split("|")[0].strip() or f"MISUMI inCAD No.{part_id}"
        desc_match = _META_DESC_RE.search(html_text)
        description = _strip_html(desc_match.group(1)) if desc_match else None

        component_codes = sorted(
            {m.group(1) for m in _MISUMI_PART_CODE_RE.finditer(html_text)}
        )[:25]

        downloads: list[StandardPartDownload] = []
        for href in _MISUMI_CAD_LINK_RE.findall(html_text):
            if href.startswith(("#", "javascript:")):
                continue
            resolved = urljoin(url, href)
            fmt = infer_cad_format(resolved)
            if fmt in ("step", "iges", "stl", "zip"):
                downloads.append(
                    StandardPartDownload(
                        url=resolved,
                        format=fmt,
                        filename=Path(urlparse(resolved).path).name or None,
                        requires_auth=True,
                    )
                )
        if not downloads:
            downloads.append(
                StandardPartDownload(
                    url=f"{self._base_url}/download/{part_id}.zip",
                    format="zip",
                    filename=f"{part_id}.zip",
                    requires_auth=True,
                )
            )

        login_required = any(
            marker in html_text.casefold() for marker in _MISUMI_LOGIN_MARKERS
        )
        return StandardPartRecord(
            part_id=part_id,
            provider=self.name,
            title=title,
            manufacturer="MISUMI",
            part_number=f"INCAD-{part_id}",
            category="inCAD Library",
            description=description,
            source_url=url,
            attributes={
                "incad_number": part_id,
                "login_required_for_cad": login_required,
                "referenced_part_codes": component_codes,
            },
            downloads=downloads,
        )

    def download(
        self,
        record: StandardPartRecord,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> DownloadedCadPayload:
        chosen = _select_download(record.downloads, format_preference)
        if chosen is None:
            raise AdapterError(
                f"MISUMI inCAD part {record.part_id!r} has no CAD download URL"
            )
        response = self._transport(
            chosen.url,
            self._headers(accept="application/zip, application/octet-stream, */*"),
            self._timeout,
        )
        secrets = self._secrets()
        if response.status in (401, 403):
            raise AdapterError(
                f"MISUMI inCAD CAD download for {record.part_id!r} requires a logged-in "
                "MISUMI account (HTTP "
                f"{response.status}). Set ENG_MISUMI_COOKIE in the environment."
            )
        if response.status >= 400:
            snippet = _redact(
                response.body[:300].decode("utf-8", errors="replace").strip(),
                secrets,
            )
            raise AdapterError(
                f"MISUMI inCAD CAD download failed with HTTP {response.status}: {snippet}"
            )

        head = response.body[:2048].decode("utf-8", errors="ignore").casefold()
        if head.lstrip().startswith(("<!doctype html", "<html")) or any(
            marker in head for marker in _MISUMI_LOGIN_MARKERS
        ):
            raise AdapterError(
                f"MISUMI inCAD CAD download for {record.part_id!r} returned an HTML/login "
                "page instead of a CAD archive. Set an authenticated ENG_MISUMI_COOKIE "
                "environment variable to download CAD files from MISUMI inCAD."
            )

        content_type = response.header("content-type") or ""
        fmt = infer_cad_format(
            chosen.filename,
            content_type=content_type,
            data=response.body,
        )
        if fmt == "unknown":
            fmt = chosen.format
        filename = _filename_from_response(response, record.part_id, fmt)
        return DownloadedCadPayload(
            filename=filename,
            format=fmt,
            data=response.body,
            download_url=chosen.url,
            content_type=content_type or None,
        )


class FreeCadLibraryProvider:
    """Public, no-auth HTTP provider for https://github.com/FreeCAD/FreeCAD-library."""

    name = "freecad_library"
    repository_name = "FreeCAD-library"
    default_repo = FREECAD_LIBRARY_REPO
    default_branch = FREECAD_LIBRARY_BRANCH
    repo_env = "ENG_FREECAD_LIBRARY_REPO"
    branch_env = "ENG_FREECAD_LIBRARY_BRANCH"

    def __init__(
        self,
        *,
        repo: str | None = None,
        branch: str | None = None,
        api_base_url: str | None = None,
        raw_base_url: str | None = None,
        github_token: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        transport: HttpTransport = _default_http_transport,
    ) -> None:
        self._repo = (repo or os.environ.get(self.repo_env) or self.default_repo).strip(
            "/"
        )
        self._branch = (
            branch or os.environ.get(self.branch_env) or self.default_branch
        ).strip("/")
        self._api_base = (
            api_base_url or os.environ.get("ENG_GITHUB_API_BASE") or GITHUB_API_BASE_URL
        ).rstrip("/")
        self._raw_base = (
            raw_base_url or os.environ.get("ENG_GITHUB_RAW_BASE") or GITHUB_RAW_BASE_URL
        ).rstrip("/")
        self._github_token = github_token
        self._timeout = timeout
        self._transport = transport

    def _token(self) -> str | None:
        tok = (
            self._github_token
            or os.environ.get("ENG_GITHUB_TOKEN")
            or os.environ.get("GITHUB_TOKEN")
        )
        return tok.strip() if tok else None

    def _headers(
        self, *, accept: str = "application/vnd.github+json"
    ) -> dict[str, str]:
        headers = {
            "Accept": accept,
            "User-Agent": DEFAULT_USER_AGENT,
        }
        tok = self._token()
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        return headers

    def _secrets(self) -> tuple[str, ...]:
        tok = self._token()
        return (tok,) if tok else ()

    def _raw_url(self, repo_path: str) -> str:
        quoted = quote(repo_path.lstrip("/"), safe="/")
        return f"{self._raw_base}/{self._repo}/{self._branch}/{quoted}"

    def _web_url(self, repo_path: str) -> str:
        quoted = quote(repo_path.lstrip("/"), safe="/")
        return f"{GITHUB_WEB_BASE_URL}/{self._repo}/blob/{self._branch}/{quoted}"

    def _record_from_path(self, repo_path: str) -> StandardPartRecord:
        cleaned = repo_path.lstrip("/")
        path_obj = Path(cleaned)
        fmt = infer_cad_format(path_obj.name)
        category = path_obj.parent.as_posix() if path_obj.parent != Path(".") else None
        raw_url = self._raw_url(cleaned)
        web_url = self._web_url(cleaned)
        return StandardPartRecord(
            part_id=cleaned,
            provider=self.name,
            title=path_obj.stem,
            manufacturer=self.repository_name,
            part_number=path_obj.stem,
            category=category,
            source_url=web_url,
            downloads=[
                StandardPartDownload(
                    url=raw_url,
                    format=fmt if fmt != "unknown" else "step",
                    filename=path_obj.name,
                    requires_auth=False,
                )
            ],
        )

    def _normalize_identifier(self, identifier: str) -> str:
        cleaned = identifier.strip()
        if cleaned.startswith(("http://", "https://")):
            parsed = urlparse(cleaned)
            allowed_hosts = {
                urlparse(GITHUB_WEB_BASE_URL).hostname,
                urlparse(self._raw_base).hostname,
            }
            if (
                parsed.scheme not in ("http", "https")
                or parsed.hostname not in allowed_hosts
            ):
                raise AdapterError(
                    f"URL {identifier!r} does not match {self.repository_name} repo "
                    f"{self._repo!r} (branch {self._branch!r})"
                )
            path = unquote(parsed.path).lstrip("/")
            prefix_blob = f"{self._repo}/blob/{self._branch}/"
            prefix_raw = f"{self._repo}/{self._branch}/"
            if path.startswith(prefix_blob):
                return path[len(prefix_blob) :]
            if path.startswith(prefix_raw):
                return path[len(prefix_raw) :]
            raise AdapterError(
                f"URL {identifier!r} does not match {self.repository_name} repo "
                f"{self._repo!r} (branch {self._branch!r})"
            )
        return cleaned.lstrip("/")

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]:
        del filters
        url = (
            f"{self._api_base}/repos/{self._repo}/git/trees/{self._branch}?recursive=1"
        )
        response = self._transport(url, self._headers(), self._timeout)
        if response.status >= 400:
            snippet = _redact(
                response.body[:300].decode("utf-8", errors="replace").strip(),
                self._secrets(),
            )
            raise AdapterError(
                f"{self.repository_name} tree lookup failed with HTTP {response.status}: {snippet}"
            )
        try:
            payload = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AdapterError(
                f"{self.repository_name} tree lookup returned malformed JSON"
            ) from exc
        entries = payload.get("tree") if isinstance(payload, Mapping) else None
        if not isinstance(entries, list):
            raise AdapterError(
                f"{self.repository_name} tree payload did not contain 'tree' list"
            )

        tokens = [tok for tok in query.casefold().split() if tok]
        ranked: list[tuple[int, int, str]] = []
        for entry in entries:
            if not isinstance(entry, Mapping) or entry.get("type") != "blob":
                continue
            path = str(entry.get("path") or "").strip()
            if not path:
                continue
            fmt = infer_cad_format(path)
            if fmt in ("unknown", "zip"):
                continue
            haystack = path.casefold()
            if tokens and not all(tok in haystack for tok in tokens):
                continue
            pref_rank = 0 if fmt == format_preference else 1
            stem_rank = (
                0
                if tokens and all(tok in Path(path).stem.casefold() for tok in tokens)
                else 1
            )
            ranked.append((pref_rank, stem_rank, path))

        ranked.sort(key=lambda item: (item[0], item[1], item[2].casefold()))
        return [self._record_from_path(path) for _, _, path in ranked[:limit]]

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord:
        del format_preference
        repo_path = self._normalize_identifier(identifier)
        if not repo_path:
            raise AdapterError(
                f"{self.repository_name} part identifier cannot be empty"
            )
        return self._record_from_path(repo_path)

    def download(
        self,
        record: StandardPartRecord,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> DownloadedCadPayload:
        chosen = _select_download(record.downloads, format_preference)
        if chosen is None:
            raise AdapterError(
                f"{self.repository_name} part {record.part_id!r} has no download URL"
            )
        response = self._transport(
            chosen.url,
            self._headers(accept="application/octet-stream, */*"),
            self._timeout,
        )
        if response.status >= 400:
            snippet = _redact(
                response.body[:300].decode("utf-8", errors="replace").strip(),
                self._secrets(),
            )
            raise AdapterError(
                f"{self.repository_name} CAD download failed with HTTP {response.status}: {snippet}"
            )
        content_type = response.header("content-type") or ""
        fmt = infer_cad_format(
            chosen.filename,
            content_type=content_type,
            data=response.body,
        )
        if fmt == "unknown":
            fmt = chosen.format
        filename = chosen.filename or _filename_from_response(
            response, record.part_id, fmt
        )
        return DownloadedCadPayload(
            filename=filename,
            format=fmt,
            data=response.body,
            download_url=chosen.url,
            content_type=content_type or None,
        )


class ElectronicParts3DProvider(FreeCadLibraryProvider):
    """Public provider for the sin1n24 electronic parts GitHub catalog."""

    name = "electronic_parts_3d"
    repository_name = "Electronic Parts 3D"
    default_repo = ELECTRONIC_PARTS_3D_REPO
    default_branch = ELECTRONIC_PARTS_3D_BRANCH
    repo_env = "ENG_ELECTRONIC_PARTS_3D_REPO"
    branch_env = "ENG_ELECTRONIC_PARTS_3D_BRANCH"

    def __init__(
        self,
        *,
        repo: str | None = None,
        branch: str | None = None,
        api_base_url: str | None = None,
        raw_base_url: str | None = None,
        github_token: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        transport: HttpTransport = _default_http_transport,
        catalog_paths: tuple[str, ...] | None = None,
    ) -> None:
        super().__init__(
            repo=repo,
            branch=branch,
            api_base_url=api_base_url,
            raw_base_url=raw_base_url,
            github_token=github_token,
            timeout=timeout,
            transport=transport,
        )
        self._catalog_paths = (
            ELECTRONIC_PARTS_3D_CATALOG_PATHS
            if catalog_paths is None
            else catalog_paths
        )
        self._records: tuple[StandardPartRecord, ...] | None = None
        self._lookup: dict[str, list[StandardPartRecord]] = {}

    @staticmethod
    def _text(value: Any) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @staticmethod
    def _clean_repo_path(value: str) -> str:
        cleaned = value.strip()
        if (
            not cleaned
            or cleaned.startswith("/")
            or "\\" in cleaned
            or any(part in ("", ".", "..") for part in cleaned.split("/"))
        ):
            raise AdapterError(f"Unsafe repository path in part catalog: {value!r}")
        return cleaned

    def _read_catalog(self, repo_path: str) -> Mapping[str, Any]:
        response = self._transport(
            self._raw_url(repo_path), self._headers(), self._timeout
        )
        if response.status >= 400:
            snippet = _redact(
                response.body[:300].decode("utf-8", errors="replace").strip(),
                self._secrets(),
            )
            raise AdapterError(
                f"{self.repository_name} catalog {repo_path!r} lookup failed "
                f"with HTTP {response.status}: {snippet}"
            )
        try:
            payload: Any = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AdapterError(
                f"{self.repository_name} catalog {repo_path!r} returned malformed JSON"
            ) from exc
        if not isinstance(payload, Mapping) or not isinstance(
            payload.get("parts"), list
        ):
            raise AdapterError(
                f"{self.repository_name} catalog {repo_path!r} "
                "did not contain a 'parts' list"
            )
        return cast(Mapping[str, Any], payload)

    @staticmethod
    def _file_values(part: Mapping[str, Any], key: str) -> list[str]:
        files = part.get("files")
        raw = files.get(key) if isinstance(files, Mapping) else None
        if raw is None:
            raw = part.get(key)
        if isinstance(raw, str):
            return [raw]
        if isinstance(raw, list):
            return [value for value in raw if isinstance(value, str)]
        return []

    def _record_from_part(
        self,
        part: Mapping[str, Any],
        catalog: Mapping[str, Any],
        catalog_path: str,
    ) -> tuple[StandardPartRecord, list[str]]:
        part_id = self._text(part.get("id"))
        if not part_id:
            raise AdapterError(
                f"{self.repository_name} catalog {catalog_path!r} "
                "contains a part without an id"
            )

        downloads: list[StandardPartDownload] = []
        repo_paths: list[str] = []
        seen_paths: set[str] = set()
        for key in ("step", "stl"):
            for raw_path in self._file_values(part, key):
                repo_path = self._clean_repo_path(raw_path)
                fmt = infer_cad_format(repo_path)
                path_key = repo_path.casefold()
                if fmt != key or path_key in seen_paths:
                    continue
                seen_paths.add(path_key)
                repo_paths.append(repo_path)
                downloads.append(
                    StandardPartDownload(
                        url=self._raw_url(repo_path),
                        format=fmt,
                        filename=Path(repo_path).name,
                        requires_auth=False,
                    )
                )
        if not downloads:
            raise AdapterError(
                f"{self.repository_name} part {part_id!r} has no supported "
                "STEP or STL download"
            )

        attributes: dict[str, Any] = {
            "catalog_path": catalog_path,
            "catalog_url": self._web_url(catalog_path),
        }
        for key in (
            "grade",
            "grade_reason",
            "origin",
            "orientation",
            "terminals",
            "simplified",
            "estimated",
            "cautions",
            "verification",
            "to_measure",
            "datasheet",
            "datasheets_more",
            "akizuki",
            "shape_source",
            "model_version",
            "basis",
            "product",
            "note",
            "original_path",
            "original_commit",
            "size_mm",
        ):
            value = part.get(key)
            if value is not None:
                attributes[key] = value
        for key, target in (
            ("units", "units"),
            ("license_url", "license_url"),
            ("version", "catalog_version"),
            ("date", "catalog_date"),
            ("source", "catalog_source"),
            ("commit", "catalog_commit"),
            ("retrieved", "catalog_retrieved"),
            ("changes", "catalog_changes"),
            ("copyright", "copyright"),
        ):
            value = part.get(key) or catalog.get(key)
            if value is not None:
                attributes[target] = value
        attribution = (
            part.get("attribution") or catalog.get("credit") or catalog.get("copyright")
        )
        if attribution is not None:
            attributes["attribution"] = attribution

        first_path = repo_paths[0]
        record = StandardPartRecord(
            part_id=part_id,
            provider=self.name,
            title=self._text(part.get("title")) or part_id,
            manufacturer=self._text(
                part.get("manufacturer")
                or catalog.get("manufacturer")
                or catalog.get("copyright")
                or catalog.get("credit")
            ),
            part_number=self._text(
                part.get("mpn") or part.get("sku") or part.get("part_number")
            )
            or part_id,
            category=self._text(part.get("category") or part.get("kind")),
            description=self._text(
                part.get("note") or part.get("grade_reason") or part.get("basis")
            ),
            source_url=self._web_url(first_path),
            license=self._text(part.get("license") or catalog.get("license")),
            attributes=attributes,
            downloads=downloads,
        )
        return record, repo_paths

    def _catalog_records(self) -> tuple[StandardPartRecord, ...]:
        if self._records is not None:
            return self._records

        records: list[StandardPartRecord] = []
        lookup: dict[str, list[StandardPartRecord]] = {}
        ids: set[str] = set()
        for raw_catalog_path in self._catalog_paths:
            catalog_path = self._clean_repo_path(raw_catalog_path)
            catalog = self._read_catalog(catalog_path)
            raw_parts = catalog.get("parts")
            if not isinstance(raw_parts, list):
                raise AdapterError(
                    f"{self.repository_name} catalog {catalog_path!r} "
                    "did not contain a 'parts' list"
                )
            for raw_part in raw_parts:
                if not isinstance(raw_part, Mapping):
                    raise AdapterError(
                        f"{self.repository_name} catalog {catalog_path!r} "
                        "contains a non-object part"
                    )
                record, repo_paths = self._record_from_part(
                    raw_part, catalog, catalog_path
                )
                part_key = record.part_id.casefold()
                if part_key in ids:
                    raise AdapterError(
                        f"Duplicate {self.repository_name} part id {record.part_id!r}"
                    )
                ids.add(part_key)
                records.append(record)

                aliases: list[str | None] = [
                    record.part_id,
                    record.part_number,
                    *repo_paths,
                ]
                for key in ("mpn", "sku", "part_number"):
                    aliases.append(self._text(raw_part.get(key)))
                raw_akizuki = raw_part.get("akizuki")
                if isinstance(raw_akizuki, list):
                    for entry in raw_akizuki:
                        if isinstance(entry, Mapping):
                            aliases.append(self._text(entry.get("code")))
                for alias in aliases:
                    if not alias:
                        continue
                    alias_key = alias.casefold()
                    matches = lookup.setdefault(alias_key, [])
                    if all(existing.part_id != record.part_id for existing in matches):
                        matches.append(record)

        self._records = tuple(records)
        self._lookup = lookup
        return self._records

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]:
        del filters
        tokens = [token for token in query.casefold().split() if token]
        query_key = query.strip().casefold()
        ranked: list[tuple[int, int, int, str, StandardPartRecord]] = []
        for record in self._catalog_records():
            name_text = " ".join(
                value
                for value in (
                    record.part_id,
                    record.title,
                    record.part_number,
                    record.manufacturer,
                    record.category,
                    record.description,
                )
                if value
            )
            attributes_text = json.dumps(
                record.attributes, ensure_ascii=False, sort_keys=True, default=str
            )
            haystack = f"{name_text} {attributes_text}".casefold()
            if tokens and not all(token in haystack for token in tokens):
                continue
            identifiers = {record.part_id.casefold()}
            if record.part_number:
                identifiers.add(record.part_number.casefold())
            exact_rank = 0 if query_key in identifiers else 1
            name_rank = (
                0
                if tokens and all(token in name_text.casefold() for token in tokens)
                else 1
            )
            preference_rank = (
                0
                if any(item.format == format_preference for item in record.downloads)
                else 1
            )
            ranked.append(
                (
                    exact_rank,
                    name_rank,
                    preference_rank,
                    record.part_id.casefold(),
                    record,
                )
            )
        ranked.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
        return [item[4] for item in ranked[:limit]]

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord:
        del format_preference
        repo_path = self._normalize_identifier(identifier)
        if not repo_path:
            raise AdapterError(
                f"{self.repository_name} part identifier cannot be empty"
            )
        self._catalog_records()
        matches = self._lookup.get(repo_path.casefold(), [])
        if not matches:
            raise AdapterError(
                f"{self.repository_name} part {identifier!r} was not found"
            )
        if len(matches) > 1:
            raise AdapterError(
                f"{self.repository_name} part identifier {identifier!r} is ambiguous"
            )
        return matches[0]


class LocalPartsCacheProvider:
    """Offline provider backed by a project's parts/manifest.yaml and local CAD files."""

    name = "local_cache"

    def __init__(self, project_dir: Path, parts_dir: str = DEFAULT_PARTS_DIR) -> None:
        self._project_dir = project_dir
        self._parts_dir = parts_dir

    def _manifest(self) -> StandardPartsManifest:
        manifest_path = safe_project_path(
            self._project_dir, f"{self._parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
        )
        return load_standard_parts_manifest(manifest_path)

    def _to_record(self, entry: ImportedStandardPart) -> StandardPartRecord:
        return StandardPartRecord(
            part_id=entry.part_id,
            provider=entry.provider,
            title=entry.title,
            manufacturer=entry.manufacturer,
            part_number=entry.part_number,
            source_url=entry.source_url,
            license=entry.license,
            attributes=dict(entry.attributes),
            downloads=[
                StandardPartDownload(
                    url=f"file://{entry.cad_path}",
                    format=entry.format,
                    filename=Path(entry.cad_path).name,
                    requires_auth=False,
                )
            ],
        )

    def search(
        self,
        query: str,
        *,
        limit: int = 10,
        format_preference: StandardPartFormat = "step",
        filters: Mapping[str, Any] | None = None,
    ) -> list[StandardPartRecord]:
        del format_preference, filters
        manifest = self._manifest()
        tokens = [tok for tok in query.casefold().split() if tok]
        matches: list[StandardPartRecord] = []
        for entry in manifest.parts:
            haystack = " ".join(
                str(part)
                for part in (
                    entry.part_id,
                    entry.title,
                    entry.part_number or "",
                    entry.manufacturer or "",
                    entry.provider,
                )
            ).casefold()
            if tokens and not all(tok in haystack for tok in tokens):
                continue
            matches.append(self._to_record(entry))
            if len(matches) >= limit:
                break
        return matches

    def get_part(
        self,
        identifier: str,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> StandardPartRecord:
        del format_preference
        manifest = self._manifest()
        entry = manifest.find(part_id=identifier) or manifest.find(
            part_number=identifier
        )
        if entry is None:
            raise AdapterError(
                f"Standard part {identifier!r} was not found in local project cache "
                f"{self._parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
            )
        return self._to_record(entry)

    def download(
        self,
        record: StandardPartRecord,
        *,
        format_preference: StandardPartFormat = "step",
    ) -> DownloadedCadPayload:
        del format_preference
        manifest = self._manifest()
        entry = manifest.find(part_id=record.part_id) or manifest.find(
            part_number=record.part_number
        )
        if entry is None:
            raise AdapterError(
                f"Standard part {record.part_id!r} is missing from local project cache"
            )
        cad_path = safe_project_path(self._project_dir, entry.cad_path)
        if not cad_path.is_file():
            raise AdapterError(
                f"Cached CAD file {entry.cad_path!r} does not exist on disk"
            )
        data = cad_path.read_bytes()
        return DownloadedCadPayload(
            filename=cad_path.name,
            format=entry.format,
            data=data,
            download_url=entry.download_url or f"file://{entry.cad_path}",
            content_type="application/octet-stream",
        )


def _select_download(
    downloads: list[StandardPartDownload],
    format_preference: StandardPartFormat,
) -> StandardPartDownload | None:
    if not downloads:
        return None
    for item in downloads:
        if item.format == format_preference:
            return item
    for item in downloads:
        if item.format == "zip":
            return item
    return downloads[0]


def _validate_no_sensitive_keys(config: Mapping[str, Any]) -> None:
    for key in config:
        if key.casefold() in _SENSITIVE_PARAM_KEYS:
            raise AdapterError(
                "Standard parts credentials must be provided via environment variables "
                "(ENG_3DFINDIT_API_KEY, ENG_3DFINDIT_COOKIE, ENG_MISUMI_COOKIE, "
                "ENG_GITHUB_TOKEN/GITHUB_TOKEN), never in spine.yaml or run parameters."
            )


class StandardPartsAdapter:
    """Functional adapter for searching, downloading, and importing standard CAD parts."""

    name = "standard_parts"
    implementation_name = "3dfindit"
    version = "0.1.0"
    domain = "standard_parts"
    requires_build = False

    def __init__(
        self,
        providers: Mapping[str, StandardPartProvider] | None = None,
        *,
        transport: HttpTransport = _default_http_transport,
    ) -> None:
        self._transport = transport
        if providers is not None:
            self._providers: dict[str, StandardPartProvider] = {
                key.casefold(): value for key, value in providers.items()
            }
        else:
            self._providers = {
                "3dfindit": ThreeDFinditProvider(transport=transport),
                "misumi_incad": MisumiIncadProvider(transport=transport),
                "freecad_library": FreeCadLibraryProvider(transport=transport),
                "electronic_parts_3d": ElectronicParts3DProvider(transport=transport),
            }

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="eng-core standard parts providers (3Dfindit / MISUMI inCAD / FreeCAD-library / Electronic Parts 3D / local cache)",
            version=self.version,
            install_hint=(
                "Built into eng-core. With provider='auto' (default), uses 3Dfindit or MISUMI inCAD "
                "when ENG_3DFINDIT_API_KEY/ENG_3DFINDIT_COOKIE/ENG_MISUMI_COOKIE is set, and falls "
                "back to public FreeCAD/FreeCAD-library with no login required; "
                "electronic_parts_3d is available explicitly; local_cache works offline."
            ),
            backend=backend,
        )

    def preflight(
        self,
        *,
        parameters: dict[str, Any],
        spine: Spine,
        project_dir: str | Path,
    ) -> None:
        del project_dir
        config = adapter_config(spine, self.name, parameters)
        _validate_no_sensitive_keys(config)

    def source_paths(
        self,
        spine: Spine,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> list[str]:
        config = adapter_config(spine, self.name, parameters or {})
        parts_dir = str(config.get("parts_dir") or DEFAULT_PARTS_DIR).strip().strip("/")
        if not parts_dir or project_dir is None:
            return []
        root = Path(project_dir)
        manifest_rel = f"{parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
        manifest_path = root / manifest_rel
        if not manifest_path.is_file():
            return []
        paths = [manifest_rel]
        try:
            manifest = load_standard_parts_manifest(manifest_path)
        except ValueError:
            return paths
        for entry in manifest.parts:
            if (root / entry.cad_path).is_file():
                paths.append(entry.cad_path)
            if entry.loader_script and (root / entry.loader_script).is_file():
                paths.append(entry.loader_script)
        return sorted(set(paths))

    def _resolve_auto_provider_name(self) -> str:
        for candidate in ("3dfindit", "misumi_incad"):
            provider = self._providers.get(candidate)
            has_creds = getattr(provider, "has_credentials", None)
            if callable(has_creds) and bool(has_creds()):
                return candidate
        if "freecad_library" in self._providers:
            return "freecad_library"
        if self._providers:
            return next(iter(self._providers))
        return "local_cache"

    def _provider_for(
        self, provider_name: str, project_dir: Path, parts_dir: str
    ) -> StandardPartProvider:
        key = provider_name.strip().casefold()
        if key == "auto":
            key = self._resolve_auto_provider_name()
        if key == "local_cache":
            return LocalPartsCacheProvider(project_dir, parts_dir=parts_dir)
        provider = self._providers.get(key)
        if provider is None:
            available = ", ".join(sorted([*self._providers, "auto", "local_cache"]))
            raise AdapterError(
                f"Unknown standard_parts provider {provider_name!r}; available: {available}"
            )
        return provider

    def _import_record(
        self,
        *,
        project_dir: Path,
        parts_dir: str,
        provider: StandardPartProvider,
        record: StandardPartRecord,
        format_preference: StandardPartFormat,
        generate_loader: bool,
        loader_script_override: str | None,
        refresh: bool,
    ) -> tuple[ImportedStandardPart, bool]:
        manifest_rel = f"{parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
        manifest_path = safe_project_path(project_dir, manifest_rel)
        manifest = load_standard_parts_manifest(manifest_path)
        existing = manifest.find(part_id=record.part_id, provider=record.provider)

        if (
            existing is not None
            and not refresh
            and verify_cached_part(project_dir, existing)
        ):
            if generate_loader and not existing.loader_script:
                existing = self._write_loader_for_entry(
                    project_dir=project_dir,
                    entry=existing,
                    loader_script_override=loader_script_override,
                )
                manifest = upsert_imported_part(manifest, existing)
                save_standard_parts_manifest(manifest_path, manifest)
            return existing, True

        payload = provider.download(record, format_preference=format_preference)
        extracted_from: str | None = None
        if payload.format == "zip":
            try:
                cad_filename, cad_format, cad_bytes = extract_cad_from_zip(
                    payload.data, preferred_format=format_preference
                )
            except ValueError as exc:
                raise AdapterError(
                    f"Failed to extract CAD file for {record.part_id!r}: {exc}"
                ) from exc
            extracted_from = payload.filename
        else:
            cad_filename = payload.filename
            cad_format = payload.format
            cad_bytes = payload.data
            try:
                validate_cad_payload(cad_format, cad_bytes)
            except ValueError as exc:
                raise AdapterError(
                    f"Invalid CAD file for {record.part_id!r}: {exc}"
                ) from exc

        slug = slugify_part_id(f"{record.provider}_{record.part_id}")
        ext = extension_for_format(cad_format)
        cad_rel = f"{parts_dir}/{slug}{ext}"
        cad_path = safe_project_path(project_dir, cad_rel)
        cad_path.parent.mkdir(parents=True, exist_ok=True)
        cad_path.write_bytes(cad_bytes)
        cad_sha = sha256_file(cad_path)

        entry = ImportedStandardPart(
            part_id=record.part_id,
            provider=record.provider,
            title=record.title,
            part_number=record.part_number,
            manufacturer=record.manufacturer,
            source_url=record.source_url,
            license=record.license,
            download_url=payload.download_url,
            format=cad_format,
            cad_path=cad_rel,
            cad_sha256=cad_sha,
            byte_size=len(cad_bytes),
            fetched_at=datetime.now(UTC).isoformat(),
            extracted_from_archive=extracted_from,
            attributes={**record.attributes, "original_filename": cad_filename},
        )
        if generate_loader:
            entry = self._write_loader_for_entry(
                project_dir=project_dir,
                entry=entry,
                loader_script_override=loader_script_override,
            )

        manifest = upsert_imported_part(manifest, entry)
        save_standard_parts_manifest(manifest_path, manifest)
        return entry, False

    def _write_loader_for_entry(
        self,
        *,
        project_dir: Path,
        entry: ImportedStandardPart,
        loader_script_override: str | None,
    ) -> ImportedStandardPart:
        if entry.format != "step":
            raise AdapterError(
                f"Cannot generate a cad_build STEP loader for format {entry.format!r}; "
                "import a STEP (.step/.stp) file first."
            )
        slug = slugify_part_id(f"{entry.provider}_{entry.part_id}")
        loader_rel = (
            loader_script_override.strip()
            if loader_script_override
            else f"{DEFAULT_SCRIPTS_DIR}/import_{slug}.py"
        )
        loader_path = safe_project_path(project_dir, loader_rel)
        if loader_path.parts and DEFAULT_SCRIPTS_DIR not in Path(loader_rel).parts[:1]:
            raise AdapterError(
                f"Loader script path {loader_rel!r} must live under '{DEFAULT_SCRIPTS_DIR}/'"
            )
        loader_path.parent.mkdir(parents=True, exist_ok=True)
        script_body = render_step_loader_script(
            part_id=entry.part_id,
            title=entry.title,
            provider=entry.provider,
            cad_rel_path=entry.cad_path,
            cad_sha256=entry.cad_sha256,
            source_url=entry.source_url,
        )
        loader_path.write_text(script_body, encoding="utf-8")
        return entry.model_copy(
            update={
                "loader_script": loader_rel,
                "loader_sha256": sha256_file(loader_path),
            }
        )

    def _node_part_specs(
        self, spine: Spine, default_provider: str
    ) -> list[dict[str, Any]]:
        specs: list[dict[str, Any]] = []
        for node, _ in walk_nodes(spine.root):
            meta_spec = node.metadata.get("standard_part")
            node_params = merged_parameters(node)
            if isinstance(meta_spec, Mapping):
                part_id = str(
                    meta_spec.get("part_id")
                    or meta_spec.get("id")
                    or meta_spec.get("url")
                    or ""
                ).strip()
                if part_id:
                    specs.append(
                        {
                            "node_id": node.id,
                            "part_id": part_id,
                            "provider": str(
                                meta_spec.get("provider") or default_provider
                            ),
                            "format": str(meta_spec.get("format") or "step"),
                            "generate_loader": bool(
                                meta_spec.get("generate_loader", False)
                            ),
                        }
                    )
            elif "standard_part_id" in node_params:
                part_id = str(node_params["standard_part_id"]).strip()
                if part_id:
                    specs.append(
                        {
                            "node_id": node.id,
                            "part_id": part_id,
                            "provider": str(
                                node_params.get(
                                    "standard_part_provider", default_provider
                                )
                            ),
                            "format": str(
                                node_params.get("standard_part_format", "step")
                            ),
                            "generate_loader": False,
                        }
                    )
        return specs

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        _validate_no_sensitive_keys(config)

        action = str(config.get("action") or "resolve").strip().casefold()
        if action == "download":
            action = "import"
        if action not in ("search", "import", "resolve"):
            raise AdapterError(
                f"Unsupported standard_parts action {action!r}; "
                "expected 'search', 'import', or 'resolve'"
            )

        provider_name = (
            str(config.get("provider") or DEFAULT_PROVIDER).strip().casefold()
        )
        parts_dir = str(config.get("parts_dir") or DEFAULT_PARTS_DIR).strip().strip("/")
        safe_project_path(context.project_dir, parts_dir)
        fmt_raw = str(config.get("format") or "step").strip().casefold()
        if fmt_raw not in ("step", "iges", "stl", "obj", "gltf", "glb", "zip"):
            raise AdapterError(
                f"Unsupported CAD format {fmt_raw!r}; expected one of: "
                "step, iges, stl, obj, gltf, glb, zip."
            )
        format_preference = cast(StandardPartFormat, fmt_raw)

        report_path = context.run_dir / "standard_parts_report.json"
        artifacts: list[Artifact] = []
        inputs: list[Artifact] = []
        metrics: dict[str, Quantity] = {}
        requirement_results: list[RequirementResult] = []

        if action == "search":
            query = str(config.get("query") or "").strip()
            if not query:
                raise AdapterError("standard_parts search requires a non-empty 'query'")
            raw_limit = config.get("limit", 10)
            if raw_limit is None:
                limit = 10
            elif isinstance(raw_limit, bool) or not isinstance(raw_limit, (int, str)):
                raise AdapterError(
                    f"standard_parts 'limit' must be a positive integer, got {raw_limit!r}."
                )
            else:
                try:
                    limit = int(raw_limit)
                except ValueError as exc:
                    raise AdapterError(
                        f"standard_parts 'limit' must be a positive integer, got {raw_limit!r}."
                    ) from exc
            if limit <= 0:
                raise AdapterError(
                    f"standard_parts 'limit' must be a positive integer, got {limit}."
                )
            filters = (
                config.get("filters")
                if isinstance(config.get("filters"), Mapping)
                else None
            )
            provider = self._provider_for(provider_name, context.project_dir, parts_dir)
            records = provider.search(
                query,
                limit=limit,
                format_preference=format_preference,
                filters=filters,
            )
            report = {
                "adapter": self.name,
                "action": "search",
                "provider": provider.name,
                "query": query,
                "format": format_preference,
                "candidate_count": len(records),
                "candidates": [rec.model_dump(mode="json") for rec in records],
            }
            report_path.write_text(
                json.dumps(report, indent=2) + "\n", encoding="utf-8"
            )
            artifacts.append(
                make_artifact(
                    report_path,
                    context.project_dir,
                    role="solver-report",
                    media_type="application/json",
                )
            )
            metrics["candidate_count"] = Quantity(
                value=float(len(records)), unit="dimensionless"
            )
            return AdapterResult(
                metrics=metrics,
                requirement_results=[],
                artifacts=artifacts,
                inputs=inputs,
                metadata={
                    "action": "search",
                    "provider": provider.name,
                    "candidate_count": len(records),
                    "status": "unverified",
                },
                command=[
                    "eng-core",
                    "standard_parts",
                    "search",
                    "--provider",
                    provider.name,
                    "--query",
                    query,
                ],
            )

        if action == "import":
            identifier = str(config.get("part_id") or config.get("url") or "").strip()
            query = str(config.get("query") or "").strip()
            if not identifier and not query:
                raise AdapterError(
                    "standard_parts import requires 'part_id', 'url', or 'query'"
                )
            generate_loader = bool(config.get("generate_loader", False))
            loader_override = (
                str(config["loader_script"]) if config.get("loader_script") else None
            )
            refresh = bool(config.get("refresh", False))
            provider = self._provider_for(provider_name, context.project_dir, parts_dir)
            if identifier:
                record = provider.get_part(
                    identifier, format_preference=format_preference
                )
            else:
                matches = provider.search(
                    query, limit=1, format_preference=format_preference
                )
                if not matches:
                    raise AdapterError(
                        f"No standard part matched query {query!r} on provider {provider.name!r}"
                    )
                record = matches[0]

            entry, reused_cache = self._import_record(
                project_dir=context.project_dir,
                parts_dir=parts_dir,
                provider=provider,
                record=record,
                format_preference=format_preference,
                generate_loader=generate_loader,
                loader_script_override=loader_override,
                refresh=refresh,
            )

            cad_file = safe_project_path(context.project_dir, entry.cad_path)
            manifest_file = safe_project_path(
                context.project_dir, f"{parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
            )
            artifacts.append(
                make_artifact(
                    cad_file,
                    context.project_dir,
                    role="standard-part-cad",
                    media_type="application/step"
                    if entry.format == "step"
                    else "application/octet-stream",
                )
            )
            artifacts.append(
                make_artifact(
                    manifest_file,
                    context.project_dir,
                    role="standard-parts-manifest",
                    media_type="application/yaml",
                )
            )
            if entry.loader_script:
                loader_file = safe_project_path(
                    context.project_dir, entry.loader_script
                )
                artifacts.append(
                    make_artifact(
                        loader_file,
                        context.project_dir,
                        role="standard-part-loader",
                        media_type="text/x-python",
                    )
                )

            report = {
                "adapter": self.name,
                "action": "import",
                "provider": entry.provider,
                "reused_cache": reused_cache,
                "imported_part": entry.model_dump(mode="json"),
            }
            report_path.write_text(
                json.dumps(report, indent=2) + "\n", encoding="utf-8"
            )
            artifacts.append(
                make_artifact(
                    report_path,
                    context.project_dir,
                    role="solver-report",
                    media_type="application/json",
                )
            )
            metrics["imported_part_count"] = Quantity(value=1.0, unit="dimensionless")
            metrics["cad_file_bytes"] = Quantity(
                value=float(entry.byte_size), unit="dimensionless"
            )
            return AdapterResult(
                metrics=metrics,
                requirement_results=[],
                artifacts=artifacts,
                inputs=inputs,
                metadata={
                    "action": "import",
                    "provider": entry.provider,
                    "part_id": entry.part_id,
                    "cad_path": entry.cad_path,
                    "loader_script": entry.loader_script,
                    "reused_cache": reused_cache,
                    "status": "unverified",
                },
                command=[
                    "eng-core",
                    "standard_parts",
                    "import",
                    "--provider",
                    entry.provider,
                    "--part-id",
                    entry.part_id,
                ],
            )

        # action == "resolve": check spine-declared standard parts against project cache
        allow_network = bool(config.get("allow_network", False))
        refresh = bool(config.get("refresh", False))
        manifest_rel = f"{parts_dir}/{DEFAULT_MANIFEST_FILENAME}"
        manifest_path = safe_project_path(context.project_dir, manifest_rel)
        if manifest_path.is_file():
            inputs.append(
                make_artifact(
                    manifest_path,
                    context.project_dir,
                    role="standard-parts-manifest",
                    media_type="application/yaml",
                )
            )
        manifest = load_standard_parts_manifest(manifest_path)
        specs = self._node_part_specs(context.spine, provider_name)
        resolved_entries: list[dict[str, Any]] = []
        node_metrics: dict[str, dict[str, Quantity]] = {}

        for spec in specs:
            node_id = spec["node_id"]
            spec_part_id = spec["part_id"]
            spec_provider_name = str(spec["provider"]).strip().casefold()
            spec_format = cast(
                StandardPartFormat, str(spec["format"]).strip().casefold()
            )
            cached = manifest.find(part_id=spec_part_id)
            if (
                cached is not None
                and not refresh
                and verify_cached_part(context.project_dir, cached)
            ):
                entry = cached
                source_mode = "local_cache"
            elif allow_network:
                provider = self._provider_for(
                    spec_provider_name, context.project_dir, parts_dir
                )
                record = provider.get_part(spec_part_id, format_preference=spec_format)
                entry, _ = self._import_record(
                    project_dir=context.project_dir,
                    parts_dir=parts_dir,
                    provider=provider,
                    record=record,
                    format_preference=spec_format,
                    generate_loader=bool(spec.get("generate_loader", False)),
                    loader_script_override=None,
                    refresh=refresh,
                )
                manifest = load_standard_parts_manifest(manifest_path)
                source_mode = provider.name
            else:
                raise AdapterError(
                    f"Node {node_id!r} requires standard part {spec_part_id!r}, "
                    f"which is not present or hash-verified in {manifest_rel}. "
                    "Import it first or run with allow_network=true."
                )

            cad_file = safe_project_path(context.project_dir, entry.cad_path)
            inputs.append(
                make_artifact(
                    cad_file,
                    context.project_dir,
                    role="standard-part-cad",
                    media_type="application/step"
                    if entry.format == "step"
                    else "application/octet-stream",
                )
            )
            per_node = {
                "cad_file_bytes": Quantity(
                    value=float(entry.byte_size), unit="dimensionless"
                ),
                "standard_part_verified": Quantity(value=1.0, unit="dimensionless"),
            }
            node_metrics[node_id] = per_node
            metrics[f"{node_id}.cad_file_bytes"] = per_node["cad_file_bytes"]
            metrics[f"{node_id}.standard_part_verified"] = per_node[
                "standard_part_verified"
            ]
            resolved_entries.append(
                {
                    "node_id": node_id,
                    "source": source_mode,
                    "part": entry.model_dump(mode="json"),
                }
            )

        metrics["resolved_part_count"] = Quantity(
            value=float(len(resolved_entries)), unit="dimensionless"
        )
        metrics["manifest_part_count"] = Quantity(
            value=float(len(manifest.parts)), unit="dimensionless"
        )

        report = {
            "adapter": self.name,
            "action": "resolve",
            "provider": provider_name,
            "resolved_part_count": len(resolved_entries),
            "manifest_part_count": len(manifest.parts),
            "parts": resolved_entries,
        }
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        report_artifact = make_artifact(
            report_path,
            context.project_dir,
            role="solver-report",
            media_type="application/json",
        )
        artifacts.append(report_artifact)

        root_metrics_json = {k: v.model_dump(mode="json") for k, v in metrics.items()}
        node_metrics_json = {
            nid: {k: v.model_dump(mode="json") for k, v in m.items()}
            for nid, m in node_metrics.items()
        }
        raw_results: list[dict[str, Any]] = []
        for row in requirement_rows(context.spine):
            if row.get("adapter") != self.name:
                continue
            row_node_id = str(row.get("node_id") or "")
            available_metrics = (
                root_metrics_json
                if row_node_id == context.spine.root.id
                else node_metrics_json.get(row_node_id, {})
            )
            evaluated = evaluate_requirement(
                dict(row),
                available_metrics,
                [report_artifact.path],
            )
            raw_results.append(evaluated)
            requirement_results.append(RequirementResult.model_validate(evaluated))

        status = summarize_status(raw_results)
        return AdapterResult(
            metrics=metrics,
            requirement_results=requirement_results,
            artifacts=artifacts,
            inputs=inputs,
            metadata={
                "action": "resolve",
                "provider": provider_name,
                "resolved_part_count": len(resolved_entries),
                "status": str(status),
            },
            command=[
                "eng-core",
                "standard_parts",
                "resolve",
                "--provider",
                provider_name,
            ],
        )
