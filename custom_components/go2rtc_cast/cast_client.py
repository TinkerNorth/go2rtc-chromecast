"""Chromecast lookup, busy-guard, and custom namespace controller for go2rtc Cast."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
import logging
import threading
import time
from typing import Any
from weakref import WeakKeyDictionary

from .const import BACKDROP_APP_ID, CAST_NAMESPACE, MSG_TYPE_PLAY, MSG_TYPE_STOP

_LOGGER = logging.getLogger(__name__)

try:
    from homeassistant.exceptions import HomeAssistantError
except ImportError:

    class HomeAssistantError(Exception):
        """Fallback base error when Home Assistant is not installed."""


class CastClientError(HomeAssistantError):
    """Raised when communicating with a Chromecast device fails."""


try:
    from pychromecast.controllers import BaseController as _PyChromecastBaseController
except ImportError:

    class _PyChromecastBaseController:
        """Fallback controller base matching pychromecast.controllers.BaseController."""

        def __init__(
            self,
            namespace: str | None = None,
            supporting_app_id: str | None = None,
            target_platform: bool = False,
        ) -> None:
            self.namespace = namespace
            self.supporting_app_id = supporting_app_id
            self.target_platform = target_platform
            self._socket_client: Any = None
            self._message_func: Callable[..., Any] | None = None

        @property
        def is_active(self) -> bool:
            """Return True when the receiver advertises this controller namespace."""
            if self._socket_client is None or self.namespace is None:
                return False
            app_namespaces = getattr(self._socket_client, "app_namespaces", None)
            if app_namespaces is not None:
                return self.namespace in app_namespaces
            return True

        def registered(self, socket_client: Any) -> None:
            """Bind this controller to a Chromecast socket client."""
            self._socket_client = socket_client
            self._message_func = getattr(socket_client, "send_app_message", None)

        def send_message(
            self,
            data: dict[str, Any],
            inc_session_id: bool = False,
            callback_function: Callable[..., Any] | None = None,
        ) -> None:
            """Send a JSON message over the controller's Cast namespace."""
            if self._message_func is None or self.namespace is None:
                raise CastClientError("Cast controller is not registered")
            if not self.is_active:
                raise _UnsupportedNamespaceError(
                    f"Namespace {self.namespace} is not active on receiver"
                )
            if inc_session_id or callback_function is not None:
                self._message_func(
                    self.namespace,
                    data,
                    inc_session_id=inc_session_id,
                    callback_function=callback_function,
                )
                return
            self._message_func(self.namespace, data)

        def tear_down(self) -> None:
            """Detach this controller from its socket client."""
            self._socket_client = None
            self._message_func = None


class _UnsupportedNamespaceError(RuntimeError):
    """Raised internally when a custom namespace is not yet active on the receiver."""


_CONTROLLER_CACHE: WeakKeyDictionary[Any, Go2RtcCastController] = WeakKeyDictionary()
_CONTROLLER_LOCK = threading.Lock()
DEFAULT_READY_TIMEOUT_SEC = 10.0
_TRANSIENT_SEND_ERROR_NAMES = frozenset(
    {
        "UnsupportedNamespace",
        "ControllerNotRegistered",
        "_UnsupportedNamespaceError",
    }
)


class Go2RtcCastController(_PyChromecastBaseController):
    """Custom Cast controller for the go2rtc Cast receiver namespace."""

    def __init__(self) -> None:
        super().__init__(namespace=CAST_NAMESPACE, target_platform=False)
        self.last_message: dict[str, Any] | None = None

    def receive_message(self, message: Any, data: dict[str, Any]) -> bool:
        """Record status messages received from the web receiver."""
        self.last_message = data
        _LOGGER.debug(
            "Received message on %s: type=%s",
            CAST_NAMESPACE,
            data.get("type") if isinstance(data, Mapping) else None,
        )
        return True


def _normalize_optional_str(value: str | None) -> str | None:
    """Return a stripped non-empty string or None."""
    if value is None:
        return None
    stripped = value.strip()
    return stripped if stripped else None


