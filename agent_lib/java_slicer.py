import re
from dataclasses import dataclass


@dataclass(frozen=True)
class JavaSlice:
    imports: str
    source: str


@dataclass(frozen=True)
class JavaStaticMethod:
    imports: str
    name: str
    source: str
    insertion_offset: int
    indentation: str
    has_javadoc: bool
    javadoc: str | None
    javadoc_start: int | None
    javadoc_end: int | None


_TYPE_DECLARATION = re.compile(
    r"\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)"
)
_STATIC_METHOD = re.compile(
    r"\bstatic\b[^;{}]*?\b([A-Za-z_$][\w$]*)\s*\("
)


def top_level_java_types(source: str, filename: str = "<source>") -> list[str]:
    return [
        item["symbol"] for item in top_level_java_type_ranges(source, filename)
    ]


def top_level_java_type_ranges(
    source: str, filename: str = "<source>"
) -> list[dict[str, int | str]]:
    """Return top-level Java types with their 1-based line ranges."""
    masked = _mask_comments_and_literals(source)
    declarations = {
        match.start(): match for match in _TYPE_DECLARATION.finditer(masked)
    }
    ranges: list[dict[str, int | str]] = []
    depth = 0
    pending_name: str | None = None
    pending_start: int | None = None
    for position, char in enumerate(masked):
        match = declarations.get(position)
        if match is not None and depth == 0:
            pending_name = match.group(1)
            pending_start = position
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth < 0:
                raise SyntaxError(f"Unmatched closing brace in {filename}")
            if depth == 0 and pending_name is not None and pending_start is not None:
                ranges.append(
                    {
                        "symbol": pending_name,
                        "start_line": source.count("\n", 0, pending_start) + 1,
                        "end_line": source.count("\n", 0, position + 1) + 1,
                    }
                )
                pending_name = None
                pending_start = None
    if pending_name is not None and pending_start is not None:
        ranges.append(
            {
                "symbol": pending_name,
                "start_line": source.count("\n", 0, pending_start) + 1,
                "end_line": len(source.splitlines()) or 1,
            }
        )
    return ranges


def _mask_comments_and_literals(source: str) -> str:
    masked = list(source)
    index = 0
    state = "code"

    def blank(start: int, end: int) -> None:
        for position in range(start, end):
            if source[position] not in "\r\n":
                masked[position] = " "

    while index < len(source):
        if state == "code":
            if source.startswith("//", index):
                state = "line_comment"
                blank(index, index + 2)
                index += 2
                continue
            if source.startswith("/*", index):
                state = "block_comment"
                blank(index, index + 2)
                index += 2
                continue
            if source.startswith('"""', index):
                state = "text_block"
                blank(index, index + 3)
                index += 3
                continue
            if source[index] == '"':
                state = "string"
                blank(index, index + 1)
            elif source[index] == "'":
                state = "char"
                blank(index, index + 1)
            index += 1
            continue

        if state == "line_comment":
            if source[index] in "\r\n":
                state = "code"
            else:
                blank(index, index + 1)
            index += 1
            continue

        if state == "block_comment":
            if source.startswith("*/", index):
                blank(index, index + 2)
                index += 2
                state = "code"
            else:
                blank(index, index + 1)
                index += 1
            continue

        if state == "text_block":
            if source.startswith('"""', index):
                blank(index, index + 3)
                index += 3
                state = "code"
            else:
                blank(index, index + 1)
                index += 1
            continue

        if source[index] == "\\":
            blank(index, min(index + 2, len(source)))
            index += 2
        elif (state == "string" and source[index] == '"') or (
            state == "char" and source[index] == "'"
        ):
            blank(index, index + 1)
            index += 1
            state = "code"
        else:
            blank(index, index + 1)
            index += 1

    return "".join(masked)


