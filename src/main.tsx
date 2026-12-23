import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App';
import { initPwa } from './lib/pwa';

// oxlint-disable-next-line react/only-export-components -- entrypoint signal component runs only after React commits mount
function BootMountSignal() {
  useEffect(() => {
    (window as { __pbMarkMounted?: () => void }).__pbMarkMounted?.();
  }, []);
  return null;
}

initPwa();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <BootMountSignal />
  </StrictMode>,
);
