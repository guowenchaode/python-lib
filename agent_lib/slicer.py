import ast
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class CodeSlice:
    imports: str
    source: str


@dataclass(frozen=True)
class SymbolInfo:
    name: str
    kind: str
    definition_line: int
    start_line: int
    end_line: int


def extract_symbol(
    source: str,
    symbol: str,
    filename: str = "<source>",
    definition_line: int | None = None,
) -> CodeSlice:
    """Return top-level imports and the exact source for one top-level def/class."""
    parse_source = source.removeprefix("\ufeff")
    tree = ast.parse(parse_source, filename=filename)
    candidates = [
        node
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        and node.name == symbol
        and (definition_line is None or node.lineno == definition_line)
    ]
    if len(candidates) != 1:
        raise ValueError(
            f"Expected exactly one top-level function/class named {symbol!r}; "
            f"found {len(candidates)}"
        )

    node = candidates[0]
    lines = parse_source.splitlines(keepends=True)
    start_line = min(
        [node.lineno] + [decorator.lineno for decorator in node.decorator_list]
    )
    block = "".join(lines[start_line - 1 : node.end_lineno])
    imports = "\n".join(
        ast.get_source_segment(parse_source, item) or ""
        for item in tree.body
        if isinstance(item, (ast.Import, ast.ImportFrom))
    )
    return CodeSlice(imports=imports, source=block)


def extract_method(
    source: str,
    class_name: str,
    method_name: str,
    definition_line: int,
    filename: str = "<source>",
) -> CodeSlice:
    parse_source = source.removeprefix("\ufeff")
    tree = ast.parse(parse_source, filename=filename)
    classes = [
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == class_name
    ]
    methods = [
        method
        for node in classes
        for method in node.body
        if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef))
        and method.name == method_name
        and method.lineno == definition_line
    ]
    if len(methods) != 1 or len(classes) != 1:
        raise ValueError(
            f"Expected exactly one {class_name}.{method_name} method at line "
            f"{definition_line}; found {len(methods)}"
        )

    class_node = classes[0]
    method = methods[0]
    lines = parse_source.splitlines(keepends=True)
    class_start = min(
        [class_node.lineno]
        + [decorator.lineno for decorator in class_node.decorator_list]
    )
    first_body = class_node.body[0]
    first_body_start = min(
        [first_body.lineno]
        + [
            decorator.lineno
            for decorator in getattr(first_body, "decorator_list", [])
        ]
    )
    class_header = "".join(lines[class_start - 1 : first_body_start - 1]).rstrip()
    method_start = min(
        [method.lineno] + [decorator.lineno for decorator in method.decorator_list]
    )
    method_source = "".join(lines[method_start - 1 : method.end_lineno]).rstrip()
    imports = "\n".join(
        ast.get_source_segment(parse_source, item) or ""
        for item in tree.body
        if isinstance(item, (ast.Import, ast.ImportFrom))
    )
    return CodeSlice(
        imports=imports,
        source=f"{class_header}\n{method_source}",
    )


def list_symbols(source: str, filename: str = "<source>") -> tuple[SymbolInfo, ...]:
    parse_source = source.removeprefix("\ufeff")
    tree = ast.parse(parse_source, filename=filename)
    symbols = []
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        start_line = min(
            [node.lineno] + [decorator.lineno for decorator in node.decorator_list]
        )
        if isinstance(node, ast.ClassDef):
            kind = "class"
        elif isinstance(node, ast.AsyncFunctionDef):
            kind = "async function"
        else:
            kind = "function"
        symbols.append(
            SymbolInfo(
                name=node.name,
                kind=kind,
                definition_line=node.lineno,
                start_line=start_line,
                end_line=node.end_lineno,
            )
        )
        if isinstance(node, ast.ClassDef):
            for method in node.body:
                if not isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                method_start = min(
                    [method.lineno]
                    + [decorator.lineno for decorator in method.decorator_list]
                )
                method_kind = (
                    "async method"
                    if isinstance(method, ast.AsyncFunctionDef)
                    else "method"
                )
                symbols.append(
                    SymbolInfo(
                        name=f"{node.name}.{method.name}",
                        kind=method_kind,
                        definition_line=method.lineno,
                        start_line=method_start,
                        end_line=method.end_lineno,
                    )
                )
    return tuple(symbols)


def python_module_overview(source: str, filename: str) -> str:
    parse_source = source.removeprefix("\ufeff")
    tree = ast.parse(parse_source, filename=filename)
    imports = [
        ast.get_source_segment(parse_source, node) or ""
        for node in tree.body
        if isinstance(node, (ast.Import, ast.ImportFrom))
    ]
    symbols = list_symbols(parse_source, filename)
    declarations = [
        f"- {item.kind} {item.name} (lines {item.start_line}-{item.end_line})"
        for item in symbols
    ]
    module_doc = ast.get_docstring(tree, clean=False)
    sections = [f"Python module: {filename}"]
    if module_doc:
        doc = module_doc[:1500]
        if len(module_doc) > len(doc):
            doc += "..."
        sections.extend(["Module docstring:", doc])
    sections.extend(["Imports:", "\n".join(imports) if imports else "(none)"])
    sections.extend(
        [
            "Top-level declarations:",
            "\n".join(declarations) if declarations else "(none)",
        ]
    )
    return "\n".join(sections)


def extract_file(path: Path, symbol: str) -> CodeSlice:
    return extract_symbol(path.read_text(encoding="utf-8"), symbol, str(path))
