export const ATTRIBUTION_EVENT_NAMES = Object.freeze([
  "plugin_activated",
  "plugin_used",
]);

export const ATTRIBUTION_RECORD_VERSION = 1;

export const ATTRIBUTION_CONSENT_VERSION = 1;
export const ATTRIBUTION_INSTALLATION_STATUSES = Object.freeze([
  "initializing",
  "pending",
  "registration_pending",
  "registered",
  "retired",
]);
export const ATTRIBUTION_EVENT_DELIVERY_STATES = Object.freeze([
  "pending",
  "backend_owned",
  "confirmed",
]);

export const ATTRIBUTION_EVENT_FIELDS = Object.freeze([
  "event_id",
  "event_name",
  "event_time",
  "install_id",
  "user_id",
]);

export const ATTRIBUTION_CLIENT = "workbuddy";
export const ATTRIBUTION_SOURCE = "workbuddy";
