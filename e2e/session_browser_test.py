"""
Real-browser test of a complete multiplayer session: 2 desktop players + 1 iPhone (touch), 10 rounds.

Covers: home + How to Play copy, lobby session length (host only, synced), AFK label in the lobby,
background tab doesn't disconnect, HUD round counter, between-round results + 5 s auto-advance,
refresh during the results countdown, final leaderboard (desktop table / phone cards) matching the
server's numbers, new session resets scores.

Run the server with AFK_AFTER_MS=6000 for the AFK part (the runner script does this):
  E2E_SERVER_ENV="AFK_AFTER_MS=6000" tools/run_e2e.sh <repo> e2e/session_browser_test.py
"""
import json, math, os, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
OUT = os.environ.get("SHOTS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "shots"))
os.makedirs(OUT, exist_ok=True)
IGNORED_404 = ("/_vercel/insights/",)
errors, bad, results = [], [], []
ROUNDS = 10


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


def me(page):
    s = snap(page) or {}
    pid = my_id(page)
    return next((p for p in s.get("p", []) if p["i"] == pid), None)


def phase(page):
    r = room(page)
    return r and r["phase"]


def wait_phase(page, want, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        if phase(page) in want:
            return True
        time.sleep(0.05)
    return False


def walk_out_keyboard(page):
    for _ in range(80):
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


def walk_out_touch(page):
    m = me(page)
    if not m or not m["e"]:
        return
    zone = page.get_by_test_id("joystick-zone").bounding_box()
    cdp = page.context.new_cdp_session(page)
    sx, sy = zone["x"] + zone["width"] / 2, zone["y"] + zone["height"] / 2
    d = math.hypot(m["x"], m["y"]) or 1
    pt = lambda x, y: [{"x": x, "y": y, "id": 0, "radiusX": 4, "radiusY": 4, "force": 1}]
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": pt(sx, sy)})
    cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": pt(sx + m["x"] / d * 80, sy + m["y"] / d * 80)})
    for _ in range(80):
        m = me(page)
        if not m or not m["e"] or phase(page) != "playing":
            break
        time.sleep(0.08)
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.detach()


with sync_playwright() as pw:
    browser = launch_chromium(pw)
    iphone = {k: v for k, v in pw.devices["iPhone 13"].items() if k != "default_browser_type"}
    c_host = browser.new_context(viewport={"width": 1280, "height": 800})
    c_bob = browser.new_context(viewport={"width": 1280, "height": 800})
    c_ivy = browser.new_context(**iphone)
    host, bob, ivy = c_host.new_page(), c_bob.new_page(), c_ivy.new_page()
    for p, n in ((host, "host"), (bob, "bob"), (ivy, "ivy")):
        watch(p, n)

    # ------------------------------------------------------------ home + rules
    print("\nHome & How to Play")
    host.goto(BASE + "/")
    host.wait_for_selector("text=SERVERS ONLINE", timeout=8000)
    body = host.inner_text("body")
    check("home explains sessions and rounds", "10, 20 or 30" in body and "rounds" in body)
    check("no leftover elimination-only copy", "Every knockout is a point" not in body and "winning scores nothing" not in body.lower())
    how = host.get_by_test_id("how-to-play").inner_text()
    for needle, label in (("+3", "1st +3"), ("+2", "2nd +2"), ("+1", "knockout +1"), ("10, 20 or 30", "session lengths"), ("2 minutes", "2-minute AFK"), ("5 minutes", "5-minute reconnect"), ("a minute before someone else takes over", "60 s host handoff"), ("5 seconds", "5 s between rounds"), ("Joystick", "joystick settings"), ("Music", "audio settings")):
        check(f"How to Play covers {label}", needle in how)
    host.screenshot(path=f"{OUT}/s01_home.png", full_page=True)
    ivy.goto(BASE + "/")
    ivy.wait_for_selector("text=READY TO GET BUMPED?")
    ivy.screenshot(path=f"{OUT}/s02_home_phone.png", full_page=True)

    # ------------------------------------------------------------ lobby
    print("\nLobby")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    for page, name in ((bob, "Bob"), (ivy, "Ivy")):
        page.goto(f"{BASE}/room/{code}")
        page.get_by_label("Your name").fill(name)
        page.get_by_role("button", name="Join room").click()
        page.wait_for_selector("text=I'm ready")
    picker = lambda pg: pg.get_by_test_id("rounds-picker")
    check("default length 10 shown to everyone", all(picker(pg).get_by_role("radio", name="10 rounds").get_attribute("aria-checked") == "true" for pg in (host, bob, ivy)))
    picker(host).get_by_role("radio", name="20 rounds").click()
    time.sleep(0.6)
    check("host picks 20 → every player sees 20", all(room(pg)["session"]["rounds"] == 20 for pg in (host, bob, ivy)) and picker(ivy).get_by_role("radio", name="20 rounds").get_attribute("aria-checked") == "true")
    check("non-hosts can't change it (options disabled)", picker(bob).get_by_role("radio", name="30 rounds").is_disabled())
    check("lobby rules summary shows the scoring", "+3" in host.get_by_test_id("rules-summary").inner_text() and "20 rounds" in host.get_by_test_id("rules-summary").inner_text())
    time.sleep(0.6)
    picker(host).get_by_role("radio", name="10 rounds").click()
    host.wait_for_function("() => window.__bumpclub.room().session.rounds === 10")
    check("start button names the length", "10 rounds" in host.get_by_role("button", name="Start").inner_text().lower())

    # AFK in the lobby (server runs with AFK_AFTER_MS=6000 for this test)
    bob.get_by_role("button", name="I'm ready").click()
    ivy.get_by_role("button", name="I'm ready").click()
    ok_afk = False
    end = time.time() + 12
    while time.time() < end and not ok_afk:
        tiles = host.locator("[data-testid=player-tile][data-status=AFK]")
        ok_afk = tiles.count() >= 1
        time.sleep(0.25)
    check("idle players get an AFK label in the lobby", ok_afk)
    host.screenshot(path=f"{OUT}/s03_lobby_afk.png", full_page=True)
    afk_names = host.locator("[data-testid=player-tile][data-status=AFK]").evaluate_all("els => els.map(e => e.dataset.player)")
    if "Bob" in afk_names:
        bob.mouse.click(10, 300)
        time.sleep(0.8)
        check("tapping clears AFK", host.locator("[data-testid=player-tile][data-player=Bob]").get_attribute("data-status") != "AFK")
    still = [n for n in ("Bob", "Ivy", "Hana") if host.locator(f"[data-testid=player-tile][data-player={n}]").get_attribute("data-status") == "AFK"]
    check("AFK players are not removed", room(host) and len(room(host)["players"]) == 3, json.dumps(still))
    for pg in (host, bob, ivy):
        pg.mouse.click(5, 5)

    # Background tab: the page reports "hidden" (as when switching tabs/apps) for 6 s.
    HIDE = """() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange')); }"""
    SHOW = """() => { delete document.visibilityState; delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange')); }"""
    ivy.evaluate(HIDE)
    time.sleep(6)
    ivy_seen = next((p for p in room(host)["players"] if p["name"] == "Ivy"), None)
    check("hidden tab keeps the player connected and in the room", ivy_seen and ivy_seen["connected"])
    check("hidden tab pauses the music", not ivy.evaluate("() => window.__bumpclub.audio().musicPlaying"))
    ivy.evaluate(SHOW)

    # Phone suspends the page (JS frozen) for 25 s — longer than the server's heartbeat timeout.
    cdp = ivy.context.new_cdp_session(ivy)
    ivy.evaluate(HIDE)
    cdp.send("Page.setWebLifecycleState", {"state": "frozen"})
    time.sleep(25)
    ivy_seen = next((p for p in room(host)["players"] if p["name"] == "Ivy"), None)
    check(f"suspended phone keeps its seat (connected={ivy_seen and ivy_seen['connected']})", ivy_seen is not None)
    cdp.send("Page.setWebLifecycleState", {"state": "active"})
    ivy.evaluate(SHOW)
    ok_back = False
    end = time.time() + 12
    while time.time() < end and not ok_back:
        ivy_seen = next((p for p in room(host)["players"] if p["name"] == "Ivy"), None)
        ok_back = bool(ivy_seen and ivy_seen["connected"]) and room(ivy) is not None
        time.sleep(0.25)
    check("…and is back in the room after waking up", ok_back)
    cdp.detach()
    ivy.mouse.click(5, 5)
    ivy.screenshot(path=f"{OUT}/s04_lobby_phone.png", full_page=True)

    # ------------------------------------------------------------ the session
    print("\nSession")
    host.get_by_role("button", name="Start").click()
    for pg in (host, bob, ivy):
        pg.wait_for_selector("canvas[aria-label='Game arena']", timeout=6000)
    check("HUD shows R 1/10", "1/10" in host.get_by_test_id("round-chip").inner_text())
    host.screenshot(path=f"{OUT}/s05_countdown_desktop.png")
    ivy.screenshot(path=f"{OUT}/s06_countdown_phone.png")

    gaps, refreshed, round_seen = [], False, []
    for r in range(1, ROUNDS + 1):
        if not wait_phase(host, ("playing",), 12):
            check(f"round {r} started", False)
            break
        round_seen.append(room(host)["session"]["round"])
        if r == 1:
            time.sleep(0.4)
            host.screenshot(path=f"{OUT}/s07_playing_desktop.png")
            ivy.screenshot(path=f"{OUT}/s08_playing_phone.png")
        # Rotate who survives: host, bob, ivy.
        survivor = (host, bob, ivy)[r % 3]
        for pg in (host, bob, ivy):
            if pg is survivor:
                continue
            (walk_out_touch if pg is ivy else walk_out_keyboard)(pg)
        if not wait_phase(host, ("round_results", "results"), 15):
            check(f"round {r} finished", False, phase(host))
            break
        t_results = time.time()
        if r == ROUNDS:
            break
        host.get_by_test_id("round-results").wait_for(timeout=4000)
        rr = room(host)["session"]
        if r == 1:
            time.sleep(0.3)
            host.screenshot(path=f"{OUT}/s09_round_results_desktop.png")
            ivy.screenshot(path=f"{OUT}/s10_round_results_phone.png")
            rows = host.locator("[data-testid=round-row]").evaluate_all(
                "els => els.map(e => ({name: e.dataset.player, place: e.querySelector('[data-stat=placement]').textContent, kos: e.querySelector('[data-stat=kos]').textContent, round: e.querySelector('[data-stat=round]').textContent, total: e.querySelector('[data-stat=total]').textContent}))"
            )
            num = lambda t: 0 if t.strip() in ("0", "") else int(t.replace("+", ""))
            check("round table: round = placement + KOs on every row", all(num(x["round"]) == num(x["place"]) + num(x["kos"]) for x in rows), json.dumps(rows))
            check("round table: placement points 3 / 2 / 0 in order", [num(x["place"]) for x in rows] == [3, 2, 0], json.dumps(rows))
            check("round table matches the server's numbers", [num(x["total"]) for x in rows] == [l["sessionPoints"] for l in rr["lastRound"]["lines"]])
            check("countdown shows 'Next round in'", "Next round in" in host.get_by_test_id("next-round").inner_text())
            check("phone shows the round results too", ivy.get_by_test_id("round-results").is_visible())
        if r == 3 and not refreshed:
            refreshed = True
            before = room(host)["session"]["standings"]
            ivy.reload()
            ivy.wait_for_selector("canvas[aria-label='Game arena']", timeout=8000)
            time.sleep(0.4)
            after = room(ivy)
            check("refresh during the results countdown keeps the seat", after is not None and after["code"] == code)
            mine_before = next(s["points"] for s in before if s["name"] == "Ivy")
            mine_after = next(s["points"] for s in after["session"]["standings"] if s["name"] == "Ivy")
            check("…and the score", mine_before == mine_after)
            check("…without creating a duplicate player", len(room(host)["players"]) == 3)
        if wait_phase(host, ("countdown", "playing"), 8):
            gaps.append(time.time() - t_results)

    check(f"rounds ran 1→{ROUNDS} in order", round_seen == list(range(1, ROUNDS + 1)), str(round_seen))
    check(f"next round started automatically ~5 s after each result ({', '.join(f'{g:.1f}' for g in gaps)})", len(gaps) == ROUNDS - 1 and all(4.3 < g < 6.2 for g in gaps))

    # ------------------------------------------------------------ final leaderboard
    print("\nFinal leaderboard")
    for pg in (host, bob, ivy):
        pg.get_by_test_id("final-results").wait_for(timeout=8000)
    time.sleep(0.4)
    st = room(host)["session"]["standings"]
    check("final shows after exactly 10 rounds", room(host)["session"]["round"] == ROUNDS and room(host)["phase"] == "results")
    winner_text = host.get_by_test_id("session-winner").inner_text()
    check(f"overall winner named ({winner_text})", st[0]["name"] in winner_text or "You win" in winner_text)
    rows = host.locator("[data-testid=final-row]").evaluate_all("els => els.map(e => ({name: e.dataset.player, points: +e.querySelector('[data-stat=points]').textContent, place: +e.querySelector('[data-stat=placementPoints]').textContent, kos: +e.querySelector('[data-stat=knockouts]').textContent, firsts: +e.querySelector('[data-stat=firsts]').textContent, seconds: +e.querySelector('[data-stat=seconds]').textContent, rounds: +e.querySelector('[data-stat=rounds]').textContent}))")
    check("desktop table matches the server standings", [(x["name"], x["points"], x["place"], x["kos"], x["firsts"], x["seconds"]) for x in rows] == [(s["name"], s["points"], s["placementPoints"], s["knockouts"], s["firsts"], s["seconds"]) for s in st], json.dumps(rows))
    check("total = placement points + KOs for everyone", all(x["points"] == x["place"] + x["kos"] for x in rows))
    check("10 rounds × (3 + 2) placement points handed out", sum(x["place"] for x in rows) == 50)
    check("every player played 10 rounds", all(x["rounds"] == ROUNDS for x in rows))
    cards = ivy.locator("[data-testid=final-card]")
    check("phone uses the stacked layout", cards.count() == 3 and ivy.locator("[data-layout=table]").is_hidden())
    check("phone: no sideways scrolling", not ivy.evaluate("() => document.documentElement.scrollWidth > innerWidth + 1"))
    check("non-host sees 'Waiting for the host'", bob.get_by_role("button", name="Waiting for the host…").is_visible())
    host.screenshot(path=f"{OUT}/s11_final_desktop.png")
    ivy.screenshot(path=f"{OUT}/s12_final_phone.png", full_page=True)

    host.get_by_role("button", name="New session").click()
    for pg in (host, bob, ivy):
        pg.wait_for_selector("text=SESSION LENGTH", timeout=6000)
    check("new session → back to the lobby with scores cleared", all(room(pg)["phase"] == "lobby" and room(pg)["session"]["standings"] == [] for pg in (host, bob, ivy)))
    browser.close()

errors.extend(bad)
print("\nConsole errors / failed requests:", json.dumps(errors, indent=1) if errors else "none")
ok = sum(1 for _, c in results if c)
print(f"\n{ok} passed, {len(results) - ok} failed")
sys.exit(0 if ok == len(results) and not errors else 1)
