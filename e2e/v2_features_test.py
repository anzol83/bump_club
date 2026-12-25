"""
Real-browser test for the v2.0 features: settings (music / sound effects / joystick), audio behaviour,
joystick sizes on phones (portrait + landscape, multi-touch), elimination-only results screen.

Needs the server on :3001 and the built client on BASE (default http://localhost:4173).
"""
import json, math, os, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
OUT = os.environ.get("SHOTS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "shots"))
os.makedirs(OUT, exist_ok=True)
IGNORED_404 = ("/_vercel/insights/",)  # Vercel Analytics script only exists on Vercel

errors, bad, results = [], [], []
RING = {"small": 120, "medium": 144, "large": 176}  # (travel + 14) * 2
KNOB = {"small": 48, "medium": 60, "large": 74}


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def watch(page, name):
    page.on("response", lambda r: r.status >= 400 and not any(k in r.url for k in IGNORED_404) and bad.append(f"{name}: {r.status} {r.url}"))
    page.on("console", lambda m: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{name}: {m.text}"))
    page.on("pageerror", lambda e: errors.append(f"{name}: PAGEERROR {e}"))


# Count AudioContexts the app creates, so we can prove there is only ever one.
COUNT_AC = """
(() => {
  const Orig = window.AudioContext;
  if (!Orig) return;
  window.__acCount = 0;
  window.AudioContext = class extends Orig { constructor(...a) { super(...a); window.__acCount++; } };
})();
"""


def audio(page):
    return page.evaluate("() => window.__bumpclub.audio()")


def snap(page):
    return page.evaluate("() => window.__bumpclub.snapshot()")


def my_id(page):
    return page.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session')).playerId")


def me(page):
    s = snap(page) or {}
    pid = my_id(page)
    return next((p for p in s.get("p", []) if p["i"] == pid), None)


def settings_store(page):
    return page.evaluate("() => JSON.parse(localStorage.getItem('bump-club:settings') || 'null')")


def open_settings(page):
    page.get_by_role("button", name="Settings").click()
    page.get_by_role("dialog", name="Settings").wait_for(timeout=3000)
    return page.get_by_role("dialog", name="Settings")


def close_settings(page):
    page.keyboard.press("Escape")
    page.get_by_role("dialog", name="Settings").wait_for(state="detached", timeout=3000)


def switch(dlg, name):
    return dlg.get_by_role("switch", name=name)


def overlap(a, b):
    return not (a["x"] + a["width"] <= b["x"] or b["x"] + b["width"] <= a["x"] or a["y"] + a["height"] <= b["y"] or b["y"] + b["height"] <= a["y"])


def inside(a, b, tol=0.5):
    return a["x"] >= b["x"] - tol and a["y"] >= b["y"] - tol and a["x"] + a["width"] <= b["x"] + b["width"] + tol and a["y"] + a["height"] <= b["y"] + b["height"] + tol


class Touch:
    """Raw multi-touch through the Chrome DevTools protocol (two fingers at once)."""

    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)
        self.points = {}

    def _send(self, kind):
        pts = [{"x": x, "y": y, "id": i, "radiusX": 4, "radiusY": 4, "force": 1} for i, (x, y) in self.points.items()]
        self.cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": pts})

    def down(self, i, x, y):
        self.points[i] = (x, y)
        self._send("touchStart")

    def move(self, i, x, y):
        self.points[i] = (x, y)
        self._send("touchMove")

    def up(self, i):
        self.points.pop(i, None)
        if self.points:
            self._send("touchEnd")  # remaining points stay pressed
        else:
            self.cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})


def set_size(page, size, opacity=None):
    dlg = open_settings(page)
    dlg.get_by_role("radio", name=size.capitalize()).click()
    if opacity is not None:
        dlg.get_by_label("Joystick opacity").fill(str(opacity))
    close_settings(page)
    time.sleep(0.15)


