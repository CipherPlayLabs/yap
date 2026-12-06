/**
 * The one thing the wallet menu needs to know about rewards: whether this site
 * has them, how to open the panel, and the join prompt to show under the
 * button. Kept apart from the rewards module so a site without rewards (the
 * DAO, Yap, Rugless) bundles none of it.
 */
import { createContext, useContext, type ReactNode } from 'react';

export interface RewardsMenu { open(): void; prompt: ReactNode; /** The public board, where rank lives. */ leaderboard: string }
export const RewardsMenuContext = createContext<RewardsMenu | null>(null);
export const useRewardsMenu = () => useContext(RewardsMenuContext);
