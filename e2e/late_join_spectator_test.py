"""
Real browser: joining a session that is already running, watching as a spectator, playing next round.

Covers: invite link opened on a phone mid-round; the join copy; the spectator chip + banner; no touch
controls while spectating; the spectator never appears in the arena (keyboard input too); the others get
a "joined" notice; a refresh while spectating keeps the seat and the spectator status; the round results
say "You watched this round"; at the next round the spectator is a normal player with controls.

Server: shorter breaks between rounds keep the test quick.
  (cd server && npx tsc -p tsconfig.json && PORT=3001 CLIENT_URL=http://localhost:4173 SESSION_STORE=memory ROUND_RESULTS_MS=1500 node dist/index.js)
  (cd client && VITE_SERVER_URL=http://localhost:3001 npx vite build && npx vite preview --port 4173)
  python3 e2e/late_join_spectator_test.py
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


def room(page):
    return page.evaluate("() => window.__bumpclub.room()")


def snap(page):
    return page.evaluate("() => window.__bumpclub.snapshot()")


def my_id(page):
    return page.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session')).playerId")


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
    r = room(page)
    return r and r["phase"]


def walk_out_keyboard(page):
    """Steer this desktop player out of the arena until eliminated."""
    pid = my_id(page)
    for _ in range(120):
        s = snap(page) or {}
        m = next((p for p in s.get("p", []) if p["i"] == pid), None)
        if not m or not m["e"] or phase(page) != "playing":
            break
        keys = ["d" if m["x"] > 0 else "a", "s" if m["y"] > 0 else "w"]
        for k in "wasd":
            page.keyboard.up(k)
        for k in keys:
            page.keyboard.down(k)
        time.sleep(0.08)
    for k in "wasd":
        page.keyboard.up(k)


with sync_playwright() as pw:
    browser = launch_chromium(pw)
    iphone = {k: v for k, v in pw.devices["iPhone 13"].items() if k != "default_browser_type"}
    c_host = browser.new_context(viewport={"width": 1280, "height": 800})
    c_bob = browser.new_context(viewport={"width": 1280, "height": 800})
    c_sam = browser.new_context(**iphone)
    host, bob, sam = c_host.new_page(), c_bob.new_page(), c_sam.new_page()
    for p, n in ((host, "host"), (bob, "bob"), (sam, "sam")):
        watch(p, n)

    print("\nSession running, then a phone joins mid-round")
    host.goto(BASE + "/")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    bob.goto(f"{BASE}/room/{code}")
    bob.get_by_label("Your name").fill("Bob")
    bob.get_by_role("button", name="Join room").click()
    bob.wait_for_selector("text=I'm ready")
    host.get_by_role("button", name="Start").click()
    host.get_by_role("button", name="Start anyway").click()
    check("round 1 is live", wait_until(lambda: phase(host) == "playing", 10))
    match_before = room(host)["matchNumber"]

    sam.goto(f"{BASE}/room/{code}")
    sam.get_by_label("Your name").wait_for(timeout=8000)
    check("join page says a running round is watched first", "watch it and play from the next one" in sam.inner_text("body"))
    sam.get_by_label("Your name").fill("Sam")
    sam.get_by_role("button", name="Join room").click()
    check("the phone lands in the live game, not an error", wait_until(lambda: sam.locator("canvas[aria-label='Game arena']").count() == 1, 8))
    check("spectator banner shown on the phone", wait_until(lambda: sam.get_by_test_id("spectator-banner").is_visible(), 5))
    check("spectator banner says when they play", "You're spectating" in sam.get_by_test_id("spectator-banner").inner_text() and "round 2" in sam.get_by_test_id("spectator-banner").inner_text())
    check("no touch controls while spectating", sam.get_by_test_id("joystick-zone").count() == 0)
    check("the round was not restarted", room(host)["phase"] == "playing" and room(host)["matchNumber"] == match_before)
    check("others are told who joined", wait_until(lambda: "Sam joined · watching until the next round" in host.inner_text("body"), 5))
    sam_id = my_id(sam)
    check("live snapshots reach the spectator", wait_until(lambda: (snap(sam) or {}).get("ph") == "playing", 5))
    for _ in range(15):  # try to play anyway (a hardware keyboard on the phone)
        sam.keyboard.down("d")
        sam.keyboard.press("Space")
        time.sleep(0.05)
    sam.keyboard.up("d")
    check("the spectator never appears in the arena", all(p["i"] != sam_id for p in (snap(host) or {}).get("p", [])) and len(snap(host)["p"]) == 2)
    sam.screenshot(path=f"{OUT}/lj01_spectating_phone.png")
    # A desktop spectator also gets the HUD chip (no room for it on a phone).
    dan = c_host.browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
    watch(dan, "dan")
    dan.goto(f"{BASE}/room/{code}")
    dan.get_by_label("Your name").fill("Dan")
    dan.get_by_role("button", name="Join room").click()
    check("desktop spectator: SPECTATING chip in the HUD", wait_until(lambda: dan.get_by_test_id("spectator-chip").is_visible(), 8))
    check("desktop spectator: key hints hidden", dan.locator("kbd", has_text="WASD").count() == 1 and wait_until(lambda: not dan.locator("kbd", has_text="WASD").is_visible(), 3))
    dan.screenshot(path=f"{OUT}/lj03_spectating_desktop.png")

    print("\nRefresh while spectating")
    sam.reload()
    check("silently back in, still spectating", wait_until(lambda: sam.get_by_test_id("spectator-banner").is_visible(), 10))
    check("no duplicate seat", len(room(host)["players"]) == 4)

    print("\nRound ends; the spectator plays the next one")
    walk_out_keyboard(bob)
    check("round 1 over", wait_until(lambda: phase(host) == "round_results", 15))
    check("round results tell the spectator they watched", wait_until(lambda: "You watched this round" in sam.get_by_test_id("my-round").inner_text(), 5))
    check("round 1 scored for the two who played only", len(room(host)["session"]["lastRound"]["lines"]) == 2)
    check("round 2 starts with the newcomer", wait_until(lambda: phase(host) in ("countdown", "playing") and room(host)["session"]["round"] == 2, 10))
    check("…now in the round", next(p for p in room(sam)["players"] if p["name"] == "Sam")["inRound"])
    check("spectator chip and banner gone", wait_until(lambda: sam.get_by_test_id("spectator-chip").count() == 0 and sam.get_by_test_id("spectator-banner").count() == 0, 5))
    check("touch controls back", wait_until(lambda: sam.get_by_test_id("joystick-zone").count() == 1, 5))
    check("in the arena", wait_until(lambda: any(p["i"] == sam_id for p in (snap(host) or {}).get("p", [])), 6))
    sam.screenshot(path=f"{OUT}/lj02_playing_phone.png")

    browser.close()

print("\nconsole errors:", errors[:5] or "none")
print("http errors:", bad[:5] or "none")
failed = [l for l, ok in results if not ok]
print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
sys.exit(1 if failed or errors else 0)
