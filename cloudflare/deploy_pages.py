#!/usr/bin/env python3
"""Pages direct-upload deploy for Snipe Spirit (Cloudflare-hosted).

Root cause of the HTTP 500: deploy_aurum.py POSTed a multipart manifest+files
blob to /deployments. That is NOT the Pages direct-upload protocol — it silently
created an empty deployment (files listed with empty hashes), so every URL 500s.

Real protocol (wrangler, 5 steps):
 1. GET  /accounts/{id}/pages/projects/{project}/upload-token  (API token) -> JWT
 2. POST /pages/assets/check-missing  (JWT) {"hashes": [...]} -> missing hashes
 3. POST /pages/assets/upload         (JWT) [{key, value: base64, metadata:{contentType}, base64:true}]
 4. POST /pages/assets/upsert-hashes  (JWT) {"hashes": [...]}
 5. POST /accounts/{id}/pages/projects/{project}/deployments (API token)
        {"manifest": {"/index.html": "<blake3hash>", ...}, "branch": "main"}

Hash (wrangler hashFile): blake3(base64(file_bytes) + extension_no_dot).hex()[:32]
"""
import base64, hashlib, json, mimetypes, os, sys, urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response
import blake3

CREDENTIAL = "custom.cloudflare-wrangler"
ACCT = "f429a97520a9a603e6b8210c48f83a73"
API = "https://api.cloudflare.com/client/v4"
ROOT = os.path.expanduser("~/workspace/snipe-spirit/cloudflare/app")
DIST = os.path.join(ROOT, "dist")
PROJECT = "snipe-spirit"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


def call_api(path, method="GET", data=None, token=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(API + path, data=body, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    else:
        add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=["api.cloudflare.com"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), NoRedirect())
    try:
        with opener.open(req, timeout=180) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            d = read_json_response(e)
        except Exception:
            d = {"error": e.read().decode(errors="replace")[:800]}
        return e.code, d


def cf_hash(data: bytes, rel_path: str) -> str:
    ext = os.path.splitext(rel_path)[1][1:]
    b64 = base64.b64encode(data)
    return blake3.blake3(b64 + ext.encode("ascii")).hexdigest()[:32]


def ensure_project():
    """Create the Pages project if it does not exist yet (idempotent)."""
    s, d = call_api(f"/accounts/{ACCT}/pages/projects", "POST",
                    {"name": PROJECT, "production_branch": "main"})
    print("ensure-project:", s, json.dumps(d)[:300])


def main():
    ensure_project()
    files = []  # (rel_with_slash, hash, data)
    for dirpath, _dirs, names in os.walk(DIST):
        for name in names:
            full = os.path.join(dirpath, name)
            rel = "/" + os.path.relpath(full, DIST).replace(os.sep, "/")
            data = open(full, "rb").read()
            files.append((rel, cf_hash(data, rel), data))
    print(f"files: {len(files)}")
    for rel, h, data in files:
        print(f"  {rel} {h} {len(data)}b")

    # 1. upload token (try GET, then POST)
    s, d = call_api(f"/accounts/{ACCT}/pages/projects/{PROJECT}/upload-token", "GET")
    if s != 200:
        s, d = call_api(f"/accounts/{ACCT}/pages/projects/{PROJECT}/upload-token", "POST", {})
    print("upload-token:", s, json.dumps(d)[:300])
    jwt = d.get("result", {}).get("jwt") or d.get("result")
    if not jwt or not isinstance(jwt, str):
        raise SystemExit("no JWT from upload-token")

    hashes = [h for _, h, _ in files]
    # 2. check-missing
    s, d = call_api("/pages/assets/check-missing", "POST", {"hashes": hashes}, token=jwt)
    print("check-missing:", s, json.dumps(d)[:500])
    missing = set(d.get("result", hashes) if s == 200 else hashes)
    # 3. upload missing
    by_hash = {h: (rel, data) for rel, h, data in files}
    payload = []
    for h in missing:
        rel, data = by_hash[h]
        ctype, _ = mimetypes.guess_type(rel)
        payload.append({"key": h, "value": base64.b64encode(data).decode(),
                        "metadata": {"contentType": ctype or "application/octet-stream"},
                        "base64": True})
    if payload:
        s, d = call_api("/pages/assets/upload", "POST", payload, token=jwt)
        print("upload:", s, json.dumps(d)[:800])
        if s not in (200, 201):
            raise SystemExit("asset upload failed")
    else:
        print("upload: nothing missing")
    # 4. upsert-hashes
    s, d = call_api("/pages/assets/upsert-hashes", "POST", {"hashes": hashes}, token=jwt)
    print("upsert-hashes:", s, json.dumps(d)[:300])
    # 5. create deployment — manifest must be a multipart form field, not JSON.
    import uuid as _uuid
    manifest = {rel: h for rel, h, _ in files}
    boundary = "----snipe" + _uuid.uuid4().hex
    parts = []
    parts.append(b"--" + boundary.encode() +
                 b'\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n' +
                 json.dumps(manifest).encode() + b"\r\n")
    parts.append(b"--" + boundary.encode() +
                 b'\r\nContent-Disposition: form-data; name="branch"\r\n\r\nmain\r\n')
    parts.append(b"--" + boundary.encode() + b"--\r\n")
    req = urllib.request.Request(API + f"/accounts/{ACCT}/pages/projects/{PROJECT}/deployments",
                                 data=b"".join(parts), method="POST")
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=["api.cloudflare.com"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), NoRedirect())
    try:
        with opener.open(req, timeout=180) as resp:
            s, d = resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        s = e.code
        try:
            d = read_json_response(e)
        except Exception:
            d = {"error": e.read().decode(errors="replace")[:800]}
    print("deployment:", s, json.dumps(d)[:800])
    res = d.get("result") or {}
    print("url:", res.get("url"), "| id:", res.get("id"), "| file_count:", res.get("file_count"))
    if s not in (200, 201) or not res.get("url"):
        raise SystemExit("deployment create failed")
    print("DONE", res.get("url"))


if __name__ == "__main__":
    main()
