"""Config flow and options flow for the go2rtc Cast integration."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .const import (
    CONF_ALLOWED_ORIGINS,
    CONF_APP_ID,
    CONF_DEFAULT_MODES,
    CONF_EXTERNAL_URL,
    CONF_GO2RTC_URL,
    CONF_PASSWORD,
    CONF_TOKEN_TTL,
    CONF_UPSTREAM_TYPE,
    CONF_USERNAME,
    DEFAULT_ALLOWED_ORIGINS,
    DEFAULT_APP_ID,
    DEFAULT_GO2RTC_URL,
    DEFAULT_MODES,
    DEFAULT_TOKEN_TTL,
    DEFAULT_UPSTREAM_TYPE,
    DOMAIN,
    MAX_TOKEN_TTL,
    MIN_TOKEN_TTL,
    UPSTREAM_TYPE_GO2RTC,
    VALID_UPSTREAM_TYPES,
)
from .token import (
    TokenError,
    parse_modes,
    parse_origin_allowlist,
    validate_app_id,
    validate_http_url,
)

try:
    import voluptuous as vol
    from homeassistant import config_entries
    from homeassistant.core import callback
    from homeassistant.helpers.selector import (
        SelectSelector,
        SelectSelectorConfig,
        SelectSelectorMode,
        TextSelector,
        TextSelectorConfig,
        TextSelectorType,
    )

    _HAS_HA_FLOW = True
except ImportError:
    vol = None
    _HAS_HA_FLOW = False

    def callback(func: Any) -> Any:
        """Fallback decorator when Home Assistant is not installed."""
        return func

    class _AbortFlow(Exception):
        """Fallback abort exception matching Home Assistant's AbortFlow."""

        def __init__(self, reason: str) -> None:
            self.reason = reason
            super().__init__(reason)

    class _FallbackConfigFlow:
        """Fallback ConfigFlow base when Home Assistant is not installed."""

        domain: str = ""
        VERSION: int = 1

        def __init_subclass__(
            cls, domain: str | None = None, **kwargs: Any
        ) -> None:
            super().__init_subclass__(**kwargs)
            if domain is not None:
                cls.domain = domain

        def __init__(self) -> None:
            self.unique_id: str | None = None
            self._configured_unique_ids: set[str] = set()

        async def async_set_unique_id(self, unique_id: str) -> None:
            self.unique_id = unique_id

        def _abort_if_unique_id_configured(self) -> None:
            if self.unique_id and self.unique_id in self._configured_unique_ids:
                raise _AbortFlow("already_configured")

        def async_create_entry(
            self, *, title: str, data: Mapping[str, Any]
        ) -> dict[str, Any]:
            return {"type": "create_entry", "title": title, "data": dict(data)}

        def async_show_form(
            self,
            *,
            step_id: str,
            data_schema: Any,
            errors: Mapping[str, str] | None = None,
        ) -> dict[str, Any]:
            return {
                "type": "form",
                "step_id": step_id,
                "data_schema": data_schema,
                "errors": dict(errors) if errors else {},
            }

        def async_abort(self, *, reason: str) -> dict[str, Any]:
            return {"type": "abort", "reason": reason}

    class _FallbackOptionsFlow:
        """Fallback OptionsFlow base when Home Assistant is not installed."""

        def async_create_entry(
            self, *, title: str, data: Mapping[str, Any]
        ) -> dict[str, Any]:
            return {"type": "create_entry", "title": title, "data": dict(data)}

        def async_show_form(
            self,
            *,
            step_id: str,
            data_schema: Any,
            errors: Mapping[str, str] | None = None,
        ) -> dict[str, Any]:
            return {
                "type": "form",
                "step_id": step_id,
                "data_schema": data_schema,
                "errors": dict(errors) if errors else {},
            }

    class _FallbackConfigEntriesModule:
        ConfigFlow = _FallbackConfigFlow
        OptionsFlow = _FallbackOptionsFlow

    config_entries = _FallbackConfigEntriesModule()


