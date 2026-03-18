# frozen_string_literal: true

class NewsroomPolicy < Gatekeeper::Policy
  # Subclasses must implement:
  #   def scope = MyModel.where(newsroom:)
end
