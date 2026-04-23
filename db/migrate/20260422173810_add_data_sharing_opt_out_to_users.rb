class AddDataSharingOptOutToUsers < ActiveRecord::Migration[8.1]
  # Records a user's opt-out of data-sharing practices disclosed in
  # app/views/pages/privacy.html.erb sections C.7 ("Partners or causes with
  # similar viewpoints"), D ("Disclosures to Advertising Partners"), and E
  # ("Sale of Personal Information"). The policy directs users to email
  # info@garryslist.org to opt out; this column stores the durable record.
  #
  # JSONB over a boolean/text because the three categories are legally
  # distinct and a user may later opt out of a subset. `verbatim` preserves
  # the exact request for CCPA-style paper trail.
  #
  # First opt-out: Andrew King (user_id=3256, awking91+garryslist@gmail.com),
  # requested via email on 2026-04-22. Backfilled inline per CLAUDE.md
  # "seed data goes IN the migration" rule. Uses raw SQL (not the User model)
  # to avoid coupling the migration to future model changes and to sidestep
  # AR column-cache issues when writing to a just-added column.
  def up
    add_column :users, :data_sharing_opt_out, :jsonb

    payload = {
      "requested_at" => "2026-04-22T00:00:00Z",
      "source" => "email_to_info",
      "categories" => %w[advertising_partners sale_of_personal_info similar_viewpoint_partners],
      "verbatim" => <<~TEXT.strip
        Could you please opt me out of targeted advertising ("Disclosures to Advertising Partners"), sale of personal information, and disclosure to "partners or causes with similar viewpoints"?

        Thank you! I'm a happy member of Garry's List—I just don't like my personal information floating around on the web.

        The email address I have on file with Garry's List is awking91+garryslist@gmail.com.
      TEXT
    }

    result = execute(ActiveRecord::Base.sanitize_sql_array([
      "UPDATE users SET data_sharing_opt_out = ?::jsonb WHERE id = 3256 AND email_address LIKE 'awking91%'",
      payload.to_json
    ]))

    if result.cmd_tuples.to_i.positive?
      say "Recorded data-sharing opt-out for user=3256"
    else
      say "Skipped backfill: user_id=3256 not found or email mismatch"
    end
  end

  def down
    raise ActiveRecord::IrreversibleMigration,
      "Dropping data_sharing_opt_out would destroy the CCPA opt-out ledger. " \
      "If you really need to roll back, export the column first."
  end
end
