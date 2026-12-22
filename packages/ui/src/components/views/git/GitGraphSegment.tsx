import React from 'react';
import type { LanedCommit } from './gitGraph';

const LANE_WIDTH = 8;
const xOf = (lane: number) => lane * LANE_WIDTH + LANE_WIDTH / 2;

/** One row of the commit graph, as tall as its row: lines on a 0–100 scale, then the commit's dot halfway. */
export const GitGraphSegment: React.FC<{ laned: LanedCommit; totalLanes: number }> = ({ laned: { lane, color, connectors }, totalLanes }) => {
  const width = totalLanes * LANE_WIDTH + LANE_WIDTH / 2;
  const dot = xOf(lane);
  return (
    <svg width={width} height="100%" className="block" aria-hidden>
      <svg width={width} height="100%" viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" fill="none" strokeWidth={1.25}>
        {connectors.map(({ type, fromLane, toLane, color: stroke }, index) => {
          const [from, to] = [xOf(fromLane), xOf(toLane)];
          const path = type === 'branch-out' ? `M${dot} 50C${dot} 75 ${to} 75 ${to} 100`
            : type === 'merge-in' ? `M${from} 0C${from} 25 ${dot} 25 ${dot} 50`
            : `M${from} ${type === 'bottom-stub' ? 50 : 0}V${type === 'top-stub' ? 50 : 100}`;
          return <path key={index} d={path} stroke={stroke} opacity={type === 'passing' ? 0.72 : 1} vectorEffect="non-scaling-stroke" />;
        })}
      </svg>
      <circle cx={dot} cy="50%" r={5} fill={color} stroke="var(--background)" strokeWidth={2} />
    </svg>
  );
};
