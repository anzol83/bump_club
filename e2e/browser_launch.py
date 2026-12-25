"""
Shared browser launch for the E2E tests: one place decides which Chrome/Chromium runs them.

Order:
  1. E2E_BROWSER, if set: the path to a Chrome or Chromium executable, or "bundled" for Playwright's
     own Chromium. A path that doesn't exist is an error (never a silent fallback).
  2. A system Google Chrome / Chromium:
       macOS  /Applications/Google Chrome.app (also ~/Applications, Chromium.app)
       Linux  google-chrome, google-chrome-stable, chromium, chromium-browser on PATH
       Windows Chrome in Program Files / Local AppData
  3. Playwright's bundled Chromium (`python -m playwright install chromium`).

Usage in a test:  from browser_launch import launch_chromium
                  browser = launch_chromium(pw, args=["--no-sandbox"])
"""
import os
import shutil
import sys

ENV_VAR = "E2E_BROWSER"


def _system_candidates():
    if sys.platform == "darwin":
        apps = ["/Applications", os.path.expanduser("~/Applications")]
        return [os.path.join(a, "Google Chrome.app/Contents/MacOS/Google Chrome") for a in apps] + [
            os.path.join(a, "Chromium.app/Contents/MacOS/Chromium") for a in apps
        ]
    if sys.platform.startswith("win"):
        roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        return [os.path.join(r, "Google", "Chrome", "Application", "chrome.exe") for r in roots if r]
    return [p for p in (shutil.which(n) for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser")) if p]


def browser_executable():
    """The executable to launch, or None for Playwright's bundled Chromium."""
    configured = os.environ.get(ENV_VAR, "").strip()
    if configured:
        if configured.lower() == "bundled":
            return None
        if not os.path.isfile(configured):
            raise SystemExit(f"{ENV_VAR}={configured!r}: no such file. Set it to a Chrome/Chromium executable, or to 'bundled'.")
        return configured
    for path in _system_candidates():
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


_announced = False


def launch_chromium(pw, args=None, **kwargs):
    """pw.chromium.launch() with the browser chosen above; `args` and other options pass through unchanged."""
    global _announced
    exe = browser_executable()
    if not _announced:
        print(f"[e2e] browser: {exe or 'Playwright bundled Chromium (' + pw.chromium.executable_path + ')'}", flush=True)
        _announced = True
    if args is not None:
        kwargs["args"] = args
    if exe:
        kwargs["executable_path"] = exe
    return pw.chromium.launch(**kwargs)
