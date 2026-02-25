class AddPostedByToXThreads < ActiveRecord::Migration[8.1]
  def change
    add_reference :x_threads, :posted_by, foreign_key: { to_table: :users }, null: true
  end
end
