"""Unit tests for Chromecast lookup, busy-guard, and custom namespace messaging."""

from __future__ import annotations

from dataclasses import dataclass, field
import inspect
import threading
from types import SimpleNamespace
from typing import Any
import unittest

from custom_components.go2rtc_cast.cast_client import (
    CastClientError,
    DEFAULT_READY_TIMEOUT_SEC,
    Go2RtcCastController,
    async_send_play_command,
    async_send_stop_command,
    get_or_register_controller,
    is_cast_available_for_preview,
    resolve_chromecast,
    send_play_command,
    send_stop_command,
)
from custom_components.go2rtc_cast.const import BACKDROP_APP_ID, CAST_NAMESPACE

TARGET_APP_ID = "A1B2C3D4"


class UnsupportedNamespace(Exception):
    """Test error matching pychromecast.error.UnsupportedNamespace by class name."""


class _FakeSocketClient:
    """Minimal pychromecast socket client test double."""

    def __init__(
        self,
        *,
        active_after_polls: int = 0,
        fail_first_sends: int = 0,
        hard_send_error: Exception | None = None,
    ) -> None:
        self._handlers: dict[str, Any] = {}
        self.sent_messages: list[tuple[str, dict[str, Any]]] = []
        self._active_after_polls = active_after_polls
        self._poll_count = 0
        self._fail_first_sends = fail_first_sends
        self._hard_send_error = hard_send_error

    @property
    def app_namespaces(self) -> list[str]:
        self._poll_count += 1
        if self._poll_count > self._active_after_polls:
            return [CAST_NAMESPACE]
        return []

    def send_app_message(self, namespace: str, data: dict[str, Any]) -> None:
        if self._hard_send_error is not None:
            raise self._hard_send_error
        if self._fail_first_sends > 0:
            self._fail_first_sends -= 1
            raise UnsupportedNamespace("Namespace not yet registered")
        self.sent_messages.append((namespace, data))


class _FakeChromecast:
    """Minimal pychromecast Chromecast test double."""

    def __init__(
        self,
        *,
        app_id: str | None = None,
        active_after_polls: int = 0,
        fail_first_sends: int = 0,
        hard_send_error: Exception | None = None,
        fail_start_app: bool = False,
        fail_quit_app: bool = False,
    ) -> None:
        self.app_id = app_id
        self.socket_client = _FakeSocketClient(
            active_after_polls=active_after_polls,
            fail_first_sends=fail_first_sends,
            hard_send_error=hard_send_error,
        )
        self.registered_handlers: list[Any] = []
        self.started_apps: list[str] = []
        self.quit_calls = 0
        self._fail_start_app = fail_start_app
        self._fail_quit_app = fail_quit_app

    def register_handler(self, controller: Any) -> None:
        self.registered_handlers.append(controller)
        self.socket_client._handlers[controller.namespace] = controller
        controller.registered(self.socket_client)

    def start_app(self, app_id: str) -> None:
        if self._fail_start_app:
            raise RuntimeError("Cast socket disconnected")
        self.started_apps.append(app_id)
        self.app_id = app_id

    def quit_app(self) -> None:
        if self._fail_quit_app:
            raise RuntimeError("Quit failed")
        self.quit_calls += 1
        self.app_id = None


class _FakeEntityComponent:
    """Minimal Home Assistant EntityComponent test double."""

    def __init__(self, entities: dict[str, Any]) -> None:
        self._entities = entities

    def get_entity(self, entity_id: str) -> Any | None:
        return self._entities.get(entity_id)


@dataclass
class _FakeHass:
    """Minimal Home Assistant core object for executor and data tests."""

    data: dict[str, Any] = field(default_factory=dict)
    executor_calls: list[str] = field(default_factory=list)

    async def async_add_executor_job(self, func: Any, *args: Any) -> Any:
        self.executor_calls.append(func.__name__)
        return func(*args)


