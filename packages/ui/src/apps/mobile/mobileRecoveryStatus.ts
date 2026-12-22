import { create } from 'zustand';

/**
 * True while the open server is out of reach and the app keeps trying it. The
 * composer then sends and queues nothing: drafts stay local until the server
 * answers again, so an uncertain request is never repeated.
 */
export const useMobileConnectionUncertain = create<boolean>(() => false);

export const isMobileConnectionUncertain = (): boolean => useMobileConnectionUncertain.getState();

export const setMobileConnectionUncertain = (value: boolean): void => useMobileConnectionUncertain.setState(value, true);