def extract_java_class(
    source: str, class_name: str, filename: str = "<source>"
) -> JavaSlice:
    """Extract one top-level Java type while preserving all source offsets."""
    masked = _mask_comments_and_literals(source)
    declarations = {
        match.start(): match for match in _TYPE_DECLARATION.finditer(masked)
    }
    top_level = []
    depth = 0
    for position, char in enumerate(masked):
        match = declarations.get(position)
        if match is not None and depth == 0 and match.group(1) == class_name:
            top_level.append(match)
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth < 0:
                raise SyntaxError(f"Unmatched closing brace in {filename}")

    if len(top_level) != 1:
        raise ValueError(
            f"Expected exactly one top-level Java type named {class_name!r}; "
            f"found {len(top_level)}"
        )

    declaration = top_level[0]
    opening = masked.find("{", declaration.end())
    if opening < 0:
        raise SyntaxError(f"Java type {class_name!r} has no body in {filename}")

    depth = 0
    closing = -1
    for position in range(opening, len(masked)):
        if masked[position] == "{":
            depth += 1
        elif masked[position] == "}":
            depth -= 1
            if depth == 0:
                closing = position
                break
    if closing < 0:
        raise SyntaxError(f"Unclosed Java type {class_name!r} in {filename}")

    start = source.rfind("\n", 0, declaration.start()) + 1
    if start == 0 and source.startswith("\ufeff"):
        start = 1
    end = source.find("\n", closing)
    if end < 0:
        end = len(source)
    else:
        end += 1

    imports = "\n".join(
        line
        for line in source.splitlines()
        if line.lstrip().startswith(("package ", "import "))
    )
    return JavaSlice(imports=imports, source=source[start:end])


def extract_java_static_method(
    source: str,
    class_name: str,
    method_name: str,
    filename: str = "<source>",
) -> JavaStaticMethod:
    """Find one implemented static method declared directly in a Java type."""
    class_slice = extract_java_class(source, class_name, filename)
    class_start = source.find(class_slice.source)
    if class_start < 0 or source.count(class_slice.source) != 1:
        raise ValueError(f"Java type source is not unique in {filename}")

    masked = _mask_comments_and_literals(source)
    class_masked = masked[class_start : class_start + len(class_slice.source)]
    type_match = next(
        (
            match
            for match in _TYPE_DECLARATION.finditer(class_masked)
            if match.group(1) == class_name
        ),
        None,
    )
    if type_match is None:
        raise ValueError(f"Java type {class_name!r} not found in {filename}")
    class_open = class_masked.find("{", type_match.end())
    if class_open < 0:
        raise SyntaxError(f"Java type {class_name!r} has no body in {filename}")

    matches = []
    for match in _STATIC_METHOD.finditer(class_masked, class_open + 1):
        if match.group(1) != method_name:
            continue
        header = class_masked[match.start() : match.start(1)]
        if "=" in header:
            continue
        if class_masked[class_open + 1 : match.start()].count("{") != (
            class_masked[class_open + 1 : match.start()].count("}") + 0
        ):
            continue
        matches.append(match)

    if len(matches) != 1:
        raise ValueError(
            f"Expected exactly one implemented static method "
            f"{method_name!r} in {class_name!r}; found {len(matches)}"
        )

    match = matches[0]
    open_paren = class_masked.find("(", match.start(), match.end())
    paren_depth = 0
    close_paren = -1
    for position in range(open_paren, len(class_masked)):
        if class_masked[position] == "(":
            paren_depth += 1
        elif class_masked[position] == ")":
            paren_depth -= 1
            if paren_depth == 0:
                close_paren = position
                break
    if close_paren < 0:
        raise SyntaxError(f"Unclosed parameter list for {method_name!r}")

    body_open = -1
    for position in range(close_paren + 1, len(class_masked)):
        if class_masked[position] == ";":
            break
        if class_masked[position] == "{":
            body_open = position
            break
    if body_open < 0:
        raise ValueError(f"Static method {method_name!r} has no body")

    body_depth = 0
    body_close = -1
    for position in range(body_open, len(class_masked)):
        if class_masked[position] == "{":
            body_depth += 1
        elif class_masked[position] == "}":
            body_depth -= 1
            if body_depth == 0:
                body_close = position
                break
    if body_close < 0:
        raise SyntaxError(f"Unclosed body for static method {method_name!r}")

    absolute_match = class_start + match.start()
    absolute_close = class_start + body_close
    method_start = source.rfind("\n", 0, absolute_match) + 1
    insertion_offset = method_start
    while insertion_offset > class_start:
        previous_end = insertion_offset - 1
        previous_start = source.rfind("\n", 0, previous_end) + 1
        if source[previous_start:previous_end].strip().startswith("@"):
            insertion_offset = previous_start
        else:
            break

    declaration_line = source[method_start:source.find("\n", method_start)]
    indentation = declaration_line[: len(declaration_line) - len(declaration_line.lstrip())]
    end = source.find("\n", absolute_close)
    if end < 0:
        end = len(source)
    else:
        end += 1
    prefix_end = len(source[:insertion_offset].rstrip())
    prefix = source[:prefix_end]
    doc_start = prefix.rfind("/**")
    doc_end = prefix_end if prefix.endswith("*/") else None
    has_javadoc = doc_start >= 0 and doc_end is not None
    if not has_javadoc:
        doc_start = None
        doc_end = None

    return JavaStaticMethod(
        imports=class_slice.imports,
        name=method_name,
        source=source[method_start:end],
        insertion_offset=insertion_offset,
        indentation=indentation,
        has_javadoc=has_javadoc,
        javadoc=source[doc_start:doc_end] if has_javadoc else None,
        javadoc_start=doc_start,
        javadoc_end=doc_end,
    )


