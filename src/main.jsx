import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'

// Auto-recover when Vite preload/chunk fails right after a new deployment
window.addEventListener('vite:preloadError', (event) => {
  try {
    if (sessionStorage.getItem('movieverify_chunk_reload') !== '1') {
      sessionStorage.setItem('movieverify_chunk_reload', '1');
      event.preventDefault();
      window.location.reload();
    }
  } catch {}
});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ErrorBoundary>
  </StrictMode>,
)

if ('serviceWorker' in navigator) {
  const registerSw = () => {
    navigator.serviceWorker.register('/sw.js')
      .catch(err => console.log('SW error:', err));
  };
  if (typeof document !== 'undefined' && (document.readyState === 'complete' || document.readyState === 'interactive')) {
    registerSw();
  } else {
    window.addEventListener('load', registerSw);
  }
}
