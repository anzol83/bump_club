"""
Real browser: switching apps / locking the phone and coming back, and rejoining from another tab.

Covers:
 1. Host's page hidden + frozen (JS suspended, as on a phone) for 30 s: the server drops the
    connection (heartbeat), the seat and host role are kept, and on return the host is silently back,
    still host, and NOT flagged AFK even though they were away longer than AFK_AFTER_MS.
 2. Host frozen for good: acting host only after the 60 s HOST_HANDOFF_MS (not before); the original
    host takes control back on return.
 3. The invite link reopened in a new tab of the same browser: "Rejoin as …" is offered, never
    automatic; rejoining moves the seat (no second seat) and the old tab is told it moved.
 4. The old tab rejoins again: newest connection wins, the other tab is not auto-retaking it.
 5. Shared device: "Join as someone else" gives a new seat without touching the saved one.
 6. Same-tab refresh still resumes silently.
 7. A tampered (invalid) saved token is rejected by the server and forgotten; nothing is claimed.
 8. Saved-seat age never hides a seat the server still holds: an entry whose refresh timer never ran
    (JavaScript suspended in a background tab) is still offered and works, because the server still
    holds the seat. A truly ancient entry (past the retention limit) is not offered.
 9. Leaving the room forgets the saved seat; a stale copy of that token (seat released by the server)
    may be offered, but the server rejects it and nothing is claimed.

A suspended page is simulated the way the server experiences it: the tab is reported hidden and
every Socket.IO frame / polling request between it and the server is silently dropped until it
"wakes up", so the server's heartbeat times out exactly as for a phone that froze the tab.
(CDP's Page.setWebLifecycleState "frozen" is not used: Chromium ignores it for a page that isn't
really hidden, so the page kept answering pings.)

Server must run with AFK_AFTER_MS=6000 and default HOST_HANDOFF_MS / RECONNECT_GRACE_MS:
  (cd server && npx tsc -p tsconfig.json && PORT=3001 CLIENT_URL=http://localhost:4173 SESSION_STORE=memory AFK_AFTER_MS=6000 node dist/index.js)
  (cd client && VITE_SERVER_URL=http://localhost:3001 npx vite build && npx vite preview --port 4173)
  python3 e2e/background_reconnect_test.py
"""
import json, os, re, sys, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
IGNORED_404 = ("/_vercel/insights/",)
errors, bad, results = [], [], []
SEATS_KEY = "bump-club:seats"