def java_static_method_names(
    source: str, class_name: str, filename: str = "<source>"
) -> list[str]:
    """List implemented static methods declared directly in one Java type."""
    class_slice = extract_java_class(source, class_name, filename)
    class_start = source.find(class_slice.source)
    if class_start < 0 or source.count(class_slice.source) != 1:
        raise ValueError(f"Java type source is not unique in {filename}")

    masked = _mask_comments_and_literals(source)
    class_masked = masked[class_start : class_start + len(class_slice.source)]
    type_match = next(
        (
            match
            for match in _TYPE_DECLARATION.finditer(class_masked)
            if match.group(1) == class_name
        ),
        None,
    )
    if type_match is None:
        raise ValueError(f"Java type {class_name!r} not found in {filename}")
    class_open = class_masked.find("{", type_match.end())
    if class_open < 0:
        raise SyntaxError(f"Java type {class_name!r} has no body in {filename}")

    names = []
    for match in _STATIC_METHOD.finditer(class_masked, class_open + 1):
        header = class_masked[match.start() : match.start(1)]
        if "=" in header:
            continue
        body = class_masked[class_open + 1 : match.start()]
        if body.count("{") != body.count("}"):
            continue
        name = match.group(1)
        if name not in names:
            extract_java_static_method(source, class_name, name, filename)
            names.append(name)
    return names


def check_java_structure(source: str, filename: str = "<generated>") -> None:
    """Check balanced Java delimiters outside comments and string literals."""
    masked = _mask_comments_and_literals(source)
    pairs = {")": "(", "]": "[", "}": "{"}
    stack: list[tuple[str, int]] = []
    for position, char in enumerate(masked):
        if char in "([{":
            stack.append((char, position))
        elif char in ")]}":
            if not stack or stack[-1][0] != pairs[char]:
                raise SyntaxError(
                    f"Unmatched {char!r} in {filename} at offset {position}"
                )
            stack.pop()
    if stack:
        char, position = stack[-1]
        raise SyntaxError(
            f"Unclosed {char!r} in {filename} at offset {position}"
        )
