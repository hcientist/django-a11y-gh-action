"""Write every URL pattern Django serves to $A11Y_ROUTES_OUT, as JSON.

Run by the action with `manage.py shell -c`, so it uses the project's own
settings. It writes to a file rather than stdout so that anything the shell
prints doesn't end up in the JSON.

Each route has its Django route string ("kwizzes/<int:pk>/"), its URL name
with namespace, and a JavaScript-compatible regex for its full path.
"""

import json
import os
import re

from django.urls import URLPattern, URLResolver, get_resolver


def js_regex(pattern):
    """A Python URL regex fragment, rewritten for JavaScript's RegExp."""
    pattern = pattern.removeprefix("^")
    pattern = re.sub(r"\\Z$|\$$", "", pattern)
    return pattern.replace("(?P<", "(?<")


def walk(patterns, route="", regex="", namespace=""):
    for p in patterns:
        if isinstance(p, URLResolver):
            ns = f"{namespace}{p.namespace}:" if p.namespace else namespace
            yield from walk(
                p.url_patterns,
                route + str(p.pattern),
                regex + js_regex(p.pattern.regex.pattern),
                ns,
            )
        elif isinstance(p, URLPattern):
            yield {
                "route": route + str(p.pattern),
                "name": f"{namespace}{p.name}" if p.name else None,
                "regex": f"^/{regex}{js_regex(p.pattern.regex.pattern)}$",
            }


with open(os.environ["A11Y_ROUTES_OUT"], "w") as out:
    json.dump(list(walk(get_resolver().url_patterns)), out, indent=2)
