import React, { useMemo } from 'react';
import type { ArchitectureDiagram } from '../types';
import { computeDiagramLayout } from '../utils/diagramLayout';

interface ArchitectureDiagramViewProps {
  diagram: ArchitectureDiagram;
  compact?: boolean;
}

const TIER_STYLES: Record<string, { border: string; fill: string; label: string }> = {
  client: { border: '#38BDF8', fill: 'rgba(56, 189, 248, 0.08)', label: 'Client' },
  edge: { border: '#818CF8', fill: 'rgba(129, 140, 248, 0.08)', label: 'Edge' },
  service: { border: '#CBD5E1', fill: 'rgba(203, 213, 225, 0.06)', label: 'Service' },
  async: { border: '#FBBF24', fill: 'rgba(251, 191, 36, 0.08)', label: 'Async' },
  data: { border: '#34D399', fill: 'rgba(52, 211, 153, 0.08)', label: 'Data' },
};

export const ArchitectureDiagramView: React.FC<ArchitectureDiagramViewProps> = ({
  diagram,
  compact = false,
}) => {
  const layout = useMemo(() => computeDiagramLayout(diagram), [diagram]);

  return (
    <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs text-slate-400">
        <span className="font-medium text-slate-200">{diagram.title}</span>
        <span>
          {layout.nodes.length} nodes · {layout.edges.length} flows
        </span>
      </div>

      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className={`w-full ${compact ? 'max-h-56' : 'max-h-80'} min-w-[460px]`}
          role="img"
          aria-label={diagram.title}
        >
          <defs>
            <marker
              id="kestrel-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748B" />
            </marker>
          </defs>

          {layout.edges.map((edge, idx) => {
            const midX = (edge.fromX + edge.toX) / 2;
            const pathD = `M ${edge.fromX} ${edge.fromY} C ${midX} ${edge.fromY}, ${midX} ${edge.toY}, ${edge.toX} ${edge.toY}`;
            const labelX = midX;
            const labelY = (edge.fromY + edge.toY) / 2 - 6;

            return (
              <g key={`edge-${idx}`}>
                <path
                  d={pathD}
                  fill="none"
                  stroke="#475569"
                  strokeWidth="1.5"
                  markerEnd="url(#kestrel-arrow)"
                />
                {edge.label && (
                  <text
                    x={labelX}
                    y={labelY}
                    textAnchor="middle"
                    fill="#94A3B8"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {edge.label}
                  </text>
                )}
              </g>
            );
          })}

          {layout.nodes.map((node) => {
            const style = TIER_STYLES[node.tier] || TIER_STYLES.service;
            return (
              <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
                <rect
                  width={node.width}
                  height={node.height}
                  rx="8"
                  fill={style.fill}
                  stroke={style.border}
                  strokeWidth="1.25"
                />
                <text
                  x={node.width / 2}
                  y={node.detail ? 23 : 32}
                  textAnchor="middle"
                  fill="#F3F6FA"
                  fontSize="12"
                  fontWeight="600"
                  fontFamily="Plus Jakarta Sans, sans-serif"
                >
                  {node.label.slice(0, 18)}
                </text>
                {node.detail && (
                  <text
                    x={node.width / 2}
                    y={41}
                    textAnchor="middle"
                    fill="#94A3B8"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {node.detail.slice(0, 22)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};
