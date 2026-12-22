-- ADR-14: purge at the end of retention.
-- The app role (pp_app) has no DELETE right on any table. Deletion happens only inside these functions, which are
-- owned by the migration role and re-check every rule themselves, so a bug or a compromised app cannot use them to
-- remove records that are still inside their retention period, on hold, or in another firm.
-- A new table that holds a person's records must be added to pp_purge_person (tests/unit/retention-purge.test.ts
-- fails until it is).

CREATE OR REPLACE FUNCTION pp_purge_person(p_person uuid, p_class text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_firm   uuid := NULLIF(current_setting('app.firm_id', true), '')::uuid;
  v_p      people%ROWTYPE;
  v_floor  int;
  v_years  int;
  v_last   date;
  v_n      int;
  v_counts jsonb := '{}'::jsonb;
  v_blobs  text[] := '{}';
  v_paths  text[];
  v_inst   uuid[] := '{}';
  v_subj   uuid[] := '{}';
  v_docs   uuid[] := '{}';
BEGIN
  IF v_firm IS NULL THEN RAISE EXCEPTION 'purge refused: no firm in context'; END IF;
  IF p_class NOT IN ('employment_record', 'payroll_related') THEN RAISE EXCEPTION 'purge refused: unknown record class'; END IF;
  SELECT * INTO v_p FROM people WHERE id = p_person AND firm_id = v_firm FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'purge refused: person not found in this firm'; END IF;
  IF v_p.deactivated_at IS NULL THEN RAISE EXCEPTION 'purge refused: the person has not left'; END IF;
  IF v_p.retention_hold_reason IS NOT NULL THEN RAISE EXCEPTION 'purge refused: the person''s records are on hold'; END IF;
  IF EXISTS (SELECT 1 FROM hr_cases WHERE firm_id = v_firm AND person_id = p_person AND status <> 'closed') THEN
    RAISE EXCEPTION 'purge refused: the person has an open HR case';
  END IF;
  -- The legal minimum is fixed here; a firm's setting can lengthen the period, never shorten it.
  v_floor := CASE p_class WHEN 'employment_record' THEN 3 ELSE 5 END;
  v_years := GREATEST(v_floor, COALESCE((SELECT years FROM retention_policies WHERE firm_id = v_firm AND retention_class = p_class), v_floor));
  v_last  := COALESCE(v_p.last_working_day, (v_p.deactivated_at AT TIME ZONE 'UTC')::date);
  IF (v_last + make_interval(years => v_years))::date > current_date THEN RAISE EXCEPTION 'purge refused: the retention period has not ended'; END IF;
  -- Nothing is removed unless HR was told at least 30 days ago. This also covers records that are already past
  -- their period on the day they arrive (an import of old leavers, a shortened period).
  IF NOT EXISTS (SELECT 1 FROM audit_events WHERE firm_id = v_firm AND action = 'retention.notice' AND subject_id = p_person
                   AND diff_json->>'class' = p_class AND at <= now() - interval '30 days') THEN
    RAISE EXCEPTION 'purge refused: HR has not had 30 days'' notice';
  END IF;

  IF p_class = 'employment_record' THEN
    IF v_p.employment_purged_at IS NOT NULL THEN RETURN jsonb_build_object('already', true, 'counts', v_counts, 'blobs', to_jsonb(v_blobs)); END IF;

    -- Workflow history of everything about to go.
    v_subj := ARRAY(SELECT id FROM leave_requests WHERE firm_id = v_firm AND person_id = p_person)
           || ARRAY(SELECT id FROM coverage_requests WHERE firm_id = v_firm AND requester_id = p_person)
           || ARRAY(SELECT id FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text NOT IN ('overtime', 'expense'))
           || ARRAY(SELECT id FROM reviews WHERE firm_id = v_firm AND person_id = p_person)
           || ARRAY[p_person];
    v_inst := ARRAY(SELECT id FROM workflow_instances WHERE firm_id = v_firm AND subject_id = ANY(v_subj));

    DELETE FROM coverage_items WHERE firm_id = v_firm AND coverage_request_id IN (SELECT id FROM coverage_requests WHERE firm_id = v_firm AND requester_id = p_person);
    DELETE FROM coverage_requests WHERE firm_id = v_firm AND requester_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coverage_requests', v_n);
    DELETE FROM leave_request_days WHERE firm_id = v_firm AND request_id IN (SELECT id FROM leave_requests WHERE firm_id = v_firm AND person_id = p_person);
    DELETE FROM leave_requests WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('leave_requests', v_n);
    DELETE FROM leave_balances WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM leave_ledger WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('leave_ledger', v_n);
    DELETE FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text NOT IN ('overtime', 'expense');
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('hr_requests', v_n);
    DELETE FROM credentials WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('credentials', v_n);
    -- Documents, except receipts of payroll-class claims, which go with the payroll class.
    WITH d AS (
      DELETE FROM documents WHERE firm_id = v_firm AND person_id = p_person
        AND id NOT IN (SELECT x FROM (SELECT receipt_document_id AS x FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person
                                      UNION SELECT completion_document_id FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person) s WHERE x IS NOT NULL)
      RETURNING blob_path)
    SELECT COALESCE(array_agg(blob_path), '{}') INTO v_paths FROM d;
    v_blobs := v_blobs || v_paths; v_counts := v_counts || jsonb_build_object('documents', COALESCE(array_length(v_paths, 1), 0));
    DELETE FROM acknowledgements WHERE firm_id = v_firm AND (person_id = p_person OR ack_document_id IN (SELECT id FROM ack_documents WHERE firm_id = v_firm AND person_id = p_person));
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('acknowledgements', v_n);
    WITH d AS (DELETE FROM ack_documents WHERE firm_id = v_firm AND person_id = p_person RETURNING blob_path)
    SELECT COALESCE(array_agg(blob_path) FILTER (WHERE blob_path IS NOT NULL), '{}') INTO v_paths FROM d;
    v_blobs := v_blobs || v_paths;
    DELETE FROM reviews WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('reviews', v_n);
    DELETE FROM hr_cases WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('hr_cases', v_n);
    DELETE FROM letters WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('letters', v_n);
    DELETE FROM attendance_records WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM asset_assignments WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM employment_events WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM offboardings WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM emergency_contacts WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM onboarding_items WHERE firm_id = v_firm AND checklist_id IN (SELECT id FROM onboarding_checklists WHERE firm_id = v_firm AND person_id = p_person);
    DELETE FROM onboarding_checklists WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM delegations WHERE firm_id = v_firm AND (delegator_id = p_person OR delegate_id = p_person);
    DELETE FROM notifications WHERE firm_id = v_firm AND recipient_id = p_person;
    DELETE FROM sign_ins WHERE firm_id = v_firm AND person_id = p_person;
    DELETE FROM workflow_steps WHERE firm_id = v_firm AND instance_id = ANY(v_inst);
    DELETE FROM workflow_instances WHERE firm_id = v_firm AND id = ANY(v_inst);
    -- Identity, tax and banking numbers stay until the payroll class is purged; everything else personal goes now.
    UPDATE person_sensitive SET passport_no_enc = NULL, nationality = NULL, permit_expiry = NULL, date_of_birth_enc = NULL, address_enc = NULL,
      next_of_kin_enc = NULL, medical_aid_enc = NULL, optional_consent_at = NULL, updated_at = now() WHERE firm_id = v_firm AND person_id = p_person;
    UPDATE people SET phone = NULL, preferred_name = NULL, entra_object_id = NULL, probation_end_date = NULL, contract_end_date = NULL,
      reports_to_id = NULL, works_with_id = NULL, employment_purged_at = now(), updated_at = now() WHERE id = p_person AND firm_id = v_firm;
  ELSE
    IF v_p.payroll_purged_at IS NOT NULL THEN RETURN jsonb_build_object('already', true, 'counts', v_counts, 'blobs', to_jsonb(v_blobs)); END IF;

    v_subj := ARRAY(SELECT id FROM payroll_inputs WHERE firm_id = v_firm AND person_id = p_person)
           || ARRAY(SELECT id FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text IN ('overtime', 'expense'));
    v_inst := ARRAY(SELECT id FROM workflow_instances WHERE firm_id = v_firm AND subject_id = ANY(v_subj));
    v_docs := ARRAY(SELECT x FROM (SELECT receipt_document_id AS x FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text IN ('overtime', 'expense')
                                   UNION SELECT completion_document_id FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text IN ('overtime', 'expense')) s WHERE x IS NOT NULL);

    DELETE FROM payroll_inputs WHERE firm_id = v_firm AND person_id = p_person;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('payroll_inputs', v_n);
    DELETE FROM hr_requests WHERE firm_id = v_firm AND person_id = p_person AND kind::text IN ('overtime', 'expense');
    GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('hr_requests', v_n);
    WITH d AS (DELETE FROM documents WHERE firm_id = v_firm AND person_id = p_person AND id = ANY(v_docs) RETURNING blob_path)
    SELECT COALESCE(array_agg(blob_path), '{}') INTO v_paths FROM d;
    v_blobs := v_blobs || v_paths; v_counts := v_counts || jsonb_build_object('documents', COALESCE(array_length(v_paths, 1), 0));
    DELETE FROM workflow_steps WHERE firm_id = v_firm AND instance_id = ANY(v_inst);
    DELETE FROM workflow_instances WHERE firm_id = v_firm AND id = ANY(v_inst);
    UPDATE person_sensitive SET id_number_enc = NULL, id_number_hmac = NULL, tax_number_enc = NULL, bank_name = NULL, bank_account_enc = NULL,
      bank_branch_code_enc = NULL, bank_account_type = NULL, updated_at = now() WHERE firm_id = v_firm AND person_id = p_person;
    UPDATE people SET payroll_purged_at = now(), updated_at = now() WHERE id = p_person AND firm_id = v_firm;
  END IF;

  -- Both classes gone: the row stays as a tombstone so other people's records that point to it remain valid,
  -- but it no longer identifies anyone.
  IF EXISTS (SELECT 1 FROM people WHERE id = p_person AND firm_id = v_firm AND employment_purged_at IS NOT NULL AND payroll_purged_at IS NOT NULL) THEN
    WITH d AS (DELETE FROM documents WHERE firm_id = v_firm AND person_id = p_person RETURNING blob_path)
    SELECT COALESCE(array_agg(blob_path), '{}') INTO v_paths FROM d;
    v_blobs := v_blobs || v_paths;
    DELETE FROM person_sensitive WHERE firm_id = v_firm AND person_id = p_person;
    UPDATE people SET first_name = 'Former', last_name = 'employee', work_email = 'purged-' || id || '@purged.invalid', employee_no = NULL,
      job_title = NULL, department_id = NULL, start_date = NULL, updated_at = now() WHERE id = p_person AND firm_id = v_firm;
    v_counts := v_counts || jsonb_build_object('tombstone', 1);
  END IF;

  RETURN jsonb_build_object('already', false, 'counts', v_counts, 'blobs', to_jsonb(v_blobs));
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION pp_purge_audit() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_firm   uuid := NULLIF(current_setting('app.firm_id', true), '')::uuid;
  v_years  int;
  v_cut    timestamptz;
  v_n      int;
  v_counts jsonb := '{}'::jsonb;
BEGIN
  IF v_firm IS NULL THEN RAISE EXCEPTION 'purge refused: no firm in context'; END IF;
  v_years := GREATEST(5, COALESCE((SELECT years FROM retention_policies WHERE firm_id = v_firm AND retention_class = 'audit'), 5));
  v_cut := now() - make_interval(years => v_years);
  -- The record that a purge happened is kept: it holds counts only.
  DELETE FROM audit_events WHERE firm_id = v_firm AND at < v_cut AND action NOT LIKE 'retention.%';
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('audit_events', v_n);
  DELETE FROM access_log WHERE firm_id = v_firm AND at < v_cut;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('access_log', v_n);
  DELETE FROM sign_ins WHERE firm_id = v_firm AND at < v_cut;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sign_ins', v_n);
  DELETE FROM notifications WHERE firm_id = v_firm AND created_at < v_cut;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('notifications', v_n);
  RETURN v_counts;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pp_purge_person(uuid, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pp_purge_audit() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pp_purge_person(uuid, text) TO pp_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pp_purge_audit() TO pp_app;
