"""Home Assistant integration for the go2rtc Cast web receiver."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import IntEnum
import importlib
import inspect
import logging
import secrets
from typing import Any
from urllib.parse import quote

from .cast_client import (
    CastClientError,
    HomeAssistantError,
    async_send_play_command,
    async_send_stop_command,
    is_cast_available_for_preview,
    resolve_chromecast,
)
from .const import (
    ATTR_APP_ID,
    ATTR_AUTO_CLOSE_SEC,
    ATTR_CAMERA,
    ATTR_CLOSE_RECEIVER,
    ATTR_ENTITY_ID,
    ATTR_MEDIA,
    ATTR_MODES,
    ATTR_MUTED,
    ATTR_ONLY_IF_IDLE,
    ATTR_RING_ID,
    ATTR_SHOW_STATS,
    ATTR_STREAM,
    ATTR_SUBTITLE,
    ATTR_TITLE,
    CONF_ALLOWED_ORIGINS,
    CONF_APP_ID,
    CONF_DEFAULT_MODES,
    CONF_EXTERNAL_URL,
    CONF_GO2RTC_URL,
    CONF_PASSWORD,
    CONF_TOKEN_TTL,
    CONF_UPSTREAM_TYPE,
    CONF_USERNAME,
    DATA_CONFIG,
    DATA_ENTRY_CONFIG,
    DATA_SECRET,
    DATA_SERVICES_REGISTERED,
    DATA_VIEWS_REGISTERED,
    DATA_YAML_CONFIG,
    DEFAULT_ALLOWED_ORIGINS,
    DEFAULT_APP_ID,
    DEFAULT_AUTO_CLOSE_SEC,
    DEFAULT_CLOSE_RECEIVER,
    DEFAULT_GO2RTC_URL,
    DEFAULT_MEDIA,
    DEFAULT_MODES,
    DEFAULT_MUTED,
    DEFAULT_ONLY_IF_IDLE,
    DEFAULT_SHOW_STATS,
    DEFAULT_TOKEN_TTL,
    DEFAULT_UPSTREAM_TYPE,
    DOMAIN,
    MAX_SNAPSHOT_BYTES,
    MAX_TOKEN_TTL,
    MAX_WS_MESSAGE_BYTES,
    MIN_TOKEN_TTL,
    MSG_TYPE_PLAY,
    POLICY_READ,
    SERVICE_CAST,
    SERVICE_STOP,
    SIGNING_SECRET_BYTES,
    SNAPSHOT_PATH_PREFIX,
    SNAPSHOT_TIMEOUT_SEC,
    SNAPSHOT_VIEW_NAME,
    SNAPSHOT_VIEW_URL,
    TOKEN_KIND_SNAPSHOT,
    TOKEN_KIND_WS,
    UPSTREAM_TYPE_FRIGATE,
    UPSTREAM_TYPE_GO2RTC,
    VALID_UPSTREAM_TYPES,
    WS_HEARTBEAT_SEC,
    WS_IDLE_TIMEOUT_SEC,
    WS_PATH_PREFIX,
    WS_UPSTREAM_TIMEOUT_SEC,
    WS_VIEW_NAME,
    WS_VIEW_URL,
)
from .token import (
    TokenError,
    clamp_token_ttl,
    is_origin_allowed,
    mint_token,
    normalize_origin,
    parse_modes,
    parse_origin_allowlist,
    validate_app_id,
    validate_camera_entity_id,
    validate_http_url,
    validate_stream_name,
    verify_token,
)

_LOGGER = logging.getLogger(__name__)

try:
    import aiohttp
    from aiohttp import WSMsgType, web as aiohttp_web
except ImportError:
    aiohttp = None
    aiohttp_web = None

    class WSMsgType(IntEnum):
        """Fallback WebSocket message types matching aiohttp.WSMsgType."""

        TEXT = 1
        BINARY = 2
        CLOSE = 8
        ERROR = 256
        CLOSING = 257
        CLOSED = 258


try:
    from homeassistant.components.http import HomeAssistantView
except ImportError:

    class HomeAssistantView:
        """Fallback HTTP view base when Home Assistant is not installed."""

        url: str = ""
        name: str = ""
        extra_urls: list[str] = []
        requires_auth: bool = True
        cors_allowed: bool = False


try:
    from homeassistant.components.http.view import (
        request_handler_factory as _ha_request_handler_factory,
    )
except ImportError:
    _ha_request_handler_factory = None


try:
    from homeassistant.helpers.http import KEY_HASS as _HA_KEY_HASS
except ImportError:
    _HA_KEY_HASS = None


try:
    from homeassistant.core import SupportsResponse
except ImportError:

    class SupportsResponse:
        """Fallback response support constants when Home Assistant is not installed."""

        NONE = "none"
        OPTIONAL = "optional"
        ONLY = "only"


try:
    from homeassistant.exceptions import Unauthorized
except ImportError:

    class Unauthorized(PermissionError):
        """Fallback authorization error when Home Assistant is not installed."""

        def __init__(
            self,
            context: Any = None,
            user_id: str | None = None,
            entity_id: str | None = None,
            config_entry_id: str | None = None,
            perm_category: str | None = None,
            permission: str | None = None,
        ) -> None:
            self.context = context
            self.user_id = user_id
            self.entity_id = entity_id
            self.config_entry_id = config_entry_id
            self.perm_category = perm_category
            self.permission = permission
            super().__init__(
                f"Unauthorized access to {entity_id or 'resource'} ({permission or POLICY_READ})"
            )


try:
    import voluptuous as vol
    from homeassistant.helpers import config_validation as cv

    CONFIG_SCHEMA = vol.Schema(
        {
            DOMAIN: vol.Schema(
                {
                    vol.Optional(CONF_APP_ID, default=DEFAULT_APP_ID): cv.string,
                    vol.Optional(
                        CONF_UPSTREAM_TYPE, default=DEFAULT_UPSTREAM_TYPE
                    ): vol.In(VALID_UPSTREAM_TYPES),
                    vol.Optional(CONF_GO2RTC_URL, default=""): cv.string,
                    vol.Optional(CONF_EXTERNAL_URL, default=""): cv.string,
                    vol.Optional(
                        CONF_ALLOWED_ORIGINS, default=DEFAULT_ALLOWED_ORIGINS
                    ): cv.string,
                    vol.Optional(CONF_TOKEN_TTL, default=DEFAULT_TOKEN_TTL): vol.All(
                        vol.Coerce(int), vol.Range(min=MIN_TOKEN_TTL, max=MAX_TOKEN_TTL)
                    ),
                    vol.Optional(CONF_DEFAULT_MODES, default=DEFAULT_MODES): cv.string,
                    vol.Optional(CONF_USERNAME, default=""): cv.string,
                    vol.Optional(CONF_PASSWORD, default=""): cv.string,
                }
            )
        },
        extra=vol.ALLOW_EXTRA,
    )
except ImportError:
    CONFIG_SCHEMA = None


@dataclass(frozen=True, slots=True)
class Go2RtcCastConfig:
    """Normalized runtime configuration for go2rtc Cast."""

    app_id: str
    go2rtc_url: str
    external_url: str
    allowed_origins: tuple[str, ...]
    token_ttl: int
    default_modes: tuple[str, ...]
    upstream_type: str = DEFAULT_UPSTREAM_TYPE
    username: str = ""
    password: str = field(default="", repr=False)


@dataclass(frozen=True, slots=True)
class UpstreamConnection:
    """Resolved upstream URLs and optional auth headers for go2rtc or Frigate."""

    base_url: str
    ws_url: str
    snapshot_url: str
    headers: dict[str, str] = field(default_factory=dict, repr=False)
    verify_ssl: bool = True


def build_runtime_config(raw: Mapping[str, Any]) -> Go2RtcCastConfig:
    """Validate and normalize raw YAML or ConfigEntry settings into Go2RtcCastConfig."""
    raw_upstream_type = str(
        raw.get(CONF_UPSTREAM_TYPE, DEFAULT_UPSTREAM_TYPE) or DEFAULT_UPSTREAM_TYPE
    ).strip().lower()
    if raw_upstream_type not in VALID_UPSTREAM_TYPES:
        raise TokenError(f"Unsupported upstream_type: {raw_upstream_type}")

    if CONF_APP_ID not in raw or raw.get(CONF_APP_ID) is None:
        app_id = DEFAULT_APP_ID
    else:
        raw_app_id = str(raw.get(CONF_APP_ID)).strip()
        app_id = validate_app_id(raw_app_id) if raw_app_id else ""

    raw_go2rtc_url = str(raw.get(CONF_GO2RTC_URL, "") or "").strip()
    if raw_go2rtc_url:
        go2rtc_url = validate_http_url(raw_go2rtc_url)
    elif raw_upstream_type == UPSTREAM_TYPE_GO2RTC:
        go2rtc_url = validate_http_url(DEFAULT_GO2RTC_URL)
    else:
        go2rtc_url = ""

    raw_external_url = str(raw.get(CONF_EXTERNAL_URL, "") or "").strip()
    external_url = validate_http_url(raw_external_url) if raw_external_url else ""

    raw_origins = raw.get(CONF_ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS)
    allowed_origins = parse_origin_allowlist(raw_origins)

    raw_ttl = raw.get(CONF_TOKEN_TTL, DEFAULT_TOKEN_TTL)
    if isinstance(raw_ttl, bool):
        raise TokenError("Token TTL must be an integer")
    try:
        parsed_ttl = int(raw_ttl)
    except (TypeError, ValueError) as exc:
        raise TokenError("Token TTL must be an integer") from exc
    token_ttl = clamp_token_ttl(parsed_ttl)

    default_modes = parse_modes(raw.get(CONF_DEFAULT_MODES, DEFAULT_MODES))
    username = str(raw.get(CONF_USERNAME, "") or "")
    password = str(raw.get(CONF_PASSWORD, "") or "")

    return Go2RtcCastConfig(
        app_id=app_id,
        go2rtc_url=go2rtc_url,
        external_url=external_url,
        allowed_origins=allowed_origins,
        token_ttl=token_ttl,
        default_modes=default_modes,
        upstream_type=raw_upstream_type,
        username=username,
        password=password,
    )


def _http_to_ws_url(http_url: str) -> str:
    """Convert an HTTP or HTTPS base URL to WS or WSS."""
    if http_url.startswith("https://"):
        return f"wss://{http_url.removeprefix('https://')}"
    if http_url.startswith("http://"):
        return f"ws://{http_url.removeprefix('http://')}"
    raise CastClientError("URL must use http or https scheme")


def _build_basic_auth_headers(username: str, password: str) -> dict[str, str]:
    """Return HTTP Basic Auth header when username or password is configured."""
    if not username and not password:
        return {}
    encoded = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {encoded}"}


def _load_frigate_helpers() -> tuple[Callable[..., Any] | None, Callable[..., Any] | None]:
    """Import Frigate helper callables lazily without failing if Frigate is absent."""
    get_default_entry: Callable[..., Any] | None = None
    get_client: Callable[..., Any] | None = None

    for module_name in (
        "custom_components.frigate.views",
        "custom_components.frigate",
        "custom_components.frigate.api",
    ):
        try:
            module = importlib.import_module(module_name)
        except ImportError:
            continue
        if get_default_entry is None:
            candidate = getattr(module, "get_default_config_entry", None)
            if callable(candidate):
                get_default_entry = candidate
        if get_client is None:
            candidate = getattr(module, "get_client_for_config_entry", None)
            if callable(candidate):
                get_client = candidate
        if get_default_entry is not None and get_client is not None:
            break

    return get_default_entry, get_client


def _unwrap_frigate_client(candidate: Any) -> Any | None:
    """Extract a Frigate API client exposing get_auth_headers from a container object."""
    if candidate is None:
        return None
    if callable(getattr(candidate, "get_auth_headers", None)):
        return candidate
    if isinstance(candidate, Mapping):
        nested = candidate.get("client")
        if callable(getattr(nested, "get_auth_headers", None)):
            return nested
    nested_attr = getattr(candidate, "client", None)
    if callable(getattr(nested_attr, "get_auth_headers", None)):
        return nested_attr
    return None


def _find_frigate_client(
    hass: Any,
    entry: Any,
    get_client: Callable[..., Any] | None,
) -> Any | None:
    """Locate the Frigate API client via views helper, runtime_data, or hass.data."""
    if get_client is not None:
        try:
            client = _unwrap_frigate_client(get_client(hass, entry))
            if client is not None:
                return client
        except Exception as exc:
            _LOGGER.debug("Frigate helper client lookup failed: %s", exc)

    runtime_client = _unwrap_frigate_client(getattr(entry, "runtime_data", None))
    if runtime_client is not None:
        return runtime_client

    data = getattr(hass, "data", None)
    frigate_data = data.get("frigate") if isinstance(data, Mapping) else None
    entry_id = getattr(entry, "entry_id", None)
    if isinstance(frigate_data, Mapping) and entry_id is not None:
        return _unwrap_frigate_client(frigate_data.get(entry_id))

    return None


async def _resolve_frigate_upstream(
    hass: Any,
    *,
    frigate_resolver: Callable[[Any], Any] | None = None,
) -> tuple[str | None, dict[str, str], bool]:
    """Resolve Frigate URL, JWT auth headers, and TLS verification flag."""
    if frigate_resolver is not None:
        resolved = frigate_resolver(hass)
        if inspect.isawaitable(resolved):
            resolved = await resolved
        if len(resolved) == 3:
            raw_url, raw_headers, raw_verify = resolved
            verify_ssl = bool(raw_verify)
        else:
            raw_url, raw_headers = resolved
            verify_ssl = True
        headers = (
            {str(k): str(v) for k, v in raw_headers.items()}
            if isinstance(raw_headers, Mapping)
            else {}
        )
        return (str(raw_url).strip() if raw_url else None), headers, verify_ssl

    get_default_entry, get_client = _load_frigate_helpers()
    entry: Any = None
    if get_default_entry is not None:
        try:
            entry = get_default_entry(hass)
        except Exception as exc:
            _LOGGER.debug("Frigate default config entry lookup failed: %s", exc)
            entry = None

    if entry is None:
        config_entries = getattr(hass, "config_entries", None)
        async_entries = getattr(config_entries, "async_entries", None)
        if callable(async_entries):
            frigate_entries = async_entries("frigate")
            if frigate_entries:
                entry = frigate_entries[0]

    frigate_url: str | None = None
    verify_ssl = True
    if entry is not None:
        entry_data = getattr(entry, "data", None)
        if isinstance(entry_data, Mapping):
            raw_url = entry_data.get("url")
            if isinstance(raw_url, str) and raw_url.strip():
                frigate_url = raw_url.strip()
            if "validate_ssl" in entry_data:
                verify_ssl = bool(entry_data.get("validate_ssl", True))

    headers: dict[str, str] = {}
    if entry is not None:
        client = _find_frigate_client(hass, entry, get_client)
        if client is not None:
            try:
                raw_headers = client.get_auth_headers()
                if inspect.isawaitable(raw_headers):
                    raw_headers = await raw_headers
                if isinstance(raw_headers, Mapping):
                    headers = {str(k): str(v) for k, v in raw_headers.items()}
            except Exception as exc:
                _LOGGER.debug("Frigate auth header retrieval failed: %s", exc)

    return frigate_url, headers, verify_ssl


async def async_resolve_upstream_connection(
    hass: Any,
    config: Go2RtcCastConfig,
    stream: str,
    *,
    frigate_resolver: Callable[[Any], Any] | None = None,
) -> UpstreamConnection:
    """Resolve upstream WebSocket/snapshot URLs and auth headers for go2rtc or Frigate."""
    validated_stream = validate_stream_name(stream)
    quoted_stream = quote(validated_stream, safe="")

    if config.upstream_type == UPSTREAM_TYPE_FRIGATE:
        frigate_url, frigate_headers, verify_ssl = await _resolve_frigate_upstream(
            hass, frigate_resolver=frigate_resolver
        )
        if config.go2rtc_url:
            base_url = config.go2rtc_url
        elif frigate_url:
            base_url = validate_http_url(frigate_url)
        else:
            raise CastClientError(
                "Frigate URL is not configured and no Frigate config entry was found"
            )

        headers = dict(frigate_headers)
        if not any(key.lower() == "authorization" for key in headers):
            headers.update(_build_basic_auth_headers(config.username, config.password))

        ws_base = _http_to_ws_url(base_url)
        return UpstreamConnection(
            base_url=base_url,
            ws_url=f"{ws_base}/live/mse/api/ws?src={quoted_stream}",
            snapshot_url=f"{base_url}/api/{quoted_stream}/latest.jpg",
            headers=headers,
            verify_ssl=verify_ssl,
        )

    base_url = config.go2rtc_url or validate_http_url(DEFAULT_GO2RTC_URL)
    ws_base = _http_to_ws_url(base_url)
    headers = _build_basic_auth_headers(config.username, config.password)
    return UpstreamConnection(
        base_url=base_url,
        ws_url=f"{ws_base}/api/ws?src={quoted_stream}",
        snapshot_url=f"{base_url}/api/frame.jpeg?src={quoted_stream}",
        headers=headers,
    )


def _resolve_external_base_url(hass: Any, config: Go2RtcCastConfig) -> str:
    """Resolve the external HTTPS/HTTP base URL Chromecasts connect back to."""
    if config.external_url:
        return config.external_url.rstrip("/")

    try:
        from homeassistant.helpers.network import NoURLAvailableError, get_url
    except ImportError:
        ha_config = getattr(hass, "config", None)
        for attr in ("external_url", "internal_url"):
            candidate = getattr(ha_config, attr, None)
            if isinstance(candidate, str) and candidate.strip():
                return validate_http_url(candidate)
        raise CastClientError(
            "Unable to determine external_url; configure external_url in go2rtc_cast"
        ) from None

    try:
        resolved = get_url(hass, allow_internal=False, allow_external=True)
        return validate_http_url(resolved)
    except NoURLAvailableError:
        try:
            fallback = get_url(hass)
            return validate_http_url(fallback)
        except NoURLAvailableError as exc:
            raise CastClientError(
                "Unable to determine Home Assistant URL; configure external_url in go2rtc_cast"
            ) from exc


def _default_get_session(hass: Any) -> Any:
    """Return Home Assistant's shared aiohttp ClientSession."""
    from homeassistant.helpers.aiohttp_client import async_get_clientsession

    return async_get_clientsession(hass)


