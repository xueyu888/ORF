-- CRITICAL DEPLOYMENT SAFETY NOTICE:
-- DO NOT execute this migration while release 0.1.43 is live or may be restarted.
-- Live release 0.1.43 still depends on:
--   - chat_legacy_realtime_deliveries (startup schemaGuard + hourly retention sweep)
--   - push_vendor_devices / push_vendor_registration_statuses (client-update coverage UNION query + vendor push routes)
--   - notifications (user deletion transaction cleanup in deleteScopedUser)
-- Apply this migration ONLY AFTER release 0.1.43 has been stopped and replaced by the new release build.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP TABLE IF EXISTS "chat_legacy_realtime_deliveries";
--> statement-breakpoint
DROP TABLE IF EXISTS "chat_import_mappings";
--> statement-breakpoint
DROP TABLE IF EXISTS "notifications";
--> statement-breakpoint
DROP TABLE IF EXISTS "push_vendor_registration_statuses";
--> statement-breakpoint
DROP TABLE IF EXISTS "push_vendor_devices";
