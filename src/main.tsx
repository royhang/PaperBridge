import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { initPwa } from './lib/pwa';

// oxlint-disable-next-line react/only-export-components -- entrypoint signal component runs only after React commits mount
function BootMountSignal() {
  useEffect(() => {
    (window as { __pbMarkMounted?: () => void }).__pbMarkMounted?.();
  }, []);
  return null;
}

initPwa();

const rootEl = document.getElementById('root')!;
createRoot(rootEl, {
  onUncaughtError(error) {
    console.error('[React onUncaughtError]', error);
    const err = error instanceof Error ? error : new Error(String(error));
    const stackSnippet = err.stack ? `\n${err.stack.split('\n').slice(0, 8).join('\n')}` : '';
    (window as { __pbShowFatalError?: (msg: string) => void }).__pbShowFatalError?.(
      `${err.name || 'Error'}: ${err.message || '未知错误'}${stackSnippet}`,
    );
  },
}).render(
  <StrictMode>
    <ErrorBoundary fullScreen fallbackTitle="PaperBridge 页面渲染异常">
      <App />
      <BootMountSignal />
    </ErrorBoundary>
  </StrictMode>,
);
