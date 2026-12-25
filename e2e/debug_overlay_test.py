"""
Real browser: the ?debug=1 performance overlay.

Covers: off by default (nothing drawn, window.__bumpclub.debug() is null); ?debug=1 shows the overlay
in a live round with sensible numbers (frame rate, snapshot gaps near 33 ms, a round trip, transport);
the setting survives moving into the room and a refresh; ?debug=0 turns it off; the other player
never sees it.

Server: defaults are fine.
  (cd server && npx tsc -p tsconfig.json && PORT=3001 CLIENT_URL=http://localhost:4173 SESSION_STORE=memory node dist/index.js)
  (cd client && VITE_SERVER_URL=http://localhost:3001 npx vite build && npx vite preview --port 4173)
  python3 e2e/debug_overlay_test.py
"""
import os, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
OUT = os.environ.get("SHOTS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "shots"))
os.makedirs(OUT, exist_ok=True)
IGNORED_404 = ("/_vercel/insights/",)
errors, bad, results = [], [], []


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def watch(page, name):
    page.on("response", lambda r: r.status >= 400 and not any(k in r.url for k in IGNORED_404) and bad.append(f"{name}: {r.status} {r.url}"))
    page.on("console", lambda m: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{name}: {m.text}"))
    page.on("pageerror", lambda e: errors.append(f"{name}: PAGEERROR {e}"))


def wait_until(fn, timeout, step=0.1):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(step)
    return False


def phase(page):
    r = page.evaluate("() => window.__bumpclub.room()")
    return r and r["phase"]


def debug(page):
    return page.evaluate("() => window.__bumpclub.debug()")


with sync_playwright() as pw:
    browser = launch_chromium(pw)
    c_host = browser.new_context(viewport={"width": 1280, "height": 800})
    c_bob = browser.new_context(viewport={"width": 1280, "height": 800})
    host, bob = c_host.new_page(), c_bob.new_page()
    for p, n in ((host, "host"), (bob, "bob")):
        watch(p, n)

    print("\nOff by default")
    bob.goto(BASE + "/")
    check("no debug data without ?debug=1", debug(bob) is None)

    print("\n?debug=1 on the home page, carried into the room")
    host.goto(BASE + "/?debug=1")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    check("the room URL itself has no debug flag", "debug" not in host.url)
    bob.goto(f"{BASE}/room/{code}")
    bob.get_by_label("Your name").fill("Bob")
    bob.get_by_role("button", name="Join room").click()
    bob.wait_for_selector("text=I'm ready")
    host.get_by_role("button", name="Start").click()
    host.get_by_role("button", name="Start anyway").click()
    check("round is live", wait_until(lambda: phase(host) == "playing", 10))
    check("overlay shown in the round", wait_until(lambda: host.get_by_test_id("debug-overlay").is_visible(), 5))
    time.sleep(4)  # let a few seconds of frames, snapshots and pings accumulate
    d = debug(host)
    print("   ", d)
    check("frame rate measured", d and d["fps"] > 10, d)
    check("snapshot gaps measured, typical gap near 33 ms", d and d["snapGapP95Ms"] is not None and 20 <= d["snapGapP95Ms"] <= 120, d)
    check("round trip measured", d and d["rttMs"] is not None and d["rttMs"] < 500, d)
    check("transport shown", d and d["transport"] in ("websocket", "polling"), d)
    check("buffer reported", d and d["bufferAheadMs"] is not None, d)
    text = host.get_by_test_id("debug-overlay").inner_text()
    check("overlay shows the readings", all(k in text for k in ("fps", "snap gap", "rtt", "frozen")), text)
    check("the other player sees no overlay", bob.get_by_test_id("debug-overlay").count() == 0 and debug(bob) is None)
    host.screenshot(path=f"{OUT}/dbg01_overlay.png")

    print("\nRefresh keeps it; ?debug=0 turns it off")
    host.reload()
    check("still on after a refresh", wait_until(lambda: host.get_by_test_id("debug-overlay").is_visible(), 10))
    host.goto(f"{BASE}/room/{code}?debug=0")
    check("off with ?debug=0", wait_until(lambda: phase(host) is not None, 10) and host.get_by_test_id("debug-overlay").count() == 0 and debug(host) is None)

    browser.close()

print("\nconsole errors:", errors[:5] or "none")
print("http errors:", bad[:5] or "none")
failed = [l for l, ok in results if not ok]
print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
sys.exit(1 if failed or errors else 0)
