# frozen_string_literal: true

require "test_helper"

class WritingContextTest < ActiveSupport::TestCase
  test "valid with required fields" do
    ctx = WritingContext.new(name: "Test", slug: "test_ctx", is_global: true)
    assert ctx.valid?
  end

  test "requires name" do
    ctx = WritingContext.new(slug: "test")
    assert_not ctx.valid?
    assert_includes ctx.errors[:name], "can't be blank"
  end

  test "requires slug" do
    ctx = WritingContext.new(name: "Test")
    assert_not ctx.valid?
    assert_includes ctx.errors[:slug], "can't be blank"
  end

  test "slug must be unique" do
    ctx = WritingContext.new(name: "Dupe", slug: "policy_argument")
    assert_not ctx.valid?
    assert_includes ctx.errors[:slug], "has already been taken"
  end

  test "global scope returns only global contexts" do
    globals = WritingContext.global
    assert globals.all?(&:is_global?)
    assert_not globals.any? { |c| c.slug == "personal_context" }
  end

  test "for_user includes global and user contexts" do
    user = users(:admin_user)
    contexts = WritingContext.for_user(user)
    assert contexts.any?(&:is_global?)
    assert contexts.any? { |c| c.slug == "personal_context" }
  end

  test "clone_for creates personal copy" do
    source = writing_contexts(:policy_argument)
    user = users(:regular_user)
    clone = source.clone_for(user)

    assert clone.persisted?
    assert_equal user, clone.user
    assert_equal source, clone.cloned_from
    assert_not clone.is_global?
    assert_equal source.context_instructions, clone.context_instructions
  end

  test "global? and personal?" do
    assert writing_contexts(:policy_argument).global?
    assert_not writing_contexts(:policy_argument).personal?
    assert writing_contexts(:personal_context).personal?
    assert_not writing_contexts(:personal_context).global?
  end

  test "has paper_trail" do
    ctx = writing_contexts(:policy_argument)
    assert ctx.respond_to?(:versions)
  end
end
