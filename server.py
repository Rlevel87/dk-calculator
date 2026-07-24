"""
Local server for the DraftKings Value Calculator.

Serves the static files in this folder (same as opening mlb.html directly)
and adds one extra route, /api/slates, that fetches DraftKings' slate list
server-side and hands it back as JSON. That's needed because the only known
endpoint that lists today's slates (draftkings.com/lobby/getcontests) sends
no CORS header, so a browser page can't call it directly -- a server has no
such restriction, which is the whole reason this script exists.

Run it, then open http://localhost:8000 in a browser (don't just double-click
mlb.html anymore -- the slate dropdown only works when served through this).
"""

import json
import os
import re
import urllib.request
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

PORT = 8000
DK_CONTESTS_URL = "https://www.draftkings.com/lobby/getcontests"
USER_AGENT = "Mozilla/5.0 (compatible; dk-value-calculator/1.0; local personal tool)"
SPORT_MAP = {"MLB": "MLB", "NFL": "NFL", "NBA": "NBA", "NHL": "NHL"}


def fetch_slates(sport):
    url = DK_CONTESTS_URL + "?sport=" + sport
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    groups = {}
    for c in data.get("Contests", []):
        if c.get("gameType") != "Classic":
            continue
        dg = c.get("dg")
        if dg is None:
            continue
        if dg not in groups:
            match = re.search(r"\d+", c.get("sd", ""))
            start_ms = int(match.group()) if match else None
            if start_ms:
                start_label = datetime.fromtimestamp(start_ms / 1000).strftime("%I:%M %p").lstrip("0")
            else:
                start_label = "unknown start time"
            groups[dg] = {
                "draftGroupId": dg,
                "startLabel": start_label,
                "startMs": start_ms or 0,
                "sampleName": c.get("n", ""),
                "contestCount": 0,
            }
        groups[dg]["contestCount"] += 1

    return sorted(groups.values(), key=lambda g: g["startMs"])


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/slates":
            qs = parse_qs(parsed.query)
            sport = SPORT_MAP.get(qs.get("sport", ["MLB"])[0].upper(), "MLB")
            try:
                slates = fetch_slates(sport)
                body = json.dumps({"slates": slates}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                body = json.dumps({"error": str(exc)}).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
            return
        super().do_GET()


if __name__ == "__main__":
    handler = partial(Handler, directory=os.path.dirname(os.path.abspath(__file__)))
    server = HTTPServer(("localhost", PORT), handler)
    print(f"Serving DraftKings Value Calculator at http://localhost:{PORT}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