HIDE = """() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  document.dispatchEvent(new Event('visibilitychange')); }"""
SHOW = """() => { delete document.visibilityState; delete document.hidden;
  document.dispatchEvent(new Event('visibilitychange')); }"""


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def watch(page, name):
    page.on("response", lambda r: r.status >= 400 and not any(k in r.url for k in IGNORED_404) and bad.append(f"{name}: {r.status} {r.url}"))
    page.on("console", lambda m: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{name}: {m.text}"))
    page.on("pageerror", lambda e: errors.append(f"{name}: PAGEERROR {e}"))


def room(page):
    return page.evaluate("() => window.__bumpclub.room()")


def player(page, name):
    r = room(page)
    return next((p for p in (r or {}).get("players", []) if p["name"] == name), None)


def wait_until(fn, timeout, step=0.2):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(step)
    return False


def saved_seats(page):
    return page.evaluate(f"() => JSON.parse(localStorage.getItem('{SEATS_KEY}') || '[]')")


def tab_session(page):
    return page.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session') || 'null')")


SERVER_IO = re.compile(r"^(ws|http)://localhost:3001/socket\.io/.*")


class Suspender:
    """Black-holes one page's Socket.IO traffic (both directions) while suspended."""

    def __init__(self, page):
        self.page = page
        self.on = False

        def ws_route(ws):
            server = ws.connect_to_server()
            ws.on_message(lambda m: None if self.on else server.send(m))
            server.on_message(lambda m: None if self.on else ws.send(m))

        page.route_web_socket(SERVER_IO, ws_route)
        page.route(SERVER_IO, lambda route: route.abort() if self.on else route.continue_())

    def suspend(self):
        self.page.evaluate(HIDE)
        self.on = True

    def resume(self):
        self.on = False
        self.page.evaluate(SHOW)


def join(page, code, name):
    page.goto(f"{BASE}/room/{code}")
    page.get_by_label("Your name").fill(name)
    page.get_by_role("button", name="Join room").click()
    page.wait_for_selector("text=I'm ready", timeout=8000)


with sync_playwright() as pw:
    browser = launch_chromium(pw)
    iphone = pw.devices["iPhone 13"]
    c_host = browser.new_context(viewport={"width": 1280, "height": 800})
    c_bob = browser.new_context(**iphone)  # one phone browser: its tabs share localStorage
    host = c_host.new_page()
    host_phone = Suspender(host)
    bob1 = c_bob.new_page()
    watch(host, "host")
    watch(bob1, "bob1")

    host.goto(BASE + "/")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Hana")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    join(bob1, code, "Bob")
    check("joining saves the seat for other tabs (scoped to the room)", any(s["code"] == code and s["name"] == "Bob" for s in saved_seats(bob1)))

    # ------------------------------------------------------------ 1. host away 30 s
    print("\n1. Host switches apps for 30 s")
    host.mouse.click(5, 5)  # last real activity
    host_phone.suspend()
    dropped = wait_until(lambda: player(bob1, "Hana") and not player(bob1, "Hana")["connected"], 25)
    check("server drops the suspended page's connection (heartbeat)", dropped)
    time.sleep(max(0, 30 - 18))
    hana = player(bob1, "Hana")
    check("seat held while away", hana is not None and hana["seatExpiresAt"] is not None)
    check("still host after 30 s away (60 s handoff)", hana and hana["isHost"])
    host_phone.resume()
    back = wait_until(lambda: player(bob1, "Hana") and player(bob1, "Hana")["connected"] and room(host) is not None, 12)
    check("host is back in the room without doing anything", back)
    time.sleep(2.5)  # a couple of the server's once-a-second AFK checks
    hana = player(bob1, "Hana")
    check("returning host is NOT flagged AFK (away 30 s > AFK_AFTER_MS 6 s)", hana and not hana["afk"], json.dumps(hana))
    check("no 'You're AFK' toast on return", "You're AFK" not in host.inner_text("body"))
    check("still host after returning", hana and hana["isHost"])
    ok_afk = wait_until(lambda: player(bob1, "Hana")["afk"], 10)
    check("normal AFK detection still works after returning (idle 6 s → AFK)", ok_afk)
    host.mouse.click(5, 5)

    # ------------------------------------------------------------ 2. host handoff at 60 s
    print("\n2. Host gone longer than the handoff time")
    host_phone.suspend()
    t0 = time.time()
    wait_until(lambda: not player(bob1, "Hana")["connected"], 25)
    early = wait_until(lambda: player(bob1, "Bob")["isHost"], 58 - (time.time() - t0), 0.5)
    check("no acting host before 60 s", not early)
    handed = wait_until(lambda: player(bob1, "Bob")["isHost"], 85 - (time.time() - t0), 0.25)
    took = time.time() - t0
    check(f"Bob becomes acting host after the 60 s window (at {took:.0f} s after suspend; detection adds 8–18 s)", handed and 60 <= took <= 82)
    check("Hana shown as the original host while away", player(bob1, "Hana")["isOriginalHost"])
    host_phone.resume()
    check("original host takes control back on return", wait_until(lambda: player(bob1, "Hana")["isHost"] and not player(bob1, "Bob")["isHost"], 12))

    # ------------------------------------------------------------ 3. invite link in a new tab
    print("\n3. Invite link reopened in a new tab")
    bob2 = c_bob.new_page()
    watch(bob2, "bob2")
    bob2.goto(f"{BASE}/room/{code}")
    offer = bob2.get_by_test_id("rejoin-saved-seat")
    offer.wait_for(timeout=5000)
    check("new tab offers 'Rejoin as Bob'", "Rejoin as Bob" in (offer.text_content() or ""))
    time.sleep(1)
    check("…and does not take the seat by itself", room(bob2) is None and room(bob1) is not None)
    offer.click()
    check("rejoined in the new tab", wait_until(lambda: room(bob2) is not None and player(bob2, "Bob") and player(bob2, "Bob")["connected"], 8))
    check("old tab is told the seat moved", wait_until(lambda: "You joined from another tab" in bob1.inner_text("body"), 8))
    check("no second seat was created", len(room(host)["players"]) == 2)
    check("the saved seat survives the old tab's kick (owned by the new tab now)", any(s["code"] == code and s["name"] == "Bob" for s in saved_seats(bob2)))
    check("the new tab owns the session now", (tab_session(bob2) or {}).get("code") == code)

    # ------------------------------------------------------------ 4. old tab takes it back
    print("\n4. The old tab rejoins again")
    bob1.goto(f"{BASE}/room/{code}")
    bob1.get_by_test_id("rejoin-saved-seat").click()
    check("old tab rejoined", wait_until(lambda: room(bob1) is not None, 8))
    check("the other tab moved out", wait_until(lambda: "You joined from another tab" in bob2.inner_text("body"), 8))
    time.sleep(3)
    check("…and doesn't take it back by itself (no ping-pong)", room(bob1) is not None and room(bob2) is None)
    check("still exactly 2 players", len(room(host)["players"]) == 2)

    # ------------------------------------------------------------ 5. someone else on the same device
    print("\n5. Shared device: join as someone else")
    bob3 = c_bob.new_page()
    watch(bob3, "bob3")
    bob3.goto(f"{BASE}/room/{code}")
    bob3.get_by_role("button", name="Not Bob? Join as someone else").click()
    bob3.get_by_label("Your name").fill("Cara")
    bob3.get_by_role("button", name="Join room").click()
    check("joined as a new player", wait_until(lambda: player(host, "Cara") is not None, 8))
    check("Bob keeps his seat in his own tab", player(host, "Bob")["connected"] and room(bob1) is not None)
    check("three players", len(room(host)["players"]) == 3)

    # ------------------------------------------------------------ 6. same-tab refresh
    print("\n6. Same-tab refresh")
    bob1.reload()
    check("refresh resumes Bob silently (no prompt)", wait_until(lambda: room(bob1) is not None, 8) and bob1.get_by_test_id("rejoin-saved-seat").count() == 0)
    check("same seat, no duplicate", len(room(host)["players"]) == 3)

    # ------------------------------------------------------------ 7. tampered token
    print("\n7. Invalid saved token")
    bob4 = c_bob.new_page()
    watch(bob4, "bob4")
    bob4.goto(BASE + "/")
    bob4.evaluate(f"""() => {{ const l = JSON.parse(localStorage.getItem('{SEATS_KEY}'));
      const s = l.find((x) => x.code === '{code}'); s.token = 'forgedforgedforgedforgedforged00';
      localStorage.setItem('{SEATS_KEY}', JSON.stringify(l)); }}""")
    bob4.goto(f"{BASE}/room/{code}")
    bob4.get_by_test_id("rejoin-saved-seat").click()
    check("server rejects it; player is asked to join instead", wait_until(lambda: "no longer available" in bob4.inner_text("body"), 8))
    check("nothing was claimed", room(bob4) is None and all(p["connected"] for p in room(host)["players"]) and len(room(host)["players"]) == 3)
    check("the forged entry is forgotten", not any(s["code"] == code for s in saved_seats(bob4)))

    # ------------------------------------------------------------ 8. stale-looking but valid
    print("\n8. Saved seat whose refresh timer never ran (tab suspended / timers paused)")
    bob1.reload()  # Bob's seat saved again in this browser (resume saves it)
    wait_until(lambda: room(bob1) is not None, 8)
    AGE = 20 * 60_000  # far past reconnect window + margin: what a long-suspended refresh timer leaves
    bob4.goto(BASE + "/")
    bob4.evaluate(f"""() => {{ const l = JSON.parse(localStorage.getItem('{SEATS_KEY}'));
      l.find((x) => x.code === '{code}').savedAt = Date.now() - {AGE}; localStorage.setItem('{SEATS_KEY}', JSON.stringify(l)); }}""")
    bob4.goto(f"{BASE}/room/{code}")
    offered = bob4.get_by_test_id("rejoin-saved-seat")
    offered.wait_for(timeout=5000)
    age_now = bob4.evaluate(f"() => Date.now() - JSON.parse(localStorage.getItem('{SEATS_KEY}')).find((x) => x.code === '{code}').savedAt")
    check("a valid server-held seat is still offered though its saved timestamp is 20 min old", "Rejoin as Bob" in (offered.text_content() or "") and age_now > AGE - 60_000, f"age={age_now}")
    offered.click()
    check("…and the server accepts it (seat really held)", wait_until(lambda: room(bob4) is not None and player(bob4, "Bob")["connected"], 8))
    check("still one Bob, no duplicate", len(room(host)["players"]) == 3)
    bob1.goto(f"{BASE}/room/{code}")  # give the seat back to bob1 for the next steps
    bob1.get_by_test_id("rejoin-saved-seat").click()
    wait_until(lambda: room(bob1) is not None, 8)
    bob4.goto(BASE + "/")
    bob4.evaluate(f"""() => localStorage.setItem('{SEATS_KEY}', JSON.stringify([{{ code: 'ZZZZZZ', playerId: 'AAAAAAAA',
      token: 'tttttttttttttttttttttttttttttttt', name: 'Old', savedAt: Date.now() - 25 * 3600_000, graceMs: 300000 }}]))""")
    bob4.goto(f"{BASE}/room/ZZZZZZ")
    time.sleep(1)
    check("an entry past the retention limit is not offered", bob4.get_by_test_id("rejoin-saved-seat").count() == 0)
    check("…and is pruned", saved_seats(bob4) == [])

    # ------------------------------------------------------------ 9. leaving forgets it
    print("\n9. Leave")
    bob1.reload()  # puts Bob's seat back in storage (resume saves it)
    wait_until(lambda: room(bob1) is not None, 8)
    check("Bob's seat saved again after resuming", any(s["code"] == code and s["name"] == "Bob" for s in saved_seats(bob1)))
    stale_copy = next(s for s in saved_seats(bob1) if s["code"] == code)
    bob1.get_by_role("button", name="Leave").click()
    check("Bob left", wait_until(lambda: player(host, "Bob") is None, 8))
    check("leaving forgets the saved seat", not any(s["code"] == code and s["name"] == "Bob" for s in saved_seats(bob1)))
    bob5 = c_bob.new_page()
    bob5.goto(f"{BASE}/room/{code}")
    time.sleep(1)
    check("a new tab no longer offers Bob's seat", bob5.get_by_test_id("rejoin-saved-seat").count() == 0)
    # A leftover copy of the token (e.g. from before the seat was released) can be offered, but the
    # server is the authority: it rejects it and nothing is claimed.
    bob5.evaluate(f"() => localStorage.setItem('{SEATS_KEY}', JSON.stringify([{json.dumps(stale_copy)}]))")
    bob5.goto(f"{BASE}/room/{code}")
    bob5.get_by_test_id("rejoin-saved-seat").click()
    check("a released seat's token is rejected by the server", wait_until(lambda: "no longer available" in bob5.inner_text("body"), 8))
    check("…nothing claimed, entry forgotten", room(bob5) is None and player(host, "Bob") is None and not any(s["code"] == code for s in saved_seats(bob5)))

    browser.close()

print("\nconsole errors:", errors[:5] or "none")
print("http errors:", bad[:5] or "none")
failed = [l for l, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
sys.exit(1 if failed or errors else 0)
