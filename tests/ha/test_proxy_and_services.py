"""Unit tests for HTTP/WS proxy views, upstream auth, services, and config flow."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
import sys
import types
from typing import Any
import unittest
from urllib.parse import urlparse

from custom_components.go2rtc_cast import (
    Go2RtcCastSnapshotView,
    Go2RtcCastWsView,
    HomeAssistantError,
    Unauthorized,
    WSMsgType,
    _pump_ws_pair,
    async_resolve_upstream_connection,
    async_setup,
    async_setup_entry,
    async_unload_entry,
    build_runtime_config,
)
from custom_components.go2rtc_cast.cast_client import CastClientError
from custom_components.go2rtc_cast.config_flow import (
    Go2RtcCastConfigFlow,
    Go2RtcCastOptionsFlow,
    _build_voluptuous_schema,
    validate_config_input,
)
from custom_components.go2rtc_cast.const import (
    BACKDROP_APP_ID,
    CAST_NAMESPACE,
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
    DATA_SECRET,
    DEFAULT_APP_ID,
    DEFAULT_MUTED,
    DOMAIN,
    MAX_SNAPSHOT_BYTES,
    SERVICE_CAST,
    SERVICE_STOP,
    TOKEN_KIND_SNAPSHOT,
    TOKEN_KIND_WS,
    UPSTREAM_TYPE_FRIGATE,
    UPSTREAM_TYPE_GO2RTC,
)
from custom_components.go2rtc_cast.token import mint_token, verify_token

APP_ID = "A1B2C3D4"
ALLOWED_ORIGIN = "https://go2rtc-cast.tinkernorth.com"
EXTERNAL_URL = "https://ha.example.com"
GO2RTC_URL = "http://192.0.2.10:1984"
FRIGATE_URL = "https://frigate.example.com"


@dataclass
class _FakeWSMessage:
    type: WSMsgType
    data: Any = None


class _FakeResponse:
    def __init__(
        self,
        *,
        status: int = 200,
        text: str | None = None,
        body: bytes | None = None,
        content_type: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.status = status
        self.text = text
        self.body = body
        self.content_type = content_type
        self.headers = dict(headers) if headers else {}


class _FakeServerWebSocket:
    """Fake aiohttp.web.WebSocketResponse supporting async iteration and sends."""

    def __init__(
        self,
        incoming: list[_FakeWSMessage] | None = None,
        *,
        heartbeat: float = 20.0,
        max_msg_size: int = 0,
        can_prepare_ok: bool = True,
        close_error: Exception | None = None,
    ) -> None:
        self.heartbeat = heartbeat
        self.max_msg_size = max_msg_size
        self.headers: dict[str, str] = {}
        self.prepared = False
        self.closed = False
        self.sent_text: list[str] = []
        self.sent_bytes: list[bytes] = []
        self._can_prepare_ok = can_prepare_ok
        self._close_error = close_error
        self._queue: asyncio.Queue[_FakeWSMessage] = asyncio.Queue()
        for msg in incoming or []:
            self._queue.put_nowait(msg)

    def can_prepare(self, request: Any) -> Any:
        _ = request
        return types.SimpleNamespace(ok=self._can_prepare_ok)

    async def prepare(self, request: Any) -> None:
        _ = request
        self.prepared = True

    async def send_str(self, data: str) -> None:
        self.sent_text.append(data)

    async def send_bytes(self, data: bytes) -> None:
        self.sent_bytes.append(data)

    async def close(self) -> None:
        if self._close_error is not None:
            raise self._close_error
        self.closed = True

    def __aiter__(self) -> _FakeServerWebSocket:
        return self

    async def __anext__(self) -> _FakeWSMessage:
        msg = await self._queue.get()
        if msg.type == WSMsgType.CLOSED:
            raise StopAsyncIteration
        return msg


class _FakeUpstreamWebSocket:
    """Fake aiohttp.ClientWebSocketResponse supporting receive() and sends."""

    def __init__(
        self,
        incoming: list[_FakeWSMessage] | None = None,
        *,
        hang_forever: bool = False,
        close_error: Exception | None = None,
    ) -> None:
        self.closed = False
        self.sent_text: list[str] = []
        self.sent_bytes: list[bytes] = []
        self._hang_forever = hang_forever
        self._close_error = close_error
        self._queue: asyncio.Queue[_FakeWSMessage] = asyncio.Queue()
        for msg in incoming or []:
            self._queue.put_nowait(msg)

    async def receive(self) -> _FakeWSMessage:
        if self._hang_forever:
            await asyncio.Future()
        return await self._queue.get()

    async def send_str(self, data: str) -> None:
        self.sent_text.append(data)

    async def send_bytes(self, data: bytes) -> None:
        self.sent_bytes.append(data)

    async def close(self) -> None:
        if self._close_error is not None:
            raise self._close_error
        self.closed = True


class _FakeWebModule:
    def __init__(self, next_server_ws: _FakeServerWebSocket | None = None) -> None:
        self._next_server_ws = next_server_ws
        self.created_ws: list[_FakeServerWebSocket] = []

    def Response(self, **kwargs: Any) -> _FakeResponse:
        return _FakeResponse(**kwargs)

    def WebSocketResponse(self, **kwargs: Any) -> _FakeServerWebSocket:
        ws = (
            self._next_server_ws
            if self._next_server_ws is not None
            else _FakeServerWebSocket(**kwargs)
        )
        self.created_ws.append(ws)
        return ws


class _FakeStreamReader:
    """Fake aiohttp.StreamReader returning bounded chunks and tracking reads."""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.read_calls: list[int] = []
        self.total_bytes_emitted = 0

    async def read(self, n: int = -1) -> bytes:
        self.read_calls.append(n)
        if not self._chunks:
            return b""
        head = self._chunks[0]
        if n > 0 and len(head) > n:
            piece = head[:n]
            self._chunks[0] = head[n:]
        else:
            piece = self._chunks.pop(0)
        self.total_bytes_emitted += len(piece)
        return piece


class _FakeHttpGetResponse:
    def __init__(
        self,
        status: int,
        payload: bytes,
        *,
        chunks: list[bytes] | None = None,
    ) -> None:
        self.status = status
        self._payload = payload
        self.content = (
            _FakeStreamReader(chunks) if chunks is not None else None
        )

    async def __aenter__(self) -> _FakeHttpGetResponse:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        _ = (exc_type, exc, tb)

    async def read(self) -> bytes:
        return self._payload


class _FakeClientSession:
    def __init__(
        self,
        *,
        upstream_ws: _FakeUpstreamWebSocket | None = None,
        ws_error: Exception | None = None,
        get_status: int = 200,
        get_payload: bytes = b"\xff\xd8\xff\xd9",
        get_chunks: list[bytes] | None = None,
        get_error: Exception | None = None,
    ) -> None:
        self._upstream_ws = upstream_ws
        self._ws_error = ws_error
        self._get_status = get_status
        self._get_payload = get_payload
        self._get_chunks = get_chunks
        self._get_error = get_error
        self.ws_calls: list[dict[str, Any]] = []
        self.get_calls: list[dict[str, Any]] = []
        self.last_response: _FakeHttpGetResponse | None = None

    async def ws_connect(self, url: str, **kwargs: Any) -> _FakeUpstreamWebSocket:
        self.ws_calls.append({"url": url, **kwargs})
        if self._ws_error is not None:
            raise self._ws_error
        assert self._upstream_ws is not None
        return self._upstream_ws

    def get(self, url: str, **kwargs: Any) -> _FakeHttpGetResponse:
        self.get_calls.append({"url": url, **kwargs})
        if self._get_error is not None:
            raise self._get_error
        resp = _FakeHttpGetResponse(
            self._get_status, self._get_payload, chunks=self._get_chunks
        )
        self.last_response = resp
        return resp


class _FakeRequest:
    def __init__(self, hass: Any, headers: dict[str, str] | None = None) -> None:
        self.app = {"hass": hass}
        self.headers = dict(headers) if headers else {}


class _FakeState:
    def __init__(self, state: str, attributes: dict[str, Any] | None = None) -> None:
        self.state = state
        self.attributes = dict(attributes) if attributes else {}


class _FakeStates:
    def __init__(self, initial: dict[str, _FakeState] | None = None) -> None:
        self._states = dict(initial) if initial else {}

    def get(self, entity_id: str) -> _FakeState | None:
        return self._states.get(entity_id)


class _FakeServices:
    def __init__(self) -> None:
        self.handlers: dict[tuple[str, str], Any] = {}
        self.supports_response: dict[tuple[str, str], Any] = {}

    def async_register(
        self,
        domain: str,
        service: str,
        handler: Any,
        *,
        supports_response: Any = None,
    ) -> None:
        self.handlers[(domain, service)] = handler
        self.supports_response[(domain, service)] = supports_response

    def async_remove(self, domain: str, service: str) -> None:
        self.handlers.pop((domain, service), None)
        self.supports_response.pop((domain, service), None)


class _FakeHttp:
    def __init__(self) -> None:
        self.views: list[Any] = []

    def register_view(self, view: Any) -> None:
        self.views.append(view)


class _FakePermissions:
    def __init__(self, allowed_entities: set[str]) -> None:
        self._allowed = allowed_entities

    def check_entity(self, entity_id: str, policy: str) -> bool:
        return policy == "read" and entity_id in self._allowed


class _FakeUser:
    def __init__(self, allowed_entities: set[str]) -> None:
        self.permissions = _FakePermissions(allowed_entities)


class _FakeAuth:
    def __init__(self, users: dict[str, _FakeUser]) -> None:
        self._users = users

    async def async_get_user(self, user_id: str) -> _FakeUser | None:
        return self._users.get(user_id)


class _FakeConfigEntries:
    def __init__(self, entries: dict[str, list[Any]] | None = None) -> None:
        self._entries = entries or {}
        self.reloaded: list[str] = []

    def async_entries(self, domain: str) -> list[Any]:
        return list(self._entries.get(domain, []))

    async def async_reload(self, entry_id: str) -> None:
        self.reloaded.append(entry_id)


class _FakeSocketClient:
    def __init__(self) -> None:
        self._handlers: dict[str, Any] = {}
        self.app_namespaces = [CAST_NAMESPACE]
        self.sent_messages: list[tuple[str, dict[str, Any]]] = []

    def send_app_message(self, namespace: str, data: dict[str, Any]) -> None:
        self.sent_messages.append((namespace, data))


class _FakeChromecast:
    def __init__(self, *, app_id: str | None = None) -> None:
        self.app_id = app_id
        self.socket_client = _FakeSocketClient()
        self.started_apps: list[str] = []
        self.quit_calls = 0

    def register_handler(self, controller: Any) -> None:
        self.socket_client._handlers[controller.namespace] = controller
        controller.registered(self.socket_client)

    def start_app(self, app_id: str) -> None:
        self.started_apps.append(app_id)
        self.app_id = app_id

    def quit_app(self) -> None:
        self.quit_calls += 1
        self.app_id = None


class _FakeCastEntity:
    def __init__(self, chromecast: _FakeChromecast | None) -> None:
        self._cc = chromecast

    def _get_chromecast(self) -> _FakeChromecast | None:
        return self._cc


class _FakeEntityComponent:
    def __init__(self, entities: dict[str, Any]) -> None:
        self._entities = entities

    def get_entity(self, entity_id: str) -> Any | None:
        return self._entities.get(entity_id)


class _FakeConfigEntry:
    def __init__(
        self,
        *,
        entry_id: str = "entry-1",
        data: dict[str, Any] | None = None,
        options: dict[str, Any] | None = None,
    ) -> None:
        self.entry_id = entry_id
        self.data = dict(data) if data else {}
        self.options = dict(options) if options else {}
        self.update_listeners: list[Any] = []
        self.unload_callbacks: list[Any] = []

    def add_update_listener(self, listener: Any) -> Any:
        self.update_listeners.append(listener)
        return listener

    def async_on_unload(self, cb: Any) -> None:
        self.unload_callbacks.append(cb)


@dataclass
class _FakeServiceCall:
    data: dict[str, Any]
    context: Any = None


class _FakeHass:
    def __init__(
        self,
        *,
        states: dict[str, _FakeState] | None = None,
        entities: dict[str, Any] | None = None,
        users: dict[str, _FakeUser] | None = None,
        external_url: str | None = EXTERNAL_URL,
        config_entries: dict[str, list[Any]] | None = None,
    ) -> None:
        self.data: dict[str, Any] = {}
        if entities is not None:
            self.data["entity_components"] = {
                "media_player": _FakeEntityComponent(entities)
            }
        self.states = _FakeStates(states)
        self.services = _FakeServices()
        self.http = _FakeHttp()
        self.auth = _FakeAuth(users or {})
        self.config = types.SimpleNamespace(
            external_url=external_url, internal_url="http://192.0.2.5:8123"
        )
        self.config_entries = _FakeConfigEntries(config_entries)

    async def async_add_executor_job(self, func: Any, *args: Any) -> Any:
        return func(*args)


class TestUpstreamResolution(unittest.IsolatedAsyncioTestCase):
    """Tests for go2rtc and Frigate upstream URL and auth header resolution."""

    async def test_go2rtc_mode_with_and_without_basic_auth(self) -> None:
        hass = _FakeHass()
        cfg = build_runtime_config({CONF_GO2RTC_URL: GO2RTC_URL})
        conn = await async_resolve_upstream_connection(hass, cfg, "front_door")
        self.assertEqual(conn.ws_url, "ws://192.0.2.10:1984/api/ws?src=front_door")
        self.assertEqual(
            conn.snapshot_url, "http://192.0.2.10:1984/api/frame.jpeg?src=front_door"
        )
        self.assertEqual(conn.headers, {})

        auth_cfg = build_runtime_config(
            {
                CONF_GO2RTC_URL: "https://go2rtc.example.com:8443/",
                CONF_USERNAME: "viewer",
                CONF_PASSWORD: "secret-value",
            }
        )
        auth_conn = await async_resolve_upstream_connection(hass, auth_cfg, "driveway")
        self.assertEqual(
            auth_conn.ws_url,
            "wss://go2rtc.example.com:8443/api/ws?src=driveway",
        )
        expected_b64 = base64.b64encode(b"viewer:secret-value").decode("ascii")
        self.assertEqual(
            auth_conn.headers, {"Authorization": f"Basic {expected_b64}"}
        )
        # Ensure secrets are hidden from repr()
        self.assertNotIn("secret-value", repr(auth_cfg))
        self.assertNotIn(expected_b64, repr(auth_conn))

    async def test_frigate_mode_discovers_url_and_jwt_headers_from_frigate_module(
        self,
    ) -> None:
        frigate_entry = _FakeConfigEntry(
            entry_id="frigate-1", data={"url": FRIGATE_URL}
        )
        hass = _FakeHass()

        class _FakeFrigateClient:
            def get_auth_headers(self) -> dict[str, str]:
                return {"Authorization": "Bearer token-frigate-jwt-sync"}

        fake_frigate_mod = types.ModuleType("custom_components.frigate")
        setattr(fake_frigate_mod, "get_default_config_entry", lambda h: frigate_entry)
        setattr(
            fake_frigate_mod,
            "get_client_for_config_entry",
            lambda h, entry: _FakeFrigateClient(),
        )

        previous = sys.modules.get("custom_components.frigate")
        sys.modules["custom_components.frigate"] = fake_frigate_mod
        try:
            cfg = build_runtime_config(
                {CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE, CONF_GO2RTC_URL: ""}
            )
            conn = await async_resolve_upstream_connection(hass, cfg, "front_door")
        finally:
            if previous is None:
                sys.modules.pop("custom_components.frigate", None)
            else:
                sys.modules["custom_components.frigate"] = previous

        self.assertEqual(
            conn.ws_url, "wss://frigate.example.com/live/mse/api/ws?src=front_door"
        )
        self.assertEqual(
            conn.snapshot_url, "https://frigate.example.com/api/front_door/latest.jpg"
        )
        self.assertEqual(
            conn.headers, {"Authorization": "Bearer token-frigate-jwt-sync"}
        )

    async def test_frigate_mode_supports_async_auth_headers_and_explicit_url_override(
        self,
    ) -> None:
        frigate_entry = _FakeConfigEntry(
            entry_id="frigate-2", data={"url": "https://ignored.example.com"}
        )
        hass = _FakeHass()

        class _AsyncFrigateClient:
            async def get_auth_headers(self) -> dict[str, str]:
                return {"Cookie": "frigate_token=token-frigate-jwt-async"}

        fake_frigate_mod = types.ModuleType("custom_components.frigate")
        setattr(fake_frigate_mod, "get_default_config_entry", lambda h: frigate_entry)
        setattr(
            fake_frigate_mod,
            "get_client_for_config_entry",
            lambda h, entry: _AsyncFrigateClient(),
        )

        previous = sys.modules.get("custom_components.frigate")
        sys.modules["custom_components.frigate"] = fake_frigate_mod
        try:
            cfg = build_runtime_config(
                {
                    CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                    CONF_GO2RTC_URL: "http://192.0.2.20:5000",
                }
            )
            conn = await async_resolve_upstream_connection(hass, cfg, "backyard")
        finally:
            if previous is None:
                sys.modules.pop("custom_components.frigate", None)
            else:
                sys.modules["custom_components.frigate"] = previous

        self.assertEqual(
            conn.ws_url, "ws://192.0.2.20:5000/live/mse/api/ws?src=backyard"
        )
        self.assertEqual(
            conn.snapshot_url, "http://192.0.2.20:5000/api/backyard/latest.jpg"
        )
        self.assertEqual(
            conn.headers, {"Cookie": "frigate_token=token-frigate-jwt-async"}
        )

    async def test_frigate_mode_discovers_views_helper_hass_data_and_runtime_data(
        self,
    ) -> None:
        # 1) Frigate HA integration 5.16.0 custom_components.frigate.views helpers
        frigate_entry = _FakeConfigEntry(
            entry_id="frigate-views-1", data={"url": FRIGATE_URL}
        )
        hass = _FakeHass()

        class _ViewsClient:
            def get_auth_headers(self) -> dict[str, str]:
                return {"Authorization": "Bearer token-frigate-views"}

        pkg_mod = types.ModuleType("custom_components.frigate")
        views_mod = types.ModuleType("custom_components.frigate.views")
        setattr(views_mod, "get_default_config_entry", lambda h: frigate_entry)
        setattr(
            views_mod,
            "get_client_for_config_entry",
            lambda h, entry: _ViewsClient(),
        )

        prev_pkg = sys.modules.get("custom_components.frigate")
        prev_views = sys.modules.get("custom_components.frigate.views")
        sys.modules["custom_components.frigate"] = pkg_mod
        sys.modules["custom_components.frigate.views"] = views_mod
        try:
            cfg = build_runtime_config(
                {CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE, CONF_GO2RTC_URL: ""}
            )
            conn_views = await async_resolve_upstream_connection(
                hass, cfg, "front_door"
            )
        finally:
            if prev_pkg is None:
                sys.modules.pop("custom_components.frigate", None)
            else:
                sys.modules["custom_components.frigate"] = prev_pkg
            if prev_views is None:
                sys.modules.pop("custom_components.frigate.views", None)
            else:
                sys.modules["custom_components.frigate.views"] = prev_views

        self.assertEqual(
            conn_views.headers, {"Authorization": "Bearer token-frigate-views"}
        )

        # 2) Direct fallback via hass.data["frigate"][entry.entry_id]["client"]
        class _DataClient:
            def get_auth_headers(self) -> dict[str, str]:
                return {"Cookie": "frigate_token=token-frigate-data"}

        data_entry = _FakeConfigEntry(
            entry_id="frigate-data-1", data={"url": FRIGATE_URL}
        )
        data_hass = _FakeHass(config_entries={"frigate": [data_entry]})
        data_hass.data["frigate"] = {"frigate-data-1": {"client": _DataClient()}}
        conn_data = await async_resolve_upstream_connection(
            data_hass, cfg, "front_door"
        )
        self.assertEqual(
            conn_data.headers, {"Cookie": "frigate_token=token-frigate-data"}
        )

        # 3) Direct fallback via entry.runtime_data
        class _RuntimeClient:
            async def get_auth_headers(self) -> dict[str, str]:
                return {"Authorization": "Bearer token-frigate-runtime"}

        runtime_entry = _FakeConfigEntry(
            entry_id="frigate-rt-1", data={"url": FRIGATE_URL}
        )
        setattr(
            runtime_entry,
            "runtime_data",
            types.SimpleNamespace(client=_RuntimeClient()),
        )
        rt_hass = _FakeHass(config_entries={"frigate": [runtime_entry]})
        conn_rt = await async_resolve_upstream_connection(rt_hass, cfg, "front_door")
        self.assertEqual(
            conn_rt.headers, {"Authorization": "Bearer token-frigate-runtime"}
        )

    async def test_frigate_mode_handles_missing_frigate_integration_gracefully(
        self,
    ) -> None:
        hass = _FakeHass()
        # With explicit URL, missing custom_components.frigate does not crash
        cfg_with_url = build_runtime_config(
            {
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_GO2RTC_URL: "http://192.0.2.30:5000",
            }
        )
        conn = await async_resolve_upstream_connection(hass, cfg_with_url, "porch")
        self.assertEqual(
            conn.ws_url, "ws://192.0.2.30:5000/live/mse/api/ws?src=porch"
        )
        self.assertEqual(conn.headers, {})

        # Without explicit URL and without Frigate integration, raises CastClientError
        cfg_blank = build_runtime_config(
            {CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE, CONF_GO2RTC_URL: ""}
        )
        with self.assertRaises(CastClientError):
            await async_resolve_upstream_connection(hass, cfg_blank, "porch")


class TestProxyViews(unittest.IsolatedAsyncioTestCase):
    """Tests for Go2RtcCastWsView and Go2RtcCastSnapshotView."""

    async def _setup_hass_with_config(
        self, raw_config: dict[str, Any]
    ) -> tuple[_FakeHass, bytes]:
        hass = _FakeHass()
        ok = await async_setup(hass, {DOMAIN: raw_config})
        self.assertTrue(ok)
        secret = hass.data[DOMAIN][DATA_SECRET]
        self.assertEqual(len(secret), 32)
        return hass, secret

    async def test_ws_view_options_and_auth_guards(self) -> None:
        hass, secret = await self._setup_hass_with_config(
            {CONF_APP_ID: APP_ID, CONF_GO2RTC_URL: GO2RTC_URL}
        )
        web = _FakeWebModule()
        session = _FakeClientSession(ws_error=OSError("upstream refused"))
        view = Go2RtcCastWsView(web_module=web, session_getter=lambda h: session)

        # OPTIONS allowed origin
        opt_ok = await view.options(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), "token-any"
        )
        self.assertEqual(opt_ok.status, 204)
        self.assertEqual(opt_ok.headers["Access-Control-Allow-Origin"], ALLOWED_ORIGIN)
        self.assertEqual(
            opt_ok.headers["Access-Control-Allow-Private-Network"], "true"
        )
        self.assertEqual(opt_ok.headers["Vary"], "Origin")

        # OPTIONS disallowed origin
        opt_bad = await view.options(
            _FakeRequest(hass, {"Origin": "https://evil.example.com"}), "token-any"
        )
        self.assertEqual(opt_bad.status, 403)

        # GET missing origin -> 403
        ws_token = mint_token(secret, stream="front_door", kind=TOKEN_KIND_WS)
        res_no_origin = await view.get(_FakeRequest(hass, {}), ws_token)
        self.assertEqual(res_no_origin.status, 403)

        # GET disallowed origin -> 403
        res_bad_origin = await view.get(
            _FakeRequest(hass, {"Origin": "https://evil.example.com"}), ws_token
        )
        self.assertEqual(res_bad_origin.status, 403)

        # GET invalid token -> 401
        res_bad_tok = await view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), "invalid.token"
        )
        self.assertEqual(res_bad_tok.status, 401)

        # GET snapshot token on WS view -> 401 (kind mismatch)
        snap_token = mint_token(secret, stream="front_door", kind=TOKEN_KIND_SNAPSHOT)
        res_wrong_kind = await view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), snap_token
        )
        self.assertEqual(res_wrong_kind.status, 401)

        # GET non-WebSocket request returns HTTP 400 BEFORE calling upstream ws_connect
        non_ws = _FakeServerWebSocket(can_prepare_ok=False)
        non_ws_web = _FakeWebModule(next_server_ws=non_ws)
        non_ws_session = _FakeClientSession(ws_error=AssertionError("must not connect"))
        non_ws_view = Go2RtcCastWsView(
            web_module=non_ws_web, session_getter=lambda h: non_ws_session
        )
        res_400 = await non_ws_view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), ws_token
        )
        self.assertEqual(res_400.status, 400)
        self.assertEqual(non_ws_session.ws_calls, [])

        # GET upstream connection failure -> 502 with PNA header and no token leak in logs
        with self.assertLogs("custom_components.go2rtc_cast", level="WARNING") as logs:
            res_502 = await view.get(
                _FakeRequest(hass, {"origin": ALLOWED_ORIGIN}), ws_token
            )
        self.assertEqual(res_502.status, 502)
        self.assertEqual(
            res_502.headers["Access-Control-Allow-Private-Network"], "true"
        )
        self.assertFalse(any(ws_token in entry for entry in logs.output))

    async def test_ws_view_bidirectional_text_and_binary_pumping_go2rtc_and_frigate(
        self,
    ) -> None:
        # 1) go2rtc mode with Basic Auth
        hass, secret = await self._setup_hass_with_config(
            {
                CONF_APP_ID: APP_ID,
                CONF_GO2RTC_URL: GO2RTC_URL,
                CONF_USERNAME: "cast",
                CONF_PASSWORD: "pw",
            }
        )
        client_ws = _FakeServerWebSocket(
            incoming=[
                _FakeWSMessage(WSMsgType.TEXT, '{"type":"mse","value":"avc1"}'),
                _FakeWSMessage(WSMsgType.BINARY, b"\x01\x02"),
                _FakeWSMessage(WSMsgType.CLOSE),
            ]
        )
        upstream_ws = _FakeUpstreamWebSocket(
            incoming=[
                _FakeWSMessage(WSMsgType.TEXT, '{"type":"mse","value":"video/mp4"}'),
                _FakeWSMessage(WSMsgType.BINARY, b"\x00\x00\x00\x18ftyp"),
            ],
            hang_forever=False,
        )
        web = _FakeWebModule(next_server_ws=client_ws)
        session = _FakeClientSession(upstream_ws=upstream_ws)
        view = Go2RtcCastWsView(
            web_module=web, session_getter=lambda h: session, idle_timeout=0.5
        )

        token = mint_token(secret, stream="front_door", kind=TOKEN_KIND_WS)
        result_ws = await view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), token
        )
        self.assertIs(result_ws, client_ws)
        self.assertTrue(client_ws.prepared)
        self.assertTrue(client_ws.closed)
        self.assertTrue(upstream_ws.closed)
        self.assertEqual(
            client_ws.headers["Access-Control-Allow-Origin"], ALLOWED_ORIGIN
        )
        self.assertEqual(
            client_ws.headers["Access-Control-Allow-Private-Network"], "true"
        )
        self.assertEqual(
            session.ws_calls[0]["url"],
            "ws://192.0.2.10:1984/api/ws?src=front_door",
        )
        expected_auth = base64.b64encode(b"cast:pw").decode("ascii")
        self.assertEqual(
            session.ws_calls[0]["headers"], {"Authorization": f"Basic {expected_auth}"}
        )
        self.assertEqual(
            upstream_ws.sent_text, ['{"type":"mse","value":"avc1"}']
        )
        self.assertEqual(upstream_ws.sent_bytes, [b"\x01\x02"])

        # 2) Frigate mode with JWT headers and upstream-driven close
        frigate_hass, frigate_secret = await self._setup_hass_with_config(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_GO2RTC_URL: "",
            }
        )
        frigate_client_ws = _FakeServerWebSocket(incoming=[])
        frigate_upstream_ws = _FakeUpstreamWebSocket(
            incoming=[
                _FakeWSMessage(WSMsgType.TEXT, '{"type":"mse","value":"video/mp4"}'),
                _FakeWSMessage(WSMsgType.BINARY, b"\xaa\xbb\xcc"),
                _FakeWSMessage(WSMsgType.CLOSE),
            ]
        )
        frigate_web = _FakeWebModule(next_server_ws=frigate_client_ws)
        frigate_session = _FakeClientSession(upstream_ws=frigate_upstream_ws)
        frigate_view = Go2RtcCastWsView(
            web_module=frigate_web,
            session_getter=lambda h: frigate_session,
            frigate_resolver=lambda h: (
                FRIGATE_URL,
                {"Authorization": "Bearer token-frigate-ws"},
            ),
            idle_timeout=0.5,
        )
        frigate_tok = mint_token(
            frigate_secret, stream="front_door", kind=TOKEN_KIND_WS
        )
        await frigate_view.get(
            _FakeRequest(frigate_hass, {"Origin": ALLOWED_ORIGIN}), frigate_tok
        )
        self.assertEqual(
            frigate_session.ws_calls[0]["url"],
            "wss://frigate.example.com/live/mse/api/ws?src=front_door",
        )
        self.assertEqual(
            frigate_session.ws_calls[0]["headers"],
            {"Authorization": "Bearer token-frigate-ws"},
        )
        self.assertEqual(
            frigate_client_ws.sent_text, ['{"type":"mse","value":"video/mp4"}']
        )
        self.assertEqual(frigate_client_ws.sent_bytes, [b"\xaa\xbb\xcc"])
        self.assertTrue(frigate_client_ws.closed)
        self.assertTrue(frigate_upstream_ws.closed)

    async def test_ws_view_closes_cleanly_on_upstream_idle_timeout(self) -> None:
        hass, secret = await self._setup_hass_with_config(
            {CONF_APP_ID: APP_ID, CONF_GO2RTC_URL: GO2RTC_URL}
        )
        client_ws = _FakeServerWebSocket(incoming=[])
        upstream_ws = _FakeUpstreamWebSocket(
            hang_forever=True, close_error=RuntimeError("upstream close failed")
        )
        web = _FakeWebModule(next_server_ws=client_ws)
        session = _FakeClientSession(upstream_ws=upstream_ws)
        view = Go2RtcCastWsView(
            web_module=web, session_getter=lambda h: session, idle_timeout=0.02
        )
        token = mint_token(secret, stream="front_door", kind=TOKEN_KIND_WS)
        await view.get(_FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), token)
        # Separate close guards ensure client_ws still closes if upstream_ws.close raises
        self.assertTrue(client_ws.closed)

    async def test_pump_ws_pair_external_cancellation_cleans_up_pending_tasks(
        self,
    ) -> None:
        client_ws = _FakeServerWebSocket(incoming=[])
        upstream_ws = _FakeUpstreamWebSocket(hang_forever=True)
        pump_task = asyncio.create_task(
            _pump_ws_pair(client_ws, upstream_ws, idle_timeout=10.0)
        )
        await asyncio.sleep(0.01)
        pump_task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pump_task

    async def test_snapshot_view_camera_go2rtc_frigate_and_cors_rules(self) -> None:
        hass, secret = await self._setup_hass_with_config(
            {
                CONF_APP_ID: APP_ID,
                CONF_GO2RTC_URL: GO2RTC_URL,
                CONF_USERNAME: "snap",
                CONF_PASSWORD: "pw",
            }
        )
        web = _FakeWebModule()
        session = _FakeClientSession(get_status=200, get_payload=b"\xff\xd8GO2RTC\xff\xd9")
        camera_calls: list[str] = []

        async def _fake_camera_image(h: Any, entity_id: str) -> Any:
            _ = h
            camera_calls.append(entity_id)
            return types.SimpleNamespace(
                content=b"\xff\xd8CAMERA\xff\xd9", content_type="image/jpeg"
            )

        view = Go2RtcCastSnapshotView(
            web_module=web,
            session_getter=lambda h: session,
            camera_image_getter=_fake_camera_image,
        )

        # OPTIONS preflight
        opt_res = await view.options(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), "token-any"
        )
        self.assertEqual(opt_res.status, 204)
        self.assertEqual(
            opt_res.headers["Access-Control-Allow-Private-Network"], "true"
        )
        opt_bad = await view.options(
            _FakeRequest(hass, {"Origin": "https://evil.example.com"}), "token-any"
        )
        self.assertEqual(opt_bad.status, 403)

        # 1) Camera-backed snapshot WITH allowed origin -> matched ACAO + no upstream HTTP
        cam_token = mint_token(
            secret,
            stream="front_door",
            kind=TOKEN_KIND_SNAPSHOT,
            camera="camera.front_door",
        )
        res_cam = await view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), cam_token
        )
        self.assertEqual(res_cam.status, 200)
        self.assertEqual(res_cam.content_type, "image/jpeg")
        self.assertEqual(res_cam.body, b"\xff\xd8CAMERA\xff\xd9")
        self.assertEqual(res_cam.headers["Cache-Control"], "no-store")
        self.assertEqual(
            res_cam.headers["Access-Control-Allow-Origin"], ALLOWED_ORIGIN
        )
        self.assertEqual(res_cam.headers["Vary"], "Origin")
        self.assertEqual(
            res_cam.headers["Access-Control-Allow-Private-Network"], "true"
        )
        self.assertEqual(camera_calls, ["camera.front_door"])
        self.assertEqual(session.get_calls, [])

        # 2) go2rtc-backed snapshot WITHOUT Origin header -> allowed, NO wildcard ACAO
        direct_token = mint_token(
            secret, stream="front_door", kind=TOKEN_KIND_SNAPSHOT
        )
        res_no_origin = await view.get(_FakeRequest(hass, {}), direct_token)
        self.assertEqual(res_no_origin.status, 200)
        self.assertEqual(res_no_origin.body, b"\xff\xd8GO2RTC\xff\xd9")
        self.assertNotIn("Access-Control-Allow-Origin", res_no_origin.headers)
        self.assertEqual(
            res_no_origin.headers["Access-Control-Allow-Private-Network"], "true"
        )
        self.assertEqual(
            session.get_calls[0]["url"],
            "http://192.0.2.10:1984/api/frame.jpeg?src=front_door",
        )
        expected_auth = base64.b64encode(b"snap:pw").decode("ascii")
        self.assertEqual(
            session.get_calls[0]["headers"], {"Authorization": f"Basic {expected_auth}"}
        )

        # 3) Disallowed origin -> 403, WS token on snapshot view -> 401
        res_forbidden = await view.get(
            _FakeRequest(hass, {"Origin": "https://evil.example.com"}), direct_token
        )
        self.assertEqual(res_forbidden.status, 403)

        ws_token = mint_token(secret, stream="front_door", kind=TOKEN_KIND_WS)
        res_wrong_kind = await view.get(_FakeRequest(hass, {}), ws_token)
        self.assertEqual(res_wrong_kind.status, 401)

        # 4) Frigate snapshot mode without camera entity -> /api/{stream}/latest.jpg + JWT
        frigate_hass, frigate_secret = await self._setup_hass_with_config(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_GO2RTC_URL: "",
            }
        )
        frigate_session = _FakeClientSession(
            get_status=200, get_payload=b"\xff\xd8FRIGATE\xff\xd9"
        )
        frigate_view = Go2RtcCastSnapshotView(
            web_module=web,
            session_getter=lambda h: frigate_session,
            frigate_resolver=lambda h: (
                FRIGATE_URL,
                {"Authorization": "Bearer token-frigate-snap"},
            ),
        )
        frigate_snap_tok = mint_token(
            frigate_secret, stream="front_door", kind=TOKEN_KIND_SNAPSHOT
        )
        res_frigate = await frigate_view.get(
            _FakeRequest(frigate_hass, {"Origin": ALLOWED_ORIGIN}), frigate_snap_tok
        )
        self.assertEqual(res_frigate.status, 200)
        self.assertEqual(res_frigate.body, b"\xff\xd8FRIGATE\xff\xd9")
        self.assertEqual(
            frigate_session.get_calls[0]["url"],
            "https://frigate.example.com/api/front_door/latest.jpg",
        )
        self.assertEqual(
            frigate_session.get_calls[0]["headers"],
            {"Authorization": "Bearer token-frigate-snap"},
        )

        # 5) Bounded multi-chunk snapshot read: valid multi-chunk JPEG reassembled cleanly
        chunked_session = _FakeClientSession(
            get_status=200,
            get_chunks=[b"\xff\xd8", b"CHUNK1", b"CHUNK2", b"\xff\xd9"],
        )
        chunked_view = Go2RtcCastSnapshotView(
            web_module=web, session_getter=lambda h: chunked_session
        )
        res_chunked = await chunked_view.get(_FakeRequest(hass, {}), direct_token)
        self.assertEqual(res_chunked.status, 200)
        self.assertEqual(res_chunked.body, b"\xff\xd8CHUNK1CHUNK2\xff\xd9")

        # 6) Upstream non-200 and bounded oversized snapshot -> stops at MAX + 1 and returns 502
        bad_session = _FakeClientSession(get_status=500, get_payload=b"err")
        bad_view = Go2RtcCastSnapshotView(
            web_module=web, session_getter=lambda h: bad_session
        )
        self.assertEqual(
            (await bad_view.get(_FakeRequest(hass, {}), direct_token)).status, 502
        )

        # Oversized stream with 20 MiB total across 1 MiB chunks stops reading at 10 MiB + 1
        one_mib = b"x" * (1024 * 1024)
        huge_session = _FakeClientSession(
            get_status=200, get_chunks=[one_mib for _ in range(20)]
        )
        huge_view = Go2RtcCastSnapshotView(
            web_module=web, session_getter=lambda h: huge_session
        )
        self.assertEqual(
            (await huge_view.get(_FakeRequest(hass, {}), direct_token)).status, 502
        )
        assert huge_session.last_response is not None
        assert huge_session.last_response.content is not None
        self.assertEqual(
            huge_session.last_response.content.total_bytes_emitted,
            MAX_SNAPSHOT_BYTES + 1,
        )


class TestLifecycleAndServices(unittest.IsolatedAsyncioTestCase):
    """Tests for YAML/ConfigEntry lifecycle, go2rtc_cast.cast, and go2rtc_cast.stop."""

    async def test_yaml_and_config_entry_lifecycle(self) -> None:
        hass = _FakeHass()
        self.assertTrue(
            await async_setup(
                hass,
                {DOMAIN: {CONF_APP_ID: APP_ID, CONF_GO2RTC_URL: GO2RTC_URL}},
            )
        )
        self.assertEqual(len(hass.http.views), 2)
        self.assertIn((DOMAIN, SERVICE_CAST), hass.services.handlers)
        self.assertIn((DOMAIN, SERVICE_STOP), hass.services.handlers)

        # Config entry overrides YAML without re-registering duplicate views
        entry = _FakeConfigEntry(
            data={CONF_APP_ID: "BEEF1234", CONF_GO2RTC_URL: GO2RTC_URL},
            options={CONF_TOKEN_TTL: 120},
        )
        self.assertTrue(await async_setup_entry(hass, entry))
        self.assertEqual(len(hass.http.views), 2)
        self.assertEqual(hass.data[DOMAIN][DATA_CONFIG].app_id, "BEEF1234")
        self.assertEqual(hass.data[DOMAIN][DATA_CONFIG].token_ttl, 120)

        # Unloading config entry restores YAML config fallback
        self.assertTrue(await async_unload_entry(hass, entry))
        self.assertEqual(hass.data[DOMAIN][DATA_CONFIG].app_id, APP_ID)
        self.assertIn((DOMAIN, SERVICE_CAST), hass.services.handlers)

        # Entry-only setup and unload removes services and makes views return 503
        entry_only_hass = _FakeHass()
        self.assertTrue(await async_setup(entry_only_hass, {}))
        self.assertTrue(await async_setup_entry(entry_only_hass, entry))
        self.assertTrue(await async_unload_entry(entry_only_hass, entry))
        self.assertNotIn((DOMAIN, SERVICE_CAST), entry_only_hass.services.handlers)
        self.assertIsNone(entry_only_hass.data[DOMAIN][DATA_CONFIG])

        web = _FakeWebModule()
        ws_view = Go2RtcCastWsView(web_module=web)
        snap_view = Go2RtcCastSnapshotView(web_module=web)
        self.assertEqual(
            (await ws_view.get(_FakeRequest(entry_only_hass, {}), "token-1")).status,
            503,
        )
        self.assertEqual(
            (await snap_view.get(_FakeRequest(entry_only_hass, {}), "token-1")).status,
            503,
        )

    async def test_cast_service_wire_contract_multi_tv_busy_guard_and_stop(self) -> None:
        self.assertFalse(DEFAULT_MUTED)
        cc_idle = _FakeChromecast(app_id=BACKDROP_APP_ID)
        cc_busy = _FakeChromecast(app_id="AABBCCDD")
        cc_switch = _FakeChromecast(app_id=APP_ID)
        cc_offline = _FakeChromecast(app_id=None)

        hass = _FakeHass(
            states={
                "media_player.living_room_tv": _FakeState(
                    "idle", {"app_id": BACKDROP_APP_ID}
                ),
                "media_player.den_tv": _FakeState(
                    "playing",
                    {"app_id": "AABBCCDD", "media_content_id": "other-media-app"},
                ),
                "media_player.office_tv": _FakeState(
                    "playing", {"app_id": APP_ID, "media_content_id": "old-cam"}
                ),
                "media_player.garage_tv": _FakeState("unavailable", {}),
                "camera.front_door": _FakeState(
                    "idle", {"friendly_name": "Front Door Camera"}
                ),
            },
            entities={
                "media_player.living_room_tv": _FakeCastEntity(cc_idle),
                "media_player.den_tv": _FakeCastEntity(cc_busy),
                "media_player.office_tv": _FakeCastEntity(cc_switch),
                "media_player.garage_tv": _FakeCastEntity(cc_offline),
            },
        )
        await async_setup(
            hass,
            {
                DOMAIN: {
                    CONF_APP_ID: APP_ID,
                    CONF_GO2RTC_URL: GO2RTC_URL,
                    CONF_EXTERNAL_URL: EXTERNAL_URL,
                    CONF_TOKEN_TTL: 90,
                }
            },
        )

        cast_handler = hass.services.handlers[(DOMAIN, SERVICE_CAST)]
        response = await cast_handler(
            _FakeServiceCall(
                data={
                    "entity_id": [
                        "media_player.living_room_tv",
                        "media_player.den_tv",
                        "media_player.office_tv",
                        "media_player.garage_tv",
                    ],
                    "stream": "front_door",
                    "camera": "camera.front_door",
                    "subtitle": "Doorbell pressed",
                    "modes": "mse,webrtc,webrtc/tcp,mjpeg,snapshot",
                    "media": "video,audio",
                    "auto_close_sec": 45,
                    "show_stats": True,
                    "ring_id": "ring-doorbell-42",
                }
            )
        )

        self.assertEqual(
            response,
            {
                "launched": [
                    "media_player.living_room_tv",
                    "media_player.office_tv",
                ],
                "skipped": [
                    "media_player.den_tv",
                    "media_player.garage_tv",
                ],
                "ring_id": "ring-doorbell-42",
            },
        )
        self.assertEqual(cc_busy.started_apps, [])
        self.assertEqual(cc_offline.started_apps, [])

        # Verify exact 11-key wire contract on launched TVs and valid signed tokens
        secret = hass.data[DOMAIN][DATA_SECRET]
        ns_idle, payload_idle = cc_idle.socket_client.sent_messages[0]
        ns_switch, payload_switch = cc_switch.socket_client.sent_messages[0]
        self.assertEqual(ns_idle, CAST_NAMESPACE)
        self.assertEqual(ns_switch, CAST_NAMESPACE)

        expected_keys = {
            "type",
            "wsUrl",
            "snapshotUrl",
            "title",
            "subtitle",
            "modes",
            "media",
            "muted",
            "autoCloseSec",
            "showStats",
            "ringId",
        }
        self.assertEqual(set(payload_idle.keys()), expected_keys)
        self.assertEqual(payload_idle["type"], "PLAY")
        self.assertEqual(payload_idle["title"], "Front Door Camera")
        self.assertEqual(payload_idle["subtitle"], "Doorbell pressed")
        self.assertEqual(
            payload_idle["modes"],
            ["mse", "webrtc", "webrtc/tcp", "mjpeg", "snapshot"],
        )
        self.assertEqual(payload_idle["media"], "video,audio")
        self.assertFalse(payload_idle["muted"])
        self.assertEqual(payload_idle["autoCloseSec"], 45)
        self.assertTrue(payload_idle["showStats"])
        self.assertEqual(payload_idle["ringId"], "ring-doorbell-42")

        ws_parsed = urlparse(payload_idle["wsUrl"])
        snap_parsed = urlparse(payload_idle["snapshotUrl"])
        self.assertEqual(ws_parsed.scheme, "wss")
        self.assertEqual(ws_parsed.netloc, "ha.example.com")
        self.assertEqual(snap_parsed.scheme, "https")
        self.assertEqual(snap_parsed.netloc, "ha.example.com")

        ws_tok_idle = ws_parsed.path.rsplit("/", 1)[-1]
        snap_tok_idle = snap_parsed.path.rsplit("/", 1)[-1]
        ws_tok_switch = urlparse(payload_switch["wsUrl"]).path.rsplit("/", 1)[-1]
        self.assertNotEqual(ws_tok_idle, ws_tok_switch)

        verified_ws = verify_token(secret, ws_tok_idle, expected_kind=TOKEN_KIND_WS)
        verified_snap = verify_token(
            secret, snap_tok_idle, expected_kind=TOKEN_KIND_SNAPSHOT
        )
        self.assertEqual(verified_ws.stream, "front_door")
        self.assertIsNone(verified_ws.camera)
        self.assertEqual(verified_snap.stream, "front_door")
        self.assertEqual(verified_snap.camera, "camera.front_door")

        # only_if_idle=False overrides busy guard on den_tv
        force_res = await cast_handler(
            _FakeServiceCall(
                data={
                    "entity_id": "media_player.den_tv",
                    "stream": "front_door",
                    "only_if_idle": False,
                }
            )
        )
        self.assertEqual(force_res["launched"], ["media_player.den_tv"])
        self.assertEqual(cc_busy.started_apps, [APP_ID])

        # Stop service stops receiver on living_room_tv and skips unrelated app on den_tv
        cc_busy.app_id = "AABBCCDD"
        stop_handler = hass.services.handlers[(DOMAIN, SERVICE_STOP)]
        stop_res = await stop_handler(
            _FakeServiceCall(
                data={
                    "entity_id": [
                        "media_player.living_room_tv",
                        "media_player.den_tv",
                    ],
                    "close_receiver": False,
                }
            )
        )
        self.assertEqual(
            stop_res,
            {
                "stopped": ["media_player.living_room_tv"],
                "skipped": ["media_player.den_tv"],
            },
        )
        self.assertEqual(
            cc_idle.socket_client.sent_messages[-1],
            (CAST_NAMESPACE, {"type": "STOP", "closeReceiver": False}),
        )
        self.assertEqual(cc_idle.quit_calls, 0)
        self.assertEqual(cc_busy.quit_calls, 0)

        # Stop with close_receiver=True quits receiver on living_room_tv only
        stop_close_res = await stop_handler(
            _FakeServiceCall(
                data={
                    "entity_id": [
                        "media_player.living_room_tv",
                        "media_player.den_tv",
                    ],
                    "close_receiver": True,
                }
            )
        )
        self.assertEqual(stop_close_res["stopped"], ["media_player.living_room_tv"])
        self.assertEqual(
            cc_idle.socket_client.sent_messages[-1],
            (CAST_NAMESPACE, {"type": "STOP", "closeReceiver": True}),
        )
        self.assertEqual(cc_idle.quit_calls, 1)
        self.assertEqual(cc_busy.quit_calls, 0)

    async def test_cast_service_launches_multiple_targets_concurrently(self) -> None:
        cc1 = _FakeChromecast(app_id=BACKDROP_APP_ID)
        cc2 = _FakeChromecast(app_id=BACKDROP_APP_ID)
        in_flight = 0
        max_in_flight = 0

        class _ConcurrentHass(_FakeHass):
            async def async_add_executor_job(self, func: Any, *args: Any) -> Any:
                nonlocal in_flight, max_in_flight
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
                await asyncio.sleep(0.02)
                try:
                    return func(*args)
                finally:
                    in_flight -= 1

        hass = _ConcurrentHass(
            states={
                "media_player.tv_one": _FakeState("idle", {}),
                "media_player.tv_two": _FakeState("idle", {}),
            },
            entities={
                "media_player.tv_one": _FakeCastEntity(cc1),
                "media_player.tv_two": _FakeCastEntity(cc2),
            },
        )
        await async_setup(
            hass,
            {
                DOMAIN: {
                    CONF_APP_ID: APP_ID,
                    CONF_GO2RTC_URL: GO2RTC_URL,
                    CONF_EXTERNAL_URL: EXTERNAL_URL,
                }
            },
        )
        cast_handler = hass.services.handlers[(DOMAIN, SERVICE_CAST)]
        res = await cast_handler(
            _FakeServiceCall(
                data={
                    "entity_id": ["media_player.tv_one", "media_player.tv_two"],
                    "stream": "front_door",
                }
            )
        )
        self.assertEqual(res["launched"], ["media_player.tv_one", "media_player.tv_two"])
        self.assertEqual(max_in_flight, 2)

    async def test_cast_service_enforces_camera_read_permissions_and_validation(
        self,
    ) -> None:
        cc = _FakeChromecast(app_id=BACKDROP_APP_ID)
        hass = _FakeHass(
            states={"media_player.living_room_tv": _FakeState("idle", {})},
            entities={"media_player.living_room_tv": _FakeCastEntity(cc)},
            users={
                "user-allowed": _FakeUser({"camera.front_door"}),
                "user-restricted": _FakeUser({"camera.garden"}),
            },
        )
        await async_setup(
            hass,
            {
                DOMAIN: {
                    CONF_APP_ID: APP_ID,
                    CONF_GO2RTC_URL: GO2RTC_URL,
                    CONF_EXTERNAL_URL: EXTERNAL_URL,
                }
            },
        )
        cast_handler = hass.services.handlers[(DOMAIN, SERVICE_CAST)]

        # Restricted user trying to mint snapshot token for camera.front_door -> Unauthorized
        with self.assertRaises(Unauthorized):
            await cast_handler(
                _FakeServiceCall(
                    data={
                        "entity_id": "media_player.living_room_tv",
                        "stream": "front_door",
                        "camera": "camera.front_door",
                    },
                    context=types.SimpleNamespace(user_id="user-restricted"),
                )
            )
        self.assertEqual(cc.started_apps, [])

        # Unknown user_id -> Unauthorized
        with self.assertRaises(Unauthorized):
            await cast_handler(
                _FakeServiceCall(
                    data={
                        "entity_id": "media_player.living_room_tv",
                        "stream": "front_door",
                        "camera": "camera.front_door",
                    },
                    context=types.SimpleNamespace(user_id="user-missing"),
                )
            )

        # Authorized user succeeds
        ok_res = await cast_handler(
            _FakeServiceCall(
                data={
                    "entity_id": "media_player.living_room_tv",
                    "stream": "front_door",
                    "camera": "camera.front_door",
                },
                context=types.SimpleNamespace(user_id="user-allowed"),
            )
        )
        self.assertEqual(ok_res["launched"], ["media_player.living_room_tv"])

        # Traversal stream rejected as HomeAssistantError before launching
        with self.assertRaises(HomeAssistantError):
            await cast_handler(
                _FakeServiceCall(
                    data={
                        "entity_id": "media_player.living_room_tv",
                        "stream": "../etc/passwd",
                    }
                )
            )

        # Invalid app_id override in stop service rejected as HomeAssistantError
        stop_handler = hass.services.handlers[(DOMAIN, SERVICE_STOP)]
        with self.assertRaises(HomeAssistantError):
            await stop_handler(
                _FakeServiceCall(
                    data={
                        "entity_id": "media_player.living_room_tv",
                        "app_id": "bad/app",
                    }
                )
            )

        # Explicit empty app_id override in stop fails closed even when config has an app_id
        for empty_override in ("", "   "):
            with self.assertRaises(HomeAssistantError):
                await stop_handler(
                    _FakeServiceCall(
                        data={
                            "entity_id": "media_player.living_room_tv",
                            "app_id": empty_override,
                        }
                    )
                )

        # Minimal YAML without app_id defaults to hosted TinkerNorth App ID 02028A0F
        minimal_cc = _FakeChromecast(app_id=BACKDROP_APP_ID)
        minimal_hass = _FakeHass(
            states={"media_player.living_room_tv": _FakeState("idle", {})},
            entities={"media_player.living_room_tv": _FakeCastEntity(minimal_cc)},
        )
        self.assertEqual(DEFAULT_APP_ID, "02028A0F")
        self.assertTrue(
            await async_setup(
                minimal_hass,
                {DOMAIN: {CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE}},
            )
        )
        self.assertEqual(
            minimal_hass.data[DOMAIN][DATA_CONFIG].app_id, DEFAULT_APP_ID
        )
        minimal_res = await minimal_hass.services.handlers[(DOMAIN, SERVICE_CAST)](
            _FakeServiceCall(
                data={
                    "entity_id": "media_player.living_room_tv",
                    "stream": "front_door",
                }
            )
        )
        self.assertEqual(minimal_res["launched"], ["media_player.living_room_tv"])
        self.assertEqual(minimal_cc.started_apps, ["02028A0F"])

        # Stop service fails closed with HomeAssistantError when config explicitly clears app_id
        no_app_hass = _FakeHass(
            entities={"media_player.living_room_tv": _FakeCastEntity(cc)}
        )
        await async_setup(
            no_app_hass,
            {DOMAIN: {CONF_APP_ID: "", CONF_GO2RTC_URL: GO2RTC_URL}},
        )
        with self.assertRaises(HomeAssistantError):
            await no_app_hass.services.handlers[(DOMAIN, SERVICE_STOP)](
                _FakeServiceCall(data={"entity_id": "media_player.living_room_tv"})
            )

        # Invalid entity_id rejected
        with self.assertRaises(CastClientError):
            await cast_handler(
                _FakeServiceCall(
                    data={"entity_id": "light.kitchen", "stream": "front_door"}
                )
            )


class TestConfigAndOptionsFlow(unittest.IsolatedAsyncioTestCase):
    """Tests for Go2RtcCastConfigFlow, Go2RtcCastOptionsFlow, and input validation."""

    def test_validate_config_input_rules(self) -> None:
        cleaned, errors = validate_config_input(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_GO2RTC,
                CONF_GO2RTC_URL: f"{GO2RTC_URL}/",
                CONF_EXTERNAL_URL: f"{EXTERNAL_URL}/",
                CONF_ALLOWED_ORIGINS: f"{ALLOWED_ORIGIN}/",
                CONF_TOKEN_TTL: 90,
                CONF_DEFAULT_MODES: "mse, mjpeg, snapshot",
                CONF_USERNAME: "viewer",
                CONF_PASSWORD: "pw",
            }
        )
        self.assertEqual(errors, {})
        self.assertEqual(cleaned[CONF_GO2RTC_URL], GO2RTC_URL)
        self.assertEqual(cleaned[CONF_EXTERNAL_URL], EXTERNAL_URL)
        self.assertEqual(cleaned[CONF_ALLOWED_ORIGINS], ALLOWED_ORIGIN)

        # Blank go2rtc_url is allowed in Frigate mode, and webrtc/webrtc/tcp are valid modes
        frigate_cleaned, frigate_errors = validate_config_input(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_GO2RTC_URL: "",
                CONF_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
                CONF_TOKEN_TTL: 90,
                CONF_DEFAULT_MODES: "mse,webrtc,webrtc/tcp,snapshot",
            }
        )
        self.assertEqual(frigate_errors, {})
        self.assertEqual(frigate_cleaned[CONF_GO2RTC_URL], "")
        self.assertEqual(
            frigate_cleaned[CONF_DEFAULT_MODES], "mse,webrtc,webrtc/tcp,snapshot"
        )

        _, bad_errors = validate_config_input(
            {
                CONF_APP_ID: "bad app id!",
                CONF_UPSTREAM_TYPE: "invalid",
                CONF_GO2RTC_URL: "ftp://192.0.2.10:1984",
                CONF_EXTERNAL_URL: "javascript:alert(1)",
                CONF_ALLOWED_ORIGINS: "*",
                CONF_TOKEN_TTL: 5,
                CONF_DEFAULT_MODES: "rtsp",
            }
        )
        self.assertEqual(
            bad_errors,
            {
                CONF_APP_ID: "invalid_app_id",
                CONF_UPSTREAM_TYPE: "invalid_upstream_type",
                CONF_GO2RTC_URL: "invalid_go2rtc_url",
                CONF_EXTERNAL_URL: "invalid_external_url",
                CONF_ALLOWED_ORIGINS: "invalid_allowed_origins",
                CONF_TOKEN_TTL: "invalid_token_ttl",
                CONF_DEFAULT_MODES: "invalid_default_modes",
            },
        )

    def test_voluptuous_schema_uses_suggested_value_for_optional_blankable_fields(
        self,
    ) -> None:
        recorded_optional: dict[str, dict[str, Any]] = {}
        recorded_required: dict[str, dict[str, Any]] = {}

        class _FakeVol:
            @staticmethod
            def Schema(mapping: dict[Any, Any]) -> dict[Any, Any]:
                return mapping

            @staticmethod
            def Required(key: str, **kwargs: Any) -> str:
                recorded_required[key] = kwargs
                return f"req:{key}"

            @staticmethod
            def Optional(key: str, **kwargs: Any) -> str:
                recorded_optional[key] = kwargs
                return f"opt:{key}"

        resolved = {
            CONF_APP_ID: DEFAULT_APP_ID,
            CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
            CONF_GO2RTC_URL: "",
            CONF_EXTERNAL_URL: EXTERNAL_URL,
            CONF_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
            CONF_TOKEN_TTL: 90,
            CONF_DEFAULT_MODES: "mse,mjpeg,snapshot",
            CONF_USERNAME: "viewer",
            CONF_PASSWORD: "pw",
        }
        _build_voluptuous_schema(
            _FakeVol, resolved, upstream_selector=str, password_selector=str
        )

        self.assertEqual(recorded_required[CONF_APP_ID], {"default": "02028A0F"})

        for opt_key in (
            CONF_GO2RTC_URL,
            CONF_EXTERNAL_URL,
            CONF_USERNAME,
            CONF_PASSWORD,
        ):
            self.assertIn(opt_key, recorded_optional)
            self.assertNotIn("default", recorded_optional[opt_key])
            self.assertEqual(
                recorded_optional[opt_key]["description"],
                {"suggested_value": resolved[opt_key]},
            )

    async def test_config_flow_and_options_flow_steps(self) -> None:
        flow = Go2RtcCastConfigFlow()
        initial = await flow.async_step_user(None)
        self.assertEqual(initial["type"], "form")
        self.assertEqual(initial["step_id"], "user")
        self.assertEqual(initial["data_schema"][CONF_APP_ID], "02028A0F")
        self.assertEqual(initial["data_schema"][CONF_GO2RTC_URL], "http://127.0.0.1:1984")

        # Re-rendering after validation error keeps cleared app_id and go2rtc_url blank
        invalid_step = await flow.async_step_user(
            {
                CONF_APP_ID: "",
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_TOKEN_TTL: "not-a-number",
            }
        )
        self.assertEqual(invalid_step["type"], "form")
        self.assertIn(CONF_APP_ID, invalid_step["errors"])
        self.assertIn(CONF_TOKEN_TTL, invalid_step["errors"])
        self.assertEqual(invalid_step["data_schema"][CONF_APP_ID], "")
        self.assertEqual(invalid_step["data_schema"][CONF_GO2RTC_URL], "")

        created = await flow.async_step_user(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_GO2RTC,
                CONF_GO2RTC_URL: GO2RTC_URL,
                CONF_EXTERNAL_URL: EXTERNAL_URL,
                CONF_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
                CONF_TOKEN_TTL: 120,
                CONF_DEFAULT_MODES: "mse,mjpeg,snapshot",
                CONF_USERNAME: "viewer",
                CONF_PASSWORD: "pw",
            }
        )
        self.assertEqual(created["type"], "create_entry")
        self.assertEqual(created["data"][CONF_APP_ID], APP_ID)

        # Duplicate configuration aborts cleanly when unique_id is already configured
        dup_flow = Go2RtcCastConfigFlow()
        dup_flow._configured_unique_ids.add(DOMAIN)
        with self.assertRaises(Exception) as abort_ctx:
            await dup_flow.async_step_user(created["data"])
        self.assertEqual(getattr(abort_ctx.exception, "reason", None), "already_configured")

        entry = _FakeConfigEntry(data=created["data"])
        options_flow = Go2RtcCastConfigFlow.async_get_options_flow(entry)
        self.assertIsInstance(options_flow, Go2RtcCastOptionsFlow)

        init_form = await options_flow.async_step_init(None)
        self.assertEqual(init_form["type"], "form")
        self.assertEqual(init_form["data_schema"][CONF_APP_ID], APP_ID)

        # Omitting optional blankable fields in OptionsFlow clears them to ""
        updated = await options_flow.async_step_init(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
                CONF_TOKEN_TTL: 180,
                CONF_DEFAULT_MODES: "mse,webrtc,snapshot",
            }
        )
        self.assertEqual(updated["type"], "create_entry")
        self.assertEqual(updated["data"][CONF_UPSTREAM_TYPE], UPSTREAM_TYPE_FRIGATE)
        self.assertEqual(updated["data"][CONF_GO2RTC_URL], "")
        self.assertEqual(updated["data"][CONF_EXTERNAL_URL], "")
        self.assertEqual(updated["data"][CONF_USERNAME], "")
        self.assertEqual(updated["data"][CONF_PASSWORD], "")
        self.assertEqual(updated["data"][CONF_TOKEN_TTL], 180)


class TestSelfManagedCorsRegistrationAndTls(unittest.IsolatedAsyncioTestCase):
    """Regression tests for custom CORS route registration and Frigate validate_ssl."""

    def test_views_register_routes_without_invoking_ha_aiohttp_cors(self) -> None:
        from custom_components import go2rtc_cast as integration_mod

        class _FakeRouter:
            def __init__(self) -> None:
                self.routes: list[tuple[str, str, Any]] = []

            def add_route(self, method: str, url: str, handler: Any) -> tuple[str, str]:
                self.routes.append((method, url, handler))
                return (method, url)

        cors_called = False

        def _exploding_cors(_route: Any) -> None:
            nonlocal cors_called
            cors_called = True
            raise ValueError("already has OPTIONS handler")

        fake_app = {
            "allow_all_cors": _exploding_cors,
            "allow_configured_cors": _exploding_cors,
        }
        hass = _FakeHass()

        wrapped_calls: list[tuple[Any, Any]] = []

        def _fake_factory(hass_arg: Any, view_arg: Any, handler: Any) -> Any:
            wrapped_calls.append((hass_arg, view_arg))
            return ("wrapped", handler)

        orig_factory = integration_mod._ha_request_handler_factory
        integration_mod._ha_request_handler_factory = _fake_factory
        try:
            for view in (Go2RtcCastWsView(), Go2RtcCastSnapshotView()):
                router = _FakeRouter()
                view.register(hass, fake_app, router)
                methods = [method for method, _, _ in router.routes]
                self.assertEqual(methods, ["get", "options"])
                self.assertTrue(all(url == view.url for _, url, _ in router.routes))
                self.assertTrue(
                    all(
                        isinstance(h, tuple) and h[0] == "wrapped"
                        for _, _, h in router.routes
                    )
                )
        finally:
            integration_mod._ha_request_handler_factory = orig_factory

        self.assertFalse(cors_called)
        self.assertEqual(len(wrapped_calls), 4)

        empty_url_view = Go2RtcCastWsView()
        empty_url_view.url = ""
        with self.assertRaises(ValueError):
            empty_url_view.register(hass, fake_app, _FakeRouter())

    async def test_frigate_validate_ssl_false_propagates_to_ws_and_snapshot(self) -> None:
        from custom_components import go2rtc_cast as integration_mod

        hass = _FakeHass(
            config_entries={
                "frigate": [
                    _FakeConfigEntry(
                        entry_id="frigate-self-signed",
                        data={
                            "url": "https://frigate.example.com:8971",
                            "validate_ssl": False,
                        },
                    )
                ]
            }
        )
        config = build_runtime_config(
            {
                CONF_APP_ID: APP_ID,
                CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                CONF_GO2RTC_URL: "",
            }
        )
        upstream = await async_resolve_upstream_connection(hass, config, "front_door")
        self.assertFalse(upstream.verify_ssl)
        self.assertEqual(
            upstream.ws_url,
            "wss://frigate.example.com:8971/live/mse/api/ws?src=front_door",
        )

        # Verify _get_hass_from_request prefers _HA_KEY_HASS when available
        sentinel_key = object()
        orig_key = integration_mod._HA_KEY_HASS
        integration_mod._HA_KEY_HASS = sentinel_key
        try:
            keyed_req = types.SimpleNamespace(app={sentinel_key: hass}, headers={})
            self.assertIs(integration_mod._get_hass_from_request(keyed_req), hass)
        finally:
            integration_mod._HA_KEY_HASS = orig_key

        # Verify Go2RtcCastWsView and Go2RtcCastSnapshotView forward ssl=False
        self.assertTrue(
            await async_setup(
                hass,
                {
                    DOMAIN: {
                        CONF_APP_ID: APP_ID,
                        CONF_UPSTREAM_TYPE: UPSTREAM_TYPE_FRIGATE,
                        CONF_GO2RTC_URL: "",
                        CONF_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
                    }
                },
            )
        )
        secret = hass.data[DOMAIN][DATA_SECRET]
        client_ws = _FakeServerWebSocket(incoming=[])
        web = _FakeWebModule(next_server_ws=client_ws)

        upstream_ws = _FakeUpstreamWebSocket([_FakeWSMessage(WSMsgType.CLOSE)])
        ws_session = _FakeClientSession(upstream_ws=upstream_ws)
        ws_view = Go2RtcCastWsView(
            web_module=web,
            session_getter=lambda h: ws_session,
            frigate_resolver=lambda h: (
                "https://frigate.example.com:8971",
                {"Authorization": "Bearer jwt"},
                False,
            ),
            idle_timeout=0.5,
        )
        ws_tok = mint_token(secret, stream="front_door", kind=TOKEN_KIND_WS)
        ws_res = await ws_view.get(_FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), ws_tok)
        self.assertIs(ws_res, client_ws)
        self.assertIs(ws_session.ws_calls[0].get("ssl"), False)

        snap_session = _FakeClientSession(
            get_status=200, get_payload=b"\xff\xd8SELF_SIGNED\xff\xd9"
        )
        snap_view = Go2RtcCastSnapshotView(
            web_module=web,
            session_getter=lambda h: snap_session,
            frigate_resolver=lambda h: (
                "https://frigate.example.com:8971",
                {"Authorization": "Bearer jwt"},
                False,
            ),
        )
        snap_tok = mint_token(secret, stream="front_door", kind=TOKEN_KIND_SNAPSHOT)
        snap_res = await snap_view.get(
            _FakeRequest(hass, {"Origin": ALLOWED_ORIGIN}), snap_tok
        )
        self.assertEqual(snap_res.status, 200)
        self.assertIs(snap_session.get_calls[0].get("ssl"), False)


if __name__ == "__main__":
    unittest.main()
