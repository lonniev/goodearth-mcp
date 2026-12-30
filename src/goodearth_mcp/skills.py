"""Good Earth MCP skills, loaded from the repo ``skills/`` directory.

The SKILL.md files are the artefact. FastMCP's ``SkillsDirectoryProvider``
serves them as ``skill://`` resources and Skills-extension entries; this
module only finds the directory and reads one skill's body so an
``@mcp.prompt`` can return the same text.
"""

from __future__ import annotations

from pathlib import Path

from fastmcp.skills import Skill


def skills_root() -> Path:
    """The directory of skill folders shipped with this server."""
    here = Path(__file__).resolve()
    for candidate in (here.parents[2] / "skills", Path.cwd() / "skills"):
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError(
        "Good Earth skills directory is missing. Expected a skills/ folder "
        "beside the package or in the working directory."
    )


def load_skill(name: str) -> Skill:
    """One authored skill, by folder name."""
    folder = skills_root() / name
    if not (folder / "SKILL.md").is_file():
        raise FileNotFoundError(f"No skill named {name}")
    return Skill.from_directory(folder)


def skill_body(name: str) -> str:
    """The skill's markdown body, without YAML frontmatter."""
    text = load_skill(name).files["SKILL.md"].decode("utf-8")
    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) >= 3:
            return parts[2].strip()
    return text.strip()
