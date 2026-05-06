class CreateGarrysGuideNewsroom < ActiveRecord::Migration[8.0]
  # Outlets::Hosted#newsroom requires a Newsroom row keyed by outlet_module
  # to bridge from the outlet config to the AR row that scopes per-newsroom
  # data. Garry's Guide is voter-guide-only and shares no Post/Story/Channel
  # state with Garry's List, so this row is effectively a placeholder — but
  # the outlet bridge will raise if it's missing.
  def up
    Newsroom.find_or_create_by!(slug: "garrys-guide") do |n|
      n.name = "Garry's Guide"
      n.outlet_module = "GarrysGuide"
    end
  end

  def down
    Newsroom.where(slug: "garrys-guide").destroy_all
  end
end