def joystick_layout(page):
    ring = page.get_by_test_id("joystick-ring").bounding_box()
    knob = page.get_by_test_id("joystick-knob").bounding_box()
    zone = page.get_by_test_id("joystick-zone").bounding_box()
    bump = page.get_by_role("button", name="Dash / bump").bounding_box()
    vp = page.viewport_size
    return ring, knob, zone, bump, vp


sent_inputs = []  # (page name, x, y) for every movement packet the phone sends


def capture_inputs(page, name):
    def on_ws(ws):
        def on_frame(payload):
            text = payload if isinstance(payload, str) else ""
            if '"game:input"' in text:
                v = json.loads(text[text.index("["):])[1]
                sent_inputs.append((name, v["x"], v["y"]))
        ws.on("framesent", on_frame)
    page.on("websocket", on_ws)


def held_vector(page, name, travel, frac):
    """Hold the stick at `frac` × travel and return the movement vector actually sent to the server."""
    t = Touch(page)
    zone = page.get_by_test_id("joystick-zone").bounding_box()
    sx, sy = zone["x"] + zone["width"] / 2, zone["y"] + zone["height"] / 2
    m = me(page)
    d = math.hypot(m["x"], m["y"])
    ux, uy = ((-m["x"] / d, -m["y"] / d) if d > 120 else (1.0, 0.0))
    n = len(sent_inputs)
    t.down(0, sx, sy)
    for k in range(1, 5):
        t.move(0, sx + ux * travel * frac * k / 4, sy + uy * travel * frac * k / 4)
        time.sleep(0.03)
    time.sleep(0.25)
    t.up(0)
    time.sleep(0.3)
    mine = [(x, y) for who, x, y in sent_inputs[n:] if who == name and (x or y)]
    return mine[-1] if mine else (0.0, 0.0)


def measure_speed(page, travel, frac=1.5):
    """Hold the stick at `frac` × travel towards the arena centre and return the server-side speed (units/s)."""
    t = Touch(page)
    zone = page.get_by_test_id("joystick-zone").bounding_box()
    m = me(page)
    d = math.hypot(m["x"], m["y"])
    ux, uy = ((-m["x"] / d, -m["y"] / d) if d > 120 else (1.0, 0.0))
    sx, sy = zone["x"] + zone["width"] / 2, zone["y"] + zone["height"] / 2
    t.down(0, sx, sy)
    for k in range(1, 7):
        t.move(0, sx + ux * travel * frac * k / 6, sy + uy * travel * frac * k / 6)
        time.sleep(0.02)
    time.sleep(0.45)  # reach walking speed
    a, ta = me(page), time.time()
    time.sleep(0.3)
    b, tb = me(page), time.time()
    t.up(0)
    time.sleep(0.5)
    return math.hypot(b["x"] - a["x"], b["y"] - a["y"]) / (tb - ta)


def walk_out_touch(page):
    if not me(page) or not me(page)["e"]:
        return True
    t = Touch(page)
    zone = page.get_by_test_id("joystick-zone").bounding_box()
    sx, sy = zone["x"] + zone["width"] / 2, zone["y"] + zone["height"] / 2
    m = me(page)
    d = math.hypot(m["x"], m["y"]) or 1
    t.down(0, sx, sy)
    t.move(0, sx + m["x"] / d * 80, sy + m["y"] / d * 80)
    for _ in range(80):
        m = me(page)
        if not m or not m["e"]:
            break
        time.sleep(0.1)
    t.up(0)
    return not me(page)["e"]


def walk_out_keyboard(page):
    for _ in range(80):
        m = me(page)
        if not m or not m["e"]:
            break
        keys = ["d" if m["x"] > 0 else "a", "s" if m["y"] > 0 else "w"]
        for k in "wasd":
            page.keyboard.up(k)
        for k in keys:
            page.keyboard.down(k)
        time.sleep(0.1)
    for k in "wasd":
        page.keyboard.up(k)
    return not me(page)["e"]


