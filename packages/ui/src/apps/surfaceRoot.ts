const LAYERS = ['drawers', 'pages'] as const;

/**
 * Where drawers and full-screen pages are drawn, over the app. Pages have the
 * top layer: turning a tablet makes its workspace panel a drawer, which must
 * not come up over the page the user is in.
 */
export const mobileSurfaceRoot = (layer: (typeof LAYERS)[number]): HTMLElement => {
  const [drawers, pages] = LAYERS.map((name) => {
    const id = `mobile-surface-${name}`;
    return document.getElementById(id) ?? document.body.appendChild(Object.assign(document.createElement('div'), { id }));
  });
  return layer === 'drawers' ? drawers : pages;
};
