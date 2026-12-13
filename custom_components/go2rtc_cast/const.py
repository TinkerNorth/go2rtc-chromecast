"""Constants for the go2rtc Cast Home Assistant integration."""

from __future__ import annotations

DOMAIN = "go2rtc_cast"
CAST_NAMESPACE = "urn:x-cast:com.tinkernorth.go2rtc"
BACKDROP_APP_ID = "E8C28D3C"

# Configuration keys
CONF_APP_ID = "app_id"
CONF_UPSTREAM_TYPE = "upstream_type"
CONF_GO2RTC_URL = "go2rtc_url"
CONF_EXTERNAL_URL = "external_url"
CONF_ALLOWED_ORIGINS = "allowed_origins"
CONF_TOKEN_TTL = "token_ttl"
CONF_DEFAULT_MODES = "default_modes"
CONF_USERNAME = "username"
CONF_PASSWORD = "password"

# Upstream types
UPSTREAM_TYPE_GO2RTC = "go2rtc"
UPSTREAM_TYPE_FRIGATE = "frigate"
VALID_UPSTREAM_TYPES = (UPSTREAM_TYPE_GO2RTC, UPSTREAM_TYPE_FRIGATE)

# Defaults and bounds
DEFAULT_APP_ID = "02028A0F"
DEFAULT_UPSTREAM_TYPE = UPSTREAM_TYPE_GO2RTC
DEFAULT_GO2RTC_URL = "http://127.0.0.1:1984"
DEFAULT_ALLOWED_ORIGINS = "https://go2rtc-cast.tinkernorth.com"
DEFAULT_TOKEN_TTL = 90
MIN_TOKEN_TTL = 15
MAX_TOKEN_TTL = 3600
DEFAULT_MODES = "mse,mjpeg,snapshot"
DEFAULT_MODES_TUPLE = ("mse", "mjpeg", "snapshot")
DEFAULT_MEDIA = "video,audio"
DEFAULT_AUTO_CLOSE_SEC = 60
DEFAULT_MUTED = False
DEFAULT_SHOW_STATS = False
DEFAULT_ONLY_IF_IDLE = True
DEFAULT_CLOSE_RECEIVER = True
SUPPORTED_MODES = ("mse", "webrtc", "webrtc/tcp", "mjpeg", "snapshot")

# Services and service attributes
SERVICE_CAST = "cast"
SERVICE_STOP = "stop"

ATTR_ENTITY_ID = "entity_id"
ATTR_STREAM = "stream"
ATTR_CAMERA = "camera"
ATTR_TITLE = "title"
ATTR_SUBTITLE = "subtitle"
ATTR_MODES = "modes"
ATTR_MEDIA = "media"
ATTR_MUTED = "muted"
ATTR_AUTO_CLOSE_SEC = "auto_close_sec"
ATTR_SHOW_STATS = "show_stats"
ATTR_ONLY_IF_IDLE = "only_if_idle"
ATTR_APP_ID = "app_id"
ATTR_RING_ID = "ring_id"
ATTR_CLOSE_RECEIVER = "close_receiver"

# Signed token kinds
TOKEN_KIND_WS = "ws"
TOKEN_KIND_SNAPSHOT = "snapshot"
VALID_TOKEN_KINDS = frozenset({TOKEN_KIND_WS, TOKEN_KIND_SNAPSHOT})

# HTTP proxy endpoints and limits
WS_PATH_PREFIX = "/api/go2rtc_cast/ws"
SNAPSHOT_PATH_PREFIX = "/api/go2rtc_cast/snapshot"
WS_VIEW_URL = "/api/go2rtc_cast/ws/{token}"
SNAPSHOT_VIEW_URL = "/api/go2rtc_cast/snapshot/{token}"
WS_VIEW_NAME = "api:go2rtc_cast:ws"
SNAPSHOT_VIEW_NAME = "api:go2rtc_cast:snapshot"

WS_HEARTBEAT_SEC = 20.0
WS_UPSTREAM_TIMEOUT_SEC = 10.0
WS_IDLE_TIMEOUT_SEC = 60.0
SNAPSHOT_TIMEOUT_SEC = 10.0
MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024
MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024
SIGNING_SECRET_BYTES = 32

# hass.data[DOMAIN] keys
DATA_SECRET = "secret"
DATA_CONFIG = "config"
DATA_YAML_CONFIG = "yaml_config"
DATA_ENTRY_CONFIG = "entry_config"
DATA_VIEWS_REGISTERED = "views_registered"
DATA_SERVICES_REGISTERED = "services_registered"

# Receiver wire message types
MSG_TYPE_PLAY = "PLAY"
MSG_TYPE_STOP = "STOP"

# Home Assistant permission policy constant
POLICY_READ = "read"
