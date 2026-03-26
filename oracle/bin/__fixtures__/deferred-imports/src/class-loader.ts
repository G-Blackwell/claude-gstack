// Class method with dynamic import — deferred (not loaded at module init)
export class PageLoader {
  async load() {
    return import('./pages/C');
  }
}
