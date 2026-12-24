/** Why the SOS was raised — chosen by the admin when resolving. */
export const SOS_REASONS = [
  'medical',
  'accident',
  'safety_threat',
  'harassment',
  'vehicle_issue',
  'trip_dispute',
  'false_alarm',
  'other',
] as const;
export type SosReason = (typeof SOS_REASONS)[number];

/** What the admin did — multi-select when resolving. */
export const SOS_ACTIONS = [
  'called_raiser',
  'called_other_party',
  'informed_trusted_contact',
  'called_emergency_services',
  'sent_support',
  'trip_stopped',
] as const;
export type SosAction = (typeof SOS_ACTIONS)[number];

export type SosActorType = 'admin' | 'driver' | 'customer' | 'system';
export type SosLogAction = 'TRIGGERED' | 'ACKNOWLEDGED' | 'TAKEN_OVER' | 'NOTE' | 'RESOLVED' | 'CANCELLED';

export const SOS_NOTE_MAX = 2000;
