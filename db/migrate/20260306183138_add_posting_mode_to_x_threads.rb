class AddPostingModeToXThreads < ActiveRecord::Migration[8.0]
  def change
    add_column :x_threads, :posting_mode, :string, default: "auto", null: false
  end
end
