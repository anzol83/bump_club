"""
Regression test: the home page's animated arena preview (ArenaPreview.tsx) must run exactly one
animation loop while visible, and none once you leave the home page, however many times you come back.

Measures, per second:
  preview_draws — frames drawn to the preview canvas (its draw() calls setTransform once per frame)
  raf_calls     — requestAnimationFrame calls made by the page (any source)

Needs the server on :3001 and the built client on :4173. It creates 7 rooms within a minute from one
address, over the production per-client limit of 6, so its server runs with a test-only override:
MAX_ROOM_CREATES_PER_MINUTE=20 (e2e/run_all.sh does this for this test only).
"""
import json, os, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
results, errors = [], []
COUNT = """
(() => { const w = window; w.__prev = 0; w.__raf = 0;
  const C = CanvasRenderingContext2D.prototype, o = C.setTransform;
  C.setTransform = function (...a) { if (this.canvas.getAttribute('aria-label') !== 'Game arena') w.__prev++; return o.apply(this, a); };
  const r = w.requestAnimationFrame.bind(w);
  w.requestAnimationFrame = (cb) => { w.__raf++; return r(cb); }; })();
"""


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def rates(p, secs=1.5):
    a = p.evaluate("() => [window.__prev, window.__raf]")
    time.sleep(secs)
    b = p.evaluate("() => [window.__prev, window.__raf]")
    return round((b[0] - a[0]) / secs, 1), round((b[1] - a[1]) / secs, 1)


def to_room(p, name):
    p.get_by_role("button", name="Create room").first.click()
    p.get_by_label("Your name").fill(name)
    p.get_by_role("dialog").get_by_role("button", name="Create room").click()
    try:
        p.wait_for_url("**/room/*", timeout=10000)
    except Exception:
        if "Too many new rooms" in p.inner_text("body"):
            print("\nRoom creation was refused by the per-client limit: run this test's server with "
                  "MAX_ROOM_CREATES_PER_MINUTE=20 (see e2e/run_all.sh).", flush=True)
            os._exit(2)  # leaving Playwright's sync context from here can hang
        raise
    p.wait_for_selector("text=Copy invite link")


def to_home(p):
    p.get_by_role("button", name="Leave").first.click()
    p.wait_for_url(BASE + "/")
    p.wait_for_selector("text=SERVERS ONLINE")


with sync_playwright() as pw:
    b = launch_chromium(pw, args=["--no-sandbox"])

    print("\nDesktop (preview visible on load)")
    ctx = b.new_context(viewport={"width": 1280, "height": 800})
    ctx.add_init_script(COUNT)
    p = ctx.new_page()
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.on("console", lambda m: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(m.text))
    p.goto(BASE + "/")
    p.wait_for_selector("text=SERVERS ONLINE")
    time.sleep(0.5)
    d, r = rates(p)
    check(f"home page: one animation loop ({d} frames/s, {r} rAF calls/s)", 50 <= d <= 65 and r <= 70, f"{d}/{r}")
    for visit in range(1, 6):
        to_room(p, f"P{visit}")
        time.sleep(0.4)
        d, r = rates(p)
        check(f"visit {visit}: in the lobby the preview loop is gone ({d} frames/s, {r} rAF calls/s)", d == 0 and r <= 2, f"{d}/{r}")
        to_home(p)
        time.sleep(0.5)
        d, r = rates(p)
        check(f"visit {visit}: back on the home page, still exactly one loop ({d} frames/s)", 50 <= d <= 65 and r <= 70, f"{d}/{r}")

    print("\nScrolling the preview out of view and back")
    p.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
    time.sleep(0.6)
    d, r = rates(p)
    check(f"scrolled away: loop stopped ({d} frames/s)", d == 0, f"{d}/{r}")
    for _ in range(6):  # quick flicks in and out
        p.evaluate("() => window.scrollTo(0, 0)")
        time.sleep(0.03)
        p.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
        time.sleep(0.03)
    p.evaluate("() => window.scrollTo(0, 0)")
    time.sleep(0.6)
    d, r = rates(p)
    check(f"after quick scrolling back and forth: still exactly one loop ({d} frames/s)", 50 <= d <= 65, f"{d}/{r}")
    to_room(p, "Last")
    time.sleep(0.4)
    d, r = rates(p)
    check(f"…and none left after leaving ({d} frames/s, {r} rAF calls/s)", d == 0 and r <= 2, f"{d}/{r}")
    ctx.close()

    print("\nReduced motion (draws once, no loop)")
    ctx = b.new_context(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
    ctx.add_init_script(COUNT)
    p = ctx.new_page()
    p.goto(BASE + "/")
    p.wait_for_selector("text=SERVERS ONLINE")
    time.sleep(0.5)
    drawn = p.evaluate("() => window.__prev")
    d, r = rates(p)
    check(f"reduced motion: preview drawn ({drawn} frame) but not animated ({d} frames/s)", drawn >= 1 and d == 0, f"{drawn}/{d}")
    ctx.close()

    print("\nPhone (iPhone 13)")
    iphone = {k: v for k, v in pw.devices["iPhone 13"].items() if k != "default_browser_type"}
    ctx = b.new_context(**iphone)
    ctx.add_init_script(COUNT)
    p = ctx.new_page()
    p.goto(BASE + "/")
    p.wait_for_selector("text=SERVERS ONLINE")
    p.get_by_test_id("how-to-play").scroll_into_view_if_needed()
    p.evaluate("() => window.scrollTo(0, 0)")
    p.locator("canvas").first.scroll_into_view_if_needed()
    time.sleep(0.6)
    d, r = rates(p)
    check(f"phone: preview in view runs one loop ({d} frames/s)", 50 <= d <= 65, f"{d}/{r}")
    to_room(p, "Phone")
    time.sleep(0.4)
    d, r = rates(p)
    check(f"phone: none left in the lobby ({d} frames/s)", d == 0 and r <= 2, f"{d}/{r}")
    ctx.close()
    b.close()

print("\nConsole errors:", json.dumps(errors) if errors else "none")
ok = sum(1 for _, c in results if c)
print(f"\n{ok} passed, {len(results) - ok} failed")
sys.exit(0 if ok == len(results) and not errors else 1)
