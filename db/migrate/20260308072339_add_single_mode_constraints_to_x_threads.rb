class AddSingleModeConstraintsToXThreads < ActiveRecord::Migration[8.1]
  def change
    add_column :x_threads, :max_tweet_chars, :integer
    add_column :x_threads, :target_tweet_count, :integer
  end
end
