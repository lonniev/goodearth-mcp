"""The MCP Registry entry says what the server is, and stays in step with it.

``server.json`` is published to the official MCP Registry by
``publish-mcp-registry.yml`` on every ``v*`` tag. That workflow asks
dpyc-community's fleet publisher to publish under ``com.tollbooth-dpyc/*``,
the namespace the rest of the fleet is listed under. The registry key stays
on that repository. A publish is refused for a version already published, so
the committed version is the service's own, and the endpoint is the one every
page names.
"""

import json
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENTRY = json.loads((ROOT / "server.json").read_text())
ENDPOINT = "https://goodearth-mcp.fastmcp.app/mcp"


def test_it_is_under_the_namespace_the_fleet_publisher_publishes():
    assert ENTRY["name"] == "com.tollbooth-dpyc/goodearth-mcp"
    workflow = (ROOT / ".github" / "workflows" / "publish-mcp-registry.yml").read_text()
    # The registry key stays on dpyc-community. This caller mints a factory
    # App token and dispatches the fleet publisher; it does not log in itself.
    assert "actions/create-github-app-token@v3" in workflow
    assert "repos/lonniev/dpyc-community/dispatches" in workflow
    assert "event_type=mcp-registry-publish" in workflow


def test_its_version_is_the_services_own():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    assert ENTRY["version"] == project["version"]


def test_it_points_at_the_endpoint_the_site_names():
    assert ENTRY["remotes"] == [{"type": "streamable-http", "url": ENDPOINT}]
    guide = (ROOT / "frontend" / "src" / "lib" / "agentGuideOptions.ts").read_text()
    assert f'mcpUrl: "{ENDPOINT}"' in guide


def test_its_description_fits_the_registrys_limit():
    assert 0 < len(ENTRY["description"]) <= 100
