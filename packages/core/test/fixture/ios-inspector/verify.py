"""Verify a real export and derive a rebuild edit from its registered constraint."""
import hashlib
import json
import math
import sys
from pathlib import Path

directory, source, baseline = map(Path, sys.argv[1:4])
bundle, expected = sys.argv[4], int(sys.argv[5])
snap = json.loads((directory / 'v1.json').read_text())
preview = json.loads((directory / 'preview.json').read_text())
assert (snap['schemaVersion'], snap['graphVersion'], snap['bundleId']) == (1, 2, bundle)
assert not snap['previewEnabled'] and not snap['previewActive']
assert not preview['previewEnabled'] and preview['previewActive']
nodes = snap['nodes']
root = next(n for n in nodes if n['path'] == [0])
assert all(snap['screen'][key] == root['frame'][key] for key in ('width', 'height'))
assert snap['screen']['contentSizeCategory'].startswith('UICTContentSizeCategory')
assert snap['screen']['userInterfaceStyle'] in ('light', 'dark')
assert snap['screen']['interfaceOrientation'] in ('portrait', 'portraitUpsideDown', 'landscapeLeft', 'landscapeRight')
paths = {tuple(n['path']) for n in nodes}
assert len(paths) == len(nodes) and (0,) in paths and all(p[:-1] in paths for p in paths if len(p) > 1)
assert len({n['instanceId'] for n in nodes}) == len(nodes)
badge, sibling = [next(n for n in nodes if n.get('identifier') == i) for i in ['demo.badge', 'demo.sibling']]
assert badge['className'] == sibling['className'] == 'UIButton'
props = badge['properties']
for key, value in {'layoutDirection': 'ltr', 'isEnabled': True, 'isHighlighted': False,
                   'isSelected': False, 'title': 'Badge', 'font.name': 'HelveticaNeue',
                   'font.pointSize': 19, 'hugging.horizontal': 253, 'hugging.vertical': 257}.items():
    assert props[key] == value, (key, props.get(key))
assert props['hasAmbiguousLayout'] is False
assert next(n for n in nodes if n.get('identifier') == 'demo.ambiguous')['properties']['hasAmbiguousLayout'] is True
assert badge['geometry']['bounds']['width'] == badge['frame']['width'] == expected
assert badge['frame']['height'] == 32 and badge['appearance']['backgroundColor']['alpha'] == 1
# Inspecting UIKit-managed subviews must preserve the button's default title alignment.
title_frame = next(n['frame'] for n in nodes if n.get('identifier') == 'demo.badge.title')
for axis, size in [('x', 'width'), ('y', 'height')]:
    title_center = title_frame[axis] + title_frame[size] / 2
    button_center = badge['frame'][axis] + badge['frame'][size] / 2
    assert math.isclose(title_center, button_center, abs_tol=1), (axis, title_center, button_center)
previewBadge = next(n for n in preview['nodes'] if n['instanceId'] == badge['instanceId'])
assert previewBadge['frame']['width'] == 110
assert previewBadge['properties']['isEnabled'] is False and previewBadge['appearance']['alpha'] == 0.5
assert badge['properties']['isEnabled'] is True and badge['appearance']['alpha'] == 1
edges = [edge for n in nodes for edge in n['layoutConstraints']]
width = next(e for e in edges if e.get('identifier') == 'demo.width')
assert (width['firstItem'], width['firstAttribute'], width['secondAttribute'], width['priority'],
        width['constant'], width['multiplier'], width['relation'], width['isActive']) == (
            badge['instanceId'], 'width', 'notAnAttribute', 1000, expected, 1, 'equal', True)
assert width['ownerId'] == badge['instanceId'] and width['axis'] == 'horizontal'
alternate, = [e for e in edges if e.get('identifier') == 'demo.alternateHeight']
assert alternate['id'] in [b.get('targetId') for b in badge['bindings'] if b['name'] == 'alternateHeight']
assert alternate['registeredFor'] == alternate['firstItem'] == badge['instanceId']
assert 'ownerId' not in alternate and alternate['isActive'] is False
assert (alternate['firstAttribute'], alternate['axis'], alternate['constant']) == ('height', 'vertical', 56)
top = next(e for e in edges if e.get('identifier') == 'demo.safeTop')
assert top['secondAttribute'] == top['firstAttribute'] == 'top'
assert any(g['id'] == top['secondItem'] and g['frame']['width'] > 0 for n in nodes for g in n['layoutGuides'])
rotated = next(n for n in nodes if n.get('identifier') == 'demo.rotated')
guide = next(g for g in rotated['layoutGuides'] if g['identifier'] == 'demo.rotated.guide')
assert rotated['properties']['layoutDirection'] == 'rtl'
def assert_rect(rect, expected):
    assert all(math.isclose(rect[k], v, abs_tol=1e-6) for k, v in zip(('x', 'y', 'width', 'height'), expected)), rect
