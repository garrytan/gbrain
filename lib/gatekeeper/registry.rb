# frozen_string_literal: true

class Gatekeeper::Registry
  include Enumerable

  def initialize(permissions = [])
    @permissions = permissions
  end

  def register(permission)
    @permissions << permission
  end

  def each(&) = @permissions.each(&)

  def for(*roles)
    role_set = Set.new(roles.map(&:to_sym))
    self.class.new(select { |p| p.roles.intersect?(role_set) })
  end

  def controllers = self.class.new(select { |p| p.source_type == :controller })
  def jobs        = self.class.new(select { |p| p.source_type == :job })

  def for_source(source)
    self.class.new(select { |p| p.source == source })
  end
end
