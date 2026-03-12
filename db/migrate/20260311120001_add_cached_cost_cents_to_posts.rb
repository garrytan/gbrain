class AddCachedCostCentsToPosts < ActiveRecord::Migration[8.0]
  def change
    add_column :posts, :cached_cost_cents, :decimal, precision: 10, scale: 4, default: 0
  end
end
