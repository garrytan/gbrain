class AddPostsCountToNewsroomXAccounts < ActiveRecord::Migration[8.1]
  def up
    add_column :newsroom_x_accounts, :posts_count, :integer, null: false, default: 0

    execute <<~SQL
      UPDATE newsroom_x_accounts AS nxa
      SET posts_count = sub.cnt
      FROM (
        SELECT nxa2.id AS nxa_id, COUNT(DISTINCT p.id) AS cnt
        FROM newsroom_x_accounts nxa2
        LEFT JOIN posts p ON p.newsroom_id = nxa2.newsroom_id
        LEFT JOIN content_bundles cb ON cb.id = p.content_bundle_id
        LEFT JOIN content_sources cs ON cs.id = cb.root_content_source_id
        LEFT JOIN x_posts xp ON xp.content_source_id = cs.id
        WHERE xp.x_account_id = nxa2.x_account_id
        GROUP BY nxa2.id
      ) AS sub
      WHERE nxa.id = sub.nxa_id;
    SQL
  end

  def down
    remove_column :newsroom_x_accounts, :posts_count
  end
end