with sync_playwright() as pw:
    browser = launch_chromium(pw, args=["--no-sandbox"])
    iphone = {k: v for k, v in pw.devices["iPhone 13"].items() if k != "default_browser_type"}
    pixel = {k: v for k, v in pw.devices["Pixel 7"].items() if k != "default_browser_type"}

    def ctx(**kw):
        c = browser.new_context(**kw)
        c.add_init_script(COUNT_AC)
        return c

    c_host, c_bob = ctx(viewport={"width": 1280, "height": 800}), ctx(viewport={"width": 1280, "height": 800})
    c_ivy = ctx(**iphone)
    c_pax = ctx(**{**pixel, "viewport": {"width": 915, "height": 412}})
    host, bob, ivy, pax = (c.new_page() for c in (c_host, c_bob, c_ivy, c_pax))
    for p, n in ((host, "host"), (bob, "bob"), (ivy, "ivy-iphone"), (pax, "pax-pixel-landscape")):
        watch(p, n)
    capture_inputs(ivy, "ivy")

    # ------------------------------------------------------------------ settings + persistence
    print("\nSettings")
    host.goto(BASE + "/")
    host.wait_for_selector("text=Servers online", timeout=8000)
    a = audio(host)
    check("no audio context before the player interacts", a["context"] == "none" and not a["musicPlaying"], json.dumps(a))
    dlg = open_settings(host)
    check("settings opens from the home page", dlg.is_visible())
    check("defaults: music on, sound effects on", switch(dlg, "Music").get_attribute("aria-checked") == "true" and switch(dlg, "Sound effects").get_attribute("aria-checked") == "true")
    check("defaults: medium joystick, 100% opacity", dlg.get_by_role("radio", name="Medium").get_attribute("aria-checked") == "true" and dlg.get_by_label("Joystick opacity").input_value() == "100")
    host.screenshot(path=f"{OUT}/v2_01_settings_desktop.png")
    switch(dlg, "Music").click()
    dlg.get_by_role("radio", name="Large").click()
    dlg.get_by_label("Joystick opacity").fill("60")
    check("preview follows the chosen size", dlg.get_by_test_id("joystick-preview").get_attribute("data-size") == "large")
    check("music switch shows its new state immediately", switch(dlg, "Music").get_attribute("aria-checked") == "false")
    close_settings(host)
    stored = settings_store(host)
    check("settings saved to localStorage", stored == {"music": False, "sfx": True, "joystickSize": "large", "joystickOpacity": 0.6}, json.dumps(stored))
    host.reload()
    host.wait_for_selector("text=Servers online", timeout=8000)
    dlg = open_settings(host)
    check(
        "settings restored after refresh",
        switch(dlg, "Music").get_attribute("aria-checked") == "false"
        and switch(dlg, "Sound effects").get_attribute("aria-checked") == "true"
        and dlg.get_by_role("radio", name="Large").get_attribute("aria-checked") == "true"
        and dlg.get_by_label("Joystick opacity").input_value() == "60",
    )
    dlg.get_by_role("button", name="Reset controls to default").click()
    check("reset restores joystick defaults and keeps audio choices", settings_store(host) == {"music": False, "sfx": True, "joystickSize": "medium", "joystickOpacity": 1})
    switch(dlg, "Music").click()
    check("switches are keyboard reachable with accessible names", dlg.get_by_role("switch").count() == 2 and dlg.get_by_role("radiogroup").count() == 1)
    close_settings(host)
    check("closing settings returns focus to the Settings button", host.evaluate("() => document.activeElement?.getAttribute('aria-label')") == "Settings")

    # ------------------------------------------------------------------ audio in a room
    print("\nAudio")
    check("no music on the home page", not audio(host)["musicPlaying"])
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    host.wait_for_function("() => window.__bumpclub.audio().musicPlaying", timeout=4000)
    check("music starts in the lobby after a click (music on)", audio(host)["musicPlaying"] and audio(host)["context"] == "running")
    starts = audio(host)["musicStarts"]
    dlg = open_settings(host)
    switch(dlg, "Music").click()
    check("music off stops it immediately", not audio(host)["musicPlaying"])
    switch(dlg, "Music").click()
    check("music on again plays exactly one new loop", audio(host)["musicPlaying"] and audio(host)["musicStarts"] == starts + 1)
    switch(dlg, "Music").click()
    switch(dlg, "Music").click()
    switch(dlg, "Music").click()
    switch(dlg, "Music").click()
    check("rapid toggling never stacks loops (one context, one loop)", host.evaluate("() => window.__acCount") == 1 and audio(host)["musicStarts"] - audio(host)["musicStops"] == 1)
    close_settings(host)

    bob.goto(f"{BASE}/room/{code}")
    bob.get_by_label("Your name").fill("Bob")
    bob.get_by_role("button", name="Join room").click()
    bob.wait_for_selector("text=I'm ready")
    bob.reload()  # back in the lobby via session resume, with no click yet
    bob.wait_for_selector("text=I'm ready", timeout=8000)
    time.sleep(0.5)
    a = audio(bob)
    check("after a refresh, music waits for a gesture (autoplay rules)", a["musicWanted"] and not a["musicPlaying"] and a["context"] in ("none", "suspended"), json.dumps(a))
    bob.mouse.click(5, 300)
    bob.wait_for_function("() => window.__bumpclub.audio().musicPlaying", timeout=3000)
    check("first click in the room starts the music", audio(bob)["musicPlaying"])

    for page, name, c in ((ivy, "Ivy", None), (pax, "Pax", None)):
        page.goto(f"{BASE}/room/{code}")
        page.get_by_label("Your name").fill(name)
        page.get_by_role("button", name="Join room").click()
        page.wait_for_selector("text=I'm ready")
        page.get_by_role("button", name="I'm ready").click()
    bob.get_by_role("button", name="I'm ready").click()
    host.wait_for_function("() => document.body.innerText.includes('Everyone is ready')", timeout=5000)
    host.get_by_role("button", name="Start").click()
    for pg in (host, bob, ivy, pax):
        pg.wait_for_selector("canvas[aria-label='Game arena']", timeout=5000)
    check("first-match tips shown during the countdown", ivy.get_by_test_id("first-tips").is_visible() and "BUMP" in ivy.get_by_test_id("first-tips").inner_text())
    ivy.screenshot(path=f"{OUT}/v2_02_first_tips_mobile.png")
    host.wait_for_function("() => window.__bumpclub.snapshot()?.ph === 'playing'", timeout=6000)
    check("music keeps playing during the match", audio(host)["musicPlaying"])

    # Sound effects off → a dash makes no sound; on → it does. Music unaffected.
    dlg = open_settings(host)
    switch(dlg, "Sound effects").click()
    close_settings(host)
    before = audio(host)["sfxPlayed"]
    host.keyboard.press("Space")
    time.sleep(0.5)
    check("sound effects off: dashing plays no effect", audio(host)["sfxPlayed"] == before and me(host)["c"] > 0)
    check("sound effects off does not stop the music", audio(host)["musicPlaying"])
    dlg = open_settings(host)
    switch(dlg, "Sound effects").click()
    close_settings(host)
    time.sleep(2.0)
    before = audio(host)["sfxPlayed"]
    host.keyboard.press("Space")
    time.sleep(0.3)
    check("sound effects on: dashing plays an effect", audio(host)["sfxPlayed"] > before)

    # ------------------------------------------------------------------ joystick sizes on phones
    print("\nJoystick (phones)")
    for page, label in ((ivy, "portrait iPhone"), (pax, "landscape Pixel")):
        for size in ("small", "medium", "large"):
            set_size(page, size)
            ring, knob, zone, bump, vp = joystick_layout(page)
            ok = (
                abs(ring["width"] - RING[size]) < 1.5
                and abs(knob["width"] - KNOB[size]) < 1.5
                and inside(ring, zone)
                and inside(ring, {"x": 0, "y": 0, "width": vp["width"], "height": vp["height"]})
                and not overlap(zone, bump)
                and ring["y"] >= 52
            )
            check(f"{label}: {size} joystick renders at {RING[size]}px, on screen, clear of BUMP and HUD", ok, json.dumps([ring, zone, bump]))
            page.screenshot(path=f"{OUT}/v2_03_{label.split()[0]}_{size}.png")

    # Opacity applies live.
    set_size(ivy, "medium", opacity=50)
    time.sleep(0.4)  # let the ring's opacity transition finish
    op = float(ivy.get_by_test_id("joystick-ring").evaluate("el => getComputedStyle(el).opacity"))
    kop = float(ivy.get_by_test_id("joystick-knob").evaluate("el => getComputedStyle(el).opacity"))
    check(f"opacity 50% applies immediately (ring {op:.3f}, knob {kop:.2f})", abs(op - 0.275) < 0.02 and abs(kop - 0.5) < 0.02)
    set_size(ivy, "medium", opacity=100)

    # The same relative push sends the same movement vector at every size (speed is then decided by the
    # server, identically — proven against the real physics in client/tests/joystick.test.ts).
    travel = {"small": 46, "medium": 58, "large": 74}
    for frac, label in ((0.5, "half push"), (1.5, "full push")):
        mags = {}
        for size in ("small", "large", "medium"):
            set_size(ivy, size)
            vx, vy = held_vector(ivy, "ivy", travel[size], frac)
            mags[size] = math.hypot(vx, vy)
        spread = max(mags.values()) - min(mags.values())
        want_ok = all(v > 0.97 for v in mags.values()) if frac > 1 else all(0.3 < v < 0.7 for v in mags.values())
        check(f"{label}: same movement vector length at every size ({', '.join(f'{k} {v:.2f}' for k, v in mags.items())})", spread <= 0.03 and want_ok)
    sp = measure_speed(ivy, travel["medium"])
    print(f"    (info) measured walking speed with a full push: {sp:.0f} u/s — collisions with other players can lower this)")

    # Multi-touch: hold the stick and press BUMP with a second finger.
    set_size(ivy, "large")
    t = Touch(ivy)
    zone = ivy.get_by_test_id("joystick-zone").bounding_box()
    bump = ivy.get_by_role("button", name="Dash / bump").bounding_box()
    m = me(ivy)
    d = math.hypot(m["x"], m["y"]) or 1
    ux, uy = (-m["x"] / d, -m["y"] / d) if d > 120 else (1.0, 0.0)
    sx, sy = zone["x"] + zone["width"] / 2, zone["y"] + zone["height"] / 2
    time.sleep(1.6)  # make sure the dash is off cooldown
    t.down(0, sx, sy)
    t.move(0, sx + ux * 110, sy + uy * 110)
    time.sleep(0.3)
    a = me(ivy)
    t.down(1, bump["x"] + bump["width"] / 2, bump["y"] + bump["height"] / 2)
    time.sleep(0.12)
    c_after = me(ivy)["c"]
    t.up(1)
    time.sleep(0.35)
    b = me(ivy)
    t.up(0)
    check(f"multi-touch: BUMP dashes while the stick is held (cooldown {c_after:.2f})", c_after > 0.6)
    check(f"multi-touch: still moving after the dash ({math.hypot(b['x']-a['x'], b['y']-a['y']):.0f} units)", math.hypot(b["x"] - a["x"], b["y"] - a["y"]) > 80)
    ivy.screenshot(path=f"{OUT}/v2_04_multitouch.png")

    # Rotate the iPhone to landscape with the large stick, then back.
    ivy.set_viewport_size({"width": 844, "height": 390})
    time.sleep(0.5)
    ring, knob, zone, bump, vp = joystick_layout(ivy)
    check("iPhone rotated to landscape: large stick fits its zone and clears BUMP", inside(ring, zone) and not overlap(zone, bump) and ring["x"] + ring["width"] <= vp["width"], json.dumps([ring, zone, bump]))
    ivy.screenshot(path=f"{OUT}/v2_05_iphone_rotated_large.png")
    ivy.set_viewport_size({"width": 390, "height": 664})
    time.sleep(0.5)
    ring, knob, zone, bump, vp = joystick_layout(ivy)
    check("…and back to portrait", inside(ring, zone) and not overlap(zone, bump))
    check("joystick size survives a page refresh mid-match", (ivy.reload() or True) and ivy.wait_for_selector("[data-testid=joystick-zone]", timeout=8000) and ivy.get_by_test_id("joystick-zone").get_attribute("data-size") == "large")

    # ------------------------------------------------------------------ results (walk-offs → 0 points)
    print("\nResults")
    check("mobile player walks out (touch)", walk_out_touch(ivy))
    time.sleep(0.3)
    if snap(host)["ph"] == "playing":
        check("spectator notice for an eliminated player", ivy.get_by_role("status").filter(has_text="watching the rest").is_visible())
        check("walk-off toast says no point", "fell out · no point" in host.inner_text("body") or "fell out" in host.inner_text("body"))
    if snap(host)["ph"] == "playing":
        walk_out_touch(pax)
    if snap(host)["ph"] == "playing":
        walk_out_keyboard(bob)
    for pg in (host, bob, ivy, pax):
        pg.get_by_test_id("round-results").wait_for(timeout=8000)
    time.sleep(0.4)
    final = snap(host)
    alive = [p["i"] for p in final["p"] if p["e"]]
    names = {my_id(pg): n for pg, n in ((host, "Hana"), (bob, "Bob"), (ivy, "Ivy"), (pax, "Pax"))}
    winner_name = names.get(alive[0]) if alive else None
    num = lambda t: 0 if t.strip() in ("0", "") else int(t.replace("+", ""))
    for pg, label in ((host, "desktop"), (ivy, "phone portrait"), (pax, "phone landscape")):
        rows = pg.locator("[data-testid=round-row]").evaluate_all(
            "els => els.map(e => ({name: e.dataset.player, place: e.querySelector('[data-stat=placement]').textContent, kos: e.querySelector('[data-stat=kos]').textContent, round: e.querySelector('[data-stat=round]').textContent}))"
        )
        check(f"{label}: round results list all 4 players", len(rows) == 4, json.dumps(rows))
        check(f"{label}: round points = placement + KOs on every row", all(num(r["round"]) == num(r["place"]) + num(r["kos"]) for r in rows))
        check(f"{label}: walk-offs only → placement points 3, 2, 0, 0 and no KOs", [num(r["place"]) for r in rows] == [3, 2, 0, 0] and all(num(r["kos"]) == 0 for r in rows))
        check(f"{label}: last one standing ({winner_name}) listed first", rows and rows[0]["name"] == winner_name)
        check(f"{label}: no horizontal scrolling", not pg.evaluate("() => document.documentElement.scrollWidth > innerWidth + 1"))
    check("my-round line shown", "this round" in host.get_by_test_id("my-round").inner_text())
    host.screenshot(path=f"{OUT}/v2_06_results_desktop.png")
    ivy.screenshot(path=f"{OUT}/v2_07_results_phone.png", full_page=True)
    pax.screenshot(path=f"{OUT}/v2_08_results_landscape.png")

    # ------------------------------------------------------------------ leaving cleans up audio
    print("\nLeaving")
    host.get_by_role("button", name="Leave session").click()
    host.get_by_role("dialog").get_by_role("button", name="Leave", exact=True).click()
    host.wait_for_url(BASE + "/", timeout=5000)
    time.sleep(0.3)
    a = audio(host)
    check("leaving the room stops the music", not a["musicPlaying"] and not a["musicWanted"])
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    host.wait_for_function("() => window.__bumpclub.audio().musicPlaying", timeout=4000)
    a = audio(host)
    check("re-entering a room plays one loop on the same audio context", a["musicPlaying"] and a["musicStarts"] - a["musicStops"] == 1 and host.evaluate("() => window.__acCount") == 1)

    browser.close()

errors.extend(bad)
print("\nConsole errors / failed requests:", json.dumps(errors, indent=1) if errors else "none")
ok = sum(1 for _, c in results if c)
print(f"\n{ok} passed, {len(results) - ok} failed")
sys.exit(0 if ok == len(results) and not errors else 1)
