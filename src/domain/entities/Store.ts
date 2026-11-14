export interface Store {
  id: string;
  name: string;
  isProductionCenter: boolean;
  address?: string;
  isActive: boolean;
  /** Founding initial cash float assigned to this store (invariant to daily base adjustments). */
  initialCashBase?: number;
}