async def _default_get_camera_image(hass: Any, camera_entity_id: str) -> Any:
    """Fetch a still image from Home Assistant's camera component."""
    from homeassistant.components.camera import async_get_image

    return await async_get_image(hass, camera_entity_id)


def _get_runtime_store(hass: Any) -> tuple[bytes | None, Go2RtcCastConfig | None]:
    """Return the ephemeral signing secret and active runtime config from hass.data."""
    data = getattr(hass, "data", None)
    if not isinstance(data, Mapping):
        return None, None
    store = data.get(DOMAIN)
    if not isinstance(store, Mapping):
        return None, None
    secret = store.get(DATA_SECRET)
    config = store.get(DATA_CONFIG)
    if not isinstance(secret, bytes) or not isinstance(config, Go2RtcCastConfig):
        return None, None
    return secret, config


def _build_preflight_headers(origin: str) -> dict[str, str]:
    """Build CORS and Private Network Access headers for OPTIONS preflight responses."""
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Private-Network": "true",
        "Vary": "Origin",
    }


def _get_header(headers: Mapping[str, str], name: str) -> str | None:
    """Read an HTTP header case-insensitively from aiohttp or plain dict mappings."""
    direct = headers.get(name)
    if direct is not None:
        return direct
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return None


def _make_client_timeout(seconds: float) -> Any:
    """Return an aiohttp.ClientTimeout when aiohttp is available, else raw float."""
    if aiohttp is not None:
        return aiohttp.ClientTimeout(total=seconds)
    return seconds


