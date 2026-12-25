type HiddenModelRef = { providerID: string; modelID: string };

export const isHiddenModelRef = (
  hiddenModels: readonly HiddenModelRef[],
  providerID: string,
  modelID: string,
): boolean => hiddenModels.some((item) => item.providerID === providerID && item.modelID === modelID);