def is_cast_available_for_preview(
    state: str | None,
    app_id: str | None,
    media_content_id: str | None,
    target_app_id: str,
    backdrop_app_id: str = BACKDROP_APP_ID,
) -> bool:
    """Return True if a Chromecast can accept a camera preview without interrupting playback.

    A player is eligible when:
    - It is already running ``target_app_id`` (seamless camera-to-camera switching), OR
    - It is ``off`` or ``idle`` with no active ``media_content_id`` and either no active
      application or Google Cast Backdrop (``E8C28D3C``).

    Returns False when the player is ``unavailable`` / ``unknown``, actively playing,
    paused, buffering, or holding another application.
    """
    normalized_state = _normalize_optional_str(state)
    if normalized_state is None:
        return False

    lowered_state = normalized_state.lower()
    if lowered_state in ("unavailable", "unknown"):
        return False

    normalized_app_id = _normalize_optional_str(app_id)
    normalized_target = _normalize_optional_str(target_app_id)
    if (
        normalized_app_id is not None
        and normalized_target is not None
        and normalized_app_id.upper() == normalized_target.upper()
    ):
        return True

    if lowered_state in ("playing", "paused", "buffering"):
        return False

    if lowered_state not in ("off", "idle"):
        return False

    if _normalize_optional_str(media_content_id) is not None:
        return False

    if normalized_app_id is None:
        return True

    normalized_backdrop = _normalize_optional_str(backdrop_app_id)
    return (
        normalized_backdrop is not None
        and normalized_app_id.upper() == normalized_backdrop.upper()
    )


def _get_media_player_entity(hass: Any, entity_id: str) -> Any | None:
    """Look up a media_player entity via Home Assistant's entity component registry."""
    data = getattr(hass, "data", None)
    if not isinstance(data, Mapping):
        return None

    entity_components = data.get("entity_components")
    if isinstance(entity_components, Mapping):
        component = entity_components.get("media_player")
        get_entity = getattr(component, "get_entity", None)
        if callable(get_entity):
            entity = get_entity(entity_id)
            if entity is not None:
                return entity

    legacy_component = data.get("media_player")
    legacy_get_entity = getattr(legacy_component, "get_entity", None)
    if callable(legacy_get_entity):
        entity = legacy_get_entity(entity_id)
        if entity is not None:
            return entity

    return None


def _lookup_chromecast_in_cast_data(
    cast_data: Any, *, uuid: Any = None, entity_id: str | None = None
) -> Any | None:
    """Search Home Assistant's cast integration data for a live Chromecast instance."""
    if cast_data is None:
        return None

    candidates: list[Any] = []
    if isinstance(cast_data, Mapping):
        candidates.append(cast_data)
        for key in ("chromecasts", "known_chromecasts", "entities"):
            nested = cast_data.get(key)
            if isinstance(nested, Mapping):
                candidates.append(nested)
    else:
        for attr in ("chromecasts", "known_chromecasts", "entities"):
            nested = getattr(cast_data, attr, None)
            if isinstance(nested, Mapping):
                candidates.append(nested)

    for mapping in candidates:
        if uuid is not None:
            found = mapping.get(uuid)
            if found is None:
                found = mapping.get(str(uuid))
            if found is not None:
                return found
        if entity_id is not None:
            found = mapping.get(entity_id)
            if found is not None:
                return found

    return None


def _extract_chromecast_from_entity(entity: Any) -> Any | None:
    """Extract an already-connected Chromecast object from a Cast media_player entity."""
    get_chromecast = getattr(entity, "_get_chromecast", None)
    if callable(get_chromecast):
        try:
            chromecast = get_chromecast()
        except Exception as exc:
            raise CastClientError(
                f"Failed to access Chromecast instance from entity: {exc}"
            ) from exc
        if chromecast is not None:
            return chromecast

    for attr in ("_chromecast", "chromecast"):
        chromecast = getattr(entity, attr, None)
        if chromecast is not None:
            return chromecast

    return None


def resolve_chromecast(hass: Any, entity_id: str) -> Any:
    """Resolve the live pychromecast Chromecast object for a Cast media_player entity."""
    if not isinstance(entity_id, str) or not entity_id.startswith("media_player."):
        raise CastClientError(f"Invalid media_player entity_id: {entity_id!r}")

    entity = _get_media_player_entity(hass, entity_id)
    data = getattr(hass, "data", None)
    cast_data = data.get("cast") if isinstance(data, Mapping) else None

    if entity is not None:
        chromecast = _extract_chromecast_from_entity(entity)
        if chromecast is not None:
            return chromecast

        cast_info = getattr(entity, "_cast_info", None)
        uuid = getattr(cast_info, "uuid", None)
        if uuid is None:
            nested_info = getattr(cast_info, "cast_info", None)
            uuid = getattr(nested_info, "uuid", None)
        if uuid is not None:
            chromecast = _lookup_chromecast_in_cast_data(cast_data, uuid=uuid)
            if chromecast is not None:
                return chromecast

    direct = _lookup_chromecast_in_cast_data(cast_data, entity_id=entity_id)
    if direct is not None:
        if hasattr(direct, "start_app"):
            return direct
        extracted = _extract_chromecast_from_entity(direct)
        if extracted is not None:
            return extracted

    raise CastClientError(
        f"No active Chromecast connection found for {entity_id}. "
        "Ensure the device is online and managed by the Home Assistant Cast integration."
    )


