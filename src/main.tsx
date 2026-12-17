import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// No StrictMode: in development it runs every effect twice, so each list page would be fetched twice.
createRoot(document.getElementById('root')!).render(<App />);
