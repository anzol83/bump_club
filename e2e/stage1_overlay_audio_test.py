"""Stage 1 regression (real Chrome, real Web Audio): overlays without backdrop blur, and the
AudioContext lifecycle — one context, running only in a room / briefly after a click, suspended
when the tab is hidden or the player has left the room, and working again on re-entry.

Run against a local build (server :3001, vite preview :4173):
  tools/run_e2e.sh <repo> e2e/stage1_overlay_audio_test.py
"""
import os, re, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
results, errors = [], []

COUNT_CTX = """(() => { const O = window.AudioContext; if (!O) return; window.__ac = { n: 0, last: null };
  window.AudioContext = class extends O { constructor(...a) { super(...a); window.__ac.n++; window.__ac.last = this; } }; })();"""
HIDE = """() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  document.dispatchEvent(new Event('visibilitychange')); }"""
SHOW = """() => { delete document.visibilityState; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); }"""


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def audio(page):
    return page.evaluate("() => ({ ...window.__bumpclub.audio(), contexts: window.__ac ? window.__ac.n : -1, state: window.__ac && window.__ac.last ? window.__ac.last.state : 'none' })")


def wait_for(page, js, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if page.evaluate(js):
            return True
        time.sleep(0.05)
    return False


def overlay_style(page, inner_selector):
    return page.evaluate(
        """(sel) => { const el = document.querySelector(sel); if (!el) return null; const o = el.parentElement; const cs = getComputedStyle(o);
           return { backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none', bg: cs.backgroundColor }; }""",
        inner_selector,
    )


def alpha(css):
    m = re.search(r"rgba?\(([^)]+)\)", css or "")
    if m:
        parts = [p.strip() for p in m.group(1).replace("/", ",").split(",")]
        return float(parts[3]) if len(parts) > 3 else 1.0
    m = re.search(r"/\s*([\d.]+)\)", css or "")
    return float(m.group(1)) if m else None


def phase(page):
    r = page.evaluate("() => window.__bumpclub.room()")
    return r and r["phase"]


def me(page):
    s = page.evaluate("() => window.__bumpclub.snapshot()") or {}
    pid = page.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session')).playerId")
    return next((p for p in s.get("p", []) if p["i"] == pid), None)


def walk_out(page):
    for _ in range(90):
        m = me(page)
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
    browser = launch_chromium(pw, args=["--no-sandbox"])
    c_host = browser.new_context(viewport={"width": 1280, "height": 800})
    c_guest = browser.new_context(viewport={"width": 1280, "height": 800})
    c_host.add_init_script(COUNT_CTX)
    host, guest = c_host.new_page(), c_guest.new_page()
    for p, n in ((host, "host"), (guest, "guest")):
        p.on("console", lambda m, n=n: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{n}: {m.text}"))
        p.on("pageerror", lambda e, n=n: errors.append(f"{n}: PAGEERROR {e}"))

    print("Overlays")
    host.goto(BASE + "/")
    host.wait_for_selector("text=SERVERS ONLINE", timeout=20000)
    check("no AudioContext before any interaction", audio(host)["contexts"] == 0)
    host.get_by_role("button", name="How to play").first.click()
    host.wait_for_selector("[role=dialog]")
    st = overlay_style(host, "[role=dialog]")
    check("modal backdrop has no blur", st and st["backdrop"] == "none", st)
    check("modal scrim still dims the page (alpha ≥ 0.7)", st and (alpha(st["bg"]) or 0) >= 0.69, st)
    host.keyboard.press("Escape")

    print("\nAudio lifecycle")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    ok = wait_for(host, "() => window.__bumpclub.audio().musicPlaying && window.__ac.last.state === 'running'")
    a = audio(host)
    check("in the room: one context, running, music playing", ok and a["contexts"] == 1, a)

    host.evaluate(HIDE)
    ok = wait_for(host, "() => window.__ac.last.state === 'suspended'", 2)
    a = audio(host)
    check("hidden tab: context suspended and music stopped", ok and not a["musicPlaying"], a)
    host.evaluate(SHOW)
    ok = wait_for(host, "() => window.__ac.last.state === 'running' && window.__bumpclub.audio().musicPlaying", 3)
    check("visible again: context resumed and music back", ok, audio(host))

    guest.goto(f"{BASE}/room/{code}")
    guest.get_by_label("Your name").fill("Bob")
    guest.get_by_role("button", name="Join room").click()
    guest.wait_for_selector("text=I'm ready")
    guest.get_by_role("button", name="I'm ready").click()
    time.sleep(0.5)
    host.get_by_role("button", name="Start").click()
    if host.get_by_role("dialog").count():
        host.get_by_role("dialog").get_by_role("button", name=re.compile("Start")).click()
    ok = wait_for(host, "() => window.__bumpclub.room().phase === 'playing'", 12)
    check("round starts", ok)
    a0 = audio(host)["sfxPlayed"]
    walk_out(guest)
    ok = wait_for(host, "() => ['round_results','results'].includes(window.__bumpclub.room().phase)", 15)
    check("round ends (guest walked out)", ok)
    check("in-round sound effects played (countdown/go/…)", audio(host)["sfxPlayed"] > a0 or a0 > 0, audio(host))
    host.wait_for_selector("[data-testid=round-results]", timeout=5000)
    st = overlay_style(host, "[data-testid=round-results]")
    check("round results sheet has no blur", st and st["backdrop"] == "none", st)
    check("round results scrim still dims the arena (alpha ≥ 0.8)", st and (alpha(st["bg"]) or 0) >= 0.8, st)
    check("context stays running in the room between rounds", audio(host)["state"] == "running", audio(host))

    ok = wait_for(host, "() => window.__bumpclub.room().phase === 'playing'", 15)
    host.get_by_role("button", name="Leave session").click()
    st = overlay_style(host, "[role=dialog]")
    check("leave-confirm modal has no blur", st and st["backdrop"] == "none", st)
    host.get_by_role("dialog").get_by_role("button", name="Leave").click()
    host.wait_for_url(BASE + "/", timeout=5000)
    a = audio(host)
    check("left the room: music stopped at once", not a["musicPlaying"], a)
    ok = wait_for(host, "() => window.__ac.last.state === 'suspended'", 2)
    check("left the room: context suspended shortly after", ok, audio(host))
    time.sleep(0.5)
    taps_before = audio(host)["resumes"]
    host.mouse.click(5, 300)
    time.sleep(0.3)
    check("taps on the home page don't wake the context", audio(host)["state"] == "suspended" and audio(host)["resumes"] == taps_before, audio(host))

    host.get_by_role("button", name="Settings").first.click()
    sw = host.get_by_role("switch", name="Sound effects")
    sw.click()  # off
    sfx0 = audio(host)["sfxPlayed"]
    sw.click()  # on → plays a click: must be heard although the context was suspended
    a = audio(host)
    check("settings toggle on the home page plays its click", a["sfxPlayed"] == sfx0 + 1, a)
    ok = wait_for(host, "() => window.__ac.last.state === 'running'", 1)
    check("…by waking the context", ok, audio(host))
    ok = wait_for(host, "() => window.__ac.last.state === 'suspended'", 4)
    check("…which goes back to sleep after ~2 s", ok, audio(host))
    host.keyboard.press("Escape")

    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    ok = wait_for(host, "() => window.__bumpclub.audio().musicPlaying && window.__ac.last.state === 'running'", 5)
    a = audio(host)
    check("new room: audio works again with the same single context", ok and a["contexts"] == 1, a)
    check("music preference kept throughout", host.evaluate("() => JSON.parse(localStorage.getItem('bump-club:settings') || '{}').music !== false"))

    browser.close()

print("\nConsole errors:", "none" if not errors else "")
for e in errors:
    print("  ", e)
passed = sum(1 for _, ok in results if ok)
failed = len(results) - passed
print(f"\n{passed} passed, {failed} failed")
sys.exit(0 if failed == 0 and not errors else 1)
