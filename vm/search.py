"""`ls`, `find` and `grep` for pi-boat: each answers with one JSON object, so a tool call is one request.

usage: python3 -c <this file> ls|find|grep <JSON arguments>
"""

import base64
import json
import os
import re
import subprocess
import sys

# Longer than pi shows (500), so that the host can still tell that a line was cut.
MAX_LINE_CHARS = 1200
MAX_STORED_BYTES = 200 * 1024


def ls(arguments):
    path = arguments["path"]
    try:
        if not os.path.isdir(path):
            os.stat(path)
            return {"kind": "file"}
        entries = []
        with os.scandir(path) as found:
            for entry in found:
                try:
                    entry.stat()
                    entries.append([entry.name, entry.is_dir()])
                except OSError:
                    entries.append([entry.name, None])
        return {"kind": "dir", "entries": entries}
    except FileNotFoundError:
        return {"kind": "missing"}


def translate(pattern):
    """A glob in which `*` stays within a name and `**` crosses directories, as a regular expression."""
    out, index, braces = [], 0, 0
    while index < len(pattern):
        char = pattern[index]
        if pattern.startswith("**/", index) and (index == 0 or pattern[index - 1] == "/"):
            out.append("(?:.*/)?")
            index += 3
            continue
        if pattern.startswith("**", index):
            out.append(".*")
            index += 2
            continue
        end = pattern.find("]", index + 2) if char == "[" else -1
        if char == "*":
            out.append("[^/]*")
        elif char == "?":
            out.append("[^/]")
        elif end != -1:
            body = pattern[index + 1 : end].replace("\\", "\\\\")
            out.append("[%s]" % ("^" + body[1:] if body.startswith("!") else body))
            index = end
        elif char == "{":
            braces += 1
            out.append("(?:")
        elif char == "}" and braces:
            braces -= 1
            out.append(")")
        elif char == "," and braces:
            out.append("|")
        elif char == "\\" and index + 1 < len(pattern):
            index += 1
            out.append(re.escape(pattern[index]))
        else:
            out.append(re.escape(char))
        index += 1
    return "".join(out)


def inside_repository(path):
    while True:
        if os.path.exists(os.path.join(path, ".git")):
            return True
        parent = os.path.dirname(path)
        if parent == path:
            return False
        path = parent


def find(arguments):
    root, pattern, limit = arguments["path"], arguments["pattern"], arguments["limit"]
    if not os.path.isdir(root):
        return {"error": "Path not found: %s" % root}
    while pattern.startswith("./"):
        pattern = pattern[2:]
    matcher = re.compile(translate(pattern), re.DOTALL | (re.IGNORECASE if pattern == pattern.lower() else 0))
    by_name, absolute = "/" not in pattern, pattern.startswith("/")

    def matches(relative):
        if by_name:
            subject = os.path.basename(relative)
        else:
            subject = os.path.join(root, relative) if absolute else relative
        return matcher.fullmatch(subject) is not None

    command = ["rg", "--no-config", "--files", "--hidden", "--null", "--sort", "path", "--glob", "!.git"]
    if not inside_repository(root):
        command.append("--no-require-git")
    process = subprocess.Popen(command, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    results, seen = [], set()

    def add(relative, suffix):
        if len(results) < limit and matches(relative):
            results.append(os.path.join(root, relative) + suffix)

    pending = b""
    while len(results) < limit:
        chunk = process.stdout.read1(65536)
        if not chunk:
            break
        names = (pending + chunk).split(b"\0")
        pending = names.pop()
        for raw in names:
            relative = os.fsdecode(raw)
            parts = relative.split("/")
            for depth in range(1, len(parts)):
                directory = "/".join(parts[:depth])
                if directory not in seen:
                    seen.add(directory)
                    add(directory, "/")
            add(relative, "")
    full = len(results) >= limit
    process.kill()
    errors = process.stderr.read().decode("utf-8", "replace").strip()
    if process.wait() not in (0, 1) and not full and not results:
        return {"error": errors or "rg failed"}
    return {"results": results}


def text_of(value):
    if not value:
        return ""
    if "text" in value:
        return value["text"]
    return base64.b64decode(value.get("bytes", "")).decode("utf-8", "replace")


def grep(arguments):
    """The loop of pi's grep tool: stop at the match limit, keep the last match's context."""
    path, limit, context = arguments["path"], arguments["limit"], arguments["context"]
    if not os.path.exists(path):
        return {"missing": True}
    is_directory = os.path.isdir(path)
    command = ["rg", "--no-config", "--json", "--line-number", "--color=never", "--hidden"]
    if arguments.get("ignoreCase"):
        command.append("--ignore-case")
    if arguments.get("literal"):
        command.append("--fixed-strings")
    if arguments.get("glob"):
        command += ["--glob", re.sub(r"^(!?)(?:\./)+", r"\1", arguments["glob"])]
    if context > 0:
        command += ["--context", str(context)]
    command += ["--", arguments["pattern"], "." if is_directory else path]
    process = subprocess.Popen(command, cwd=path if is_directory else None, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    lines, stored, matches = [], 0, 0
    limit_hit = limit_reached = False
    last_file, window_end = None, 0
    for raw in process.stdout:
        try:
            event = json.loads(raw)
        except ValueError:
            continue
        kind = event.get("type")
        if kind not in ("match", "context"):
            continue
        data = event["data"]
        file, number = text_of(data.get("path")), data.get("line_number")
        if not file or not isinstance(number, int):
            continue
        is_match = kind == "match"
        in_window = limit_hit and file == last_file and number <= window_end
        if not limit_hit or in_window:
            text = text_of(data.get("lines")).rstrip("\n")
            text = (text[:-1] if text.endswith("\r") else text)[:MAX_LINE_CHARS]
            if stored <= MAX_STORED_BYTES:
                lines.append([file, number, is_match and not limit_hit, text])
                stored += len(text) + len(file) + 8
            last_file = file
        if not limit_hit:
            if is_match:
                matches += 1
                if matches >= limit:
                    limit_hit, window_end = True, number + context
            continue
        if is_match:
            limit_reached = True
        if limit_reached and not (in_window and number < window_end):
            break
    stopped = limit_reached
    process.kill()
    errors = process.stderr.read().decode("utf-8", "replace").strip()
    code = process.wait()
    if not stopped and code not in (0, 1):
        return {"error": errors or "ripgrep exited with code %s" % code}
    return {"isDirectory": is_directory, "lines": lines, "matches": matches, "limitReached": limit_reached}


def main():
    operation = {"ls": ls, "find": find, "grep": grep}[sys.argv[1]]
    try:
        result = operation(json.loads(sys.argv[2]))
    except OSError as error:
        result = {"error": "%s: %s" % (error.strerror, error.filename)}
    sys.stdout.write(json.dumps(result))


main()
