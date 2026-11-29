const PYTHON_KEYWORDS = new Set(
  (
    "False None True and as assert async await break class continue def del elif else except " +
    "finally for from global if import in is lambda nonlocal not or pass raise return try " +
    "while with yield match case"
  ).split(" "),
);
const PYTHON_LITERALS = new Set(["False", "None", "True"]);

const JAVA_KEYWORDS = new Set(
  (
    "abstract assert boolean break byte case catch char class const continue default do " +
    "double else enum extends final finally float for goto if implements import instanceof " +
    "int interface long native new package private protected public return short static " +
    "strictfp super switch synchronized this throw throws transient try void volatile while " +
    "var record sealed permits non-sealed yield module requires exports opens"
  ).split(" "),
);
const JAVA_LITERALS = new Set(["true", "false", "null"]);

export function languageOfPath(path) {
  if (!path) return "text";
  const extension = (path.split(".").pop() || "").toLowerCase();
  if (extension === "py") return "python";
  if (extension === "java") return "java";
  return "text";
}

/**
 * Highlight Python or Java source into per-line token arrays.
 * Returns null for unsupported languages so callers can render plain text.
 */
export function highlightSource(source, language) {
  if (language !== "python" && language !== "java") return null;
  const state = { blockComment: false, triple: null };
  return source.split("\n").map((line) => tokenizeLine(line, language, state));
}

function tokenizeLine(line, language, state) {
  const tokens = [];
  let index = 0;

  function push(text, type) {
    if (!text) return;
    tokens.push(type ? { text, type } : { text });
  }

  while (index < line.length) {
    if (state.blockComment) {
      const end = line.indexOf("*/", index);
      if (end === -1) {
        push(line.slice(index), "comment");
        index = line.length;
        continue;
      }
      push(line.slice(index, end + 2), "comment");
      index = end + 2;
      state.blockComment = false;
      continue;
    }

    if (state.triple) {
      const end = line.indexOf(state.triple, index);
      if (end === -1) {
        push(line.slice(index), "string");
        index = line.length;
        continue;
      }
      push(line.slice(index, end + 3), "string");
      index = end + 3;
      state.triple = null;
      continue;
    }

    const rest = line.slice(index);

    const whitespace = /^\s+/.exec(rest);
    if (whitespace) {
      push(whitespace[0]);
      index += whitespace[0].length;
      continue;
    }

    if (language === "python" && line[index] === "#") {
      push(line.slice(index), "comment");
      break;
    }
    if (language === "java" && line.startsWith("//", index)) {
      push(line.slice(index), "comment");
      break;
    }
    if (language === "java" && line.startsWith("/*", index)) {
      const end = line.indexOf("*/", index + 2);
      if (end === -1) {
        push(line.slice(index), "comment");
        index = line.length;
        state.blockComment = true;
      } else {
        push(line.slice(index, end + 2), "comment");
        index = end + 2;
      }
      continue;
    }

    if (
      language === "python" &&
      (line.startsWith('"""', index) || line.startsWith("'''", index))
    ) {
      const quote = line.slice(index, index + 3);
      const end = line.indexOf(quote, index + 3);
      if (end === -1) {
        push(line.slice(index), "string");
        state.triple = quote;
        index = line.length;
      } else {
        push(line.slice(index, end + 3), "string");
        index = end + 3;
      }
      continue;
    }

    if (language === "java" && line.startsWith('"""', index)) {
      const end = line.indexOf('"""', index + 3);
      if (end === -1) {
        push(line.slice(index), "string");
        state.triple = '"""';
        index = line.length;
      } else {
        push(line.slice(index, end + 3), "string");
        index = end + 3;
      }
      continue;
    }

    if (line[index] === '"' || line[index] === "'") {
      const quote = line[index];
      let cursor = index + 1;
      while (cursor < line.length) {
        if (line[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (line[cursor] === quote) {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      push(line.slice(index, cursor), "string");
      index = cursor;
      continue;
    }

    const identifier = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (identifier) {
      const word = identifier[0];
      const keywords = language === "python" ? PYTHON_KEYWORDS : JAVA_KEYWORDS;
      const literals = language === "python" ? PYTHON_LITERALS : JAVA_LITERALS;
      let type;
      if (keywords.has(word)) type = "keyword";
      else if (literals.has(word)) type = "literal";
      else if (/^[A-Z]/.test(word)) type = "type";
      push(word, type);
      index += word.length;
      continue;
    }

    const number = /^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[fFdDlL]?/.exec(rest);
    if (number) {
      push(number[0], "number");
      index += number[0].length;
      continue;
    }

    if (line[index] === "@") {
      const annotation = /^@[A-Za-z_][\w.]*/.exec(rest);
      if (annotation) {
        push(annotation[0], "decorator");
        index += annotation[0].length;
        continue;
      }
    }

    push(line[index]);
    index += 1;
  }

  return tokens;
}
