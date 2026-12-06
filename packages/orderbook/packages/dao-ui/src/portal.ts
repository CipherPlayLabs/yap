import { createContext, useContext } from 'react';

/** Where the themed scope's dialogs and tooltips portal to, so they keep the host's theme. */
export const PortalContext = createContext<HTMLElement | undefined>(undefined);
export const usePortalContainer = () => useContext(PortalContext);