def validate_config_input(
    user_input: Mapping[str, Any],
) -> tuple[dict[str, Any], dict[str, str]]:
    """Validate ConfigFlow or OptionsFlow input and return (cleaned_data, errors)."""
    errors: dict[str, str] = {}
    cleaned: dict[str, Any] = {}

    try:
        cleaned[CONF_APP_ID] = validate_app_id(user_input.get(CONF_APP_ID, ""))
    except TokenError:
        errors[CONF_APP_ID] = "invalid_app_id"

    upstream_type = str(
        user_input.get(CONF_UPSTREAM_TYPE, DEFAULT_UPSTREAM_TYPE)
        or DEFAULT_UPSTREAM_TYPE
    ).strip().lower()
    if upstream_type not in VALID_UPSTREAM_TYPES:
        errors[CONF_UPSTREAM_TYPE] = "invalid_upstream_type"
    else:
        cleaned[CONF_UPSTREAM_TYPE] = upstream_type

    raw_go2rtc_url = str(user_input.get(CONF_GO2RTC_URL, "") or "").strip()
    if raw_go2rtc_url:
        try:
            cleaned[CONF_GO2RTC_URL] = validate_http_url(raw_go2rtc_url)
        except TokenError:
            errors[CONF_GO2RTC_URL] = "invalid_go2rtc_url"
    elif upstream_type == UPSTREAM_TYPE_GO2RTC:
        errors[CONF_GO2RTC_URL] = "invalid_go2rtc_url"
    else:
        cleaned[CONF_GO2RTC_URL] = ""

    raw_external_url = str(user_input.get(CONF_EXTERNAL_URL, "") or "").strip()
    if raw_external_url:
        try:
            cleaned[CONF_EXTERNAL_URL] = validate_http_url(raw_external_url)
        except TokenError:
            errors[CONF_EXTERNAL_URL] = "invalid_external_url"
    else:
        cleaned[CONF_EXTERNAL_URL] = ""

    raw_origins = user_input.get(CONF_ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS)
    try:
        parsed_origins = parse_origin_allowlist(raw_origins, strict=True)
        if not parsed_origins:
            errors[CONF_ALLOWED_ORIGINS] = "invalid_allowed_origins"
        else:
            cleaned[CONF_ALLOWED_ORIGINS] = ",".join(parsed_origins)
    except TokenError:
        errors[CONF_ALLOWED_ORIGINS] = "invalid_allowed_origins"

    raw_ttl = user_input.get(CONF_TOKEN_TTL, DEFAULT_TOKEN_TTL)
    if isinstance(raw_ttl, bool):
        errors[CONF_TOKEN_TTL] = "invalid_token_ttl"
    else:
        try:
            parsed_ttl = int(raw_ttl)
        except (TypeError, ValueError):
            errors[CONF_TOKEN_TTL] = "invalid_token_ttl"
        else:
            if MIN_TOKEN_TTL <= parsed_ttl <= MAX_TOKEN_TTL:
                cleaned[CONF_TOKEN_TTL] = parsed_ttl
            else:
                errors[CONF_TOKEN_TTL] = "invalid_token_ttl"

    raw_modes = user_input.get(CONF_DEFAULT_MODES, DEFAULT_MODES)
    try:
        parsed_modes = parse_modes(raw_modes, strict=True)
        cleaned[CONF_DEFAULT_MODES] = ",".join(parsed_modes)
    except TokenError:
        errors[CONF_DEFAULT_MODES] = "invalid_default_modes"

    cleaned[CONF_USERNAME] = str(user_input.get(CONF_USERNAME, "") or "").strip()
    cleaned[CONF_PASSWORD] = str(user_input.get(CONF_PASSWORD, "") or "")

    return cleaned, errors


def _safe_int(value: Any, fallback: int) -> int:
    """Parse an integer form value safely, falling back on invalid or boolean input."""
    if isinstance(value, bool):
        return fallback
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _build_voluptuous_schema(
    vol_mod: Any,
    resolved: Mapping[str, Any],
    *,
    upstream_selector: Any,
    password_selector: Any,
) -> Any:
    """Build a voluptuous schema with suggested_value on optional blankable fields."""
    return vol_mod.Schema(
        {
            vol_mod.Required(CONF_APP_ID, default=resolved[CONF_APP_ID]): str,
            vol_mod.Required(
                CONF_UPSTREAM_TYPE, default=resolved[CONF_UPSTREAM_TYPE]
            ): upstream_selector,
            vol_mod.Optional(
                CONF_GO2RTC_URL,
                description={"suggested_value": resolved[CONF_GO2RTC_URL]},
            ): str,
            vol_mod.Optional(
                CONF_EXTERNAL_URL,
                description={"suggested_value": resolved[CONF_EXTERNAL_URL]},
            ): str,
            vol_mod.Required(
                CONF_ALLOWED_ORIGINS, default=resolved[CONF_ALLOWED_ORIGINS]
            ): str,
            vol_mod.Required(CONF_TOKEN_TTL, default=resolved[CONF_TOKEN_TTL]): int,
            vol_mod.Required(
                CONF_DEFAULT_MODES, default=resolved[CONF_DEFAULT_MODES]
            ): str,
            vol_mod.Optional(
                CONF_USERNAME,
                description={"suggested_value": resolved[CONF_USERNAME]},
            ): str,
            vol_mod.Optional(
                CONF_PASSWORD,
                description={"suggested_value": resolved[CONF_PASSWORD]},
            ): password_selector,
        }
    )