async def _read_bounded_response(response: Any, max_bytes: int) -> bytes:
    """Read an upstream HTTP response body capped at max_bytes + 1 bytes."""
    content = getattr(response, "content", None)
    read_chunk = getattr(content, "read", None)
    if not callable(read_chunk):
        data = await response.read()
        return bytes(data)

    limit = max_bytes + 1
    buffer = bytearray()
    while len(buffer) < limit:
        chunk = await read_chunk(limit - len(buffer))
        if not chunk:
            break
        buffer.extend(chunk)
    return bytes(buffer)


async def _pump_ws_pair(
    client_ws: Any,
    upstream_ws: Any,
    *,
    idle_timeout: float = WS_IDLE_TIMEOUT_SEC,
) -> None:
    """Bidirectionally forward TEXT and BINARY WebSocket frames until either side closes."""
    close_types = (
        WSMsgType.CLOSE,
        WSMsgType.CLOSING,
        WSMsgType.CLOSED,
        WSMsgType.ERROR,
    )

    async def client_to_upstream() -> None:
        async for msg in client_ws:
            if msg.type == WSMsgType.TEXT:
                await upstream_ws.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await upstream_ws.send_bytes(msg.data)
            elif msg.type in close_types:
                break

    async def upstream_to_client() -> None:
        while True:
            try:
                msg = await asyncio.wait_for(upstream_ws.receive(), timeout=idle_timeout)
            except (TimeoutError, StopAsyncIteration):
                break
            if msg.type == WSMsgType.TEXT:
                await client_ws.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await client_ws.send_bytes(msg.data)
            elif msg.type in close_types:
                break

    tasks = (
        asyncio.create_task(client_to_upstream()),
        asyncio.create_task(upstream_to_client()),
    )
    done: set[asyncio.Task[None]] = set()
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    for task in done:
        if not task.cancelled():
            exc = task.exception()
            if exc is not None:
                _LOGGER.debug(
                    "WebSocket proxy stream ended with %s: %s",
                    type(exc).__name__,
                    exc,
                )


