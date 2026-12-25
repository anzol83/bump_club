"""Connection reliability on flaky (mobile) networks — real browser, real server, a TCP proxy in between.

1. Join clicked while the connection is down: the client reports "Server did not respond", and the
   request must not be delivered later (it used to sit in socket.io's queue and seat a phantom
   player once the network came back).
2. Network drop mid-round while the player keeps steering: socket.io used to queue every joystick
   packet and flush the backlog on reconnect; the server's rate limit then dropped the socket, and a
   server-side drop is never retried automatically, so the player stayed offline.
3. Back from the background on a dead connection (half-open TCP, e.g. a Wi-Fi → mobile switch): the
   client used to wait for the heartbeat to time out (up to ~18 s) before reconnecting.
0. A network that blocks WebSockets (some workplace / public Wi-Fi): the client must fall back to
   HTTP long-polling instead of retrying WebSocket forever.

Self-contained: starts the built server on :3002 behind a TCP proxy on :3001 that this test can cut
and restore. Needs a client build pointing at http://localhost:3001 served on :4173:
  (cd server && npx tsc -p tsconfig.json)
  (cd client && VITE_SERVER_URL=http://localhost:3001 npx vite build && npx vite preview --port 4173)
  python3 e2e/reconnect_backlog_test.py
"""
import os, socket, subprocess, sys, threading, time
from playwright.sync_api import sync_playwright
from browser_launch import launch_chromium

BASE = os.environ.get("BASE", "http://localhost:4173")
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
results, errors = [], []


