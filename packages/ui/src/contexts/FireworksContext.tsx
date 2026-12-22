import React from 'react';
import { FireworksAnimation } from '@/components/ui/FireworksAnimation';
import { useFireworks } from '@/hooks/useFireworks';

interface FireworksContextValue {
  triggerFireworks: () => void;
}

const FireworksContext = React.createContext<FireworksContextValue | undefined>(undefined);

export const FireworksProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isActive, burstKey, triggerFireworks } = useFireworks();

  const value = React.useMemo<FireworksContextValue>(
    () => ({ triggerFireworks }),
    [triggerFireworks]
  );

  return (
    <FireworksContext.Provider value={value}>
      {children}
      <FireworksAnimation isActive={isActive} burstKey={burstKey} />
    </FireworksContext.Provider>
  );
};

const NOOP_FIREWORKS: FireworksContextValue = {
  triggerFireworks: () => {},
};

// eslint-disable-next-line react-refresh/only-export-components
export const useFireworksCelebration = (): FireworksContextValue => {
  const context = React.useContext(FireworksContext);
  return context ?? NOOP_FIREWORKS;
};
