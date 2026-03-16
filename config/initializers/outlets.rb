# frozen_string_literal: true

# Eager-load all outlet modules so they self-register via Outlets::Hosted.
# Add new outlets here.
Rails.application.config.after_initialize do
  Outlets::GarrysList
  Outlets::RootAccess
end
