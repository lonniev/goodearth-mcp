"""A block names its own page, so an agent can store a link to it elsewhere."""

from __future__ import annotations

import asyncio

import pytest

from goodearth_mcp import block_store as bs

from .block_vault import BlockVault

GEO = {"lat": 44.17, "lon": -73.25, "radius_m": 30}


@pytest.fixture
def vault(monkeypatch):
    v = BlockVault()

    async def vault_for():
        return v

    monkeypatch.setattr(bs, "_cipher", None)
    monkeypatch.setattr(bs, "_vault_for", vault_for)
    return v


def save(**kw):
    return asyncio.run(bs.save_blocks("npub1x", [bs.BlockSpec(geometry=GEO, **kw)]))[0]


def test_the_link_names_this_plot_and_says_nothing_else(vault):
    b = save(name="Frogdale Farm")
    assert b["permalink"] == f"https://goodearth.tollbooth-dpyc.com/#/plots?block={b['block_id']}"
    assert "npub" not in b["permalink"]
    assert "Frogdale" not in b["permalink"]


def test_a_rename_keeps_the_link(vault):
    first = save(name="Frogdale Farm")
    assert save(name="Home Farm", block_id=first["block_id"])["permalink"] == first["permalink"]


def test_a_retired_block_has_no_page(vault):
    first = save(name="Old bed")
    assert save(name="Old bed", block_id=first["block_id"], retired=True)["permalink"] is None


def test_an_id_is_escaped():
    assert bs.permalink("a b&c#d").endswith("?block=a%20b%26c%23d")