class TestBusyGuard(unittest.TestCase):
    """Exhaustive tests for is_cast_available_for_preview."""

    def test_idle_and_off_with_no_app_or_backdrop_are_available(self) -> None:
        self.assertTrue(
            is_cast_available_for_preview("off", None, None, TARGET_APP_ID)
        )
        self.assertTrue(
            is_cast_available_for_preview("idle", None, None, TARGET_APP_ID)
        )
        self.assertTrue(
            is_cast_available_for_preview("off", BACKDROP_APP_ID, None, TARGET_APP_ID)
        )
        self.assertTrue(
            is_cast_available_for_preview("idle", BACKDROP_APP_ID, None, TARGET_APP_ID)
        )
        self.assertTrue(
            is_cast_available_for_preview(
                "idle", BACKDROP_APP_ID.lower(), "", TARGET_APP_ID
            )
        )

    def test_already_running_target_app_allows_seamless_camera_switch(self) -> None:
        for state in ("playing", "paused", "buffering", "idle", "on", "off"):
            self.assertTrue(
                is_cast_available_for_preview(
                    state,
                    TARGET_APP_ID,
                    "https://ha.example.com/stream",
                    TARGET_APP_ID,
                ),
                f"Expected seamless switch for state={state}",
            )
        self.assertTrue(
            is_cast_available_for_preview(
                "playing", TARGET_APP_ID.lower(), None, TARGET_APP_ID
            )
        )

    def test_busy_other_apps_and_media_are_protected(self) -> None:
        # Playing/paused/buffering another app
        self.assertFalse(
            is_cast_available_for_preview(
                "playing", "AABBCCDD", "other-media-app", TARGET_APP_ID
            )
        )
        self.assertFalse(
            is_cast_available_for_preview(
                "paused", "CA5E8412", "other-stream-episode", TARGET_APP_ID
            )
        )
        self.assertFalse(
            is_cast_available_for_preview(
                "buffering", "233637DE", "other-video-stream", TARGET_APP_ID
            )
        )
        # Idle but another app is open
        self.assertFalse(
            is_cast_available_for_preview("idle", "AABBCCDD", None, TARGET_APP_ID)
        )
        self.assertFalse(
            is_cast_available_for_preview("off", "AABBCCDD", None, TARGET_APP_ID)
        )
        # Idle with active media_content_id
        self.assertFalse(
            is_cast_available_for_preview(
                "idle", None, "https://example.com/song.mp3", TARGET_APP_ID
            )
        )
        self.assertFalse(
            is_cast_available_for_preview(
                "idle", BACKDROP_APP_ID, "active-item", TARGET_APP_ID
            )
        )
        # State "on" without target app
        self.assertFalse(
            is_cast_available_for_preview("on", BACKDROP_APP_ID, None, TARGET_APP_ID)
        )

    def test_unavailable_and_unknown_never_launch_even_with_stale_target_app(
        self,
    ) -> None:
        for state in ("unavailable", "unknown", "", None):
            self.assertFalse(
                is_cast_available_for_preview(state, None, None, TARGET_APP_ID)
            )
            self.assertFalse(
                is_cast_available_for_preview(state, TARGET_APP_ID, None, TARGET_APP_ID)
            )


class TestResolveChromecast(unittest.TestCase):
    """Tests for live Home Assistant 2026.11.3 and fallback Chromecast lookup."""

    def test_resolves_via_entity_components_get_chromecast_method(self) -> None:
        cast = _FakeChromecast()

        class _LiveHaCastEntity:
            def _get_chromecast(self) -> Any:
                return cast

        hass = _FakeHass(
            data={
                "entity_components": {
                    "media_player": _FakeEntityComponent(
                        {"media_player.living_room_tv": _LiveHaCastEntity()}
                    )
                }
            }
        )
        self.assertIs(resolve_chromecast(hass, "media_player.living_room_tv"), cast)

    def test_resolves_via_entity_components_chromecast_attribute_fallback(self) -> None:
        cast = _FakeChromecast()
        entity = SimpleNamespace(_chromecast=cast)
        hass = _FakeHass(
            data={
                "entity_components": {
                    "media_player": _FakeEntityComponent(
                        {"media_player.office_tv": entity}
                    )
                }
            }
        )
        self.assertIs(resolve_chromecast(hass, "media_player.office_tv"), cast)

    def test_resolves_via_legacy_media_player_component_and_cast_info_uuid(self) -> None:
        cast = _FakeChromecast()
        entity = SimpleNamespace(
            _chromecast=None,
            _cast_info=SimpleNamespace(uuid="uuid-tv-1"),
        )
        hass = _FakeHass(
            data={
                "media_player": _FakeEntityComponent(
                    {"media_player.bedroom_tv": entity}
                ),
                "cast": {"chromecasts": {"uuid-tv-1": cast}},
            }
        )
        self.assertIs(resolve_chromecast(hass, "media_player.bedroom_tv"), cast)

    def test_resolves_via_direct_cast_data_entity_mapping(self) -> None:
        cast = _FakeChromecast()
        hass = _FakeHass(data={"cast": {"media_player.kitchen_display": cast}})
        self.assertIs(resolve_chromecast(hass, "media_player.kitchen_display"), cast)

    def test_raises_cast_client_error_for_invalid_missing_or_failing_entity(self) -> None:
        hass = _FakeHass(data={})
        with self.assertRaises(CastClientError):
            resolve_chromecast(hass, "light.living_room")
        with self.assertRaises(CastClientError):
            resolve_chromecast(hass, "media_player.missing_tv")

        class _BrokenCastEntity:
            def _get_chromecast(self) -> Any:
                raise RuntimeError("socket closed")

        broken_hass = _FakeHass(
            data={
                "entity_components": {
                    "media_player": _FakeEntityComponent(
                        {"media_player.broken_tv": _BrokenCastEntity()}
                    )
                }
            }
        )
        with self.assertRaises(CastClientError):
            resolve_chromecast(broken_hass, "media_player.broken_tv")


