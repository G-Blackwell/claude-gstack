// Route map pattern — lazy dynamic imports that should NOT be static graph edges
export const routes = {
  pageA: () => import('./pages/A'),
  pageB: () => import('./pages/B'),
  pageC: () => import('./pages/C'),
} as const;

export function createLazyRoute(key: keyof typeof routes) {
  return routes[key]();
}
