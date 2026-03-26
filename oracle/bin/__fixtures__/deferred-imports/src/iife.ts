// IIFE with dynamic import — should be a static graph edge (immediately invoked = eager)
(async () => {
  const mod = await import('./pages/B');
  console.log(mod);
})();
