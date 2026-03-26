import { routes } from './route-map';

// Top-level dynamic import — should be a static graph edge (eager)
const eagerModule = import('./pages/A');

// Static import is always a graph edge
console.log(routes);