def _build_form_schema(
    defaults: Mapping[str, Any], *, is_initial: bool = False
) -> Any:
    """Build a voluptuous form schema when HA is installed, or a dict of defaults."""
    if CONF_APP_ID in defaults:
        app_id_value = str(defaults.get(CONF_APP_ID) or "")
    else:
        app_id_value = DEFAULT_APP_ID

    if CONF_GO2RTC_URL in defaults:
        go2rtc_url_value = str(defaults.get(CONF_GO2RTC_URL) or "")
    elif is_initial:
        go2rtc_url_value = DEFAULT_GO2RTC_URL
    else:
        go2rtc_url_value = ""

    resolved = {
        CONF_APP_ID: app_id_value,
        CONF_UPSTREAM_TYPE: str(
            defaults.get(CONF_UPSTREAM_TYPE, DEFAULT_UPSTREAM_TYPE)
            or DEFAULT_UPSTREAM_TYPE
        ),
        CONF_GO2RTC_URL: go2rtc_url_value,
        CONF_EXTERNAL_URL: str(defaults.get(CONF_EXTERNAL_URL, "") or ""),
        CONF_ALLOWED_ORIGINS: str(
            defaults.get(CONF_ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS)
            or DEFAULT_ALLOWED_ORIGINS
        ),
        CONF_TOKEN_TTL: _safe_int(
            defaults.get(CONF_TOKEN_TTL, DEFAULT_TOKEN_TTL), DEFAULT_TOKEN_TTL
        ),
        CONF_DEFAULT_MODES: str(
            defaults.get(CONF_DEFAULT_MODES, DEFAULT_MODES) or DEFAULT_MODES
        ),
        CONF_USERNAME: str(defaults.get(CONF_USERNAME, "") or ""),
        CONF_PASSWORD: str(defaults.get(CONF_PASSWORD, "") or ""),
    }

    if not _HAS_HA_FLOW or vol is None:
        return resolved

    return _build_voluptuous_schema(
        vol,
        resolved,
        upstream_selector=SelectSelector(
            SelectSelectorConfig(
                options=list(VALID_UPSTREAM_TYPES),
                mode=SelectSelectorMode.DROPDOWN,
                translation_key="upstream_type",
            )
        ),
        password_selector=TextSelector(
            TextSelectorConfig(type=TextSelectorType.PASSWORD)
        ),
    )


class Go2RtcCastConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle the initial configuration flow for go2rtc Cast."""

    VERSION = 1

    async def async_step_user(
        self, user_input: Mapping[str, Any] | None = None
    ) -> Any:
        """Handle the user configuration step."""
        errors: dict[str, str] = {}
        defaults: Mapping[str, Any] = user_input if user_input is not None else {}

        if user_input is not None:
            cleaned, errors = validate_config_input(user_input)
            if not errors:
                await self.async_set_unique_id(DOMAIN)
                self._abort_if_unique_id_configured()
                return self.async_create_entry(title="go2rtc Cast", data=cleaned)

        return self.async_show_form(
            step_id="user",
            data_schema=_build_form_schema(defaults, is_initial=user_input is None),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: Any) -> Go2RtcCastOptionsFlow:
        """Return the options flow handler for an existing config entry."""
        return Go2RtcCastOptionsFlow(config_entry)


class Go2RtcCastOptionsFlow(config_entries.OptionsFlow):
    """Handle options updates for an existing go2rtc Cast config entry."""

    def __init__(self, config_entry: Any) -> None:
        self._entry = config_entry

    def _current_settings(self) -> dict[str, Any]:
        """Return merged data and options from the bound config entry."""
        entry = getattr(self, "config_entry", None) or self._entry
        merged: dict[str, Any] = {}
        if isinstance(getattr(entry, "data", None), Mapping):
            merged.update(entry.data)
        if isinstance(getattr(entry, "options", None), Mapping):
            merged.update(entry.options)
        return merged

    async def async_step_init(
        self, user_input: Mapping[str, Any] | None = None
    ) -> Any:
        """Handle editing go2rtc Cast runtime options."""
        errors: dict[str, str] = {}
        defaults: Mapping[str, Any] = (
            user_input if user_input is not None else self._current_settings()
        )

        if user_input is not None:
            cleaned, errors = validate_config_input(user_input)
            if not errors:
                return self.async_create_entry(title="", data=cleaned)

        return self.async_show_form(
            step_id="init",
            data_schema=_build_form_schema(defaults),
            errors=errors,
        )
