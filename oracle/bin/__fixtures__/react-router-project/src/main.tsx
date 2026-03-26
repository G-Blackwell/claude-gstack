import { createBrowserRouter } from 'react-router-dom';
import Home from './pages/Home';
import About from './pages/About';
export const router = createBrowserRouter([
  { path: '/', element: Home, children: [
    { path: 'about', element: About },
    { index: true, element: Home },
    { path: 'lazy', lazy: () => import('./pages/Lazy') }
  ]}
]);
