"""Noise killer: avoided brightness, colour temperature and hue ranges."""

from __future__ import annotations

from homeassistant.core import HomeAssistant
from homeassistant.util import color as color_util
import pytest

from custom_components.light_match.const import DOMAIN
from custom_components.light_match.noise import (
    apply_avoid,
    avoid_brightness,
    avoid_hue,
    avoid_kelvin,
    clean_avoid,
)

from .conftest import add_twin, twin_id


def _pct(b: int) -> float:
    return b * 100 / 255


# -- pure functions -------------------------------------------------------------


def test_clean_avoid() -> None:
    assert clean_avoid(None) == {}
    assert clean_avoid({}) == {}
    assert clean_avoid({"brightness": [], "hue": []}) == {}
    assert clean_avoid({"brightness": [[8, 1], [40, 45.04]], "kelvin": [["2900", 2700]]}) == {
        "brightness": [[1.0, 8.0], [40.0, 45.0]],
        "kelvin": [[2700, 2900]],
    }
    # hue ranges may wrap; the saturation floor is kept only with hue ranges
    assert clean_avoid({"hue": [[350, 10]], "min_sat": 30}) == {"hue": [[350.0, 10.0]], "min_sat": 30.0}
    assert clean_avoid({"brightness": [[1, 2]], "min_sat": 30}) == {"brightness": [[1.0, 2.0]]}
    for bad in (
        [],
        {"volume": []},
        {"brightness": [[1, 200]]},
        {"brightness": [[1]]},
        {"brightness": "1-8"},
        {"kelvin": [[True, 3000]]},
        {"hue": [[0, "nan"]]},
        {"hue": [[1, 2]], "min_sat": 120},
        {"brightness": [[i, i] for i in range(11)]},
    ):
        with pytest.raises(ValueError):
            clean_avoid(bad)


def test_brightness_moves_to_the_nearest_edge_never_off() -> None:
    ranges = [[40.0, 45.0]]  # 102-115
    assert avoid_brightness(100, ranges) == 100
    assert avoid_brightness(104, ranges) == 101
    assert avoid_brightness(114, ranges) == 116
    # a range from the lowest level (1 % counts as the lowest step) moves up
    low = [[1.0, 8.0]]  # 1-20
    assert avoid_brightness(1, low) == 21
    assert avoid_brightness(2, low) == 21
    assert avoid_brightness(19, low) == 21
    assert avoid_brightness(0 + 25, low) == 25
    # ranges that touch are crossed together
    assert avoid_brightness(20, [[1.0, 8.0], [8.0, 12.0]]) == 32
    # a range up to 100 % moves down; everything avoided leaves it alone
    assert avoid_brightness(250, [[90.0, 100.0]]) == 229
    assert avoid_brightness(50, [[0.0, 100.0]]) == 50
    assert _pct(avoid_brightness(19, low)) > 8


def test_kelvin_moves_to_the_nearest_edge_inside_the_lamp_range() -> None:
    ranges = [[2700.0, 2900.0]]
    assert avoid_kelvin(2650, ranges, 2200, 6500) == 2650
    assert avoid_kelvin(2750, ranges, 2200, 6500) == 2699
    assert avoid_kelvin(2850, ranges, 2200, 6500) == 2901
    # the lamp cannot go below 2700: the upper edge is used
    assert avoid_kelvin(2750, ranges, 2700, 6500) == 2901
    assert avoid_kelvin(3000, [[2700.0, 6500.0]], 2700, 6500) == 3000


def test_hue_moves_to_the_nearest_edge_and_wraps() -> None:
    assert avoid_hue(100, [[200.0, 220.0]]) == 100
    assert avoid_hue(205, [[200.0, 220.0]]) == 199.5
    assert avoid_hue(215, [[200.0, 220.0]]) == 220.5
    wrap = [[350.0, 10.0]]
    assert avoid_hue(355, wrap) == 349.5
    assert avoid_hue(5, wrap) == 10.5
    assert avoid_hue(0, wrap) == 10.5  # a tie goes up (clockwise)
    assert avoid_hue(30, [[0.0, 360.0]]) == 30


def test_apply_avoid_commands() -> None:
    avoid = {"brightness": [[1.0, 8.0]], "kelvin": [[2700.0, 2900.0]], "hue": [[350.0, 10.0]], "min_sat": 30.0}
    assert apply_avoid({"brightness": 5, "color_temp_kelvin": 2750}, avoid, 2200, 6500) == {
        "brightness": 21,
        "color_temp_kelvin": 2699,
    }
    assert apply_avoid({"brightness": 128, "hs_color": [5, 100]}, avoid) == {"brightness": 128, "hs_color": [10.5, 100.0]}
    # pale colours below the saturation floor keep their hue
    assert apply_avoid({"brightness": 128, "hs_color": [5, 20]}, avoid) == {"brightness": 128, "hs_color": [5, 20]}
    # channel modes: the rgb part is turned to the edge hue, white channels kept
    out = apply_avoid({"brightness": 26, "rgbw_color": [200, 25, 0, 7]}, avoid)
    hue, sat, _ = color_util.color_RGB_to_hsv(*out["rgbw_color"][:3])
    assert 10 < hue <= 12 and sat > 90
    assert out["rgbw_color"][3] == 7 and out["brightness"] == 26
    # no ranges, or nothing to move: the command is unchanged
    cmd = {"brightness": 5, "hs_color": [5, 100]}
    assert apply_avoid(cmd, {}) is cmd
    assert apply_avoid({"brightness": 128}, {"hue": [[350.0, 10.0]]}) == {"brightness": 128}
    assert apply_avoid({"brightness": 128, "rgb_color": [255, 255, 255]}, avoid)["rgb_color"] == [255, 255, 255]


