# frozen_string_literal: true

require "test_helper"

class Gatekeeper::PermissionTest < ActiveSupport::TestCase
  test "for_role? matches included roles" do
    p = Gatekeeper::Permission.new(
      roles: [:editor, :admin], source: "TestCtrl", source_type: :controller,
      actions: nil, file: __FILE__, line: __LINE__
    )
    assert p.for_role?(:editor)
    assert p.for_role?(:admin)
    refute p.for_role?(:author)
  end

  test "applies_to_action? with nil actions matches everything" do
    p = Gatekeeper::Permission.new(
      roles: [:editor], source: "TestCtrl", source_type: :controller,
      actions: nil, file: __FILE__, line: __LINE__
    )
    assert p.applies_to_action?(:index)
    assert p.applies_to_action?(:destroy)
  end

  test "applies_to_action? with specific actions restricts" do
    p = Gatekeeper::Permission.new(
      roles: [:author], source: "TestCtrl", source_type: :controller,
      actions: [:index, :show], file: __FILE__, line: __LINE__
    )
    assert p.applies_to_action?(:index)
    assert p.applies_to_action?(:show)
    refute p.applies_to_action?(:destroy)
  end

  test "roles are frozen set of symbols" do
    p = Gatekeeper::Permission.new(
      roles: ["editor"], source: "TestCtrl", source_type: :controller,
      actions: nil, file: __FILE__, line: __LINE__
    )
    assert_kind_of Set, p.roles
    assert p.roles.frozen?
    assert_includes p.roles, :editor
  end
end
