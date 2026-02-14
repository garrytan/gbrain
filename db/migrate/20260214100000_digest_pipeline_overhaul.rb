class DigestPipelineOverhaul < ActiveRecord::Migration[8.1]
  def change
    # Period tracking for digest runs
    add_column :digest_runs, :period_start, :datetime
    add_column :digest_runs, :period_end, :datetime

    # Personal touch rotation tracking
    add_column :digest_emails, :personal_references, :jsonb, default: {}

    # Convert any daily users to weekly (daily option being removed)
    reversible do |dir|
      dir.up do
        execute "UPDATE users SET email_frequency = 'weekly' WHERE email_frequency = 'daily'"
      end
    end
  end
end
