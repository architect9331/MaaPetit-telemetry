"""Import-boundary guardrails for backend service modules."""

from __future__ import annotations

import ast
from pathlib import Path

SERVICES_DIR = Path(__file__).resolve().parents[2] / "app" / "services"


def _imports_mcp(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    violations: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "app.mcp" or alias.name.startswith("app.mcp."):
                    violations.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if module == "app.mcp" or module.startswith("app.mcp."):
                violations.append(module)
            elif module == "app" and any(a.name == "mcp" for a in node.names):
                violations.append("app.mcp")
    return violations


def test_services_do_not_import_mcp():
    offenders: list[str] = []
    for path in sorted(SERVICES_DIR.rglob("*.py")):
        imports = _imports_mcp(path)
        if imports:
            offenders.append(f"{path.relative_to(SERVICES_DIR)} -> {', '.join(imports)}")
    assert offenders == [], (
        "services/ must not depend on app.mcp (reverse dependency):\n"
        + "\n".join(offenders)
    )


def test_services_do_not_import_retired_dataset_facade():
    retired = "dataset" + "_" + "service"
    offenders: list[str] = []
    for path in sorted(SERVICES_DIR.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if retired in alias.name:
                        offenders.append(f"{path.name}: {alias.name}")
            elif isinstance(node, ast.ImportFrom):
                if retired in (node.module or "") or any(
                    retired in alias.name for alias in node.names
                ):
                    offenders.append(f"{path.name}: {node.module}")
    assert offenders == []
    assert not (SERVICES_DIR / f"{retired}.py").exists()
