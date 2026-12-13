"""Pure-stdlib HMAC-SHA256 token minting, verification, and origin validation."""

from __future__ import annotations

import base64
import binascii
from collections.abc import Collection, Iterable
from dataclasses import dataclass
import hashlib
import hmac
import json
import re
import secrets
import time
from urllib.parse import urlsplit

from .const import (
    DEFAULT_MODES_TUPLE,
    DEFAULT_TOKEN_TTL,
    MAX_TOKEN_TTL,
    MIN_TOKEN_TTL,
    SUPPORTED_MODES,
    VALID_TOKEN_KINDS,
)

STREAM_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
CAMERA_ENTITY_RE = re.compile(r"^camera\.[a-z0-9_]{1,128}$")
APP_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TOKEN_PART_RE = re.compile(r"^[A-Za-z0-9_-]+$")
MAX_TOKEN_LENGTH = 2048
MIN_SECRET_LENGTH = 16
MAX_NONCE_LENGTH = 64
ALLOWED_PAYLOAD_KEYS = frozenset({"s", "k", "e", "n", "c"})


class TokenError(ValueError):
    """Raised when a proxy token or its parameters fail validation."""


@dataclass(frozen=True, slots=True)
class TokenPayload:
    """Verified payload embedded in a signed go2rtc Cast proxy token."""

    stream: str
    kind: str
    exp: int
    nonce: str
    camera: str | None = None


