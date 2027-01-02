#!/usr/bin/env python3
"""CI range server for the native-clip gate.

Serves clip-frag.mp4 (fragmented MP4, video-only, the shape
of a YouTube DASH 137 leg) over loopback HTTP with single
Range support, so the gate exercises the real remote route:
probe + HttpRangeStream + MediaSource.CreateFromStream.
Requires the sentinel User-Agent the harness sends, proving
headers cross JS -> native -> HTTP. Logs every request to
range-server.log beside this script for gate assertions.
"""
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
FILE = os.path.join(HERE, "clip-frag.mp4")
LOG = os.path.join(HERE, "range-server.log")
PORT = 18765
SENTINEL = "LomaTunes-CI"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _log(self, status, range_header):
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(f"{status} range={range_header or '-'} "
                     f"ua={self.headers.get('User-Agent', '-')}\n")

    def do_GET(self):
        range_header = self.headers.get("Range")
        if self.headers.get("User-Agent") != SENTINEL:
            self._log(403, range_header)
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        data = open(FILE, "rb").read()
        total = len(data)
        start, end, status = 0, total - 1, 200
        if range_header:
            match = re.match(r"bytes=(\d+)-(\d*)$", range_header)
            if not match:
                self._log(416, range_header)
                self.send_response(416)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            start = int(match.group(1))
            if start >= total:
                self._log(416, range_header)
                self.send_response(416)
                self.send_header(
                    "Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            end = int(match.group(2)) if match.group(2) else total - 1
            end = min(end, total - 1)
            status = 206
        body = data[start:end + 1]
        self._log(status, range_header)
        self.send_response(status)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header(
                "Content-Range", f"bytes {start}-{end}/{total}")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    if os.path.exists(LOG):
        os.remove(LOG)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"range-server listening on {PORT}", flush=True)
    server.serve_forever()
