import ast
from pathlib import Path


def check_syntax(source: str, filename: str = "<generated>") -> None:
    """Parse Python source without executing it."""
    ast.parse(source.removeprefix("\ufeff"), filename=filename)


def check_file(path: Path) -> None:
    check_syntax(path.read_text(encoding="utf-8"), str(path))