def _get_hass_from_request(request: Any) -> Any:
    """Resolve the Home Assistant instance from an aiohttp request app mapping."""
    app = request.app
    if _HA_KEY_HASS is not None:
        hass = app.get(_HA_KEY_HASS)
        if hass is not None:
            return hass
    return app["hass"]


class _SelfManagedCorsView(HomeAssistantView):
    """HomeAssistantView that manages its own strict CORS and PNA preflights.

    Home Assistant's default HomeAssistantView.register() passes registered
    routes to aiohttp_cors whenever http.cors_allowed_origins is configured (or
    cors_allowed is True). aiohttp_cors registers its own OPTIONS handler on
    the resource, which raises ValueError when the view already defines
    options(). Registering routes directly skips aiohttp_cors so these views
    exclusively enforce go2rtc_cast's allowlist and Private Network Access
    headers.
    """

    def register(self, hass: Any, app: Any, router: Any) -> None:
        """Register HTTP routes with HA's handler wrapper without aiohttp_cors."""
        _ = app
        if not self.url:
            raise ValueError("No url set for view")
        urls = [self.url, *getattr(self, "extra_urls", ())]
        for method in ("get", "post", "delete", "put", "patch", "head", "options"):
            handler = getattr(self, method, None)
            if handler is None:
                continue
            wrapped = (
                _ha_request_handler_factory(hass, self, handler)
                if callable(_ha_request_handler_factory)
                else handler
            )
            for url in urls:
                router.add_route(method, url, wrapped)


