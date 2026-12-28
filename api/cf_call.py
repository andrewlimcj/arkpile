#!/usr/bin/env python3
import json, os, sys, urllib.request, urllib.error
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response
ACCOUNT=os.environ.get("CLOUDFLARE_ACCOUNT_ID","<your-cloudflare-account-id>")
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a): raise RuntimeError("redirect refused")
def call(method, path, body=None):
    data=json.dumps(body).encode() if body is not None else None
    req=urllib.request.Request("https://api.cloudflare.com/client/v4/accounts/"+ACCOUNT+path, data=data, method=method, headers={"Content-Type":"application/json"})
    add_surrogate_to_request(req,"custom.cloudflare",allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req,timeout=60) as r: return read_json_response(r)
    except urllib.error.HTTPError as e:
        return {"http_status":e.code,"body":e.read().decode(errors="replace")[:2000]}
if __name__=="__main__":
    method,path=sys.argv[1],sys.argv[2]
    body=json.loads(sys.argv[3]) if len(sys.argv)>3 else None
    print(json.dumps(call(method,path,body),indent=2)[:3000])
