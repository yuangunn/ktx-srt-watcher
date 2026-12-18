"""In-memory poll state: what we have already notified about, what is
pending, which logins are broken.

State is a plain dict.  Reading and writing it is remote.py's job — it lives
in CF KV, not on disk, so nothing here touches the filesystem.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Iterable


def empty_state() -> dict[str, Any]:
    """A fresh state.  Returned as a new dict every call — callers mutate it."""
    return {"last_run": None, "watches": {}}


def get_notified_ids(state: dict[str, Any], watch_id: str) -> set[str]:
    return set(state.get("watches", {}).get(watch_id, {}).get("notified_train_ids", []))


def add_notified_ids(state: dict[str, Any], watch_id: str, train_ids: Iterable[str]) -> None:
    entry = _entry(state, watch_id)
    merged = set(entry.get("notified_train_ids", []))
    merged.update(train_ids)
    entry["notified_train_ids"] = sorted(merged)


def mark_run(state: dict[str, Any], when: str) -> None:
    state["last_run"] = when


# Keep at most this many poll-history entries (≈ a month of real polls at
# a 15-min cadence is ~2900, but stats only need 30 days; cap generously).
POLL_HISTORY_MAX = 2000


def record_poll(state: dict[str, Any], when: str, seats_found: int) -> None:
    """Append one *actual* poll to poll_history.

    Only non-skipped runs call this, so poll_history reflects real Korail/SRT
    polls (not GHA trigger ticks). The PWA stats read this instead of counting
    workflow runs, so throttled/skip runs never inflate the numbers.
    Each entry: {"t": ISO8601, "seats": int}. Capped at POLL_HISTORY_MAX.
    """
    hist = state.setdefault("poll_history", [])
    hist.append({"t": when, "seats": int(seats_found)})
    if len(hist) > POLL_HISTORY_MAX:
        del hist[: len(hist) - POLL_HISTORY_MAX]


def is_auto_reserve_disabled(state: dict[str, Any], watch_id: str) -> bool:
    """True if auto-reserve was self-disabled for this watch after a success.

    The worker never writes config (the PWA owns it), so a one-shot
    auto-reserve is remembered in state instead. The PWA still shows the
    config's auto_reserve flag; the user re-enables from the app when they want
    another reservation.
    """
    return watch_id in (state.get("auto_reserve_disabled") or [])


def disable_auto_reserve(state: dict[str, Any], watch_id: str) -> None:
    lst = state.setdefault("auto_reserve_disabled", [])
    if watch_id not in lst:
        lst.append(watch_id)


def enable_auto_reserve(state: dict[str, Any], watch_id: str) -> None:
    """Re-arm auto-reserve (hold expired unpaid → the seat is back in the pool)."""
    lst = state.get("auto_reserve_disabled")
    if lst and watch_id in lst:
        lst.remove(watch_id)


def set_pending_reservation(
    state: dict[str, Any], watch_id: str, reservation_id: str, deadline_iso: str | None,
    journey: str = "",
) -> None:
    """Remember the hold we just placed so a later run can judge its outcome.

    Cleared when the reservation is confirmed paid (job done) or when the hold
    expires unpaid (auto-reserve re-arms).

    `journey` is a train_no|YYYYMMDD key. The reservation id alone cannot
    settle the question for Korail — its issued tickets carry no PNR — so the
    journey is what the paid check actually matches on there.
    """
    state.setdefault("pending_reservations", {})[watch_id] = {
        "id": reservation_id,
        "deadline": deadline_iso,
        "journey": journey,
    }


def get_pending_reservation(state: dict[str, Any], watch_id: str) -> dict[str, Any] | None:
    return (state.get("pending_reservations") or {}).get(watch_id)


def clear_pending_reservation(state: dict[str, Any], watch_id: str) -> None:
    pend = state.get("pending_reservations")
    if pend and watch_id in pend:
        del pend[watch_id]


# Re-alert about a still-broken login or search once a day. Alerting every
# poll would be ~48 messages/day and get muted; alerting only once means a
# failure noticed at 3am and dismissed half-asleep is never raised again.
LOGIN_ALERT_REPEAT_HOURS = 24


def _record_outage(state: dict[str, Any], bucket: str, provider: str, when: str) -> bool:
    """Remember a provider-level outage. True if the caller should alert now.

    First occurrence alerts immediately; a persisting one re-alerts every
    LOGIN_ALERT_REPEAT_HOURS. Outages of this kind are the quietest possible
    failures: the run still succeeds, the state timestamp still advances, so
    neither the heartbeat nor the health card notices — the watcher simply
    stops checking that provider. Login was the first of the family; the
    코레일+ MACRO search rejection proved the same hole exists after login.
    """
    failures = state.setdefault(bucket, {})
    entry = failures.get(provider)
    if entry is None:
        failures[provider] = {"since": when, "notified_at": when}
        return True
    last = _parse_iso(entry.get("notified_at"))
    now = _parse_iso(when)
    if last is None or now is None:
        return False
    if (now - last).total_seconds() >= LOGIN_ALERT_REPEAT_HOURS * 3600:
        entry["notified_at"] = when
        return True
    return False


def _clear_outage(state: dict[str, Any], bucket: str, provider: str) -> bool:
    """Called when the provider works again. True if it had been failing, so
    the caller can say it is back — otherwise the user is left wondering."""
    failures = state.get(bucket) or {}
    if provider in failures:
        del failures[provider]
        return True
    return False


def record_login_failure(state: dict[str, Any], provider: str, when: str) -> bool:
    return _record_outage(state, "login_failures", provider, when)


def clear_login_failure(state: dict[str, Any], provider: str) -> bool:
    return _clear_outage(state, "login_failures", provider)


def record_search_failure(state: dict[str, Any], provider: str, when: str) -> bool:
    """Every watch of the provider failed this poll — login fine, search dead."""
    return _record_outage(state, "search_failures", provider, when)


def clear_search_failure(state: dict[str, Any], provider: str) -> bool:
    return _clear_outage(state, "search_failures", provider)


def record_provider_block(state: dict[str, Any], provider: str, when: str, reason: str) -> bool:
    """The provider refused us as automation (KORAIL -2000). True if newly
    blocked. Unlike the outages above there is no daily re-alert: automated
    polling stops while this entry exists, so there is nothing to re-report."""
    blocks = state.setdefault("provider_blocks", {})
    entry = blocks.get(provider)
    if entry is not None:
        entry["last_seen"] = when
        return False
    blocks[provider] = {"since": when, "last_seen": when, "reason": reason[:300]}
    return True


def provider_block(state: dict[str, Any], provider: str) -> dict[str, Any] | None:
    return (state.get("provider_blocks") or {}).get(provider)


def clear_provider_block(state: dict[str, Any], provider: str) -> bool:
    return _clear_outage(state, "provider_blocks", provider)


def has_outage(state: dict[str, Any], provider: str) -> bool:
    """Whether the provider is currently not being searched at all."""
    return any(
        provider in (state.get(bucket) or {})
        for bucket in ("login_failures", "search_failures", "provider_blocks")
    )


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, TypeError, AttributeError):
        return None


def mark_check(state: dict[str, Any], watch_id: str, when: str) -> None:
    _entry(state, watch_id)["last_check"] = when


def set_watch_date(state: dict[str, Any], watch_id: str, watch_date: str) -> None:
    _entry(state, watch_id)["watch_date"] = watch_date


def prune_past_dates(state: dict[str, Any], today: str) -> None:
    watches = state.get("watches", {})
    expired = [wid for wid, entry in watches.items() if entry.get("watch_date") and entry["watch_date"] < today]
    for wid in expired:
        del watches[wid]
    # Drop stale auto-reserve-disable flags for watches that no longer exist.
    disabled = state.get("auto_reserve_disabled")
    if disabled:
        state["auto_reserve_disabled"] = [w for w in disabled if w in watches]


def prune_orphan_flags(state: dict[str, Any], config_watch_ids: Iterable[str]) -> None:
    """Drop per-watch flags whose watch is no longer in config.json.

    Editing a watch in the PWA mints a fresh id, so the old id lingers in
    state until its travel date passes — carrying a disable flag that matches
    nothing.  Keying the cleanup on config (not on state["watches"]) clears it
    immediately.  Pass *every* config watch id, active or not: deactivating a
    watch must not silently re-arm its auto-reserve.
    """
    known = set(config_watch_ids)
    disabled = state.get("auto_reserve_disabled")
    if disabled:
        state["auto_reserve_disabled"] = [w for w in disabled if w in known]
    pending = state.get("pending_reservations")
    if pending:
        for wid in [w for w in pending if w not in known]:
            del pending[wid]


def _entry(state: dict[str, Any], watch_id: str) -> dict[str, Any]:
    watches = state.setdefault("watches", {})
    return watches.setdefault(watch_id, {"last_check": None, "notified_train_ids": []})

