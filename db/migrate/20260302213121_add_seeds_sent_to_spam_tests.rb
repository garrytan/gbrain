class AddSeedsSentToSpamTests < ActiveRecord::Migration[8.1]
  def change
    add_column :spam_tests, :seeds_total, :integer
    add_column :spam_tests, :seeds_sent, :integer
    add_column :spam_tests, :seeds_failed, :integer
  end
end