class Go2RtcCastWsView(_SelfManagedCorsView):
    """Token-authenticated WebSocket proxy from Cast receiver to go2rtc or Frigate."""

    url = WS_VIEW_URL
    name = WS_VIEW_NAME
    requires_auth = False
    cors_allowed = False

    def __init__(
        self,
        *,
        web_module: Any = None,
        session_getter: Callable[[Any], Any] | None = None,
        frigate_resolver: Callable[[Any], Any] | None = None,
        idle_timeout: float = WS_IDLE_TIMEOUT_SEC,
    ) -> None:
        self._web = web_module if web_module is not None else aiohttp_web
        self._session_getter = (
            session_getter if session_getter is not None else _default_get_session
        )
        self._frigate_resolver = frigate_resolver
        self._idle_timeout = idle_timeout

    async def options(self, request: Any, token: str) -> Any:
        """Handle CORS and Private Network Access preflight requests."""
        _ = token
        hass = _get_hass_from_request(request)
        _, config = _get_runtime_store(hass)
        if config is None:
            return self._web.Response(status=503, text="go2rtc Cast not configured")

        raw_origin = _get_header(request.headers, "Origin")
        if not is_origin_allowed(
            raw_origin, config.allowed_origins, allow_missing=False
        ):
            return self._web.Response(status=403, text="Origin not allowed")

        matched_origin = normalize_origin(raw_origin)
        if matched_origin is None:
            return self._web.Response(status=403, text="Origin not allowed")

        return self._web.Response(
            status=204, headers=_build_preflight_headers(matched_origin)
        )

    async def get(self, request: Any, token: str) -> Any:
        """Authenticate token and origin, then bridge WebSocket frames to upstream."""
        hass = _get_hass_from_request(request)
        secret, config = _get_runtime_store(hass)
        if secret is None or config is None:
            return self._web.Response(status=503, text="go2rtc Cast not configured")

        raw_origin = _get_header(request.headers, "Origin")
        if not is_origin_allowed(
            raw_origin, config.allowed_origins, allow_missing=False
        ):
            return self._web.Response(status=403, text="Origin not allowed")

        matched_origin = normalize_origin(raw_origin)
        if matched_origin is None:
            return self._web.Response(status=403, text="Origin not allowed")

        try:
            payload = verify_token(secret, token, expected_kind=TOKEN_KIND_WS)
        except TokenError:
            return self._web.Response(status=401, text="Invalid or expired token")

        response_headers = {
            "Access-Control-Allow-Origin": matched_origin,
            "Access-Control-Allow-Private-Network": "true",
            "Vary": "Origin",
        }

        client_ws = self._web.WebSocketResponse(
            heartbeat=WS_HEARTBEAT_SEC,
            max_msg_size=MAX_WS_MESSAGE_BYTES,
        )
        can_prepare = getattr(client_ws, "can_prepare", None)
        if callable(can_prepare):
            prepare_status = can_prepare(request)
            if not getattr(prepare_status, "ok", False):
                return self._web.Response(
                    status=400,
                    text="WebSocket upgrade required",
                    headers=response_headers,
                )

        for header_name, header_value in response_headers.items():
            client_ws.headers[header_name] = header_value

        try:
            upstream = await async_resolve_upstream_connection(
                hass,
                config,
                payload.stream,
                frigate_resolver=self._frigate_resolver,
            )
        except (CastClientError, TokenError) as exc:
            _LOGGER.warning("Upstream resolution failed for stream %s: %s", payload.stream, exc)
            return self._web.Response(
                status=502,
                text="Upstream stream unavailable",
                headers=response_headers,
            )

        session = self._session_getter(hass)
        ws_kwargs: dict[str, Any] = {
            "headers": upstream.headers or None,
            "heartbeat": WS_HEARTBEAT_SEC,
            "max_msg_size": MAX_WS_MESSAGE_BYTES,
        }
        if not upstream.verify_ssl:
            ws_kwargs["ssl"] = False
        try:
            upstream_ws = await asyncio.wait_for(
                session.ws_connect(upstream.ws_url, **ws_kwargs),
                timeout=WS_UPSTREAM_TIMEOUT_SEC,
            )
        except Exception as exc:
            _LOGGER.warning(
                "Failed to connect upstream WebSocket for stream %s: %s",
                payload.stream,
                exc,
            )
            return self._web.Response(
                status=502,
                text="Failed to connect upstream WebSocket",
                headers=response_headers,
            )

        try:
            await client_ws.prepare(request)
            await _pump_ws_pair(
                client_ws,
                upstream_ws,
                idle_timeout=self._idle_timeout,
            )
        finally:
            try:
                if not getattr(upstream_ws, "closed", False):
                    await upstream_ws.close()
            except Exception as exc:
                _LOGGER.debug("Ignoring upstream WebSocket close error: %s", exc)
            try:
                if not getattr(client_ws, "closed", False):
                    await client_ws.close()
            except Exception as exc:
                _LOGGER.debug("Ignoring client WebSocket close error: %s", exc)

        return client_ws