def _b64url_encode(data: bytes) -> str:
    """Encode bytes as unpadded URL-safe Base64 ASCII."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    """Decode unpadded URL-safe Base64 ASCII strictly."""
    if not encoded or not TOKEN_PART_RE.fullmatch(encoded):
        raise TokenError("Malformed token encoding")
    padding = "=" * ((4 - len(encoded) % 4) % 4)
    try:
        return base64.urlsafe_b64decode(f"{encoded}{padding}".encode("ascii"))
    except (ValueError, binascii.Error) as exc:
        raise TokenError("Malformed token encoding") from exc


def validate_secret(secret: object) -> bytes:
    """Validate that the HMAC signing secret has sufficient length."""
    if not isinstance(secret, bytes) or len(secret) < MIN_SECRET_LENGTH:
        raise TokenError(
            f"Signing secret must be bytes of at least {MIN_SECRET_LENGTH} bytes"
        )
    return secret


def validate_stream_name(stream: object) -> str:
    """Validate a go2rtc stream identifier against traversal and injection."""
    if not isinstance(stream, str):
        raise TokenError("Stream name must be a string")
    if not STREAM_NAME_RE.fullmatch(stream):
        raise TokenError("Invalid stream name")
    if stream in (".", "..") or ".." in stream:
        raise TokenError("Stream name must not contain path traversal segments")
    return stream


def validate_camera_entity_id(camera: object) -> str | None:
    """Validate an optional Home Assistant camera entity_id."""
    if camera is None or camera == "":
        return None
    if not isinstance(camera, str) or not CAMERA_ENTITY_RE.fullmatch(camera):
        raise TokenError("Invalid camera entity_id")
    return camera


def validate_app_id(app_id: object) -> str:
    """Validate a Google Cast receiver application identifier."""
    if not isinstance(app_id, str):
        raise TokenError("Cast App ID must be a string")
    cleaned = app_id.strip()
    if not cleaned or not APP_ID_RE.fullmatch(cleaned):
        raise TokenError("Invalid Cast App ID")
    return cleaned


def validate_http_url(url: object) -> str:
    """Validate an HTTP or HTTPS base URL without embedded credentials or query."""
    if not isinstance(url, str):
        raise TokenError("URL must be a string")
    candidate = url.strip()
    if not candidate or any(ch.isspace() or ord(ch) < 32 for ch in candidate):
        raise TokenError("Invalid HTTP URL")

    parsed = urlsplit(candidate)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise TokenError("URL scheme must be http or https")
    if parsed.username is not None or parsed.password is not None:
        raise TokenError("URL must not embed credentials")
    if parsed.query or parsed.fragment:
        raise TokenError("Base URL must not contain query or fragment")

    hostname = parsed.hostname
    if not hostname or "*" in hostname:
        raise TokenError("URL must contain a valid hostname")

    try:
        port = parsed.port
    except ValueError as exc:
        raise TokenError("URL contains an invalid port") from exc

    if port is not None and port <= 0:
        raise TokenError("URL contains an invalid port")

    host_formatted = f"[{hostname}]" if ":" in hostname else hostname
    netloc = host_formatted
    if port is not None and not (
        (scheme == "http" and port == 80) or (scheme == "https" and port == 443)
    ):
        netloc = f"{host_formatted}:{port}"

    clean_path = parsed.path.rstrip("/")
    return f"{scheme}://{netloc}{clean_path}"


def clamp_token_ttl(ttl: int) -> int:
    """Clamp token TTL seconds into the supported operational bounds."""
    if isinstance(ttl, bool) or not isinstance(ttl, int):
        raise TokenError("Token TTL must be an integer")
    return max(MIN_TOKEN_TTL, min(MAX_TOKEN_TTL, ttl))


def parse_modes(
    raw: str | Iterable[str] | None,
    *,
    default: tuple[str, ...] = DEFAULT_MODES_TUPLE,
    strict: bool = False,
) -> tuple[str, ...]:
    """Parse and validate ordered streaming fallback modes."""
    if raw is None:
        return tuple(default)

    if isinstance(raw, str):
        tokens = [part.strip().lower() for part in raw.split(",") if part.strip()]
    else:
        tokens = [str(part).strip().lower() for part in raw if str(part).strip()]

    modes: list[str] = []
    for item in tokens:
        if item not in SUPPORTED_MODES:
            if strict:
                raise TokenError(f"Unsupported stream mode: {item}")
            continue
        if item not in modes:
            modes.append(item)

    if not modes:
        if strict:
            raise TokenError("At least one valid stream mode is required")
        return tuple(default)

    return tuple(modes)


def mint_token(
    secret: bytes,
    *,
    stream: str,
    kind: str,
    ttl_seconds: int = DEFAULT_TOKEN_TTL,
    camera: str | None = None,
    now: float | None = None,
) -> str:
    """Mint a short-lived HMAC-SHA256 signed proxy token."""
    validated_secret = validate_secret(secret)
    validated_stream = validate_stream_name(stream)
    if kind not in VALID_TOKEN_KINDS:
        raise TokenError("Invalid token kind")
    validated_camera = validate_camera_entity_id(camera)
    if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int) or ttl_seconds <= 0:
        raise TokenError("Token TTL must be a positive integer")

    current_time = time.time() if now is None else float(now)
    exp = int(current_time) + ttl_seconds
    nonce = secrets.token_urlsafe(12)

    body: dict[str, str | int] = {
        "e": exp,
        "k": kind,
        "n": nonce,
        "s": validated_stream,
    }
    if validated_camera is not None:
        body["c"] = validated_camera

    payload_bytes = json.dumps(body, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    )
    payload_b64 = _b64url_encode(payload_bytes)
    signature = hmac.new(
        validated_secret, payload_b64.encode("ascii"), hashlib.sha256
    ).digest()
    signature_b64 = _b64url_encode(signature)
    return f"{payload_b64}.{signature_b64}"


def verify_token(
    secret: bytes,
    token: str,
    *,
    expected_kind: str | None = None,
    now: float | None = None,
) -> TokenPayload:
    """Verify an HMAC-SHA256 signed proxy token using constant-time comparison."""
    validated_secret = validate_secret(secret)
    if expected_kind is not None and expected_kind not in VALID_TOKEN_KINDS:
        raise TokenError("Invalid expected token kind")
    if not isinstance(token, str) or not token or len(token) > MAX_TOKEN_LENGTH:
        raise TokenError("Invalid token")

    parts = token.split(".")
    if len(parts) != 2:
        raise TokenError("Malformed token structure")

    payload_b64, signature_b64 = parts
    if not TOKEN_PART_RE.fullmatch(payload_b64) or not TOKEN_PART_RE.fullmatch(
        signature_b64
    ):
        raise TokenError("Malformed token characters")

    expected_signature = hmac.new(
        validated_secret, payload_b64.encode("ascii"), hashlib.sha256
    ).digest()
    provided_signature = _b64url_decode(signature_b64)

    if not hmac.compare_digest(provided_signature, expected_signature):
        raise TokenError("Invalid token signature")

    payload_raw = _b64url_decode(payload_b64)
    try:
        parsed = json.loads(payload_raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise TokenError("Invalid token payload") from exc

    if not isinstance(parsed, dict):
        raise TokenError("Invalid token payload structure")
    if not set(parsed.keys()).issubset(ALLOWED_PAYLOAD_KEYS):
        raise TokenError("Unexpected token payload fields")

    stream = validate_stream_name(parsed.get("s"))
    kind = parsed.get("k")
    if not isinstance(kind, str) or kind not in VALID_TOKEN_KINDS:
        raise TokenError("Invalid token kind")

    exp = parsed.get("e")
    if isinstance(exp, bool) or not isinstance(exp, int):
        raise TokenError("Invalid token expiration")

    nonce = parsed.get("n")
    if not isinstance(nonce, str) or not nonce or len(nonce) > MAX_NONCE_LENGTH:
        raise TokenError("Invalid token nonce")

    camera_raw = parsed.get("c")
    camera = validate_camera_entity_id(camera_raw) if camera_raw is not None else None

    current_time = time.time() if now is None else float(now)
    if current_time >= exp:
        raise TokenError("Token has expired")

    if expected_kind is not None and kind != expected_kind:
        raise TokenError("Token kind mismatch")

    return TokenPayload(
        stream=stream,
        kind=kind,
        exp=exp,
        nonce=nonce,
        camera=camera,
    )


def normalize_origin(
    origin: str, *, allow_trailing_slash: bool = False
) -> str | None:
    """Normalize an HTTP/HTTPS origin to canonical scheme://host[:port], or None."""
    if not isinstance(origin, str):
        return None
    candidate = origin.strip()
    if not candidate or any(ch.isspace() or ord(ch) < 32 for ch in candidate):
        return None

    parsed = urlsplit(candidate)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.query or parsed.fragment:
        return None

    allowed_paths = ("", "/") if allow_trailing_slash else ("",)
    if parsed.path not in allowed_paths:
        return None

    hostname = parsed.hostname
    if not hostname or "*" in hostname:
        return None

    try:
        port = parsed.port
    except ValueError:
        return None

    if port is not None and port <= 0:
        return None

    host_formatted = f"[{hostname}]" if ":" in hostname else hostname
    if port is None or (
        (scheme == "http" and port == 80) or (scheme == "https" and port == 443)
    ):
        return f"{scheme}://{host_formatted}"

    return f"{scheme}://{host_formatted}:{port}"


