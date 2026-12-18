"""KORAIL -2000 이용제한: the provider refused us as automation.

Since mid-November 2026 KORAIL blocks automation tools on purpose. This is
not an app-update bug to patch, and knocking on it every few minutes is the
pattern that prolongs the restriction and risks the account. So the watcher
stops polling on its own, says so once, and only a manual 지금 확인 retries.
"""
from __future__ import annotations

import pytest

from worker import main, notifier, state as state_mod
from worker.adapters import korail
from worker.adapters.base import ProviderBlocked
from worker.models import Reservation, Train, Watch

REASON = "이용제한: 매크로, 데이터센터, VPN 등 미허가 도구 사용 시 이용이 제한될 수 있습니다. (HTTP 403, -2000)"


def _watch_dict(**overrides) -> dict:
    base = {
        "id": "w1", "provider": "korail", "from": "수원", "to": "서울",
        "date": "2026-12-30", "time_min": "09:00", "time_max": "12:00",
        "train_types": ["무궁화호"], "passengers": {"adult": 1},
        "seat_class": "general", "auto_reserve": False, "active": True,
    }
    base.update(overrides)
    return base


class CountingProvider:
    """Counts calls so tests can prove a blocked provider is left alone."""

    name = "korail"

    def __init__(self, search_outcome=None, login_outcome=None):
        self.search_outcome = search_outcome if search_outcome is not None else []
        self.login_outcome = login_outcome
        self.logins = 0
        self.searches = 0

    def login(self, user_id: str, password: str) -> None:
        self.logins += 1
        if isinstance(self.login_outcome, Exception):
            raise self.login_outcome

    def search(self, watch: Watch) -> list[Train]:
        self.searches += 1
        if isinstance(self.search_outcome, Exception):
            raise self.search_outcome
        return self.search_outcome

    def reserve(self, train, passengers, *, allow_waiting: bool = False) -> Reservation:
        raise AssertionError("not used")

    def paid_reservation_keys(self) -> set[str]:
        return set()


@pytest.fixture
def alerts(monkeypatch) -> list:
    got: list = []
    monkeypatch.setattr(notifier, "notify_provider_blocked",
                        lambda p, err, **kw: got.append(("blocked", p, err)))
    monkeypatch.setattr(notifier, "notify_provider_unblocked",
                        lambda p, **kw: got.append(("unblocked", p)))
    monkeypatch.setattr(notifier, "notify_search_failed",
                        lambda p, err, **kw: got.append(("search-down", p)))
    monkeypatch.setattr(notifier, "notify_login_failed",
                        lambda p, err, **kw: got.append(("login-down", p)))
    return got


def _run(cfg, s, provider, *, event="repository_dispatch", summary=None):
    main.run_watches(
        cfg, s,
        providers={"korail": provider},
        creds={"korail": ("u", "p")},
        notify_fn=lambda *a, **kw: None,
        notify_summary_fn=summary,
        now_iso="2026-12-18T15:35:00Z",
        # The throttle is not under test here; a manual run bypasses it.
        event_name=event,
    )


def _cfg(*watches) -> dict:
    return {"version": 1, "watches": list(watches) or [_watch_dict()]}


class TestBlockStopsPolling:
    def test_first_refusal_alerts_once_and_records_block(self, alerts):
        s = state_mod.empty_state()
        _run(_cfg(), s, CountingProvider(ProviderBlocked(REASON)), event="workflow_dispatch")
        assert alerts == [("blocked", "korail", REASON)]
        assert s["provider_blocks"]["korail"]["since"] == "2026-12-18T15:35:00Z"

    def test_not_reported_as_a_generic_search_failure(self, alerts):
        # The generic alert says "API 변경(앱 개편) 가능성" — wrong for -2000.
        _run(_cfg(), state_mod.empty_state(),
             CountingProvider(ProviderBlocked(REASON)), event="workflow_dispatch")
        assert ("search-down", "korail") not in alerts

    def test_stops_at_first_refusal_without_walking_other_watches(self, alerts):
        p = CountingProvider(ProviderBlocked(REASON))
        cfg = _cfg(_watch_dict(id="a"), _watch_dict(id="b", date="2026-12-31"))
        _run(cfg, state_mod.empty_state(), p, event="workflow_dispatch")
        assert p.searches == 1

    def test_automated_runs_skip_a_blocked_provider_entirely(self, alerts, monkeypatch):
        monkeypatch.setattr(main, "_skip_poll", lambda *a: False)
        s = state_mod.empty_state()
        state_mod.record_provider_block(s, "korail", "2026-12-18T15:00:00Z", REASON)
        p = CountingProvider([])
        _run(_cfg(), s, p, event="repository_dispatch")
        assert (p.logins, p.searches) == (0, 0)
        assert alerts == []

    def test_block_at_login_is_not_a_credentials_failure(self, alerts):
        s = state_mod.empty_state()
        p = CountingProvider(login_outcome=ProviderBlocked(REASON))
        _run(_cfg(), s, p, event="workflow_dispatch")
        assert alerts == [("blocked", "korail", REASON)]
        assert "login_failures" not in s or "korail" not in s["login_failures"]
        assert p.searches == 0


