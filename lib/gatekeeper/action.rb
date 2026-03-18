# frozen_string_literal: true

class Gatekeeper::Action
  attr_reader :scope

  def initialize(authorized:, scope:)
    @authorized = authorized
    @scope = scope
  end

  def authorized? = @authorized

  def authorize!
    raise Gatekeeper::NotAuthorizedError unless authorized?
    self
  end
end