class TestControllerAndCommands(unittest.IsolatedAsyncioTestCase):
    """Tests for Go2RtcCastController, send_play_command, and send_stop_command."""

    def test_controller_reused_and_receives_messages(self) -> None:
        cast = _FakeChromecast()
        first = get_or_register_controller(cast)
        second = get_or_register_controller(cast)

        self.assertIs(first, second)
        self.assertIsInstance(first, Go2RtcCastController)
        self.assertEqual(len(cast.registered_handlers), 1)
        self.assertEqual(first.namespace, CAST_NAMESPACE)

        ack = {"type": "STATUS", "state": "playing", "ringId": "ring-1"}
        self.assertTrue(first.receive_message(None, ack))
        self.assertEqual(first.last_message, ack)

    def test_controller_reused_for_set_based_pychromecast_handlers_and_thread_safe(
        self,
    ) -> None:
        # Real pychromecast SocketClient._handlers maps namespace -> set[BaseController]
        cast = _FakeChromecast()
        other_controller = object()
        existing = Go2RtcCastController()
        existing.registered(cast.socket_client)
        cast.socket_client._handlers[CAST_NAMESPACE] = {other_controller, existing}

        reused = get_or_register_controller(cast)
        self.assertIs(reused, existing)
        self.assertEqual(len(cast.registered_handlers), 0)

        # Concurrent registration across threads registers only once
        fresh_cast = _FakeChromecast()
        results: list[Go2RtcCastController] = []
        barrier = threading.Barrier(4)

        def _worker() -> None:
            barrier.wait()
            results.append(get_or_register_controller(fresh_cast))

        threads = [threading.Thread(target=_worker) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        self.assertEqual(len(results), 4)
        self.assertEqual(len(fresh_cast.registered_handlers), 1)
        self.assertTrue(all(ctrl is results[0] for ctrl in results))

    def test_send_play_command_default_cold_launch_timeout_is_ten_seconds(self) -> None:
        self.assertEqual(DEFAULT_READY_TIMEOUT_SEC, 10.0)
        sig = inspect.signature(send_play_command)
        self.assertEqual(sig.parameters["ready_timeout"].default, 10.0)

    def test_send_play_command_launches_and_sends_payload(self) -> None:
        cast = _FakeChromecast()
        payload = {
            "type": "PLAY",
            "wsUrl": "wss://ha.example.com/api/go2rtc_cast/ws/token-ws-1",
            "snapshotUrl": "https://ha.example.com/api/go2rtc_cast/snapshot/token-snap-1",
            "title": "Front Door",
            "subtitle": "Doorbell pressed",
            "modes": ["mse", "mjpeg", "snapshot"],
            "media": "video,audio",
            "muted": True,
            "autoCloseSec": 60,
            "showStats": False,
            "ringId": "ring-1",
        }
        send_play_command(
            cast, TARGET_APP_ID, payload, ready_timeout=0.5, poll_interval=0.001
        )

        self.assertEqual(cast.started_apps, [TARGET_APP_ID])
        self.assertEqual(len(cast.socket_client.sent_messages), 1)
        sent_ns, sent_data = cast.socket_client.sent_messages[0]
        self.assertEqual(sent_ns, CAST_NAMESPACE)
        self.assertEqual(sent_data, payload)

    def test_send_play_command_waits_for_cold_launch_and_retries_transient_error(
        self,
    ) -> None:
        cast = _FakeChromecast(active_after_polls=2, fail_first_sends=1)
        payload = {"type": "PLAY", "ringId": "ring-cold"}

        send_play_command(
            cast, TARGET_APP_ID, payload, ready_timeout=1.0, poll_interval=0.001
        )
        self.assertEqual(cast.started_apps, [TARGET_APP_ID])
        self.assertEqual(cast.socket_client.sent_messages, [(CAST_NAMESPACE, payload)])

    def test_send_play_command_error_paths(self) -> None:
        cast = _FakeChromecast()
        with self.assertRaises(CastClientError):
            send_play_command(cast, "", {"type": "PLAY"})
        with self.assertRaises(CastClientError):
            send_play_command(cast, TARGET_APP_ID, {"type": "STOP"})

        failing_start = _FakeChromecast(fail_start_app=True)
        with self.assertRaises(CastClientError):
            send_play_command(failing_start, TARGET_APP_ID, {"type": "PLAY"})

        never_ready = _FakeChromecast(active_after_polls=999)
        with self.assertRaises(CastClientError):
            send_play_command(
                never_ready,
                TARGET_APP_ID,
                {"type": "PLAY"},
                ready_timeout=0.01,
                poll_interval=0.002,
            )

        hard_fail = _FakeChromecast(hard_send_error=RuntimeError("broken pipe"))
        with self.assertRaises(CastClientError):
            send_play_command(
                hard_fail,
                TARGET_APP_ID,
                {"type": "PLAY"},
                ready_timeout=0.1,
                poll_interval=0.002,
            )

    def test_send_stop_command_behavior(self) -> None:
        # Running our app with close_receiver=True
        cast = _FakeChromecast(app_id=TARGET_APP_ID)
        stopped = send_stop_command(cast, TARGET_APP_ID, close_receiver=True)
        self.assertTrue(stopped)
        self.assertEqual(
            cast.socket_client.sent_messages,
            [(CAST_NAMESPACE, {"type": "STOP", "closeReceiver": True})],
        )
        self.assertEqual(cast.quit_calls, 1)
        self.assertIsNone(cast.app_id)

        # Running our app with close_receiver=False sends explicit closeReceiver=False
        cast_keep_open = _FakeChromecast(app_id=TARGET_APP_ID)
        stopped_keep = send_stop_command(
            cast_keep_open, TARGET_APP_ID, close_receiver=False
        )
        self.assertTrue(stopped_keep)
        self.assertEqual(
            cast_keep_open.socket_client.sent_messages,
            [(CAST_NAMESPACE, {"type": "STOP", "closeReceiver": False})],
        )
        self.assertEqual(cast_keep_open.quit_calls, 0)

        # Running another app must NEVER be interrupted!
        cast_other = _FakeChromecast(app_id="AABBCCDD")
        self.assertFalse(send_stop_command(cast_other, TARGET_APP_ID))
        self.assertEqual(cast_other.socket_client.sent_messages, [])
        self.assertEqual(cast_other.quit_calls, 0)
        self.assertEqual(cast_other.app_id, "AABBCCDD")

        # Empty or None app_id must fail closed and NEVER quit an unrelated app!
        self.assertFalse(send_stop_command(cast_other, ""))
        self.assertFalse(send_stop_command(cast_other, "   "))
        self.assertFalse(send_stop_command(cast_other, None))
        self.assertEqual(cast_other.socket_client.sent_messages, [])
        self.assertEqual(cast_other.quit_calls, 0)
        self.assertEqual(cast_other.app_id, "AABBCCDD")

        # Already idle
        cast_idle = _FakeChromecast(app_id=None)
        self.assertFalse(send_stop_command(cast_idle, TARGET_APP_ID))
        self.assertEqual(cast_idle.quit_calls, 0)

        # Quit failure raises CastClientError
        cast_quit_err = _FakeChromecast(app_id=TARGET_APP_ID, fail_quit_app=True)
        with self.assertRaises(CastClientError):
            send_stop_command(cast_quit_err, TARGET_APP_ID, close_receiver=True)

    async def test_async_wrappers_offload_to_executor(self) -> None:
        hass = _FakeHass()
        cast = _FakeChromecast()
        payload = {"type": "PLAY", "ringId": "ring-async"}

        await async_send_play_command(hass, cast, TARGET_APP_ID, payload)
        self.assertEqual(hass.executor_calls, ["send_play_command"])
        self.assertEqual(cast.app_id, TARGET_APP_ID)

        did_stop = await async_send_stop_command(
            hass, cast, TARGET_APP_ID, close_receiver=True
        )
        self.assertTrue(did_stop)
        self.assertEqual(hass.executor_calls, ["send_play_command", "send_stop_command"])


if __name__ == "__main__":
    unittest.main()