assert_rect(guide['frame'], (10, 5, 20, 12))
assert_rect(guide['screenFrame'], (203, 220, 12, 20))
assert_rect(rotated['safeAreaFrame'], (180, 210, 40, 80))
marker = next(n for n in nodes if n.get('source', {}).get('identifier') == 'demo.title')
assert marker['bindings'][0]['name'] == 'padding' and '.inspectorPadding(' in marker['bindings'][0]['evidence']
assert {b['kind'] for b in badge['bindings']} == {'creation', 'usage', 'property', 'constraint'}
def binding_of(node, kind):
    return next(b for b in node['bindings'] if b['kind'] == kind)

assert binding_of(sibling, 'creation')['fingerprint'] == binding_of(badge, 'creation')['fingerprint']
assert 'button("demo.badge", title: "Badge")' in binding_of(badge, 'usage')['evidence']
assert 'button("demo.sibling")' in binding_of(sibling, 'usage')['evidence']
primary, secondary = [next(n for n in nodes if n.get('source', {}).get('identifier') == identifier)
                      for identifier in ['demo.primary', 'demo.secondary']]
assert primary['instanceId'] != secondary['instanceId']
assert binding_of(primary, 'creation')['fingerprint'] == binding_of(secondary, 'creation')['fingerprint']
for component in (primary, secondary):
    assert component['source']['identifier'] in binding_of(component, 'usage')['evidence']
    assert 'Button("SwiftUI review")' in binding_of(component, 'creation')['evidence']
frame = next(n for n in nodes if n.get('source', {}).get('identifier') == 'demo.frame')
font = next(n for n in nodes if n.get('source', {}).get('identifier') == 'demo.font')
assert '.inspectorFontSize(15,' in binding_of(font, 'modifier')['evidence']
assert '.inspectorFrame(width: 120, height: 36,' in binding_of(frame, 'modifier')['evidence']
assert all(math.isclose(frame['frame'][d], size, abs_tol=1e-6) for d, size in [('width', 120), ('height', 36)])
padding = (8 if expected == 82 else 16)
assert f'.inspectorPadding({padding},' in binding_of(marker, 'modifier')['evidence']
assert all(math.isclose(marker['frame'][d], size + 2 * padding, abs_tol=1e-6)
           for d, size in [('width', 120), ('height', 36)])
for node, values in [(marker, {'padding': padding}), (font, {'fontSize': 15}), (frame, {'frameWidth': 120, 'frameHeight': 36})]:
    assert node['source']['valueOrigin'] == 'appliedConfiguration'
    assert {b['name'] for b in node['bindings'] if b['kind'] == 'modifier'} == set(values)
    for name, value in values.items():
        assert node['properties'][f'modifier:{name}'] == value
assert len({node['bindings'][0]['startLine'] for node in (marker, font, frame)}) == 3
lines = source.read_text().splitlines()
for node in nodes:
    for binding in node['bindings']:
        assert binding['file'] == 'Demo/Demo.swift'
        text = '\n'.join(lines[binding['startLine'] - 1:binding['endLine']])
        assert binding['evidence'] == text and hashlib.sha256(text.encode()).hexdigest() == binding['fingerprint']
        assert binding['fileSHA256'] == hashlib.sha256(source.read_bytes()).hexdigest()
        assert binding['buildId'] == snap['build']['id'] and binding['instanceId'] == node['instanceId']
binding = next(
    b for b in badge['bindings'] if b.get('targetId') == width['id'])
if expected == 82:
    baseline.write_text(json.dumps(snap))
    index = binding['startLine'] - 1
    assert lines[index].count('equalToConstant: 82') == 1
    lines[index] = lines[index].replace('equalToConstant: 82', 'equalToConstant: 96')
    index = marker['bindings'][0]['startLine'] - 1
    assert lines[index].count('inspectorPadding(8,') == 1
    lines[index] = lines[index].replace('inspectorPadding(8,', 'inspectorPadding(16,')
    source.write_text('\n'.join(lines) + '\n')
else:
    original = json.loads(baseline.read_text())
    old_marker = next(n for n in original['nodes'] if n.get('source', {}).get('identifier') == 'demo.title')
    for dimension in ['width', 'height']:
        assert abs(marker['frame'][dimension] - old_marker['frame'][dimension] - 16) < 0.1, (old_marker['frame'], marker['frame'])
    assert original['build']['id'] != snap['build']['id']
    assert binding['fingerprint'] not in [b['fingerprint'] for n in original['nodes'] for b in n['bindings']]
print(f"Validated build {snap['build']['id']}, {len(nodes)} nodes, measured width {expected}, preview 110, undo {expected}.")
