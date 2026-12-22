const SURFACE_ROOT_ID = 'mobile-surface-root';

/** Where drawers and full-screen pages are drawn: over the app, the latest opened on top. */
export const mobileSurfaceRoot = (): HTMLElement => {
  const existing = document.getElementById(SURFACE_ROOT_ID);
  if (existing) return existing;
  const root = document.createElement('div');
  root.id = SURFACE_ROOT_ID;
  document.body.appendChild(root);
  return root;
};
