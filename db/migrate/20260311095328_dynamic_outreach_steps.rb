# Migrate from hardcoded step_2b to dynamic step_N naming.
# Add shared_personal_example flag for "radicalized me" tracking.
# Add metadata JSONB to user_emails for suggested_topic storage.
class DynamicOutreachSteps < ActiveRecord::Migration[8.1]
  def up
    # Rename step_2b → step_3 in user_emails
    execute <<~SQL
      UPDATE user_emails
      SET outreach_step = 'step_3'
      WHERE outreach_step = 'step_2b'
    SQL

    # Rename step_2b → step_3 in memberships
    execute <<~SQL
      UPDATE memberships
      SET outreach_step = 'step_3'
      WHERE outreach_step = 'step_2b'
    SQL

    add_column :memberships, :shared_personal_example, :boolean, default: false, null: false
    add_column :user_emails, :metadata, :jsonb, default: {}, null: false
  end

  def down
    remove_column :user_emails, :metadata
    remove_column :memberships, :shared_personal_example

    execute <<~SQL
      UPDATE user_emails
      SET outreach_step = 'step_2b'
      WHERE outreach_step = 'step_3'
    SQL

    execute <<~SQL
      UPDATE memberships
      SET outreach_step = 'step_2b'
      WHERE outreach_step = 'step_3'
    SQL
  end
end
