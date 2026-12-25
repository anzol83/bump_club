"""Real-browser multiplayer test: 2 desktop + 2 mobile (touch) players in one room."""
import math, os, sys, time, json
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
OUT = os.environ.get("SHOTS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "shots"))
os.makedirs(OUT, exist_ok=True)
errors = []
results = []

def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))

# Vercel Analytics only exists on Vercel; locally its script 404s. That is expected, not an app error.
IGNORED_404 = ("/_vercel/insights/",)
bad_responses = []

def watch(page, name):
    page.on("response", lambda r: r.status >= 400 and not any(k in r.url for k in IGNORED_404) and bad_responses.append(f"{name}: {r.status} {r.url}"))
    # Failed requests are checked by URL above (so the expected analytics 404 can be told apart).
    page.on("console", lambda m: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{name}: {m.text}"))
    page.on("pageerror", lambda e: errors.append(f"{name}: PAGEERROR {e}"))

def room(page):
    return page.evaluate("() => window.__bumpclub.room()")

def snap(page):
    return page.evaluate("() => window.__bumpclub.snapshot()")

def my_id(page):
    return page.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session')).playerId")

def me(page):
    s = snap(page); pid = my_id(page)
    return next((p for p in (s or {}).get("p", []) if p["i"] == pid), None)

with sync_playwright() as pw:
    browser = launch_chromium(pw, args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required"])
    desk = lambda: browser.new_context(viewport={"width": 1280, "height": 800})
    iphone = pw.devices["iPhone 13"]
    pixel = pw.devices["Pixel 7"]
    c_host, c_p2 = desk(), desk()
    c_p3 = browser.new_context(**{k: v for k, v in iphone.items() if k != "default_browser_type"})
    c_p4 = browser.new_context(**{**{k: v for k, v in pixel.items() if k != "default_browser_type"}, "viewport": {"width": 915, "height": 412}})
    host, p2, p3, p4 = [c.new_page() for c in (c_host, c_p2, c_p3, c_p4)]
    for p, n in ((host, "host"), (p2, "p2"), (p3, "p3-iphone"), (p4, "p4-pixel-landscape")):
        watch(p, n)

    print("\nHomepage")
    host.goto(BASE + "/")
    host.wait_for_selector("text=Servers online", timeout=8000)
    host.screenshot(path=f"{OUT}/01_home_desktop.png")
    p3.goto(BASE + "/")
    p3.wait_for_selector("text=READY TO GET BUMPED?")
    p3.screenshot(path=f"{OUT}/02_home_mobile.png", full_page=True)
    check("homepage renders with tagline + both actions", host.get_by_role("button", name="Create room").is_visible() and host.get_by_role("button", name="Join room").is_visible())

    host.get_by_role("button", name="How to play").click()
    check("how-to-play modal opens", host.get_by_role("dialog").is_visible())
    host.keyboard.press("Escape")
    check("Escape closes modal", host.get_by_role("dialog").count() == 0)

    print("\nCreate & join")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hostess")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    check(f"room created, URL has code ({code})", len(code) == 6)
    host.wait_for_selector("text=Copy invite link")
    host.screenshot(path=f"{OUT}/03_lobby_host.png")

    # p2 joins with code via Join modal
    p2.goto(BASE + "/")
    p2.get_by_role("button", name="Join room").first.click()
    p2.get_by_label("Room code").fill("ZZZZZZ")
    p2.get_by_label("Your name").fill("Bob")
    p2.get_by_role("dialog").get_by_role("button", name="Join room").click()
    p2.wait_for_selector("text=Room not found", timeout=5000)
    check("invalid room code shows error", True)
    p2.get_by_label("Room code").fill(code.lower())
    p2.get_by_role("dialog").get_by_role("button", name="Join room").click()
    p2.wait_for_url(f"**/room/{code}")
    p2.wait_for_selector("text=I'm ready")
    check("second browser joins via code", True)

    print("\n1v1 duel (2 players)")
    p2.get_by_role("button", name="I'm ready").click()
    host.wait_for_function("() => document.body.innerText.includes('Everyone is ready')", timeout=5000)
    check("host can start a session with exactly 2 players", host.get_by_role("button", name="Start").is_enabled())
    host.screenshot(path=f"{OUT}/04a_lobby_1v1_ready.png")
    host.get_by_role("button", name="Start").click()
    for pg in (host, p2):
        pg.wait_for_selector("canvas[aria-label='Game arena']", timeout=5000)
    host.wait_for_function("() => window.__bumpclub.snapshot()?.ph === 'playing'", timeout=6000)
    s1 = snap(host)
    check("1v1 runs in duel mode with the smaller arena", s1["m"] == "duel" and s1["r0"] == 400 and len(s1["p"]) == 2, str({k: s1[k] for k in ("m", "r0")}))
    check("HUD shows 1v1 badge", host.get_by_label("Match mode").inner_text().strip() == "1v1")
    # p2 charges the host and dashes
    duel_hit = False
    for _ in range(20):
        m, h = me(p2), me(host)
        dx, dy = h["x"] - m["x"], h["y"] - m["y"]; d = math.hypot(dx, dy)
        for k in "wasd": p2.keyboard.up(k)
        for k in (["d"] if dx > 20 else ["a"] if dx < -20 else []) + (["s"] if dy > 20 else ["w"] if dy < -20 else []): p2.keyboard.down(k)
        if d < 150 and m["c"] == 0:
            p2.keyboard.press("Space"); time.sleep(0.12)
            host.screenshot(path=f"{OUT}/04b_duel_collision.png")
            duel_hit = True; break
        time.sleep(0.1)
    for k in "wasd": p2.keyboard.up(k)
    check("1v1 players close in and dash", duel_hit)
    time.sleep(1.0)
    # host ring-outs by walking off the edge
    for _ in range(60):
        m = me(host)
        if not m or not m["e"] or room(host)["phase"] != "playing": break  # already knocked out by the dash
        for k in "wasd": host.keyboard.up(k)
        for k in ["d" if m["x"] > 0 else "a", "s" if m["y"] > 0 else "w"]: host.keyboard.down(k)
        time.sleep(0.1)
    for k in "wasd": host.keyboard.up(k)
    for pg in (host, p2):
        pg.get_by_test_id("round-results").wait_for(timeout=6000)
    duel_winner_is_bob = p2.get_by_text("You win the round").count() > 0
    w_page, l_page, w_name = (p2, host, "Bob") if duel_winner_is_bob else (host, p2, "Hostess")
    check(f"1v1 round results: {w_name} wins on both screens", w_page.get_by_text("You win the round").is_visible() and l_page.get_by_text(f"{w_name} wins the round").is_visible())
    time.sleep(0.4)
    p2.screenshot(path=f"{OUT}/04c_duel_results.png")
    # Bob leaves the session → only the host is left → the session ends early → new session.
    p2.get_by_role("button", name="Leave session").click()
    p2.get_by_role("dialog").get_by_role("button", name="Leave", exact=True).click()
    p2.wait_for_url(BASE + "/", timeout=5000)
    host.get_by_test_id("final-results").wait_for(timeout=6000)
    check("session ends early when only one player is left", "Ended early" in host.get_by_test_id("final-results").inner_text())
    host.get_by_role("button", name="New session").click()
    host.wait_for_selector("text=Copy invite link", timeout=5000)
    p2.goto(f"{BASE}/room/{code}")
    p2.get_by_label("Your name").fill("Bob")
    p2.get_by_role("button", name="Join room").click()
    p2.wait_for_selector("text=I'm ready", timeout=5000)
    check("new session lobby; the player who left can join again", True)

    # mobile players join via invite link
    for page, name in ((p3, "Iris"), (p4, "Pax")):
        page.goto(f"{BASE}/room/{code}")
        page.get_by_label("Your name").fill(name)
        page.get_by_role("button", name="Join room").click()
        page.wait_for_selector("text=I'm ready")
    check("two mobile browsers join via invite link", True)

    host.wait_for_function("() => document.body.innerText.includes('Pax') && document.body.innerText.includes('Iris')")
    check("all players appear in host lobby", all(n in host.inner_text("body") for n in ("Bob", "Iris", "Pax", "Hostess")))
    check("all players appear in mobile lobby", all(n in p3.inner_text("body") for n in ("Bob", "Pax", "Hostess")))

    # dup name
    dup = c_p2.new_page(); watch(dup, "dup")
    dup.goto(f"{BASE}/room/{code}")
    dup.evaluate("() => sessionStorage.clear()")
    dup.goto(f"{BASE}/room/{code}")
    # Same browser as Bob: a new tab offers Bob's saved seat first; picking someone else must still
    # refuse a name that's taken.
    dup.get_by_role("button", name="Not Bob? Join as someone else").click()
    dup.get_by_label("Your name").fill("bob")
    dup.get_by_role("button", name="Join room").click()
    dup.wait_for_selector("text=already taken", timeout=5000)
    check("duplicate name rejected in UI", True)
    dup.close()

    p2.get_by_role("button", name="I'm ready").click()
    p3.get_by_role("button", name="I'm ready").click()
    host.wait_for_function("() => document.body.innerText.includes('1 not ready')")
    p3.screenshot(path=f"{OUT}/04_lobby_mobile.png", full_page=True)
    host.get_by_role("button", name="Start").click()
    host.wait_for_selector("text=Start without everyone ready?")
    check("host gets confirm when someone isn't ready", True)
    host.screenshot(path=f"{OUT}/05_confirm_start.png")
    host.get_by_role("button", name="Start anyway").click()

    print("\nMatch")
    for pg in (host, p2, p3, p4):
        pg.wait_for_selector("canvas[aria-label='Game arena']", timeout=5000)
    time.sleep(0.6)
    host.screenshot(path=f"{OUT}/06_countdown_desktop.png")
    p3.screenshot(path=f"{OUT}/07_countdown_mobile_portrait.png")
    check("mobile portrait shows joystick + BUMP button", p3.get_by_role("button", name="Dash / bump").is_visible())
    check("mobile landscape shows BUMP button", p4.get_by_role("button", name="Dash / bump").is_visible())
    s4 = snap(host)
    check("4 players run in free-for-all mode with the full arena", s4["m"] == "ffa" and s4["r0"] == 560 and len(s4["p"]) == 4)
    host.wait_for_function("() => window.__bumpclub.snapshot()?.ph === 'playing'", timeout=6000)
    check("countdown → playing on all clients", all(snap(p)["ph"] == "playing" for p in (p2, p3, p4)) or (time.sleep(0.3) or all(snap(p)["ph"] == "playing" for p in (p2, p3, p4))))

    # keyboard movement
    a = me(host)
    key = "ArrowLeft" if a["x"] > 0 else "ArrowRight"
    host.keyboard.down(key); time.sleep(0.45); host.keyboard.up(key)
    time.sleep(0.2)
    b = me(host)
    check(f"keyboard moves host ({a['x']:.0f}→{b['x']:.0f})", abs(b["x"] - a["x"]) > 50)

    # touch joystick on iPhone (pointer drag in the joystick zone)
    zone = p3.get_by_label("Movement joystick").bounding_box()
    a = me(p3)
    sx, sy = zone["x"] + zone["width"] * 0.45, zone["y"] + zone["height"] * 0.5
    # drag towards the centre of the arena
    dx, dy = -a["x"], -a["y"]; d = math.hypot(dx, dy) or 1
    p3.mouse.move(sx, sy); p3.mouse.down()
    for i in range(1, 6):
        p3.mouse.move(sx + dx / d * 14 * i, sy + dy / d * 14 * i); time.sleep(0.04)
    time.sleep(0.5)
    p3.screenshot(path=f"{OUT}/08_mobile_joystick_active.png")
    p3.mouse.up()
    time.sleep(0.2)
    b = me(p3)
    check(f"touch joystick moves mobile player ({math.hypot(b['x']-a['x'], b['y']-a['y']):.0f} units)", math.hypot(b["x"] - a["x"], b["y"] - a["y"]) > 60)

    # dash + cooldown via keyboard
    host.keyboard.press("Space"); time.sleep(0.15)
    c1 = me(host)["c"]
    host.keyboard.press("Space"); time.sleep(0.1)
    check(f"dash triggers cooldown (c={c1})", c1 > 0.7)
    check("desktop dash meter shows cooling down", host.locator(".dash-meter").get_attribute("data-ready") == "false")
    time.sleep(2.1)
    check("cooldown recovers after ~2s", me(host)["c"] == 0)
    # dash via BUMP button on mobile
    p4.get_by_role("button", name="Dash / bump").tap() if False else p4.get_by_role("button", name="Dash / bump").click()
    time.sleep(0.15)
    check("mobile BUMP button dashes", me(p4)["c"] > 0.6)
    check("mobile BUMP button shows cooldown", p4.get_by_role("button", name="Dash / bump").get_attribute("data-ready") == "false")
    p4.screenshot(path=f"{OUT}/09_mobile_landscape_play.png")

    # Fight: p2 hunts the host and dashes
    hit_seen = False
    for _ in range(25):
        m, h = me(p2), me(host)
        if not m or not h or not m["e"]:
            break
        dx, dy = h["x"] - m["x"], h["y"] - m["y"]; d = math.hypot(dx, dy)
        keys = []
        if dx > 20: keys.append("d")
        if dx < -20: keys.append("a")
        if dy > 20: keys.append("s")
        if dy < -20: keys.append("w")
        for k in "wasd": p2.keyboard.up(k)
        for k in keys: p2.keyboard.down(k)
        if d < 150 and m["c"] == 0:
            p2.keyboard.press("Space")
            time.sleep(0.12)
            host.screenshot(path=f"{OUT}/10_collision_desktop.png")
            hit_seen = True
        time.sleep(0.12)
    for k in "wasd": p2.keyboard.up(k)
    check("p2 chased and dashed at the host", hit_seen)

    print("\nEliminations")
    def walk_out_keyboard(page):
        for _ in range(60):
            m = me(page)
            if not m or not m["e"]: return True
            keys = ["d" if m["x"] > 0 else "a", "s" if m["y"] > 0 else "w"]
            for k in "wasd": page.keyboard.up(k)
            for k in keys: page.keyboard.down(k)
            time.sleep(0.1)
        return False
    def walk_out_touch(page):
        if not me(page)["e"]:
            return True  # already knocked out during the chase
        zone = page.get_by_label("Movement joystick").bounding_box()
        sx, sy = zone["x"] + zone["width"] * 0.5, zone["y"] + zone["height"] * 0.5
        m = me(page); d = math.hypot(m["x"], m["y"]) or 1
        page.mouse.move(sx, sy); page.mouse.down()
        page.mouse.move(sx + m["x"] / d * 50, sy + m["y"] / d * 50)
        for _ in range(60):
            m = me(page)
            if not m or not m["e"]: break
            time.sleep(0.1)
        page.mouse.up()
        return not me(page)["e"]

    check("mobile player eliminated after leaving the arena (touch)", walk_out_touch(p3))
    time.sleep(0.4)
    p3.screenshot(path=f"{OUT}/11_mobile_eliminated.png")
    if snap(host)["ph"] == "playing":
        check("eliminated player sees spectator notice", p3.get_by_text("You're out").is_visible())
    check("elimination toast shown to others", "Iris" in host.inner_text("body"))
    if snap(host)["ph"] == "playing":
        check("landscape mobile player eliminated", walk_out_touch(p4))
    # Whichever desktop player is still alive walks out (the chase above sometimes knocks the host out first).
    host_alive = me(host)["e"] == 1
    loser, winner_page, winner_name = (p2, host, "Hostess") if host_alive else (host, p2, "Bob")
    if snap(host)["ph"] == "playing" and me(loser)["e"]:
        check("remaining desktop player eliminated", walk_out_keyboard(loser))
    else:
        check("remaining desktop player eliminated (knocked out by a dash)", True)

    print("\nResults")
    for pg in (host, p2, p3, p4):
        pg.get_by_test_id("round-results").wait_for(timeout=6000)
    check("round results appear for all 4 players", True)
    final = host.evaluate("() => window.__bumpclub.snapshot()")
    alive_ids = [p["i"] for p in final["p"] if p["e"]]
    pages = {my_id(pg): (pg, n) for pg, n in ((host, "Hostess"), (p2, "Bob"), (p3, "Iris"), (p4, "Pax"))}
    if alive_ids and alive_ids[0] in pages: winner_page, winner_name = pages[alive_ids[0]]
    check("others see the round winner", all(pg.get_by_text(f"{winner_name} wins the round").is_visible() for pg, _ in pages.values() if pg is not winner_page))
    check("4-player round ran as free-for-all", final["m"] == "ffa")
    check("phone sees the next-round countdown", "Next round in" in p3.get_by_test_id("next-round").inner_text())
    check(f"winner ({winner_name}) sees 'You win the round' (confirmed from final snapshot)", winner_page.get_by_text("You win the round").is_visible())
    time.sleep(0.5)
    host.screenshot(path=f"{OUT}/12_results_desktop.png")
    p3.screenshot(path=f"{OUT}/13_results_mobile.png")

    host.wait_for_function("() => window.__bumpclub.room().session.round === 2 && window.__bumpclub.room().phase !== 'round_results'", timeout=8000)
    check("round 2 starts by itself (no host click)", "2/10" in host.get_by_test_id("round-chip").inner_text())

    print("\nDisconnects")
    pax_id = my_id(p4)
    p4.close()
    host.wait_for_function(f"() => window.__bumpclub.room().players.some(p => p.id === '{pax_id}' && !p.connected)", timeout=8000)
    check("closed tab: seat held (shown offline), not removed", any(p["id"] == pax_id for p in room(host)["players"]))
    # refresh keeps seat mid-session
    pts_before = next(s["points"] for s in room(host)["session"]["standings"] if s["name"] == "Bob")
    p2.reload()
    p2.wait_for_selector("canvas[aria-label='Game arena']", timeout=8000)
    p2.wait_for_function("() => !!window.__bumpclub.room()", timeout=5000)
    check("refreshing mid-session keeps your seat and points", next(s["points"] for s in room(p2)["session"]["standings"] if s["name"] == "Bob") == pts_before and len(room(host)["players"]) == 4)
    # host leaves → transfer
    host.get_by_role("button", name="Leave session").click()
    host.get_by_role("dialog").get_by_role("button", name="Leave", exact=True).click()
    host.wait_for_url(BASE + "/")
    p2.wait_for_function("() => { const r = window.__bumpclub.room(); return r && r.players.every(p => p.name !== 'Hostess') }", timeout=5000)
    r2 = room(p2)
    check("host role transfers when host leaves", r2["hostId"] and r2["hostId"] != "" and any(p["id"] == r2["hostId"] and p["connected"] for p in r2["players"]))
    p2.screenshot(path=f"{OUT}/14_after_host_left.png")

    # 404 route
    host.goto(BASE + "/room/bad")
    host.wait_for_selector("text=That invite link looks wrong", timeout=5000)
    check("invalid invite link handled", True)

    browser.close()

errors.extend(bad_responses)
print("\nConsole errors / failed requests:", json.dumps(errors, indent=1) if errors else "none")
ok = sum(1 for _, c in results if c)
print(f"\n{ok} passed, {len(results) - ok} failed")
sys.exit(0 if ok == len(results) and not errors else 1)
