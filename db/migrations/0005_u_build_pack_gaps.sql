CREATE TYPE "public"."attendance_status" AS ENUM('office', 'remote', 'court', 'absent');--> statement-breakpoint
CREATE TYPE "public"."payroll_input_kind" AS ENUM('allowance', 'deduction', 'salary_change', 'bonus', 'other');--> statement-breakpoint
ALTER TYPE "public"."hr_case_kind" ADD VALUE 'support';--> statement-breakpoint
ALTER TYPE "public"."employment_event_kind" ADD VALUE 'reactivation';--> statement-breakpoint
ALTER TYPE "public"."hr_request_kind" ADD VALUE 'record_update';--> statement-breakpoint
CREATE TABLE "attendance_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"firm_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"date" date NOT NULL,
	"status" "attendance_status" NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "payroll_inputs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"firm_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"kind" "payroll_input_kind" NOT NULL,
	"effective_date" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"recurring" boolean DEFAULT false NOT NULL,
	"reference" text,
	"notes" text,
	"workflow_instance_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid
);
--> statement-breakpoint
ALTER TABLE "ack_documents" ADD COLUMN "due_date" date;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD COLUMN "next_review_date" date;--> statement-breakpoint
ALTER TABLE "hr_requests" ADD COLUMN "completion_document_id" uuid;--> statement-breakpoint
ALTER TABLE "hr_requests" ADD COLUMN "completed_credential_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_firm_id_firms_id_fk" FOREIGN KEY ("firm_id") REFERENCES "public"."firms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_inputs" ADD CONSTRAINT "payroll_inputs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_inputs" ADD CONSTRAINT "payroll_inputs_firm_id_firms_id_fk" FOREIGN KEY ("firm_id") REFERENCES "public"."firms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_person_date_uq" ON "attendance_records" USING btree ("firm_id","person_id","date");--> statement-breakpoint
CREATE INDEX "payroll_inputs_person_idx" ON "payroll_inputs" USING btree ("firm_id","person_id");--> statement-breakpoint
CREATE INDEX "payroll_inputs_date_idx" ON "payroll_inputs" USING btree ("firm_id","effective_date");--> statement-breakpoint
ALTER TABLE "hr_requests" ADD CONSTRAINT "hr_requests_completion_document_id_documents_id_fk" FOREIGN KEY ("completion_document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;