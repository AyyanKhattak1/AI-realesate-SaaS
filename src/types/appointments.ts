/** Exact timezone-preserving viewing slot returned by a conflict-checking service. */
export interface AvailableViewingSlot {
  id: string;
  propertyId: string | null;
  startTime: string;
  endTime: string;
  timeZone: string;
}

export interface FindViewingSlotsRequest {
  propertyId?: string;
  startDate: string;
  endDate: string;
}