def _find_registered_controller(handlers: Any) -> Go2RtcCastController | None:
    """Find an existing Go2RtcCastController in single-value or set-based handler maps."""
    if not isinstance(handlers, Mapping):
        return None
    existing = handlers.get(CAST_NAMESPACE)
    if isinstance(existing, Go2RtcCastController):
        return existing
    if isinstance(existing, Iterable) and not isinstance(existing, (str, bytes)):
        for candidate in existing:
            if isinstance(candidate, Go2RtcCastController):
                return candidate
    return None


def get_or_register_controller(chromecast: Any) -> Go2RtcCastController:
    """Return an existing Go2RtcCastController for chromecast, registering one if needed."""
    with _CONTROLLER_LOCK:
        socket_client = getattr(chromecast, "socket_client", None)
        existing = _find_registered_controller(
            getattr(socket_client, "_handlers", None)
        )
        if existing is not None:
            return existing

        try:
            cached = _CONTROLLER_CACHE.get(chromecast)
        except TypeError:
            cached = None
        if cached is not None:
            return cached

        controller = Go2RtcCastController()
        register_handler = getattr(chromecast, "register_handler", None)
        if not callable(register_handler):
            raise CastClientError("Chromecast object does not support register_handler")
        register_handler(controller)

        try:
            _CONTROLLER_CACHE[chromecast] = controller
        except TypeError:
            pass

        return controller


def _is_transient_send_error(exc: Exception) -> bool:
    """Return True when a pychromecast send error indicates the receiver is still loading."""
    return type(exc).__name__ in _TRANSIENT_SEND_ERROR_NAMES


def send_play_command(
    chromecast: Any,
    app_id: str,
    payload: Mapping[str, Any],
    *,
    ready_timeout: float = DEFAULT_READY_TIMEOUT_SEC,
    poll_interval: float = 0.1,
) -> None:
    """Launch app_id on chromecast and send a PLAY JSON command on the custom namespace."""
    cleaned_app_id = _normalize_optional_str(app_id)
    if cleaned_app_id is None:
        raise CastClientError("Cast Receiver App ID is required")
    if not isinstance(payload, Mapping) or payload.get("type") != MSG_TYPE_PLAY:
        raise CastClientError("PLAY payload must be a mapping with type='PLAY'")

    controller = get_or_register_controller(chromecast)

    try:
        chromecast.start_app(cleaned_app_id)
    except Exception as exc:
        raise CastClientError(
            f"Failed to launch Cast receiver app {cleaned_app_id}: {exc}"
        ) from exc

    deadline = time.monotonic() + max(0.0, ready_timeout)
    message_dict = dict(payload)

    while True:
        if controller.is_active:
            try:
                controller.send_message(message_dict)
                return
            except Exception as exc:
                if not _is_transient_send_error(exc):
                    raise CastClientError(
                        f"Failed to send PLAY message to Cast receiver: {exc}"
                    ) from exc

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise CastClientError(
                f"Timed out waiting for Cast receiver namespace {CAST_NAMESPACE} to become ready"
            )
        time.sleep(min(max(0.0, poll_interval), remaining))


def send_stop_command(
    chromecast: Any,
    app_id: str | None,
    close_receiver: bool = True,
) -> bool:
    """Send STOP to the go2rtc Cast receiver if running, optionally quitting the app."""
    target_app_id = _normalize_optional_str(app_id)
    if target_app_id is None:
        return False

    current_app_id = _normalize_optional_str(getattr(chromecast, "app_id", None))
    if current_app_id is None or current_app_id.upper() != target_app_id.upper():
        return False

    should_close = bool(close_receiver)
    try:
        controller = get_or_register_controller(chromecast)
        if controller.is_active:
            controller.send_message(
                {"type": MSG_TYPE_STOP, "closeReceiver": should_close}
            )
    except Exception as exc:
        _LOGGER.debug("Ignoring STOP send error during teardown: %s", exc)

    if should_close:
        try:
            chromecast.quit_app()
        except Exception as exc:
            raise CastClientError(f"Failed to quit Cast receiver app: {exc}") from exc

    return True


async def async_send_play_command(
    hass: Any,
    chromecast: Any,
    app_id: str,
    payload: Mapping[str, Any],
) -> None:
    """Run send_play_command on Home Assistant's executor pool."""
    await hass.async_add_executor_job(send_play_command, chromecast, app_id, payload)


async def async_send_stop_command(
    hass: Any,
    chromecast: Any,
    app_id: str | None,
    close_receiver: bool = True,
) -> bool:
    """Run send_stop_command on Home Assistant's executor pool."""
    result: bool = await hass.async_add_executor_job(
        send_stop_command,
        chromecast,
        app_id,
        close_receiver,
    )
    return result
