defmodule GBrain.Timeline.ApprovalTest do
  @moduledoc """
  State-machine changeset tests for the approval body.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Timeline
  alias GBrain.Timeline.Approval

  defp pending_approval(brain) do
    {:ok, event} =
      Timeline.create_approval(brain, %{
        action_id: "exec-#{System.unique_integer([:positive])}",
        prompt: "Run X?",
        expires_at: DateTime.add(DateTime.utc_now(), 1800, :second)
      })

    Repo.reload!(event.body)
  end

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    {:ok, brain: brain, user: user, body: pending_approval(brain)}
  end

  describe "resolve_changeset/3" do
    test ":approved flips state, attributes the resolver, stamps the time",
         %{body: body, user: user} do
      now = DateTime.utc_now()
      cs = Approval.resolve_changeset(body, :approved, user.id, now)

      assert {:ok, updated} = Repo.update(cs)
      assert updated.state == :approved
      assert updated.resolved_by_user_id == user.id
      assert DateTime.compare(updated.resolved_at, now) == :eq
    end

    test ":denied flips state to :denied", %{body: body, user: user} do
      cs = Approval.resolve_changeset(body, :denied, user.id)
      assert {:ok, updated} = Repo.update(cs)
      assert updated.state == :denied
    end

    test "guards against non-approve/deny choices at the function head",
         %{body: body, user: user} do
      assert_raise FunctionClauseError, fn ->
        Approval.resolve_changeset(body, :pending, user.id)
      end

      assert_raise FunctionClauseError, fn ->
        Approval.resolve_changeset(body, :expired, user.id)
      end
    end
  end

  describe "expire_changeset/1" do
    test "flips state to :expired and stamps resolved_at", %{body: body} do
      cs = Approval.expire_changeset(body)

      assert {:ok, updated} = Repo.update(cs)
      assert updated.state == :expired
      assert updated.resolved_at
    end
  end
end
