"""Exercise the local request/acknowledgement protocol against a running app."""
import json
import os
import sys
import time
import uuid
from pathlib import Path

directory = Path(sys.argv[1])
snapshot = directory / 'v1.json'
before = json.loads(snapshot.read_text())
session = before['refresh']['sessionId']
def request(session):
    nonce = str(uuid.uuid4()).upper()
    temp = directory / 'new-request.tmp'
    temp.write_text(json.dumps(dict(version=1, sessionId=session, nonce=nonce)))
    os.replace(temp, directory / 'request.json')
    return nonce

stamp = snapshot.stat().st_mtime_ns
request(str(uuid.uuid4()))
time.sleep(0.3)
assert snapshot.stat().st_mtime_ns == stamp
nonce = request(session)
for _ in range(150):
    after = json.loads(snapshot.read_text())
    if after.get('refresh', {}).get('nonce') == nonce:
        break
    time.sleep(0.05)
else:
    raise RuntimeError('Timed out waiting for refresh acknowledgement')
assert after['build'] == before['build'] and after['refresh']['sessionId'] == session
badge = next(n for n in after['nodes'] if n.get('identifier') == 'demo.badge')
assert badge['frame']['width'] == int(sys.argv[2])
assert after['previewActive'] == (int(sys.argv[2]) == 110)
stamp = snapshot.stat().st_mtime_ns
time.sleep(0.3)
assert snapshot.stat().st_mtime_ns == stamp
print(f"Verified fresh capture at width {sys.argv[2]} and ignored wrong-session request.")
