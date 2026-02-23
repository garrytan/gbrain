class AddAtomsToXThreads < ActiveRecord::Migration[8.1]
  def change
    add_column :x_threads, :atoms, :jsonb, default: []
  end
end
