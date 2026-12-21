ALTER TABLE "person_sensitive" ADD COLUMN "next_of_kin_enc" "bytea";--> statement-breakpoint
ALTER TABLE "person_sensitive" ADD COLUMN "medical_aid_enc" "bytea";--> statement-breakpoint
ALTER TABLE "person_sensitive" ADD COLUMN "optional_consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ack_documents" ADD COLUMN "notice_code" text;