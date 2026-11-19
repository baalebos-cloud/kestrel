import type { ArchitectureDiagram, DiagramNode } from '../types';

export interface PositionedNode extends DiagramNode {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedEdge {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  label?: string;
}

export interface DiagramLayout {
  width: number;
  height: number;
  nodes: PositionedNode[];
  edges: PositionedEdge[];
}

const TIER_ORDER: DiagramNode['tier'][] = ['client', 'edge', 'service', 'async', 'data'];

export function computeDiagramLayout(diagram: ArchitectureDiagram): DiagramLayout {
  const nodeWidth = 148;
  const nodeHeight = 56;
  const colGap = 58;
  const rowGap = 36;
  const padX = 28;
  const padY = 36;

  const grouped = new Map<DiagramNode['tier'], DiagramNode[]>();
  for (const tier of TIER_ORDER) {
    grouped.set(tier, []);
  }
  for (const node of diagram.nodes) {
    const tier = TIER_ORDER.includes(node.tier) ? node.tier : 'service';
    grouped.get(tier)!.push(node);
  }

  const activeTiers = TIER_ORDER.filter((t) => (grouped.get(t)?.length ?? 0) > 0);
  const maxRows = Math.max(1, ...activeTiers.map((t) => grouped.get(t)!.length));

  const width = Math.max(
    520,
    padX * 2 + activeTiers.length * nodeWidth + Math.max(0, activeTiers.length - 1) * colGap
  );
  const height = Math.max(
    240,
    padY * 2 + maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap
  );

  const positionedNodes: PositionedNode[] = [];
  const nodeById = new Map<string, PositionedNode>();

  activeTiers.forEach((tier, colIdx) => {
    const tierNodes = grouped.get(tier)!;
    const totalColHeight =
      tierNodes.length * nodeHeight + Math.max(0, tierNodes.length - 1) * rowGap;
    const startY = (height - totalColHeight) / 2;
    const x = padX + colIdx * (nodeWidth + colGap);

    tierNodes.forEach((node, rowIdx) => {
      const y = startY + rowIdx * (nodeHeight + rowGap);
      const positioned: PositionedNode = {
        ...node,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
      };
      positionedNodes.push(positioned);
      nodeById.set(node.id, positioned);
    });
  });

  const positionedEdges: PositionedEdge[] = [];
  for (const edge of diagram.edges) {
    const source = nodeById.get(edge.from);
    const target = nodeById.get(edge.to);
    if (!source || !target) continue;

    const goingRight = target.x >= source.x;
    const fromX = goingRight ? source.x + source.width : source.x;
    const fromY = source.y + source.height / 2;
    const toX = goingRight ? target.x : target.x + target.width;
    const toY = target.y + target.height / 2;

    positionedEdges.push({
      fromX,
      fromY,
      toX,
      toY,
      label: edge.label,
    });
  }

  return {
    width,
    height,
    nodes: positionedNodes,
    edges: positionedEdges,
  };
}
