import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/theme.css';
import { App } from './App';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found in Multi-CLI Bot Hub webview.');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