class Go2RtcCastSnapshotView(_SelfManagedCorsView):
    """Token-authenticated JPEG snapshot proxy backed by HA camera or go2rtc/Frigate."""

    url = SNAPSHOT_VIEW_URL
    name = SNAPSHOT_VIEW_NAME
    requires_auth = False
    cors_allowed = False

    def __init__(
        self,
        *,
        web_module: Any = None,
        session_getter: Callable[[Any], Any] | None = None,
        camera_image_getter: Callable[[Any, str], Any] | None = None,
        frigate_resolver: Callable[[Any], Any] | None = None,
    ) -> None:
        self._web = web_module if web_module is not None else aiohttp_web
        self._session_getter = (
            session_getter if session_getter is not None else _default_get_session
        )
        self._camera_image_getter = (
            camera_image_getter
            if camera_image_getter is not None
            else _default_get_camera_image
        )
        self._frigate_resolver = frigate_resolver

    async def options(self, request: Any, token: str) -> Any:
        """Handle CORS and Private Network Access preflight requests."""
        _ = token
        hass = _get_hass_from_request(request)
        _, config = _get_runtime_store(hass)
        if config is None:
            return self._web.Response(status=503, text="go2rtc Cast not configured")

        raw_origin = _get_header(request.headers, "Origin")
        if not is_origin_allowed(
            raw_origin, config.allowed_origins, allow_missing=False
        ):
            return self._web.Response(status=403, text="Origin not allowed")

        matched_origin = normalize_origin(raw_origin)
        if matched_origin is None:
            return self._web.Response(status=403, text="Origin not allowed")

        return self._web.Response(
            status=204, headers=_build_preflight_headers(matched_origin)
        )

    async def get(self, request: Any, token: str) -> Any:
        """Authenticate token and optional origin, then return a fresh JPEG snapshot."""
        hass = _get_hass_from_request(request)
        secret, config = _get_runtime_store(hass)
        if secret is None or config is None:
            return self._web.Response(status=503, text="go2rtc Cast not configured")

        raw_origin = _get_header(request.headers, "Origin")
        matched_origin: str | None = None
        if raw_origin is not None and raw_origin.strip():
            if not is_origin_allowed(
                raw_origin, config.allowed_origins, allow_missing=False
            ):
                return self._web.Response(status=403, text="Origin not allowed")
            matched_origin = normalize_origin(raw_origin)
            if matched_origin is None:
                return self._web.Response(status=403, text="Origin not allowed")

        try:
            payload = verify_token(secret, token, expected_kind=TOKEN_KIND_SNAPSHOT)
        except TokenError:
            return self._web.Response(status=401, text="Invalid or expired token")

        headers: dict[str, str] = {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Private-Network": "true",
            "X-Content-Type-Options": "nosniff",
        }
        if matched_origin is not None:
            headers["Access-Control-Allow-Origin"] = matched_origin
            headers["Vary"] = "Origin"

        content_type = "image/jpeg"
        image_bytes: bytes

        if payload.camera is not None:
            try:
                image = await self._camera_image_getter(hass, payload.camera)
                raw_content = getattr(image, "content", None)
                if not isinstance(raw_content, (bytes, bytearray)):
                    raise CastClientError("Camera returned non-bytes image content")
                image_bytes = bytes(raw_content)
                raw_ct = getattr(image, "content_type", None)
                if isinstance(raw_ct, str) and raw_ct.startswith("image/"):
                    content_type = raw_ct
            except Exception as exc:
                _LOGGER.warning(
                    "Failed to fetch snapshot from camera %s: %s",
                    payload.camera,
                    exc,
                )
                return self._web.Response(
                    status=502, text="Failed to fetch camera snapshot", headers=headers
                )
        else:
            try:
                upstream = await async_resolve_upstream_connection(
                    hass,
                    config,
                    payload.stream,
                    frigate_resolver=self._frigate_resolver,
                )
            except (CastClientError, TokenError) as exc:
                _LOGGER.warning(
                    "Upstream resolution failed for snapshot %s: %s",
                    payload.stream,
                    exc,
                )
                return self._web.Response(
                    status=502, text="Upstream snapshot unavailable", headers=headers
                )

            session = self._session_getter(hass)
            get_kwargs: dict[str, Any] = {
                "headers": upstream.headers or None,
                "timeout": _make_client_timeout(SNAPSHOT_TIMEOUT_SEC),
            }
            if not upstream.verify_ssl:
                get_kwargs["ssl"] = False
            try:
                async with session.get(upstream.snapshot_url, **get_kwargs) as response:
                    if response.status != 200:
                        return self._web.Response(
                            status=502,
                            text="Upstream snapshot error",
                            headers=headers,
                        )
                    image_bytes = await _read_bounded_response(
                        response, MAX_SNAPSHOT_BYTES
                    )
            except Exception as exc:
                _LOGGER.warning(
                    "Failed to fetch upstream snapshot for stream %s: %s",
                    payload.stream,
                    exc,
                )
                return self._web.Response(
                    status=502, text="Upstream snapshot fetch failed", headers=headers
                )

        if not image_bytes or len(image_bytes) > MAX_SNAPSHOT_BYTES:
            return self._web.Response(
                status=502, text="Invalid snapshot payload size", headers=headers
            )

        return self._web.Response(
            body=image_bytes,
            status=200,
            content_type=content_type,
            headers=headers,
        )


def _normalize_entity_ids(raw: Any) -> list[str]:
    """Normalize a single or multi-target media_player entity_id input."""
    if isinstance(raw, str):
        candidates = [part.strip() for part in raw.split(",") if part.strip()]
    elif isinstance(raw, (list, tuple, set)):
        candidates = [str(item).strip() for item in raw if str(item).strip()]
    else:
        raise CastClientError("entity_id must be a media_player entity or list of entities")

    result: list[str] = []
    for entity_id in candidates:
        if not entity_id.startswith("media_player."):
            raise CastClientError(f"Invalid media_player entity_id: {entity_id!r}")
        if entity_id not in result:
            result.append(entity_id)

    if not result:
        raise CastClientError("At least one media_player entity_id is required")

    return result


