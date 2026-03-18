# frozen_string_literal: true

class Gatekeeper::Action
  attr_reader :scope

  def initialize(authorized:, scope:)
    @authorized = authorized
    @scope = scope
  end

  def authorized? = @authorized
end
