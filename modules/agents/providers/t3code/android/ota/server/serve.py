"""Read-only Expo Updates v1 endpoint for the home LAN."""

import html
import ipaddress
import mimetypes
import re
import selectors
import shutil
import socket
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

if __package__:
    from .releases import ASSET, encode, history, latest_apk
else:
    from releases import ASSET, encode, history, latest_apk

LAN = ipaddress.ip_network("192.168.255.0/24")
ROOT = Path("/data")


def download_page(item):
    version = html.escape(item["versionName"])
    notes = html.escape(item["notes"])
    digest = item["sha256"]
    return f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>T3 Code · Android</title>
<style>
:root {{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}}
body {{margin:8vh auto;max-width:32rem;padding:0 1.4rem}}
h1 {{letter-spacing:-.05em;margin:0;font-size:2.6rem}}
p {{white-space:pre-wrap}} small,code {{opacity:.74;overflow-wrap:anywhere}}
a {{display:block;border-radius:1rem;padding:.9rem;background:#3156cb;color:white;text-decoration:none;text-align:center;font-weight:600}}
</style><main><small>envY · ANDROID · ARM64</small><h1>T3 Code</h1>
<div>{version} · Build {item["versionCode"]}</div><p>{notes}</p>
<a href="/apk/{digest}.apk">下载 APK　{item["size"] / 1048576:.1f} MiB</a>
<p>下载完成后，打开 APK 并按系统提示安装。已有 envY 版可直接覆盖升级。</p>
<small>SHA-256</small><br><code>{digest}</code></main></html>""".encode()


class Server(ThreadingHTTPServer):
    def finish_request(self, request, client_address):
        request.settimeout(15)
        try:
            with self.context.wrap_socket(request, server_side=True) as tls:
                super().finish_request(tls, client_address)
        except OSError:
            pass


class IPv4Server(Server):
    def verify_request(self, request, client_address):
        return ipaddress.ip_address(client_address[0]) in LAN


class IPv6Server(Server):
    address_family = socket.AF_INET6

    def server_bind(self):
        # The router filters IPv6. Keep all IPv4 traffic on the LAN-only listener.
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        super().server_bind()


class Handler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        if self.path == "/manifest":
            self.send_error(405)
        else:
            self.do_GET()

    def do_GET(self):
        if self.path in ("/", "/download", "/apk/latest.json"):
            self.apk_release()
        elif re.fullmatch(r"/apk/[a-f0-9]{64}[.]apk", self.path):
            self.asset(apk=True)
        elif self.path == "/manifest":
            self.manifest()
        elif re.fullmatch("/assets/" + ASSET, self.path):
            self.asset()
        else:
            self.send_error(404)

    def apk_release(self):
        entry = latest_apk(ROOT)
        self.send_response(200 if entry else 204)
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if not entry:
            self.end_headers()
            return
        item = entry["manifest"]
        if self.path == "/apk/latest.json":
            body = encode(item)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Apk-Signature", entry["signature"])
        else:
            body = download_page(item)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
            )
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def manifest(self):
        headers = self.headers
        if headers.get("Expo-Protocol-Version") != "1":
            self.send_error(400)
            return
        release = None
        if (
            headers.get("Expo-Platform") == "android"
            and headers.get("Expo-Channel-Name") == "production"
        ):
            for entry in history(ROOT):
                manifest = entry["manifest"]
                if manifest["runtimeVersion"] == headers.get("Expo-Runtime-Version"):
                    if manifest["id"] != headers.get(
                        "Expo-Current-Update-ID"
                    ) and manifest["id"] not in headers.get(
                        "Expo-Recent-Failed-Update-IDs", ""
                    ):
                        release = entry
                    break
        self.send_response(200 if release else 204)
        self.send_header("Expo-Protocol-Version", "1")
        self.send_header("Expo-SFV-Version", "0")
        self.send_header("Cache-Control", "private, no-store")
        if release:
            body = encode(release["manifest"])
            self.send_header("Content-Type", "application/expo+json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header(
                "Expo-Signature",
                f'sig="{release["signature"]}", keyid="main", alg="rsa-v1_5-sha256"',
            )
        self.end_headers()
        if release:
            self.wfile.write(body)

    def asset(self, apk=False):
        path = ROOT / self.path[1:]
        try:
            stream = path.open("rb")
        except FileNotFoundError:
            self.send_error(404)
            return
        with stream:
            self.send_response(200)
            self.send_header(
                "Content-Type",
                "application/vnd.android.package-archive"
                if apk
                else mimetypes.guess_type(path)[0] or "application/octet-stream",
            )
            if apk:
                self.send_header(
                    "Content-Disposition",
                    f'attachment; filename="T3Code-{path.stem[:12]}.apk"',
                )
            self.send_header("Content-Length", str(stream.seek(0, 2)))
            self.send_header("Cache-Control", "private, max-age=31536000, immutable")
            self.end_headers()
            stream.seek(0)
            if self.command != "HEAD":
                shutil.copyfileobj(stream, self.wfile)


if __name__ == "__main__":
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/tls/server.pem", "/tls/server.key")
    with (
        IPv4Server(("192.168.255.139", 9443), Handler) as ipv4,
        IPv6Server(("::", 9443), Handler) as ipv6,
        selectors.DefaultSelector() as selector,
    ):
        for server in (ipv4, ipv6):
            server.context = context
            selector.register(server, selectors.EVENT_READ)
        while True:
            for key, _ in selector.select():
                key.fileobj.handle_request()