async def _async_check_camera_permission(
    hass: Any, call: Any, camera_entity_id: str
) -> None:
    """Enforce Home Assistant entity read permissions when a user supplies a camera."""
    context = getattr(call, "context", None)
    user_id = getattr(context, "user_id", None)
    if not user_id:
        return

    auth = getattr(hass, "auth", None)
    async_get_user = getattr(auth, "async_get_user", None)
    if not callable(async_get_user):
        raise Unauthorized(
            context=context,
            user_id=user_id,
            entity_id=camera_entity_id,
            permission=POLICY_READ,
        )

    user = await async_get_user(user_id)
    if user is None or not user.permissions.check_entity(camera_entity_id, POLICY_READ):
        raise Unauthorized(
            context=context,
            user_id=user_id,
            entity_id=camera_entity_id,
            permission=POLICY_READ,
        )


def _clamp_auto_close_sec(raw: Any) -> int:
    """Validate and clamp auto_close_sec to 0..3600 seconds."""
    if raw is None:
        return DEFAULT_AUTO_CLOSE_SEC
    if isinstance(raw, bool):
        raise CastClientError("auto_close_sec must be an integer")
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise CastClientError("auto_close_sec must be an integer") from exc
    return max(0, min(MAX_TOKEN_TTL, value))


def _resolve_service_app_id(
    data: Mapping[str, Any], config: Go2RtcCastConfig
) -> str:
    """Resolve the Cast Receiver App ID for a service call, failing closed if empty."""
    if ATTR_APP_ID in data and data[ATTR_APP_ID] is not None:
        raw_override = str(data[ATTR_APP_ID]).strip()
        if not raw_override:
            raise HomeAssistantError("Cast Receiver App ID override must not be empty")
        try:
            return validate_app_id(raw_override)
        except TokenError as exc:
            raise HomeAssistantError(str(exc)) from exc

    if config.app_id:
        return config.app_id

    raise HomeAssistantError(
        "No Cast Receiver App ID configured; set app_id in integration config or service call"
    )


async def _handle_cast_service(hass: Any, call: Any) -> dict[str, Any]:
    """Handle go2rtc_cast.cast service calls across one or more Cast media_players."""
    secret, config = _get_runtime_store(hass)
    if secret is None or config is None:
        raise HomeAssistantError("go2rtc Cast integration is not configured")

    data = call.data if isinstance(call.data, Mapping) else {}
    entity_ids = _normalize_entity_ids(data.get(ATTR_ENTITY_ID))

    try:
        stream = validate_stream_name(data.get(ATTR_STREAM))
        camera = validate_camera_entity_id(data.get(ATTR_CAMERA))
    except TokenError as exc:
        raise HomeAssistantError(str(exc)) from exc

    if camera is not None:
        await _async_check_camera_permission(hass, call, camera)

    target_app_id = _resolve_service_app_id(data, config)

    try:
        external_base_url = _resolve_external_base_url(hass, config)
    except TokenError as exc:
        raise HomeAssistantError(str(exc)) from exc
    ws_base_url = _http_to_ws_url(external_base_url)

    raw_title = data.get(ATTR_TITLE)
    if raw_title is None:
        camera_state = hass.states.get(camera) if camera is not None else None
        friendly = (
            camera_state.attributes.get("friendly_name")
            if camera_state is not None
            else None
        )
        title = str(friendly) if friendly else stream
    else:
        title = str(raw_title)

    subtitle = str(data.get(ATTR_SUBTITLE, "") or "")
    modes = list(parse_modes(data.get(ATTR_MODES), default=config.default_modes))
    media = str(data.get(ATTR_MEDIA, DEFAULT_MEDIA) or DEFAULT_MEDIA)
    muted = bool(data.get(ATTR_MUTED, DEFAULT_MUTED))
    auto_close_sec = _clamp_auto_close_sec(data.get(ATTR_AUTO_CLOSE_SEC))
    show_stats = bool(data.get(ATTR_SHOW_STATS, DEFAULT_SHOW_STATS))
    only_if_idle = bool(data.get(ATTR_ONLY_IF_IDLE, DEFAULT_ONLY_IF_IDLE))

    raw_ring_id = data.get(ATTR_RING_ID)
    ring_id = (
        str(raw_ring_id).strip()
        if raw_ring_id is not None and str(raw_ring_id).strip()
        else f"ring-{secrets.token_hex(6)}"
    )

    async def _cast_target(entity_id: str) -> tuple[str, bool]:
        state_obj = hass.states.get(entity_id)
        state = state_obj.state if state_obj is not None else None
        attrs = state_obj.attributes if state_obj is not None else {}
        current_app_id = attrs.get("app_id") if isinstance(attrs, Mapping) else None
        media_content_id = (
            attrs.get("media_content_id") if isinstance(attrs, Mapping) else None
        )

        if only_if_idle and not is_cast_available_for_preview(
            state, current_app_id, media_content_id, target_app_id
        ):
            return entity_id, False

        try:
            chromecast = resolve_chromecast(hass, entity_id)
        except CastClientError as exc:
            _LOGGER.warning("Skipping %s: %s", entity_id, exc)
            return entity_id, False

        ws_token = mint_token(
            secret,
            stream=stream,
            kind=TOKEN_KIND_WS,
            ttl_seconds=config.token_ttl,
        )
        snapshot_token = mint_token(
            secret,
            stream=stream,
            kind=TOKEN_KIND_SNAPSHOT,
            ttl_seconds=config.token_ttl,
            camera=camera,
        )

        payload: dict[str, Any] = {
            "type": MSG_TYPE_PLAY,
            "wsUrl": f"{ws_base_url}{WS_PATH_PREFIX}/{ws_token}",
            "snapshotUrl": f"{external_base_url}{SNAPSHOT_PATH_PREFIX}/{snapshot_token}",
            "title": title,
            "subtitle": subtitle,
            "modes": modes,
            "media": media,
            "muted": muted,
            "autoCloseSec": auto_close_sec,
            "showStats": show_stats,
            "ringId": ring_id,
        }

        try:
            await async_send_play_command(hass, chromecast, target_app_id, payload)
        except CastClientError as exc:
            _LOGGER.warning("Failed to cast stream %s to %s: %s", stream, entity_id, exc)
            return entity_id, False

        return entity_id, True

    outcomes = await asyncio.gather(*(_cast_target(eid) for eid in entity_ids))
    launched = [entity_id for entity_id, ok in outcomes if ok]
    skipped = [entity_id for entity_id, ok in outcomes if not ok]

    return {
        "launched": launched,
        "skipped": skipped,
        "ring_id": ring_id,
    }


