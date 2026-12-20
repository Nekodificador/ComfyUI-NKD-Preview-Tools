"""😺NKD cross-site gate for the routes that write project config.

Guards that `_is_cross_site` refuses only what the browser marks `cross-site`, the same
policy as ComfyUI's own origin check: same-site (proxy, sibling subdomain) and a missing
header pass, as they do for the rest of the API.

Run: python tests/test_same_origin.py   (with ComfyUI's interpreter)
"""
import importlib
import importlib.util
import os
import sys
import types

_PKG_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PKG_DIR)
sys.path.insert(0, os.path.dirname(os.path.dirname(_PKG_DIR)))

# nodes.py does `from . import nkd_projects, ...`, so it needs a real package context -
# `import nodes` on its own would also collide with ComfyUI core's own nodes.py, which
# sits higher on sys.path. Register this dir as a synthetic package and import nodes.py
# as a submodule of it.
# nodes.py registers its routes on the live PromptServer singleton at import time; outside
# a running server that's just an aiohttp RouteTableDef, so a bare stand-in is enough to
# satisfy the module-level `PromptServer.instance.routes`.
from aiohttp import web as _web  # noqa: E402
from server import PromptServer as _PromptServer  # noqa: E402

if getattr(_PromptServer, "instance", None) is None:
    class _StubServer:
        routes = _web.RouteTableDef()
        def add_on_prompt_handler(self, fn): pass
    _PromptServer.instance = _StubServer()

def _load(name: str):
    """The pack under a package name of its own, so it registers its routes afresh."""
    pkg = types.ModuleType(name)
    pkg.__path__ = [_PKG_DIR]
    sys.modules[name] = pkg
    return importlib.import_module(f"{name}.nodes")


nodes = _load("nkd_pt_pkg")


class _FakeRequest:
    def __init__(self, headers=None):
        self.headers = headers or {}


def test_only_cross_site_refused():
    for h in ({"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Site": "same-site"},
              {"Sec-Fetch-Site": "none"}, {}):
        assert nodes._is_cross_site(_FakeRequest(h)) is False, h
    assert nodes._is_cross_site(_FakeRequest({"Sec-Fetch-Site": "cross-site"})) is True


def test_no_routes_where_they_are_switched_off():
    table = _PromptServer.instance.routes
    before = len(table)
    assert before > 0
    for name, value in (("COMFY_CLOUD", "true"), ("NKD_LOCAL_ROUTES", "0")):
        os.environ[name] = value
        try:
            _load(f"nkd_pt_{name.lower()}")
        finally:
            del os.environ[name]
        assert len(table) == before, (name, [r.path for r in list(table)[before:]])


if __name__ == "__main__":
    test_only_cross_site_refused()
    test_no_routes_where_they_are_switched_off()
    print("test_same_origin: all passed")
