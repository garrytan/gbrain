class AddTechnoOptimismChannel < ActiveRecord::Migration[8.1]
  def up
    Channel.create!(
      name: "techno_optimism",
      display_name: "Techno-Optimism & Innovation",
      channel_type: "issue",
      description: "Technological progress, innovation, techno-optimism, scientific breakthroughs, abundance, exponential improvement, AI progress, energy abundance, space exploration",
      keywords: %w[techno-optimism innovation technological progress exponential abundance nuclear fusion space solar AI artificial\ intelligence breakthrough invention Moore's\ law],
      is_active: true,
      position: Channel.maximum(:position).to_i + 1
    )
  end

  def down
    Channel.find_by(name: "techno_optimism")&.destroy
  end
end