# -- the twin -------------------------------------------------------------------


async def _on(hass: HomeAssistant, entity_id: str, **data) -> None:
    await hass.services.async_call("light", "turn_on", {"entity_id": entity_id, **data}, blocking=True)
    await hass.async_block_till_done()


async def test_twin_sends_quiet_values_and_reports_the_ask(hass: HomeAssistant, sources) -> None:
    entry = await add_twin(hass, "light.bulb_hs")
    twin = twin_id(hass, entry)
    src = sources["light.bulb_hs"]

    # no ranges: unchanged behaviour
    await _on(hass, twin, color_temp_kelvin=2800, brightness=10)
    plain = {k: src.calls[-1][1][k] for k in ("brightness", "color_temp_kelvin")}
    assert 1 <= plain["brightness"] <= 20 and 2700 <= plain["color_temp_kelvin"] <= 2900

    avoid = {"brightness": [[1, 8]], "kelvin": [[2700, 2900]], "hue": [[200, 220]]}
    await entry.runtime_data.async_set_avoid(avoid)
    await _on(hass, twin, color_temp_kelvin=2800, brightness=10)
    sent = src.calls[-1][1]
    assert sent["brightness"] == 21
    assert sent["color_temp_kelvin"] == 2901  # the lamp's range starts at 2700
    assert {k: sent[k] for k in plain} == apply_avoid(plain, clean_avoid(avoid), 2700, 6500)
    state = hass.states.get(twin)
    assert state.attributes["brightness"] == 10
    assert state.attributes["color_temp_kelvin"] == 2800

    await _on(hass, twin, hs_color=[210, 100], brightness=128)
    sent = src.calls[-1][1]
    assert not 200 <= sent["hs_color"][0] <= 220
    state = hass.states.get(twin)
    assert tuple(state.attributes["hs_color"]) == (210.0, 100.0)


async def test_twin_rgbw_hue_and_effect_brightness(hass: HomeAssistant, sources) -> None:
    entry = await add_twin(hass, "light.bulb_rgbw")
    twin = twin_id(hass, entry)
    src = sources["light.bulb_rgbw"]
    await entry.runtime_data.async_set_avoid({"hue": [[100, 140]], "brightness": [[40, 60]]})
    await _on(hass, twin, hs_color=[120, 100], brightness=128)
    sent = src.calls[-1][1]
    hue, _, _ = color_util.color_RGB_to_hsv(*sent["rgbw_color"][:3])
    assert not 100 <= hue <= 140
    assert not 102 <= sent["brightness"] <= 153


async def test_avoid_storage_and_websocket(hass: HomeAssistant, sources, hass_storage, hass_ws_client) -> None:
    entry = await add_twin(hass, "light.bulb_rgbw")
    client = await hass_ws_client(hass)
    avoid = {"brightness": [[8, 1]], "hue": [[350, 10]], "min_sat": 25}
    await client.send_json_auto_id({"type": f"{DOMAIN}/avoid/set", "entry_id": entry.entry_id, "avoid": avoid})
    res = await client.receive_json()
    assert res["success"]
    clean = {"brightness": [[1.0, 8.0]], "hue": [[350.0, 10.0]], "min_sat": 25.0}
    assert res["result"] == {"avoid": clean}
    assert hass_storage[f"{DOMAIN}.{entry.entry_id}"]["data"] == {"cells": {}, "avoid": clean}

    await client.send_json_auto_id({"type": f"{DOMAIN}/avoid/set", "entry_id": entry.entry_id, "avoid": {"brightness": [[1, 900]]}})
    res = await client.receive_json()
    assert res["error"]["code"] == "invalid_format"
    assert entry.runtime_data.avoid == clean

    # survives a reload, and shows in the panel's summary
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.avoid == clean
    await client.send_json_auto_id({"type": f"{DOMAIN}/entries"})
    res = await client.receive_json()
    assert res["result"]["entries"][0]["avoid"] == clean

    # calibration's raw preview is not changed by the ranges
    await client.send_json_auto_id(
        {"type": f"{DOMAIN}/preview", "entry_id": entry.entry_id, "command": {"brightness": 5}}
    )
    assert (await client.receive_json())["success"]
    assert sources["light.bulb_rgbw"].calls[-1][1]["brightness"] == 5

    # clearing removes them from storage
    await client.send_json_auto_id({"type": f"{DOMAIN}/avoid/set", "entry_id": entry.entry_id, "avoid": {}})
    assert (await client.receive_json())["result"] == {"avoid": {}}
    assert hass_storage[f"{DOMAIN}.{entry.entry_id}"]["data"] == {"cells": {}}


async def test_bad_stored_avoid_is_ignored(hass: HomeAssistant, sources, hass_storage) -> None:
    from pytest_homeassistant_custom_component.common import MockConfigEntry

    entry = MockConfigEntry(domain=DOMAIN, title="Twin", data={"source": "light.bulb_hs"}, unique_id="light.bulb_hs")
    hass_storage[f"{DOMAIN}.{entry.entry_id}"] = {
        "version": 1,
        "key": f"{DOMAIN}.{entry.entry_id}",
        "data": {"cells": {}, "avoid": {"brightness": "loud"}},
    }
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.avoid == {}


async def test_avoid_set_needs_admin(hass: HomeAssistant, sources, hass_ws_client, hass_read_only_access_token) -> None:
    entry = await add_twin(hass, "light.bulb_rgbw")
    client = await hass_ws_client(hass, hass_read_only_access_token)
    await client.send_json_auto_id({"type": f"{DOMAIN}/avoid/set", "entry_id": entry.entry_id, "avoid": {}})
    assert (await client.receive_json())["error"]["code"] == "unauthorized"