class TestManualRetry:
    def test_manual_check_retries_and_answers_even_if_still_blocked(self, alerts):
        s = state_mod.empty_state()
        state_mod.record_provider_block(s, "korail", "2026-12-18T15:00:00Z", REASON)
        p = CountingProvider(ProviderBlocked(REASON))
        _run(_cfg(), s, p, event="workflow_dispatch")
        assert p.searches == 1
        assert alerts == [("blocked", "korail", REASON)]
        # Still the original onset; last_seen moves.
        assert s["provider_blocks"]["korail"]["since"] == "2026-12-18T15:00:00Z"
        assert s["provider_blocks"]["korail"]["last_seen"] == "2026-12-18T15:35:00Z"

    def test_manual_success_lifts_the_block_and_says_so(self, alerts):
        s = state_mod.empty_state()
        state_mod.record_provider_block(s, "korail", "2026-12-18T15:00:00Z", REASON)
        _run(_cfg(), s, CountingProvider([]), event="workflow_dispatch")
        assert alerts == [("unblocked", "korail")]
        assert state_mod.provider_block(s, "korail") is None


    def test_lifting_sends_one_message_not_two(self, alerts, monkeypatch):
        # The 00:35 refusal left a generic search outage behind; when the
        # block lifts the user should hear "이용제한 해제" once, not that
        # plus "검색 복구".
        monkeypatch.setattr(notifier, "notify_search_recovered",
                            lambda p, **kw: alerts.append(("search-up", p)))
        s = state_mod.empty_state()
        state_mod.record_search_failure(s, "korail", "2026-12-18T15:00:00Z")
        _run(_cfg(), s, CountingProvider(ProviderBlocked(REASON)), event="workflow_dispatch")
        _run(_cfg(), s, CountingProvider([]), event="workflow_dispatch")
        assert alerts == [("blocked", "korail", REASON), ("unblocked", "korail")]


class TestNoFalseAllClear:
    def test_no_empty_summary_after_a_refused_search(self, alerts):
        # "확인 완료 · 잔여 0건" right after the refusal read as "nothing free"
        # when nothing had been searched.
        sent: list = []
        _run(_cfg(), state_mod.empty_state(), CountingProvider(ProviderBlocked(REASON)),
             event="workflow_dispatch", summary=lambda ws, **kw: sent.append(ws))
        assert sent == []

    def test_no_empty_summary_after_a_generic_search_failure(self, alerts):
        sent: list = []
        _run(_cfg(), state_mod.empty_state(), CountingProvider(RuntimeError("x")),
             event="workflow_dispatch", summary=lambda ws, **kw: sent.append(ws))
        assert sent == []

    def test_empty_summary_still_sent_when_search_worked(self, alerts):
        sent: list = []
        _run(_cfg(), state_mod.empty_state(), CountingProvider([]),
             event="workflow_dispatch", summary=lambda ws, **kw: sent.append(ws))
        assert len(sent) == 1


class TestAdapterMapping:
    def _restricted(self):
        from pykorail import AccessRestrictedError
        return AccessRestrictedError(403, "미허가 도구 사용 시 이용이 제한될 수 있습니다", "-2000")

    def test_search_refusal_becomes_provider_blocked(self):
        class _Trains:
            def search(_self, *a, **kw):
                raise self._restricted()

        p = korail.KorailProvider()
        p._client = type("C", (), {"trains": _Trains()})()
        w = Watch.model_validate(_watch_dict())
        with pytest.raises(ProviderBlocked, match="-2000"):
            p.search(w)

    def test_login_refusal_becomes_provider_blocked(self, monkeypatch):
        err = self._restricted()

        class _Client:
            def __init__(self, **kw): ...

            def login(self, *a):
                raise err

        monkeypatch.setattr(korail, "Korail", _Client)
        with pytest.raises(ProviderBlocked):
            korail.KorailProvider().login("u", "p")


class TestMessage:
    def test_blocked_message_is_honest_about_the_cause(self):
        text = notifier.format_provider_blocked("korail", REASON)
        assert "이용제한" in text and "-2000" in text
        assert "우회하지 않습니다" in text
        assert "지금 확인" in text
        assert "앱 개편" in text  # says it is NOT an app update
        assert "가능성이 높습니다" not in text
