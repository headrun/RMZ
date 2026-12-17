-- Immutable host-arrival provenance. Runtime state lives in the encrypted per-record repository.
GRANT SELECT, INSERT ON notification_messages, processed_events TO rmz_runtime;
