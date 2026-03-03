class AddAutoApproveToXThreads < ActiveRecord::Migration[8.1]
  def change
    add_column :x_threads, :auto_approve_post, :boolean, default: false
  end
end
