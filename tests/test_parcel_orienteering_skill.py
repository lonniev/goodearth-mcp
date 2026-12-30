"""The parcel-orienteering skill is discoverable and carries its workflow.

A skill that lives only on disk is invisible to an agent that asked the
server for its skills. These pin the three MCP surfaces FolioSteward and
FastMCP already use: skill:// resources, the prompt, and the SKILL.md body.
"""

from __future__ import annotations

import pytest

from goodearth_mcp import skills
from goodearth_mcp.server import mcp

SKILL_URI = "skill://parcel-orienteering/SKILL.md"
PROMPT_NAME = "parcel_orienteering"


def _resource_text(result: object) -> str:
    contents = getattr(result, "contents", None)
    if contents:
        first = contents[0]
        text = getattr(first, "content", None) or getattr(first, "text", None)
        if isinstance(text, bytes):
            return text.decode("utf-8")
        if isinstance(text, str):
            return text
    if isinstance(result, str):
        return result
    raise AssertionError(f"resource read returned no text: {result!r}")


async def _prompt_text(arguments: dict[str, str] | None = None) -> str:
    prompt = await mcp.get_prompt(PROMPT_NAME)
    rendered = await prompt.render(arguments or {})
    msgs = getattr(rendered, "messages", rendered)
    return "".join(getattr(getattr(m, "content", None), "text", "") for m in msgs)


def test_the_skill_folder_is_a_valid_agent_skill():
    skill = skills.load_skill("parcel-orienteering")
    assert skill.name == "parcel-orienteering"
    assert "parcel" in skill.description.lower()
    assert "orienteering" in skill.description.lower()


@pytest.mark.asyncio
async def test_the_skill_is_listed_as_a_resource():
    uris = [str(resource.uri) for resource in await mcp.list_resources()]
    assert SKILL_URI in uris
    assert "skill://parcel-orienteering/_manifest" in uris


@pytest.mark.asyncio
async def test_the_skill_resource_returns_the_workflow():
    text = _resource_text(await mcp.read_resource(SKILL_URI))
    assert "name: parcel-orienteering" in text
    assert "goodearth_parcel_outline" in text
    assert "clockwise" in text.lower()
    assert "survey before digging" in text.lower()
    assert "S 74° W" in text
    assert "WSW" in text


@pytest.mark.asyncio
async def test_the_prompt_is_shipped():
    names = [prompt.name for prompt in await mcp.list_prompts()]
    assert PROMPT_NAME in names
    assert "plan_the_season" in names


@pytest.mark.asyncio
async def test_the_prompt_returns_the_skill_body():
    text = await _prompt_text()
    assert text == skills.skill_body("parcel-orienteering")
    assert "goodearth_parcel_outline" in text
    assert "Match line" in text
    assert "TLDR shape" in text
    assert "Clockwise orienteering walk" in text
    assert "bends `< ~8°`" in text


@pytest.mark.asyncio
async def test_the_prompt_can_carry_the_place_to_look_up():
    text = await _prompt_text({"place": "12 Main Street, Middlebury, VT"})
    assert text.startswith(skills.skill_body("parcel-orienteering"))
    assert "Look up: 12 Main Street, Middlebury, VT" in text


def test_the_instructions_point_an_agent_at_the_skill():
    text = mcp.instructions or ""
    assert "parcel-orienteering" in text
    assert "skill://" in text