def check(label, cond, extra=""):
    results.append((label, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + label + ("" if cond else f"  {extra}"))


class CutProxy:
    """TCP proxy :3001 → :3002. cut() drops every connection and refuses new ones until restore()."""

    def __init__(self, listen=3001, upstream=3002):
        self.up = upstream
        self.cutting = False
        self.black = set()  # sockets of black-holed connections: data discarded, never closed
        self.block_ws = False  # refuse WebSocket upgrade requests (polling still works)
        self.socks = set()
        self.lock = threading.Lock()
        self.srv = socket.socket()
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind(("127.0.0.1", listen))
        self.srv.listen(64)
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            if self.cutting:
                c.close()
                continue
            if self.block_ws:
                try:
                    c.settimeout(2)
                    head = c.recv(4096, socket.MSG_PEEK)
                    c.settimeout(None)
                except OSError:
                    head = b""
                if b"upgrade: websocket" in head.lower():
                    c.close()
                    continue
            try:
                u = socket.create_connection(("127.0.0.1", self.up))
            except OSError:
                c.close()
                continue
            with self.lock:
                self.socks |= {c, u}
            threading.Thread(target=self._pump, args=(c, u), daemon=True).start()
            threading.Thread(target=self._pump, args=(u, c), daemon=True).start()

    def _pump(self, a, b):
        try:
            while True:
                d = a.recv(65536)
                if not d:
                    break
                if a in self.black or b in self.black:
                    continue
                b.sendall(d)
        except OSError:
            pass
        if a in self.black or b in self.black:
            return  # half-open: the other side never learns the link died
        for s in (a, b):
            try:
                s.close()
            except OSError:
                pass

    def cut(self):
        self.cutting = True
        with self.lock:
            for s in self.socks:
                try:
                    s.shutdown(socket.SHUT_RDWR)
                    s.close()
                except OSError:
                    pass
            self.socks.clear()

    def restore(self):
        self.cutting = False

    def blackhole(self):
        """Existing connections go silent (no data, no close); new connections work normally."""
        with self.lock:
            self.black |= self.socks
            self.socks = set()


def connected_in_room(page, name):
    r = page.evaluate("() => window.__bumpclub.room()")
    p = r and next((p for p in r["players"] if p["name"] == name), None)
    return bool(p and p["connected"])


server = subprocess.Popen(["node", "dist/index.js"], cwd=os.path.join(REPO, "server"), env={**os.environ, "PORT": "3002", "CLIENT_URL": BASE, "SESSION_STORE": "memory"}, stdout=open("/tmp/connection_test_server.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
time.sleep(1.5)
proxy = CutProxy()
try:
    with sync_playwright() as pw:
        browser = launch_chromium(pw, args=["--no-sandbox"])
        host = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
        guest = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
        for p, n in ((host, "host"), (guest, "guest")):
            p.on("pageerror", lambda e, n=n: errors.append(f"{n}: PAGEERROR {e}"))

        print("0. WebSockets blocked by the network")
        proxy.block_ws = True
        wsless = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
        wsless.goto(BASE + "/")
        try:
            wsless.wait_for_selector("text=SERVERS ONLINE", timeout=20000)
            online = True
        except Exception:
            online = False
        check("connects anyway (falls back to long-polling)", online)
        wsless.context.close()
        proxy.block_ws = False

        host.goto(BASE + "/")
        host.wait_for_selector("text=SERVERS ONLINE", timeout=20000)
        host.get_by_role("button", name="Create room").first.click()
        host.get_by_label("Your name").fill("Hana")
        host.get_by_role("dialog").get_by_role("button", name="Create room").click()
        host.wait_for_url("**/room/*")
        code = host.url.rsplit("/", 1)[1]
        print("\n1. Join clicked while the network is down")
        late = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
        late.goto(f"{BASE}/room/{code}")
        late.get_by_label("Your name").fill("Ivy")
        proxy.cut()
        late.get_by_role("button", name="Join room").click()
        late.wait_for_selector("text=Server did not respond", timeout=20000)
        check("Ivy is told the server did not respond", True)
        proxy.restore()
        host.wait_for_function("() => window.__bumpclub.room() && window.__bumpclub.room().players.length >= 1", polling=200, timeout=15000)
        time.sleep(4)  # reconnect + any queued request would have arrived by now
        names = [p["name"] for p in host.evaluate("() => window.__bumpclub.room().players")]
        check("no phantom Ivy seated in the room after the network returns", "Ivy" not in names, names)
        late.context.close()

        guest.goto(f"{BASE}/room/{code}")
        guest.get_by_label("Your name").fill("Bob")
        guest.get_by_role("button", name="Join room").click()
        guest.get_by_role("button", name="I'm ready").click()
        time.sleep(0.5)
        host.get_by_role("button", name="Start").click()
        host.wait_for_function("() => window.__bumpclub.room().phase === 'playing'", timeout=15000)
        check("round is live, both connected", connected_in_room(host, "Bob") and connected_in_room(host, "Hana"))

        print("\n2. Network drops for 15 s while Bob keeps steering")
        proxy.cut()
        end = time.time() + 15
        keys = ["a", "w", "d", "s"]
        i = 0
        while time.time() < end:  # ~10 direction changes per second, plus the held-input heartbeat
            guest.keyboard.down(keys[i % 4])
            time.sleep(0.05)
            guest.keyboard.up(keys[(i + 3) % 4])
            time.sleep(0.05)
            i += 1
        for k in "wasd":
            guest.keyboard.up(k)
        proxy.restore()
        print("  network back")

        # The cut dropped Hana too, so her screen is stale until she is back as well: wait until both
        # pages receive live game updates again, then check that Bob is (and stays) connected.
        t_cut = max(host.evaluate("() => window.__bumpclub.snapshot().t"), guest.evaluate("() => window.__bumpclub.snapshot().t"))
        fresh = lambda pg: (pg.evaluate("() => { const s = window.__bumpclub.snapshot(); return s ? s.t : 0; }") or 0) > t_cut + 1000
        back = False
        end = time.time() + 20
        while time.time() < end and not back:
            back = fresh(host) and fresh(guest) and connected_in_room(host, "Bob")
            time.sleep(0.2)
        check("Bob reconnects after the drop", back)
        # A kick for flooding would come within a second of the backlog arriving; watch for 6 s.
        stayed = back
        timeline = []
        end = time.time() + 6
        while time.time() < end and stayed:
            stayed = connected_in_room(host, "Bob")
            timeline.append((round(time.time() % 1000, 1), stayed, host.evaluate("() => window.__bumpclub.room().phase"), guest.evaluate("() => { const r = window.__bumpclub.room(); return r && r.phase; }")))
            time.sleep(0.2)
        check("…and stays connected (not dropped by the server's rate limit)", stayed, timeline[-4:])
        guest_ok = guest.evaluate("() => !!window.__bumpclub.room()")
        check("Bob's screen is still in the room", guest_ok)

        print("\n3. Bob returns from the background on a dead connection")
        guest.wait_for_function("() => window.__bumpclub.room().phase === 'playing'", polling=200, timeout=60000)
        time.sleep(1)
        HIDE = """() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); }"""
        SHOW = """() => { delete document.visibilityState; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); }"""
        guest.evaluate(HIDE)
        proxy.blackhole()  # e.g. the phone switched networks while in the background
        time.sleep(4)
        t_last = guest.evaluate("() => window.__bumpclub.snapshot().t")
        t0 = time.time()
        guest.evaluate(SHOW)
        recovered = None
        while time.time() - t0 < 30:
            s2 = guest.evaluate("() => { const s = window.__bumpclub.snapshot(); return s ? s.t : 0; }")
            if s2 > t_last + 500:
                recovered = time.time() - t0
                break
            time.sleep(0.1)
        print(f"  live updates resumed {recovered:.1f} s after returning" if recovered else "  no live updates within 30 s")
        check("live game updates resume within 8 s of returning to the app", recovered is not None and recovered < 8, recovered)
        browser.close()
finally:
    proxy.cut()
    os.killpg(server.pid, 15)

print("\nPage errors:", "none" if not errors else errors)
passed = sum(1 for _, ok in results if ok)
failed = len(results) - passed
print(f"\n{passed} passed, {failed} failed")
sys.exit(0 if failed == 0 and not errors else 1)
