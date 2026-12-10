import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDiagramLayout } from './diagramLayout.ts';

test('computeDiagramLayout positions nodes across tiers without overlap', () => {
  const layout = computeDiagramLayout({
    title: 'Rate Limiter',
    nodes: [
      { id: 'c', label: 'Client', tier: 'client' },
      { id: 'e', label: 'Gateway', tier: 'edge' },
      { id: 's1', label: 'Auth Svc', tier: 'service' },
      { id: 's2', label: 'Core Svc', tier: 'service' },
      { id: 'd', label: 'Redis', tier: 'data' },
    ],
    edges: [
      { from: 'c', to: 'e', label: 'HTTPS' },
      { from: 'e', to: 's1' },
      { from: 'e', to: 's2' },
      { from: 's2', to: 'd', label: 'INCR' },
    ],
  });

  assert.equal(layout.nodes.length, 5);
  assert.equal(layout.edges.length, 4);

  const s1 = layout.nodes.find((n) => n.id === 's1')!;
  const s2 = layout.nodes.find((n) => n.id === 's2')!;
  assert.equal(s1.x, s2.x);
  assert.ok(s2.y >= s1.y + s1.height);
});
