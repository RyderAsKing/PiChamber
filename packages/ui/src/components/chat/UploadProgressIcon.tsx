import type { ReactNode } from 'react';

/**
 * File icon or picture that carries upload progress itself: dim and desaturated
 * when empty, lighting up to full color as `progress` reaches 100. Opacity and
 * `saturate()` are composited cheaply, and progress arrives at
 * whole-percentage steps, so each update repaints one small icon at most.
 */
const clampUploadProgress = (progress: number | null): number | null =>
  progress === null ? null : Math.min(100, Math.max(0, progress));

export function UploadProgressIcon({
  filename,
  progress,
  children,
}: {
  filename: string;
  /** 0-100, or null while the size is indeterminate (e.g. preparing). */
  progress: number | null;
  children: ReactNode;
}) {
  const clamped = clampUploadProgress(progress);
  return (
    <span
      role="progressbar"
      aria-label={`Uploading ${filename}`}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(clamped !== null ? { 'aria-valuenow': clamped } : {})}
      className="block shrink-0"
    >
      <span
        className="block"
        style={
          clamped === null
            ? undefined
            : {
                opacity: 0.35 + (0.65 * clamped) / 100,
                filter: `saturate(${clamped / 100})`,
              }
        }
      >
        {children}
      </span>
    </span>
  );
}
