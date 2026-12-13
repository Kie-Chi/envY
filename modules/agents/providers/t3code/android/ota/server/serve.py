"""Read-only Expo Updates v1 endpoint for the home LAN."""

import ipaddress
import mimetypes
import re
import shutil
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from releases import ASSET, encode, history

LAN = ipaddress.ip_network("192.168.255.0/24")
ROOT = Path("/data")


class Server(ThreadingHTTPServer):
    def verify_request(self, request, client_address):
        return ipaddress.ip_address(client_address[0]) in LAN

    def finish_request(self, request, client_address):
        request.settimeout(15)
        try:
            with self.context.wrap_socket(request, server_side=True) as tls:
                super().finish_request(tls, client_address)
        except OSError:
            pass


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/manifest":
            self.manifest()
        elif re.fullmatch("/assets/" + ASSET, self.path):
            self.asset()
        else:
            self.send_error(404)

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

    def asset(self):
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
                mimetypes.guess_type(path)[0] or "application/octet-stream",
            )
            self.send_header("Content-Length", str(stream.seek(0, 2)))
            self.send_header("Cache-Control", "private, max-age=31536000, immutable")
            self.end_headers()
            stream.seek(0)
            shutil.copyfileobj(stream, self.wfile)


if __name__ == "__main__":
    with Server(("192.168.255.139", 9443), Handler) as server:
        server.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.context.load_cert_chain("/tls/server.pem", "/tls/server.key")
        server.serve_forever()
