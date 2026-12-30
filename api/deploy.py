#!/usr/bin/env python3
import json,os,sys,urllib.request,urllib.error,uuid
sys.path.insert(0,"/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request,read_json_response
ACCOUNT=os.environ.get("CLOUDFLARE_ACCOUNT_ID","<your-cloudflare-account-id>");SCRIPT="arkpile-api"
# Deploy gate: golden regression suite + scrub gate must pass first.
# --skip-gate is for emergencies only and says so loudly.
import subprocess as _sp
if "--skip-gate" in sys.argv:
    print("WARNING: deploy gate SKIPPED (--skip-gate) — golden tests not run")
else:
    _here=os.path.dirname(os.path.abspath(__file__))
    for _cmd in (["node", os.path.join(_here,"tests","golden.mjs")],
                 [sys.executable, os.path.join(_here,"scrub_gate.py")]):
        print("gate:", " ".join(_cmd))
        if _sp.run(_cmd).returncode != 0:
            raise SystemExit("DEPLOY GATE FAILED — not deploying. Fix, or --skip-gate in an emergency.")
    print("deploy gate passed")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a):raise RuntimeError("redirect refused")
import json as _j
_w=open("./worker.js").read()
_s=open("./shared.js").read()
_sw=open("./sw.js").read()
import base64 as _b64
def _icon(name):
    return _j.dumps(_b64.b64encode(open(f"../assets/{name}","rb").read()).decode())
code=(_w.replace("__SHARED_JS__",_j.dumps(_s)).replace("__SW_JS__",_j.dumps(_sw))
        .replace("__ICON_192_B64__",_icon("icon-192.png"))
        .replace("__ICON_512_B64__",_icon("icon-512.png"))
        .replace("__APPLE_ICON_B64__",_icon("apple-touch-icon.png"))).encode()
metadata={"main_module":"worker.js","compatibility_date":"2026-11-30","bindings":[{"name":"DB","id":os.environ.get("ARKPILE_D1_DATABASE_ID","<your-d1-database-id>"),"type":"d1"}],"keep_bindings":["secret_text"],"triggers":{"crons":["17 16 * * *"]}}
boundary="----muse"+uuid.uuid4().hex
def part(name,filename,ctype,data):
    head=f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\""
    if filename:head+=f"; filename=\"{filename}\""
    head+=f"\r\nContent-Type: {ctype}\r\n\r\n";return head.encode()+data+b"\r\n"
body=part("metadata",None,"application/json",json.dumps(metadata).encode())+part("worker.js","worker.js","application/javascript+module",code)+f"--{boundary}--\r\n".encode()
req=urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}",data=body,method="PUT",headers={"Content-Type":f"multipart/form-data; boundary={boundary}"})
add_surrogate_to_request(req,"custom.cloudflare",allowed_hosts=["api.cloudflare.com"])
try:
    with urllib.request.build_opener(NoRedirect()).open(req,timeout=60) as r:print(json.dumps(read_json_response(r),indent=2)[:2500])
except urllib.error.HTTPError as e:print(e.code,e.read().decode(errors="replace")[:2500]);sys.exit(1)
