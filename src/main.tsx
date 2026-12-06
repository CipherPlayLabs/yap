import React from 'react';
import ReactDOM from 'react-dom/client';
import { configureWallet } from '@runerealm/orderbook/client';
import { initAnalytics } from '@paralith/analytics';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@runerealm/orderbook/dao-ui';
import App from './App';
import { YapWallet } from './wallet';
import '@runerealm/orderbook/dao-ui/theme.css';
import './index.css';

configureWallet({ appName: 'Yap', storageNamespace: 'yap' });
initAnalytics('yap', import.meta.env);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <TooltipProvider delayDuration={200}>
      <YapWallet><App /></YapWallet>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  </React.StrictMode>,
);
