ALTER TABLE "people" ADD COLUMN "retention_hold_reason" text;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "retention_hold_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "retention_hold_by" uuid;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "employment_purged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "payroll_purged_at" timestamp with time zone;