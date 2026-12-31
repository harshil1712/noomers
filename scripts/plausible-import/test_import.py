"""pytest suite for the Plausible row transform."""

import importlib

import pytest

transform = importlib.import_module("import").transform


def plausible_row(**overrides):
    return {
        "timestamp": 1767225600,
        "name": "pageview",
        "user_id": 1,
        "session_id": 2,
        "hostname": "example.com",
        "pathname": "/",
        "referrer": "",
        "country_code": b"DE",
        "screen_size": "",
        "operating_system": "",
        "operating_system_version": "",
        "browser": "",
        "browser_version": "",
        "region_name": "",
        "city_name": "",
        "utm_medium": "",
        "utm_source": "",
        "utm_campaign": "",
        "utm_content": "",
        "utm_term": "",
        "meta.key": [],
        "meta.value": [],
        "revenue_reporting_amount": None,
        "revenue_reporting_currency": b"\x00\x00\x00",
        "scroll_depth": 0,
        "engagement_time": 0,
        **overrides,
    }


@pytest.mark.parametrize(
    ("plausible", "noomers"),
    [
        (("", "", ""), ("", "", "")),
        (("Microsoft Edge", "Windows", "Laptop"), ("Edge", "Windows", "desktop")),
        (("Safari", "iOS", "Mobile"), ("Mobile Safari", "iOS", "mobile")),
        (("Safari", "iPadOS", "Tablet"), ("Mobile Safari", "iOS", "tablet")),
        (("Safari", "Mac", "Desktop"), ("Safari", "Mac OS", "desktop")),
        (("Firefox", "GNU/Linux", "Desktop"), ("Firefox", "Linux", "desktop")),
        (("Chrome", "Chrome OS", "Desktop"), ("Chrome", "Chromium OS", "desktop")),
        (("Ecosia", "Android", "Mobile"), ("Ecosia", "Android", "mobile")),
    ],
)
def test_names_match_the_collector(plausible, noomers):
    browser, operating_system, screen_size = plausible
    row = plausible_row(
        browser=browser, operating_system=operating_system, screen_size=screen_size
    )
    [event] = transform([row], "site-key")
    assert (event["browser"], event["operating_system"], event["device_type"]) == noomers
