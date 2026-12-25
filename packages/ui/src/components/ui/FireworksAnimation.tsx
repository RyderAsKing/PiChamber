import * as React from 'react';

import '@/styles/fireworks.css';

const BURSTS = [
  { x: 22, y: 58, delay: 0, radius: 120, colorVar: '--status-success' },
  { x: 50, y: 42, delay: 120, radius: 150, colorVar: '--primary-base' },
  { x: 78, y: 55, delay: 200, radius: 130, colorVar: '--status-info' },
];
const PARTICLES = Array.from({ length: 12 }, (_, index) => {
  const angle = (Math.PI * 2 * index) / 12;
  return { x: Math.cos(angle), y: Math.sin(angle), delay: index * 18 };
});

/** One celebration; mounting it plays it, so give each a new key. */
export const FireworksAnimation: React.FC = () => (
  <div className="fireworks-overlay pointer-events-none" aria-hidden="true">
    {BURSTS.map((burst) => (
      <div
        key={burst.colorVar}
        className="firework-burst"
        style={{
          '--burst-delay': `${burst.delay}ms`,
          '--burst-x': `${burst.x}%`,
          '--burst-y': `${burst.y}%`,
          '--firework-color': `var(${burst.colorVar})`,
        } as React.CSSProperties}
      >
        {PARTICLES.map((particle) => (
          <span
            key={particle.delay}
            className="firework-particle"
            style={{
              '--translate-x': `${particle.x * burst.radius}px`,
              '--translate-y': `${particle.y * burst.radius}px`,
              '--particle-delay': `${particle.delay}ms`,
              color: `var(${burst.colorVar})`,
            } as React.CSSProperties}
          />
        ))}
      </div>
    ))}
  </div>
);
