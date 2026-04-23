# Copies every event_email_runs row into generic_email_runs and re-points
# its user_emails. Part of the EventEmailRun → GenericEmailRun consolidation
# (see docs/plans/MERGE_EVENT_EMAIL_RUN.md). Preserves all timestamps,
# counts, blocks, status — the migrated rows are indistinguishable from
# the originals once viewed through the generic UI.
#
# `legacy_event_email_run_id` is a temporary breadcrumb that lets us
# (a) make the migration reversible and (b) trace any post-migration data
# question back to the original row. The column is dropped in a follow-up
# once the dual-stack is gone for good (TODO under Email System).
#
# Skips event_email_runs.email_type == "static_content" — that path used
# static_subject/static_body columns that don't exist on generic_email_runs.
# Production has zero such rows (verified via bin/gl --prod sql) so this
# skip costs us nothing. Logs a warning if any are encountered.
class MigrateEventEmailRunsToGeneric < ActiveRecord::Migration[8.0]
  AUDIENCE_TRANSLATION = {
    "all"               => { "audience_choice" => "event_invite_list" },
    "members_only"      => { "audience_choice" => "event_invite_list", "membership_status" => ["member"] },
    "non_members_only"  => { "audience_choice" => "event_invite_list", "membership_status" => ["non_member"] }
  }.freeze

  COMMON_FILTER_DEFAULTS = { "exclude_press" => true, "exclude_unsubscribed" => true }.freeze

  # Stub classes — using live models in a migration is fragile because the
  # schema can drift over time. These minimal stubs talk directly to the
  # tables and skip validations + callbacks.
  class MigrationEventEmailRun < ActiveRecord::Base
    self.table_name = "event_email_runs"
  end

  class MigrationGenericEmailRun < ActiveRecord::Base
    self.table_name = "generic_email_runs"
  end

  class MigrationUserEmail < ActiveRecord::Base
    self.table_name = "user_emails"
  end

  def up
    add_column :generic_email_runs, :legacy_event_email_run_id, :bigint
    add_index :generic_email_runs, :legacy_event_email_run_id, unique: true,
              where: "legacy_event_email_run_id IS NOT NULL",
              name: "idx_generic_email_runs_on_legacy_event_email_run_id"

    # Reset column cache so the stub class sees the new column.
    MigrationGenericEmailRun.reset_column_information

    say_with_time "Migrating event_email_runs → generic_email_runs" do
      mapping = {} # old_event_email_run_id => new_generic_email_run_id
      skipped_static = 0
      skipped_unknown_audience = 0

      MigrationEventEmailRun.order(:id).find_each do |old|
        if old.email_type == "static_content"
          skipped_static += 1
          next
        end

        audience_filter = AUDIENCE_TRANSLATION[old.audience]
        if audience_filter.nil?
          skipped_unknown_audience += 1
          say "  ⚠ Skipping event_email_runs ##{old.id} — unknown audience #{old.audience.inspect}", subitem: true
          next
        end

        filter = COMMON_FILTER_DEFAULTS.merge(audience_filter)

        new_run = MigrationGenericEmailRun.new(
          name: "#{old.email_type.titleize} (legacy ##{old.id})",
          email_type: old.email_type,
          event_id: old.event_id,
          status: old.status,
          audience_filter: filter,
          blocks: old.blocks || [],
          special_instructions: old.special_instructions,
          total_count: old.total_count,
          generated_count: old.generated_count,
          approved_count: old.approved_count,
          sent_count: old.sent_count,
          skipped_count: old.skipped_count,
          triggered_by: old.triggered_by,
          generation_started_at: old.generation_started_at,
          generation_completed_at: old.generation_completed_at,
          sent_at: old.sent_at,
          deleted_at: old.deleted_at,
          created_at: old.created_at,
          updated_at: old.updated_at,
          legacy_event_email_run_id: old.id
        )
        new_run.save!(validate: false)

        mapping[old.id] = new_run.id
      end

      say "  Migrated #{mapping.size} runs (#{skipped_static} static_content skipped, #{skipped_unknown_audience} unknown-audience skipped)", subitem: true

      # Re-point user_emails. Bulk-update each user_emails row's
      # generic_email_run_id and CLEAR event_email_run_id so the presenter
      # dual-read (commit 3) doesn't double-count. user_email.email_type
      # ("event_<type>") is preserved for audit.
      total_updated = 0
      mapping.each do |old_id, new_id|
        n = MigrationUserEmail.where(event_email_run_id: old_id)
          .update_all(generic_email_run_id: new_id, event_email_run_id: nil)
        total_updated += n
      end
      say "  Re-pointed #{total_updated} user_emails rows", subitem: true
    end
  end

  def down
    say_with_time "Reverting EventEmailRun → GenericEmailRun migration" do
      MigrationGenericEmailRun.where.not(legacy_event_email_run_id: nil).find_each do |new_run|
        MigrationUserEmail.where(generic_email_run_id: new_run.id)
          .update_all(event_email_run_id: new_run.legacy_event_email_run_id, generic_email_run_id: nil)
        new_run.destroy
      end
    end

    remove_index :generic_email_runs, name: "idx_generic_email_runs_on_legacy_event_email_run_id"
    remove_column :generic_email_runs, :legacy_event_email_run_id
  end
end
