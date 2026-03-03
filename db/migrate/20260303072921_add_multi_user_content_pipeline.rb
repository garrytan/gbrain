class AddMultiUserContentPipeline < ActiveRecord::Migration[8.1]
  def change
    # Contributing writer role on User
    add_column :users, :contributing_writer, :boolean, default: false, null: false

    # Link XAccount to a contributing writer (User).
    # Named writer_id to avoid collision with existing user_id column
    # which stores the X platform's numeric user ID.
    add_reference :x_accounts, :writer, foreign_key: { to_table: :users }, null: true

    # Seed: set up contributing writers and link Garry's XAccount(s).
    reversible do |dir|
      dir.up do
        %w[garry@garryslist.org sanjana@garryslist.org forrest@garryslist.org shaudi@garryslist.org].each do |email|
          row = exec_query("SELECT id FROM users WHERE email_address = '#{email}' LIMIT 1").first
          exec_update("UPDATE users SET contributing_writer = TRUE WHERE id = #{row['id']}") if row
        end

        garry = exec_query("SELECT id FROM users WHERE email_address = 'garry@garryslist.org' LIMIT 1").first
        exec_update("UPDATE x_accounts SET writer_id = #{garry['id']} WHERE is_garry = TRUE") if garry
      end
    end
  end
end