async def _handle_stop_service(hass: Any, call: Any) -> dict[str, Any]:
    """Handle go2rtc_cast.stop service calls across one or more Cast media_players."""
    _, config = _get_runtime_store(hass)
    if config is None:
        raise HomeAssistantError("go2rtc Cast integration is not configured")

    data = call.data if isinstance(call.data, Mapping) else {}
    entity_ids = _normalize_entity_ids(data.get(ATTR_ENTITY_ID))
    target_app_id = _resolve_service_app_id(data, config)

    close_receiver = bool(data.get(ATTR_CLOSE_RECEIVER, DEFAULT_CLOSE_RECEIVER))

    async def _stop_target(entity_id: str) -> tuple[str, bool]:
        try:
            chromecast = resolve_chromecast(hass, entity_id)
            did_stop = await async_send_stop_command(
                hass, chromecast, target_app_id, close_receiver=close_receiver
            )
        except CastClientError as exc:
            _LOGGER.warning("Failed to stop %s: %s", entity_id, exc)
            return entity_id, False
        return entity_id, did_stop

    outcomes = await asyncio.gather(*(_stop_target(eid) for eid in entity_ids))
    stopped = [entity_id for entity_id, ok in outcomes if ok]
    skipped = [entity_id for entity_id, ok in outcomes if not ok]

    return {
        "stopped": stopped,
        "skipped": skipped,
    }


def _ensure_domain_store(hass: Any) -> dict[str, Any]:
    """Initialize hass.data[DOMAIN] with an ephemeral 32-byte boot signing secret."""
    store: dict[str, Any] = hass.data.setdefault(DOMAIN, {})
    if DATA_SECRET not in store:
        store[DATA_SECRET] = secrets.token_bytes(SIGNING_SECRET_BYTES)
    return store


def _register_http_views(hass: Any, store: dict[str, Any]) -> None:
    """Register proxy HTTP views once per Home Assistant lifecycle."""
    if store.get(DATA_VIEWS_REGISTERED):
        return
    hass.http.register_view(Go2RtcCastWsView())
    hass.http.register_view(Go2RtcCastSnapshotView())
    store[DATA_VIEWS_REGISTERED] = True


def _register_services(hass: Any, store: dict[str, Any]) -> None:
    """Register go2rtc_cast.cast and go2rtc_cast.stop services."""
    if store.get(DATA_SERVICES_REGISTERED):
        return

    async def async_cast_service(call: Any) -> dict[str, Any]:
        return await _handle_cast_service(hass, call)

    async def async_stop_service(call: Any) -> dict[str, Any]:
        return await _handle_stop_service(hass, call)

    hass.services.async_register(
        DOMAIN,
        SERVICE_CAST,
        async_cast_service,
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_STOP,
        async_stop_service,
        supports_response=SupportsResponse.OPTIONAL,
    )
    store[DATA_SERVICES_REGISTERED] = True


async def async_setup(hass: Any, config: Mapping[str, Any]) -> bool:
    """Set up go2rtc Cast from YAML configuration when present."""
    store = _ensure_domain_store(hass)
    if DOMAIN not in config:
        return True

    yaml_raw = config[DOMAIN]
    if not isinstance(yaml_raw, Mapping):
        _LOGGER.error("Invalid YAML configuration for %s", DOMAIN)
        return False

    try:
        yaml_config = build_runtime_config(yaml_raw)
    except TokenError as exc:
        _LOGGER.error("Invalid YAML configuration for %s: %s", DOMAIN, exc)
        return False

    store[DATA_YAML_CONFIG] = yaml_config
    if store.get(DATA_ENTRY_CONFIG) is None:
        store[DATA_CONFIG] = yaml_config

    _register_http_views(hass, store)
    _register_services(hass, store)
    return True


async def async_setup_entry(hass: Any, entry: Any) -> bool:
    """Set up go2rtc Cast from a UI config entry."""
    store = _ensure_domain_store(hass)
    merged: dict[str, Any] = {}
    if isinstance(getattr(entry, "data", None), Mapping):
        merged.update(entry.data)
    if isinstance(getattr(entry, "options", None), Mapping):
        merged.update(entry.options)

    runtime_config = build_runtime_config(merged)
    store[DATA_ENTRY_CONFIG] = runtime_config
    store[DATA_CONFIG] = runtime_config

    _register_http_views(hass, store)
    _register_services(hass, store)

    add_update_listener = getattr(entry, "add_update_listener", None)
    async_on_unload = getattr(entry, "async_on_unload", None)
    if callable(add_update_listener) and callable(async_on_unload):
        async_on_unload(add_update_listener(async_reload_entry))

    return True


async def async_reload_entry(hass: Any, entry: Any) -> None:
    """Reload a config entry when options are updated."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: Any, entry: Any) -> bool:
    """Unload a go2rtc Cast config entry, restoring YAML fallback if configured."""
    _ = entry
    store = hass.data.get(DOMAIN)
    if not isinstance(store, dict):
        return True

    store[DATA_ENTRY_CONFIG] = None
    yaml_config = store.get(DATA_YAML_CONFIG)
    if isinstance(yaml_config, Go2RtcCastConfig):
        store[DATA_CONFIG] = yaml_config
        return True

    store[DATA_CONFIG] = None
    if store.get(DATA_SERVICES_REGISTERED):
        hass.services.async_remove(DOMAIN, SERVICE_CAST)
        hass.services.async_remove(DOMAIN, SERVICE_STOP)
        store[DATA_SERVICES_REGISTERED] = False

    return True
