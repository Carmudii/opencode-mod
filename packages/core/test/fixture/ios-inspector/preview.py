"""Check capture publication from a separately enabled preview session."""
import json
import os
from pathlib import Path
import sys
import time
import uuid

directory = Path(sys.argv[1])
snapshot = directory / 'v1.json'
original = json.loads(snapshot.read_text())
assert original['previewEnabled'] and not original['previewActive']
stamp = original['refresh']
assert stamp['nonce']
owner = 'sdk-demo'
badge = next(n for n in original['nodes'] if n.get('identifier') == 'demo.badge')

def command(payload):
    nonce = str(uuid.uuid4()).upper()
    request = dict(version=1, nonce=nonce, owner=owner, sessionId=stamp['sessionId'],
                   buildId=original['build']['id'], expiresAt=time.time() * 1000 + 8000, command=payload)
    temporary = directory / 'new-preview.tmp'
    temporary.write_text(json.dumps(request))
    os.replace(temporary, directory / 'preview-request.json')
    result = directory / 'preview-response.json'
    for _ in range(150):
        if result.exists():
            reply = json.loads(result.read_text())
            if reply['nonce'] == nonce:
                assert 'error' not in reply, reply
                capture = json.loads(snapshot.read_text())
                assert capture['refresh'] == stamp and capture['previewEnabled']
                assert capture['previewActive'] == reply['previewActive']
                current = next(n for n in capture['nodes'] if n['instanceId'] == badge['instanceId'])
                return reply, current
        time.sleep(.05)
    raise RuntimeError('Timed out waiting for preview acknowledgement')

reply, changed = command(dict(action='apply', field='alpha', value=.5, targetId=badge['instanceId']))
assert reply['previewActive'] and changed['appearance']['alpha'] == .5
reply, restored = command(dict(action='undo', editId=reply['editId']))
assert not reply['previewActive'] and restored['appearance']['alpha'] == badge['appearance']['alpha']
print('Verified apply and undo each published a fresh capture preserving the refresh nonce.')
