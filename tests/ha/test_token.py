"""Unit tests for signed proxy tokens, stream validation, and origin allowlists."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import unittest

from custom_components.go2rtc_cast.token import (
    TokenError,
    TokenPayload,
    clamp_token_ttl,
    is_origin_allowed,
    mint_token,
    normalize_origin,
    parse_modes,
    parse_origin_allowlist,
    validate_app_id,
    validate_camera_entity_id,
    validate_http_url,
    validate_secret,
    validate_stream_name,
    verify_token,
)

TEST_SECRET = bytes(range(32))
OTHER_SECRET = bytes(range(32, 64))


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(f"{segment}{padding}".encode("ascii"))


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _sign_raw_payload(secret: bytes, payload_obj: object) -> str:
    encoded = _b64url_encode(
        json.dumps(payload_obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    sig = hmac.new(secret, encoded.encode("ascii"), hashlib.sha256).digest()
    return f"{encoded}.{_b64url_encode(sig)}"


class TestTokenMintAndVerify(unittest.TestCase):
    """Tests for HMAC-SHA256 token minting, verification, and security guards."""

    def test_ws_token_roundtrip_and_wire_payload_keys(self) -> None:
        token = mint_token(
            TEST_SECRET,
            stream="front_door.hd-1",
            kind="ws",
            ttl_seconds=90,
            now=1_700_000_000.0,
        )
        payload = verify_token(
            TEST_SECRET, token, expected_kind="ws", now=1_700_000_050.0
        )

        self.assertIsInstance(payload, TokenPayload)
        self.assertEqual(payload.stream, "front_door.hd-1")
        self.assertEqual(payload.kind, "ws")
        self.assertEqual(payload.exp, 1_700_000_090)
        self.assertIsNone(payload.camera)
        self.assertTrue(payload.nonce)

        encoded_body = token.split(".")[0]
        raw_body = json.loads(_b64url_decode(encoded_body).decode("utf-8"))
        self.assertEqual(set(raw_body.keys()), {"s", "k", "e", "n"})
        self.assertEqual(raw_body["s"], "front_door.hd-1")
        self.assertEqual(raw_body["k"], "ws")
        self.assertEqual(raw_body["e"], 1_700_000_090)

    def test_snapshot_token_includes_optional_camera(self) -> None:
        token = mint_token(
            TEST_SECRET,
            stream="front_door",
            kind="snapshot",
            ttl_seconds=60,
            camera="camera.front_door",
            now=1_700_000_000.0,
        )
        payload = verify_token(
            TEST_SECRET, token, expected_kind="snapshot", now=1_700_000_010.0
        )
        self.assertEqual(payload.stream, "front_door")
        self.assertEqual(payload.kind, "snapshot")
        self.assertEqual(payload.camera, "camera.front_door")

        raw_body = json.loads(_b64url_decode(token.split(".")[0]).decode("utf-8"))
        self.assertEqual(raw_body["c"], "camera.front_door")

    def test_nonces_are_unique_for_identical_inputs(self) -> None:
        first = mint_token(
            TEST_SECRET, stream="front_door", kind="ws", now=1_700_000_000.0
        )
        second = mint_token(
            TEST_SECRET, stream="front_door", kind="ws", now=1_700_000_000.0
        )
        self.assertNotEqual(first, second)
        p1 = verify_token(TEST_SECRET, first, now=1_700_000_001.0)
        p2 = verify_token(TEST_SECRET, second, now=1_700_000_001.0)
        self.assertNotEqual(p1.nonce, p2.nonce)

    def test_expiry_boundaries(self) -> None:
        token = mint_token(
            TEST_SECRET,
            stream="driveway",
            kind="ws",
            ttl_seconds=30,
            now=1_700_000_000.0,
        )
        valid = verify_token(TEST_SECRET, token, now=1_700_000_029.9)
        self.assertEqual(valid.stream, "driveway")

        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, token, now=1_700_000_030.0)

        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, token, now=1_700_000_100.0)

    def test_kind_mismatch_rejected(self) -> None:
        ws_token = mint_token(
            TEST_SECRET, stream="patio", kind="ws", now=1_700_000_000.0
        )
        snap_token = mint_token(
            TEST_SECRET, stream="patio", kind="snapshot", now=1_700_000_000.0
        )

        with self.assertRaises(TokenError):
            verify_token(
                TEST_SECRET, ws_token, expected_kind="snapshot", now=1_700_000_005.0
            )
        with self.assertRaises(TokenError):
            verify_token(
                TEST_SECRET, snap_token, expected_kind="ws", now=1_700_000_005.0
            )
        with self.assertRaises(TokenError):
            verify_token(
                TEST_SECRET, ws_token, expected_kind="invalid", now=1_700_000_005.0
            )

    def test_tampering_and_wrong_secret_rejected(self) -> None:
        token = mint_token(
            TEST_SECRET, stream="front_door", kind="ws", now=1_700_000_000.0
        )
        body_part, sig_part = token.split(".")

        with self.assertRaises(TokenError):
            verify_token(OTHER_SECRET, token, now=1_700_000_005.0)

        flipped_sig = ("A" if sig_part[0] != "A" else "B") + sig_part[1:]
        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, f"{body_part}.{flipped_sig}", now=1_700_000_005.0)

        flipped_body = ("A" if body_part[0] != "A" else "B") + body_part[1:]
        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, f"{flipped_body}.{sig_part}", now=1_700_000_005.0)

        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, f"{body_part}.{sig_part[:-4]}", now=1_700_000_005.0)

    def test_malformed_tokens_and_payload_structure_rejected(self) -> None:
        for bad_token in (
            "",
            "no-dot-separator",
            "a.b.c",
            "bad!chars.sig",
            "body.bad!chars",
            "a" * 3000,
        ):
            with self.assertRaises(TokenError):
                verify_token(TEST_SECRET, bad_token, now=1_700_000_005.0)

        # Signed non-dict JSON payload
        non_dict_token = _sign_raw_payload(TEST_SECRET, ["not", "a", "dict"])
        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, non_dict_token, now=1_700_000_005.0)

        # Signed payload with unexpected extra key
        extra_key_token = _sign_raw_payload(
            TEST_SECRET,
            {"s": "cam", "k": "ws", "e": 1_700_000_090, "n": "abc", "x": 1},
        )
        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, extra_key_token, now=1_700_000_005.0)

        # Signed payload with boolean exp or invalid kind or missing nonce
        for bad_payload in (
            {"s": "cam", "k": "ws", "e": True, "n": "abc"},
            {"s": "cam", "k": "other", "e": 1_700_000_090, "n": "abc"},
            {"s": "cam", "k": "ws", "e": 1_700_000_090, "n": ""},
            {"s": "../etc", "k": "ws", "e": 1_700_000_090, "n": "abc"},
            {"s": "cam", "k": "ws", "e": 1_700_000_090, "n": "abc", "c": "light.bad"},
        ):
            signed = _sign_raw_payload(TEST_SECRET, bad_payload)
            with self.assertRaises(TokenError):
                verify_token(TEST_SECRET, signed, now=1_700_000_005.0)

        # Signed invalid UTF-8 / JSON bytes
        bad_bytes_b64 = _b64url_encode(b"\xff\xfenot-json")
        bad_sig = _b64url_encode(
            hmac.new(TEST_SECRET, bad_bytes_b64.encode("ascii"), hashlib.sha256).digest()
        )
        with self.assertRaises(TokenError):
            verify_token(TEST_SECRET, f"{bad_bytes_b64}.{bad_sig}", now=1_700_000_005.0)

    def test_mint_argument_validation(self) -> None:
        with self.assertRaises(TokenError):
            validate_secret(b"short")
        with self.assertRaises(TokenError):
            mint_token(TEST_SECRET, stream="cam", kind="bad")
        with self.assertRaises(TokenError):
            mint_token(TEST_SECRET, stream="cam", kind="ws", ttl_seconds=0)
        with self.assertRaises(TokenError):
            mint_token(TEST_SECRET, stream="cam", kind="ws", ttl_seconds=-10)
        with self.assertRaises(TokenError):
            mint_token(TEST_SECRET, stream="cam", kind="ws", ttl_seconds=True)


class TestValidatorsAndOrigins(unittest.TestCase):
    """Tests for stream names, camera IDs, URLs, modes, and origin allowlists."""

    def test_stream_name_validation(self) -> None:
        self.assertEqual(validate_stream_name("front_door"), "front_door")
        self.assertEqual(validate_stream_name("Cam.01-HD_sub"), "Cam.01-HD_sub")
        max_len = "a" * 128
        self.assertEqual(validate_stream_name(max_len), max_len)

        for invalid in (
            "",
            "a" * 129,
            ".",
            "..",
            "../secret",
            "front..door",
            "front/door",
            "front\\door",
            "front?src=other",
            "front#frag",
            "front door",
            "front\ndoor",
            123,
        ):
            with self.assertRaises(TokenError, msg=f"Expected rejection for {invalid!r}"):
                validate_stream_name(invalid)

    def test_camera_entity_validation(self) -> None:
        self.assertIsNone(validate_camera_entity_id(None))
        self.assertIsNone(validate_camera_entity_id(""))
        self.assertEqual(
            validate_camera_entity_id("camera.front_door_1"), "camera.front_door_1"
        )
        for invalid in (
            "media_player.living_room",
            "camera.FrontDoor",
            "camera.",
            "camera.front/door",
            "camera.front?a=1",
            123,
        ):
            with self.assertRaises(TokenError):
                validate_camera_entity_id(invalid)

    def test_app_id_and_http_url_and_modes_validation(self) -> None:
        self.assertEqual(validate_app_id(" 1234ABCD "), "1234ABCD")
        self.assertEqual(validate_app_id("custom_app-1"), "custom_app-1")
        for bad_app in ("", "   ", "bad app", "bad/app", "a" * 65, 123):
            with self.assertRaises(TokenError):
                validate_app_id(bad_app)

        self.assertEqual(
            validate_http_url("http://192.0.2.10:1984/"), "http://192.0.2.10:1984"
        )
        self.assertEqual(
            validate_http_url("https://ha.example.com:443/"), "https://ha.example.com"
        )
        self.assertEqual(
            validate_http_url("https://ha.example.com/subpath/"),
            "https://ha.example.com/subpath",
        )
        self.assertEqual(
            validate_http_url("http://[2001:db8::1]:1984/"), "http://[2001:db8::1]:1984"
        )
        for bad_url in (
            "",
            "ws://192.0.2.10:1984",
            "javascript:alert(1)",
            "http://user:pass@192.0.2.10:1984",
            "http://192.0.2.10:1984?foo=1",
            "http://192.0.2.10:1984#frag",
            "http://192.0.2.10:99999",
            "http://192.0.2.10:0",
            "http://*.example.com",
            "http://bad host.example.com",
            123,
        ):
            with self.assertRaises(TokenError, msg=f"Expected rejection for {bad_url!r}"):
                validate_http_url(bad_url)

        self.assertEqual(clamp_token_ttl(5), 15)
        self.assertEqual(clamp_token_ttl(90), 90)
        self.assertEqual(clamp_token_ttl(9999), 3600)
        with self.assertRaises(TokenError):
            clamp_token_ttl(True)

        self.assertEqual(
            parse_modes("MSE, webrtc, webrtc/tcp, mjpeg, mse, unknown"),
            ("mse", "webrtc", "webrtc/tcp", "mjpeg"),
        )
        self.assertEqual(
            parse_modes("webrtc,webrtc/tcp,snapshot", strict=True),
            ("webrtc", "webrtc/tcp", "snapshot"),
        )
        self.assertEqual(parse_modes(None), ("mse", "mjpeg", "snapshot"))
        self.assertEqual(parse_modes("invalid"), ("mse", "mjpeg", "snapshot"))
        with self.assertRaises(TokenError):
            parse_modes("mse,rtsp", strict=True)
        with self.assertRaises(TokenError):
            parse_modes("", strict=True)

    def test_origin_normalization_allowlist_and_matching(self) -> None:
        self.assertEqual(
            normalize_origin("HTTPS://go2rtc-cast.tinkernorth.com:443"),
            "https://go2rtc-cast.tinkernorth.com",
        )
        self.assertEqual(
            normalize_origin("http://example.com:80"),
            "http://example.com",
        )
        self.assertEqual(
            normalize_origin("https://example.com:8443"),
            "https://example.com:8443",
        )
        self.assertEqual(
            normalize_origin("https://[2001:db8::1]:8443"),
            "https://[2001:db8::1]:8443",
        )
        self.assertIsNone(normalize_origin("https://example.com/"))
        self.assertEqual(
            normalize_origin("https://example.com/", allow_trailing_slash=True),
            "https://example.com",
        )

        for bad_origin in (
            "",
            "*",
            "null",
            "javascript:alert(1)",
            "ftp://example.com",
            "https://user:pass@example.com",
            "https://example.com/path",
            "https://example.com?q=1",
            "https://example.com#hash",
            "https://*.example.com",
            "https://example.com:0",
            "https://example.com:99999",
            "https://bad host.example.com",
        ):
            self.assertIsNone(normalize_origin(bad_origin), f"Bad origin: {bad_origin!r}")

        allowlist = parse_origin_allowlist(
            "https://go2rtc-cast.tinkernorth.com/, https://example.com:8443, *, invalid, https://go2rtc-cast.tinkernorth.com:443"
        )
        self.assertEqual(
            allowlist,
            ("https://go2rtc-cast.tinkernorth.com", "https://example.com:8443"),
        )

        with self.assertRaises(TokenError):
            parse_origin_allowlist("https://example.com, *", strict=True)

        self.assertTrue(
            is_origin_allowed("https://go2rtc-cast.tinkernorth.com", allowlist)
        )
        self.assertTrue(
            is_origin_allowed("https://go2rtc-cast.tinkernorth.com:443", allowlist)
        )
        self.assertTrue(is_origin_allowed("https://example.com:8443", allowlist))

        # Scheme, port, and subdomain spoofing must be rejected
        self.assertFalse(
            is_origin_allowed("http://go2rtc-cast.tinkernorth.com", allowlist)
        )
        self.assertFalse(
            is_origin_allowed("https://go2rtc-cast.tinkernorth.com:8443", allowlist)
        )
        self.assertFalse(
            is_origin_allowed(
                "https://go2rtc-cast.tinkernorth.com.evil.example", allowlist
            )
        )
        self.assertFalse(is_origin_allowed("https://example.com", allowlist))
        self.assertFalse(is_origin_allowed("https://example.com/path", allowlist))

        # Missing/empty origin behavior
        self.assertFalse(is_origin_allowed(None, allowlist))
        self.assertFalse(is_origin_allowed("", allowlist))
        self.assertTrue(is_origin_allowed(None, allowlist, allow_missing=True))
        self.assertTrue(is_origin_allowed("", allowlist, allow_missing=True))


if __name__ == "__main__":
    unittest.main()
