import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/spline-sans-mono';
import './style.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(<App />);