def parse_origin_allowlist(
    raw: str | Iterable[str] | None, *, strict: bool = False
) -> tuple[str, ...]:
    """Parse a comma/whitespace-delimited or iterable list of allowed origins."""
    if raw is None:
        return ()

    if isinstance(raw, str):
        candidates = [
            item.strip() for item in re.split(r"[\s,]+", raw) if item.strip()
        ]
    else:
        candidates = [str(item).strip() for item in raw if str(item).strip()]

    origins: list[str] = []
    for candidate in candidates:
        normalized = normalize_origin(candidate, allow_trailing_slash=True)
        if normalized is None:
            if strict:
                raise TokenError(f"Invalid origin in allowlist: {candidate}")
            continue
        if normalized not in origins:
            origins.append(normalized)

    return tuple(origins)


def is_origin_allowed(
    origin: str | None,
    allowlist: Collection[str],
    *,
    allow_missing: bool = False,
) -> bool:
    """Return True when an Origin header matches the configured origin allowlist."""
    if origin is None or (isinstance(origin, str) and not origin.strip()):
        return allow_missing

    normalized_origin = normalize_origin(origin, allow_trailing_slash=False)
    if normalized_origin is None:
        return False

    normalized_allowlist = {
        norm
        for entry in allowlist
        if (norm := normalize_origin(entry, allow_trailing_slash=True)) is not None
    }
    return normalized_origin in normalized_allowlist
