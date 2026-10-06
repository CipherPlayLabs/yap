import React from 'react';
import ReactDOM from 'react-dom/client';
import { configureWallet } from '@runerealm/orderbook/client';
import App from './App';
import './style.css';

configureWallet({ appName: 'Yap', storageNamespace: 'yap' });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
