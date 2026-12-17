"""
Real-browser test for the render loop (Phase 1: M1 + M2).

Host (desktop Chrome with the frame-rate limit OFF, so requestAnimationFrame fires as fast as the
machine allows — a stand-in for a 120 Hz+ display) plays against one guest. Counts canvas draws
(GameClient.draw() calls setTransform exactly once per drawn frame) in each phase:

  playing → capped at ~60/s · between rounds → stops after ~1 s · next round → restarts
  paused (guest away) → stopped · guest reconnects → session resumes, drawing restarts
  host refresh on the results screen → settles and stops again

Needs the server on :3001 and the built client on :4173 (tools/run_e2e.sh does both).
"""
import json, os, sys, time
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:4173")
results, errors = [], []
COUNT = """
(() => { const w = window; w.__draws = 0;
  const C = CanvasRenderingContext2D.prototype, o = C.setTransform;
  // Count only the game canvas (the home page has its own animated preview canvas).
  C.setTransform = function (...a) { if (this.canvas.getAttribute('aria-label') === 'Game arena') w.__draws++; return o.apply(this, a); }; })();
"""


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


def room(p):
    return p.evaluate("() => window.__bumpclub.room()")


def phase(p):
    r = room(p)
    return r and r["phase"]


def wait_phase(p, want, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        if phase(p) in want:
            return True
        time.sleep(0.05)
    return False


def draws_per_s(p, secs):
    a = p.evaluate("() => window.__draws")
    time.sleep(secs)
    return (p.evaluate("() => window.__draws") - a) / secs


def my_id(p):
    return p.evaluate("() => JSON.parse(sessionStorage.getItem('bump-club:session')).playerId")


def walk_out(p):
    for _ in range(100):
        s = p.evaluate("() => window.__bumpclub.snapshot()")
        me = next((x for x in (s or {}).get("p", []) if x["i"] == my_id(p)), None)
        if not me or not me["e"] or phase(p) != "playing":
            break
        for k in "wasd":
            p.keyboard.up(k)
        p.keyboard.down("d" if me["x"] > 0 else "a")
        p.keyboard.down("s" if me["y"] > 0 else "w")
        time.sleep(0.08)
    for k in "wasd":
        p.keyboard.up(k)


with sync_playwright() as pw:
    fast = pw.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox", "--disable-frame-rate-limit", "--disable-gpu-vsync"])
    normal = pw.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    hc = fast.new_context(viewport={"width": 1280, "height": 800})
    gc = normal.new_context(viewport={"width": 1280, "height": 800})
    hc.add_init_script(COUNT)
    host, guest = hc.new_page(), gc.new_page()
    for p, n in ((host, "host"), (guest, "guest")):
        p.on("console", lambda m, n=n: m.type == "error" and not m.text.startswith("Failed to load resource") and errors.append(f"{n}: {m.text}"))
        p.on("pageerror", lambda e, n=n: errors.append(f"{n}: {e}"))

    host.goto(BASE + "/")
    host.wait_for_selector("text=SERVERS ONLINE")
    raw = host.evaluate("() => new Promise(r => { let n = 0; const t0 = performance.now(); const f = () => { n++; performance.now() - t0 < 1000 ? requestAnimationFrame(f) : r(n); }; requestAnimationFrame(f); })")
    print(f"  (host browser fires requestAnimationFrame {raw}/s with the frame-rate limit off)")
    host.get_by_role("button", name="Create room").first.click()
    host.get_by_label("Your name").fill("Host")
    host.get_by_role("dialog").get_by_role("button", name="Create room").click()
    host.wait_for_url("**/room/*")
    code = host.url.rsplit("/", 1)[1]
    guest.goto(f"{BASE}/room/{code}")
    guest.get_by_label("Your name").fill("Guest")
    guest.get_by_role("button", name="Join room").click()
    guest.get_by_role("button", name="I'm ready").click()
    host.wait_for_function("() => document.body.innerText.includes('Everyone is ready')")
    host.get_by_role("button", name="Start").click()

    print("\nRound 1")
    wait_phase(host, ("countdown",), 5)
    cd = draws_per_s(host, 1.5)
    check(f"countdown draws ({cd:.0f}/s)", cd > 30)
    wait_phase(host, ("playing",), 6)
    live = draws_per_s(host, 2)
    check(f"playing: capped at ~60 draws/s although rAF runs at {raw}/s ({live:.0f}/s)", 45 <= live <= 63 and raw > 90, f"raw={raw}")
    walk_out(guest)
    check("round 1 ends", wait_phase(host, ("round_results",), 15))
    t_end = time.time()
    early = draws_per_s(host, 0.6)
    check(f"keeps drawing just after the round ends, for the effects ({early:.0f}/s)", early > 20)
    time.sleep(max(0, t_end + 1.4 - time.time()))
    still = draws_per_s(host, 2.5)
    check(f"between rounds, after ~1 s: drawing stopped ({still:.1f}/s)", still == 0)
    check("between-round results are visible", host.get_by_test_id("round-results").is_visible())

    print("\nRound 2 (automatic)")
    check("round 2 starts by itself", wait_phase(host, ("countdown", "playing"), 8))
    wait_phase(host, ("playing",), 6)
    r2 = draws_per_s(host, 2)
    check(f"drawing restarts for the next round, still capped ({r2:.0f}/s)", 45 <= r2 <= 63)

    print("\nPause and reconnect")
    # Guest leaves the page (socket closes, seat held), so the session pauses after this round.
    guest.goto("about:blank")
    walk_out(host)  # host walks off; the guest's idle character wins the round
    check("round 2 ends with the guest away", wait_phase(host, ("round_results", "paused"), 40))
    check("session pauses (only one player connected)", wait_phase(host, ("paused",), 8))
    time.sleep(1.4)
    paused = draws_per_s(host, 2.5)
    check(f"paused screen: drawing stopped ({paused:.1f}/s)", paused == 0)
    check("paused panel visible", host.get_by_test_id("paused").is_visible())
    guest.go_back()  # same tab → same sessionStorage → the seat resumes
    check("guest reconnects into the same seat", wait_phase(guest, ("round_results", "countdown", "playing"), 10))
    check("session resumes and round 3 starts", wait_phase(host, ("countdown", "playing"), 10) and room(host)["session"]["round"] == 3)
    wait_phase(host, ("playing",), 6)
    r3 = draws_per_s(host, 2)
    check(f"drawing restarts after the pause ({r3:.0f}/s)", 45 <= r3 <= 63)

    print("\nRefresh on the results screen")
    walk_out(guest)
    check("round 3 ends", wait_phase(host, ("round_results",), 20))
    host.reload()
    host.wait_for_selector("canvas[aria-label='Game arena']", timeout=8000)
    wait_phase(host, ("round_results",), 3)
    if phase(host) == "round_results":
        time.sleep(1.4)
        after = draws_per_s(host, 1.5)
        check(f"after a refresh on the results screen: drawn, then stopped ({after:.1f}/s)", after == 0 and host.evaluate("() => window.__draws") > 0)
    else:
        check("refresh landed on the results screen (timing)", False, phase(host))
    check("next round after the refresh draws normally", wait_phase(host, ("playing",), 10) and 45 <= draws_per_s(host, 2) <= 63)

    fast.close()
    normal.close()

print("\nConsole errors:", json.dumps(errors, indent=1) if errors else "none")
ok = sum(1 for _, c in results if c)
print(f"\n{ok} passed, {len(results) - ok} failed")
sys.exit(0 if ok == len(results) and not errors else 1)
